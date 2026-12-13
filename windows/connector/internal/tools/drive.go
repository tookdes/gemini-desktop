package tools

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
)

const (
	DefaultDriveBaseURL           = "https://www.googleapis.com"
	DefaultDriveMaxDownloadBytes  = 100 << 20 // 100 MiB
	DefaultDriveMaxUploadBytes    = 100 << 20 // 100 MiB
	DefaultDriveTransferTimeout   = 240 * time.Second
	DefaultDriveTokenRetryTimeout = 10 * time.Second
	maxDriveJSONBytes             = 64 << 10 // 64 KiB
	maxDriveRedirects             = 10
)

var (
	// ErrAccountSignedOut signals that the Google account owning a chat is no longer signed in.
	ErrAccountSignedOut = errors.New("account is no longer signed in")

	errDriveTooLarge      = errors.New("drive file exceeds size limit")
	errNoDriveTokenSource = errors.New("no Google sign-in token source configured")
	driveFileIDRe         = regexp.MustCompile(`^[A-Za-z0-9_-]{1,256}$`)
)

// Exact 1.25.1 export format -> MIME type map (map.init.0).
var driveExportMIMETypes = map[string]string{
	"pdf":  "application/pdf",
	"docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
	"xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
	"pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
	"csv":  "text/csv",
	"txt":  "text/plain",
	"html": "text/html",
}

// Exact 1.25.1 convertible file extension -> Google Workspace MIME type map (map.init.1).
var driveConvertibleMIMETypes = map[string]string{
	"docx": "application/vnd.google-apps.document",
	"doc":  "application/vnd.google-apps.document",
	"odt":  "application/vnd.google-apps.document",
	"rtf":  "application/vnd.google-apps.document",
	"xlsx": "application/vnd.google-apps.spreadsheet",
	"xls":  "application/vnd.google-apps.spreadsheet",
	"ods":  "application/vnd.google-apps.spreadsheet",
	"csv":  "application/vnd.google-apps.spreadsheet",
	"tsv":  "application/vnd.google-apps.spreadsheet",
	"pptx": "application/vnd.google-apps.presentation",
	"ppt":  "application/vnd.google-apps.presentation",
	"odp":  "application/vnd.google-apps.presentation",
}

// Exact 1.25.1 upload file extension -> content MIME type map (map.init.2).
var driveUploadMIMETypes = map[string]string{
	"txt":  "text/plain",
	"html": "text/html",
	"pdf":  "application/pdf",
	"json": "application/json",
	"xml":  "application/xml",
	"zip":  "application/zip",
	"png":  "image/png",
	"jpg":  "image/jpeg",
	"jpeg": "image/jpeg",
	"gif":  "image/gif",
	"webp": "image/webp",
	"bmp":  "image/bmp",
	"svg":  "image/svg+xml",
	"mp4":  "video/mp4",
	"csv":  "text/csv",
	"tsv":  "text/tab-separated-values",
	"md":   "text/markdown",
	"py":   "text/x-python",
	"rtf":  "application/rtf",
	"doc":  "application/msword",
	"docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
	"odt":  "application/vnd.oasis.opendocument.text",
	"xls":  "application/vnd.ms-excel",
	"xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
	"ods":  "application/vnd.oasis.opendocument.spreadsheet",
	"ppt":  "application/vnd.ms-powerpoint",
	"pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
	"odp":  "application/vnd.oasis.opendocument.presentation",
}

// DriveTokenProvider supplies account-scoped OAuth bearer tokens for Google Drive REST calls.
type DriveTokenProvider interface {
	AccessTokenForAccount(ctx context.Context, accountKey string) (string, error)
	MarkInvalid()
}

// DriveManager implements 1.25.1 Google Drive tools (DownloadFromDrive, ExportFromDrive, UploadToDrive).
type DriveManager struct {
	Tokens            DriveTokenProvider
	Folders           *FolderStore
	Backup            *BackupManager
	BaseURL           string
	MaxDownloadBytes  int64
	MaxUploadBytes    int64
	TransferTimeout   time.Duration
	TokenRetryTimeout time.Duration
	HTTPClient        *http.Client
	Logger            *log.Logger
}

// NewDriveManager constructs a DriveManager with 1.25.1 defaults.
func NewDriveManager(tokens DriveTokenProvider, folders *FolderStore, backup *BackupManager, logger *log.Logger) *DriveManager {
	if logger == nil {
		logger = log.Default()
	}
	return &DriveManager{
		Tokens:            tokens,
		Folders:           folders,
		Backup:            backup,
		BaseURL:           DefaultDriveBaseURL,
		MaxDownloadBytes:  DefaultDriveMaxDownloadBytes,
		MaxUploadBytes:    DefaultDriveMaxUploadBytes,
		TransferTimeout:   DefaultDriveTransferTimeout,
		TokenRetryTimeout: DefaultDriveTokenRetryTimeout,
		Logger:            logger,
	}
}

type driveAPIError struct {
	Status  int
	Message string
	Reason  string
}

func (e *driveAPIError) Error() string {
	if strings.TrimSpace(e.Message) == "" {
		return fmt.Sprintf("Drive returned HTTP %d (%s)", e.Status, http.StatusText(e.Status))
	}
	return fmt.Sprintf("Drive returned HTTP %d: %s", e.Status, e.Message)
}

type driveTokenError struct {
	Err error
}

func (e *driveTokenError) Error() string {
	return "no Google sign-in token: " + e.Err.Error()
}

func (e *driveTokenError) Unwrap() error { return e.Err }

type driveRefusal struct {
	Reason string
}

func (e *driveRefusal) Error() string { return e.Reason }

func (m *DriveManager) baseURL() string {
	if m != nil && strings.TrimSpace(m.BaseURL) != "" {
		return strings.TrimRight(strings.TrimSpace(m.BaseURL), "/")
	}
	return DefaultDriveBaseURL
}

func (m *DriveManager) maxDownloadBytes() int64 {
	if m != nil && m.MaxDownloadBytes > 0 {
		return m.MaxDownloadBytes
	}
	return DefaultDriveMaxDownloadBytes
}

func (m *DriveManager) maxUploadBytes() int64 {
	if m != nil && m.MaxUploadBytes > 0 {
		return m.MaxUploadBytes
	}
	return DefaultDriveMaxUploadBytes
}

func (m *DriveManager) transferTimeout() time.Duration {
	if m != nil && m.TransferTimeout > 0 {
		return m.TransferTimeout
	}
	return DefaultDriveTransferTimeout
}

func (m *DriveManager) tokenRetryTimeout() time.Duration {
	if m != nil && m.TokenRetryTimeout > 0 {
		return m.TokenRetryTimeout
	}
	return DefaultDriveTokenRetryTimeout
}

func (m *DriveManager) logger() *log.Logger {
	if m != nil && m.Logger != nil {
		return m.Logger
	}
	return log.Default()
}

func (m *DriveManager) httpClient() *http.Client {
	if m != nil && m.HTTPClient != nil {
		if m.HTTPClient.CheckRedirect == nil {
			cloned := *m.HTTPClient
			cloned.CheckRedirect = driveCheckRedirect
			return &cloned
		}
		return m.HTTPClient
	}
	return &http.Client{
		CheckRedirect: driveCheckRedirect,
	}
}

func driveCheckRedirect(req *http.Request, via []*http.Request) error {
	if len(via) >= maxDriveRedirects {
		return errors.New("stopped after 10 redirects")
	}
	orig := via[0].URL
	if !strings.EqualFold(req.URL.Scheme, orig.Scheme) || !strings.EqualFold(req.URL.Host, orig.Host) {
		return fmt.Errorf("refusing a redirect from %s to %s", orig.Host, req.URL.Host)
	}
	if auth := via[0].Header.Get("Authorization"); auth != "" {
		req.Header.Set("Authorization", auth)
	}
	return nil
}

func (m *DriveManager) driveFileURL(fileID, suffix string, query url.Values) string {
	u := m.baseURL() + "/drive/v3/files/" + url.PathEscape(fileID) + suffix
	if len(query) > 0 {
		u += "?" + query.Encode()
	}
	return u
}

func (m *DriveManager) uploadSessionURL(location string) (string, error) {
	loc := strings.TrimSpace(location)
	if loc == "" {
		return "", errors.New("Drive did not return a valid upload session")
	}
	parsed, err := url.Parse(loc)
	if err != nil {
		return "", errors.New("Drive did not return a valid upload session")
	}
	base, err := url.Parse(m.baseURL())
	if err != nil {
		return "", errors.New("Drive did not return a valid upload session")
	}
	if !strings.EqualFold(parsed.Scheme, base.Scheme) || !strings.EqualFold(parsed.Host, base.Host) {
		return "", errors.New("Drive did not return a valid upload session")
	}
	return parsed.String(), nil
}

func (m *DriveManager) driveBearer(ctx context.Context, accountKey string) (string, error) {
	if err := ctx.Err(); err != nil {
		return "", err
	}
	if m == nil || m.Tokens == nil {
		return "", &driveTokenError{Err: errNoDriveTokenSource}
	}
	tok, err := m.Tokens.AccessTokenForAccount(ctx, accountKey)
	if err != nil {
		return "", &driveTokenError{Err: err}
	}
	tok = strings.TrimSpace(tok)
	if tok == "" {
		return "", &driveTokenError{Err: errors.New("the token source returned no access token")}
	}
	return tok, nil
}

func (m *DriveManager) sendDriveRequest(req *http.Request, bearer string) (*http.Response, error) {
	req.Header.Set("Authorization", "Bearer "+bearer)
	return m.httpClient().Do(req)
}

func (m *DriveManager) driveDo(ctx context.Context, accountKey string, buildReq func(context.Context) (*http.Request, error)) (*http.Response, error) {
	tok, err := m.driveBearer(ctx, accountKey)
	if err != nil {
		return nil, err
	}
	req, err := buildReq(ctx)
	if err != nil {
		return nil, err
	}
	resp, err := m.sendDriveRequest(req, tok)
	if err != nil {
		return nil, err
	}
	if resp.StatusCode != http.StatusUnauthorized {
		return resp, nil
	}

	firstErr := readDriveError(resp)
	_ = resp.Body.Close()

	if m.Tokens == nil {
		return nil, firstErr
	}
	m.logger().Printf("[connector] Drive: the API refused the bearer (HTTP 401); retrying once with a refreshed token.")
	m.Tokens.MarkInvalid()

	retryCtx, cancel := context.WithTimeout(ctx, m.tokenRetryTimeout())
	defer cancel()
	freshTok, retryTokErr := m.driveBearer(retryCtx, accountKey)
	if retryTokErr != nil {
		if errors.Is(retryTokErr, ErrAccountSignedOut) || errors.Is(retryTokErr, context.DeadlineExceeded) {
			return nil, retryTokErr
		}
		return nil, firstErr
	}

	retryReq, err := buildReq(ctx)
	if err != nil {
		return nil, err
	}
	return m.sendDriveRequest(retryReq, freshTok)
}

func readDriveError(resp *http.Response) *driveAPIError {
	apiErr := &driveAPIError{Status: resp.StatusCode}
	if resp.Body == nil {
		return apiErr
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxDriveJSONBytes))
	if err != nil || len(body) == 0 {
		return apiErr
	}
	var parsed struct {
		Error struct {
			Message string `json:"message"`
			Errors  []struct {
				Reason string `json:"reason"`
			} `json:"errors"`
		} `json:"error"`
	}
	if json.Unmarshal(body, &parsed) == nil {
		apiErr.Message = strings.TrimSpace(parsed.Error.Message)
		if len(parsed.Error.Errors) > 0 {
			apiErr.Reason = strings.TrimSpace(parsed.Error.Errors[0].Reason)
		}
	}
	return apiErr
}

func (m *DriveManager) driveJSON(ctx context.Context, accountKey string, buildReq func(context.Context) (*http.Request, error), dst any) error {
	resp, err := m.driveDo(ctx, accountKey, buildReq)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode/100 != 2 {
		return readDriveError(resp)
	}
	dec := json.NewDecoder(io.LimitReader(resp.Body, maxDriveJSONBytes))
	if err := dec.Decode(dst); err != nil {
		return fmt.Errorf("decoding Drive's answer: %w", err)
	}
	return nil
}

func (m *DriveManager) fetchDriveMedia(ctx context.Context, accountKey, rawURL string) ([]byte, error) {
	resp, err := m.driveDo(ctx, accountKey, func(reqCtx context.Context) (*http.Request, error) {
		return http.NewRequestWithContext(reqCtx, http.MethodGet, rawURL, nil)
	})
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()

	if resp.StatusCode/100 != 2 {
		return nil, readDriveError(resp)
	}
	limit := m.maxDownloadBytes()
	if resp.ContentLength > limit {
		return nil, errDriveTooLarge
	}
	data, err := io.ReadAll(io.LimitReader(resp.Body, limit+1))
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > limit {
		return nil, errDriveTooLarge
	}
	return data, nil
}

// DownloadFromDrive implements the 1.25.1 download_from_drive / DownloadFromDrive tool.
func (m *DriveManager) DownloadFromDrive(ctx context.Context, execCtx ExecContext, args map[string]any) ToolResult {
	fileID, errMsg := driveFileIDArg(args)
	if errMsg != "" {
		return SoftError("%s", errMsg)
	}
	destPath, _ := ArgString(args, "DestinationPath", "destination_path")
	destPath = strings.TrimSpace(destPath)
	if destPath == "" {
		if m.Folders == nil {
			return SoftError("Failed to download the file from Drive: no task directory available.")
		}
		taskDir, err := m.Folders.ChatTaskDir(execCtx.AccountKey, execCtx.ChatID)
		if err != nil {
			return SoftError("Failed to download the file from Drive: %v", err)
		}
		destPath = filepath.Join(taskDir, "drive_downloads", fileID)
	}

	q := url.Values{
		"alt":               {"media"},
		"supportsAllDrives": {"true"},
	}
	rawURL := m.driveFileURL(fileID, "", q)
	return m.saveFromDrive(ctx, execCtx, args, "download_from_drive", rawURL, destPath, "download the file from Drive", "Downloaded")
}

// ExportFromDrive implements the 1.25.1 export_from_drive / ExportFromDrive tool.
func (m *DriveManager) ExportFromDrive(ctx context.Context, execCtx ExecContext, args map[string]any) ToolResult {
	fileID, errMsg := driveFileIDArg(args)
	if errMsg != "" {
		return SoftError("%s", errMsg)
	}
	rawMime, _ := ArgString(args, "MimeType", "mime_type")
	mimeType, ext, ok := exportMIMEType(rawMime)
	if !ok {
		return SoftError("%s", unsupportedExportFormat())
	}
	destPath, _ := ArgString(args, "DestinationPath", "destination_path")
	destPath = strings.TrimSpace(destPath)
	if destPath == "" {
		if m.Folders == nil {
			return SoftError("Failed to export the file from Drive: no task directory available.")
		}
		taskDir, err := m.Folders.ChatTaskDir(execCtx.AccountKey, execCtx.ChatID)
		if err != nil {
			return SoftError("Failed to export the file from Drive: %v", err)
		}
		destPath = filepath.Join(taskDir, "drive_exports", fileID+"."+ext)
	}

	q := url.Values{
		"mimeType": {mimeType},
	}
	rawURL := m.driveFileURL(fileID, "/export", q)
	return m.saveFromDrive(ctx, execCtx, args, "export_from_drive", rawURL, destPath, "export the file from Drive", "Exported")
}

func (m *DriveManager) checkDriveDestination(execCtx ExecContext, rawPath string) (string, error) {
	if m.Folders == nil {
		return "", errors.New("folder store is unavailable")
	}
	dest, err := m.Folders.AuthorizePath(execCtx.AccountKey, execCtx.ChatID, rawPath)
	if err != nil {
		return "", err
	}
	if info, statErr := os.Stat(dest); statErr == nil && info.IsDir() {
		return "", fmt.Errorf("%s is a directory. Set DestinationPath to the path of the file to save, including its name.", dest)
	}
	return dest, nil
}

func (m *DriveManager) saveFromDrive(ctx context.Context, execCtx ExecContext, args map[string]any, toolName, rawURL, rawDest, action, verb string) ToolResult {
	initialDest, err := m.checkDriveDestination(execCtx, rawDest)
	if err != nil {
		return SoftError("%v", err)
	}

	dlCtx, cancel := context.WithTimeout(ctx, m.transferTimeout())
	defer cancel()

	data, err := m.fetchDriveMedia(dlCtx, execCtx.AccountKey, rawURL)
	if err != nil {
		m.logger().Printf("[connector] Drive: fetching a file failed: %s", driveLogError(err))
		return SoftError("%s", m.driveFailure(action, err))
	}

	finalDest, err := m.checkDriveDestination(execCtx, rawDest)
	if err != nil {
		return SoftError("%v", err)
	}
	if finalDest != initialDest {
		return SoftError("%s now resolves to another path than when the file was requested; refusing to save it.", rawDest)
	}

	parent := filepath.Dir(finalDest)
	if err := os.MkdirAll(parent, 0o755); err != nil {
		return SoftError("Failed to create parent directory for %s: %v", finalDest, err)
	}

	ignoreBackup, _ := ArgBool(args, "IgnoreBackupFailure", "ignore_backup_failure")
	if linfo, lerr := os.Lstat(finalDest); lerr == nil {
		if linfo.Mode()&os.ModeSymlink != 0 {
			return SoftError("%s now resolves to another path than when the file was requested; refusing to save it.", rawDest)
		}
		if linfo.IsDir() {
			return SoftError("%s is a directory. Set DestinationPath to the path of the file to save, including its name.", finalDest)
		}
		if m.Backup != nil {
			if berr := m.Backup.SaveOriginal(toolName, execCtx.AccountKey, execCtx.ChatID, finalDest, ignoreBackup); berr != nil {
				var backupErr *BackupError
				if errors.As(berr, &backupErr) {
					return SoftError("Failed to create backup: %s", backupErr.Error())
				}
				return SoftError("Failed to create backup: %v", berr)
			}
		}
	}

	if err := safeWriteFile(finalDest, data, func(realPath string) error {
		return m.Folders.VerifyResolvedPath(execCtx.AccountKey, execCtx.ChatID, realPath)
	}); err != nil {
		return SoftError("Failed to write to file %s: %v", finalDest, err)
	}

	return ToolResult{
		Data: map[string]any{
			"status":    "success",
			"message":   fmt.Sprintf("%s %d bytes to %s", verb, len(data), finalDest),
			"file_path": finalDest,
		},
	}
}

type driveFolderMeta struct {
	Name    string `json:"name"`
	Shared  bool   `json:"shared"`
	DriveID string `json:"driveId"`
}

func (m *DriveManager) checkFolderSharing(ctx context.Context, accountKey, parentFolderID string) (bool, string, error) {
	q := url.Values{
		"fields":            {"name,shared,driveId"},
		"supportsAllDrives": {"true"},
	}
	rawURL := m.driveFileURL(parentFolderID, "", q)
	var meta driveFolderMeta
	err := m.driveJSON(ctx, accountKey, func(reqCtx context.Context) (*http.Request, error) {
		return http.NewRequestWithContext(reqCtx, http.MethodGet, rawURL, nil)
	}, &meta)
	if err != nil {
		return false, "", err
	}
	isShared := meta.Shared || strings.TrimSpace(meta.DriveID) != ""
	return isShared, meta.Name, nil
}

type uploadPlan struct {
	FileName    string
	ContentMIME string
	ConvertMIME string
}

func makeUploadPlan(filePath, fileName string, convertToWorkspace bool) uploadPlan {
	contentMIME := "application/octet-stream"
	if ext := fileExt(fileName); ext != "" {
		if mime, ok := driveUploadMIMETypes[ext]; ok {
			contentMIME = mime
		}
	}
	if contentMIME == "application/octet-stream" {
		if ext := fileExt(filePath); ext != "" {
			if mime, ok := driveUploadMIMETypes[ext]; ok {
				contentMIME = mime
			}
		}
	}
	var convertMIME string
	if convertToWorkspace {
		if ext := fileExt(fileName); ext != "" {
			convertMIME = driveConvertibleMIMETypes[ext]
		}
		if convertMIME == "" {
			if ext := fileExt(filePath); ext != "" {
				convertMIME = driveConvertibleMIMETypes[ext]
			}
		}
	}
	return uploadPlan{
		FileName:    fileName,
		ContentMIME: contentMIME,
		ConvertMIME: convertMIME,
	}
}

type driveUploadedFile struct {
	ID       string `json:"id"`
	Name     string `json:"name"`
	MimeType string `json:"mimeType"`
}

func (m *DriveManager) uploadToDrive(ctx context.Context, accountKey string, data []byte, plan uploadPlan, parentFolderID string) (driveUploadedFile, error) {
	meta := map[string]any{
		"name": plan.FileName,
	}
	if plan.ConvertMIME != "" {
		meta["mimeType"] = plan.ConvertMIME
		meta["name"] = nameWithoutConvertibleExtension(plan.FileName)
	}
	if parentFolderID != "" {
		meta["parents"] = []string{parentFolderID}
	}
	metaBytes, err := json.Marshal(meta)
	if err != nil {
		return driveUploadedFile{}, err
	}

	q := url.Values{
		"uploadType":        {"resumable"},
		"supportsAllDrives": {"true"},
		"fields":            {"id,name,mimeType"},
	}
	initURL := m.baseURL() + "/upload/drive/v3/files?" + q.Encode()

	resp, err := m.driveDo(ctx, accountKey, func(reqCtx context.Context) (*http.Request, error) {
		req, rerr := http.NewRequestWithContext(reqCtx, http.MethodPost, initURL, bytes.NewReader(metaBytes))
		if rerr != nil {
			return nil, rerr
		}
		req.Header.Set("Content-Type", "application/json; charset=UTF-8")
		req.Header.Set("X-Upload-Content-Type", plan.ContentMIME)
		req.Header.Set("X-Upload-Content-Length", strconv.FormatInt(int64(len(data)), 10))
		return req, nil
	})
	if err != nil {
		return driveUploadedFile{}, err
	}
	if resp.StatusCode/100 != 2 {
		apiErr := readDriveError(resp)
		_ = resp.Body.Close()
		return driveUploadedFile{}, apiErr
	}
	loc := resp.Header.Get("Location")
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, maxDriveJSONBytes))
	_ = resp.Body.Close()

	sessionURL, err := m.uploadSessionURL(loc)
	if err != nil {
		return driveUploadedFile{}, err
	}

	var uploaded driveUploadedFile
	err = m.driveJSON(ctx, accountKey, func(reqCtx context.Context) (*http.Request, error) {
		req, rerr := http.NewRequestWithContext(reqCtx, http.MethodPut, sessionURL, bytes.NewReader(data))
		if rerr != nil {
			return nil, rerr
		}
		req.Header.Set("Content-Type", plan.ContentMIME)
		return req, nil
	}, &uploaded)
	if err != nil {
		return driveUploadedFile{}, err
	}
	if strings.TrimSpace(uploaded.ID) == "" {
		return driveUploadedFile{}, errors.New("Drive did not return the ID of the uploaded file")
	}
	return uploaded, nil
}

// UploadToDrive implements the 1.25.1 upload_to_drive / UploadToDrive tool.
func (m *DriveManager) UploadToDrive(ctx context.Context, execCtx ExecContext, args map[string]any) ToolResult {
	rawPath, ok := ArgString(args, "FilePath", "file_path")
	if !ok || strings.TrimSpace(rawPath) == "" {
		return SoftError("Missing required parameter: FilePath")
	}
	parentFolderID, _ := ArgString(args, "ParentFolderId", "parent_folder_id")
	parentFolderID = strings.TrimSpace(parentFolderID)
	if parentFolderID != "" && !driveFileIDRe.MatchString(parentFolderID) {
		return SoftError("Invalid ParentFolderId: a Google Drive ID is made of letters, digits, '-' and '_'.")
	}
	if m.Folders == nil {
		return SoftError("Failed to upload the file to Drive: folder store is unavailable.")
	}
	target, err := m.Folders.AuthorizePath(execCtx.AccountKey, execCtx.ChatID, rawPath)
	if err != nil {
		return SoftError("%v", err)
	}

	fileName, _ := ArgString(args, "FileName", "file_name")
	fileName = strings.TrimSpace(fileName)
	if fileName == "" {
		fileName = filepath.Base(target)
	}

	data, readErrMsg := m.readUploadFile(execCtx, target)
	if readErrMsg != "" {
		return SoftError("%s", readErrMsg)
	}

	upCtx, cancel := context.WithTimeout(ctx, m.transferTimeout())
	defer cancel()

	ignoreShared, _ := ArgBool(args, "IgnoreSharedFolderWarning", "ignore_shared_folder_warning")
	if parentFolderID != "" && !ignoreShared {
		isShared, sharedName, serr := m.checkFolderSharing(upCtx, execCtx.AccountKey, parentFolderID)
		if serr != nil {
			m.logger().Printf("[connector] Drive: cannot tell whether the upload folder is shared; blocking the upload: %s", driveLogError(serr))
			var tokErr *driveTokenError
			var refErr *driveRefusal
			if errors.As(serr, &tokErr) || errors.As(serr, &refErr) || errors.Is(serr, context.DeadlineExceeded) || errors.Is(serr, ErrAccountSignedOut) {
				return SoftError("%s", m.driveFailure("upload the file to Drive", serr))
			}
			return SoftError("Unable to verify folder sharing status. Upload blocked for safety. Details: %s", driveErrorText(serr))
		}
		if isShared {
			m.logger().Printf("[connector] Drive: the upload folder is shared; asking the user to confirm.")
			return sharedFolderResult(sharedName)
		}
	}

	convertToWorkspace, _ := ArgBool(args, "ConvertToWorkspaceFormat", "convert_to_workspace_format")
	plan := makeUploadPlan(target, fileName, convertToWorkspace)

	uploaded, err := m.uploadToDrive(upCtx, execCtx.AccountKey, data, plan, parentFolderID)
	note := ""
	if err != nil && plan.ConvertMIME != "" {
		var apiErr *driveAPIError
		if errors.As(err, &apiErr) && apiErr.Status != http.StatusUnauthorized {
			m.logger().Printf("[connector] Drive: the converting upload failed (%s); uploading in the original format.", driveLogError(err))
			fallbackPlan := uploadPlan{
				FileName:    fileName,
				ContentMIME: plan.ContentMIME,
			}
			uploaded, err = m.uploadToDrive(upCtx, execCtx.AccountKey, data, fallbackPlan, parentFolderID)
			if err == nil {
				note = " Conversion to Google Workspace format failed; the file was uploaded in its original format."
			}
		}
	}
	if err != nil {
		m.logger().Printf("[connector] Drive: upload failed: %s", driveLogError(err))
		return SoftError("%s", m.driveFailure("upload the file to Drive", err))
	}

	displayName := uploaded.Name
	if displayName == "" {
		displayName = fileName
	}
	return ToolResult{
		Data: map[string]any{
			"status":        "success",
			"message":       fmt.Sprintf("Uploaded: %s (ID: %s).%s", displayName, uploaded.ID, note),
			"drive_file_id": uploaded.ID,
			"mime_type":     uploaded.MimeType,
		},
	}
}

func (m *DriveManager) readUploadFile(execCtx ExecContext, target string) ([]byte, string) {
	info, err := os.Stat(target)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, fmt.Sprintf("File not found: %s. Verify the path with list_dir.", target)
		}
		return nil, fmt.Sprintf("Failed to open file %s: %v", target, err)
	}
	if info.IsDir() {
		return nil, fmt.Sprintf("%s is a directory. upload_to_drive uploads a single file.", target)
	}
	limit := m.maxUploadBytes()
	if info.Size() > limit {
		return nil, fmt.Sprintf("%s is larger than %d MB, the most upload_to_drive uploads.", target, limit/(1<<20))
	}
	data, err := safeReadFile(target, func(realPath string) error {
		return m.Folders.VerifyResolvedPath(execCtx.AccountKey, execCtx.ChatID, realPath)
	}, limit)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, fmt.Sprintf("File not found: %s. Verify the path with list_dir.", target)
		}
		var tooLarge *fileTooLargeError
		if errors.As(err, &tooLarge) {
			return nil, fmt.Sprintf("%s is larger than %d MB, the most upload_to_drive uploads.", target, limit/(1<<20))
		}
		return nil, fmt.Sprintf("Failed to read file %s: %v", target, err)
	}
	if len(data) == 0 {
		return nil, fmt.Sprintf("Cannot upload empty (0-byte) file %q to Google Drive.", target)
	}
	return data, ""
}

func driveFileIDArg(args map[string]any) (string, string) {
	id, ok := ArgString(args, "FileId", "file_id")
	id = strings.TrimSpace(id)
	if !ok || id == "" {
		return "", "Missing required parameter: FileId"
	}
	if !driveFileIDRe.MatchString(id) {
		return "", "Invalid FileId: a Google Drive ID is made of letters, digits, '-' and '_'."
	}
	return id, ""
}

func exportMIMEType(raw string) (mimeType, ext string, ok bool) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "application/pdf", "pdf", true
	}
	key := strings.TrimPrefix(trimmed, ".")
	for k, v := range driveExportMIMETypes {
		if strings.EqualFold(key, k) || strings.EqualFold(trimmed, v) {
			return v, k, true
		}
	}
	return "", "", false
}

func unsupportedExportFormat() string {
	keys := make([]string, 0, len(driveExportMIMETypes))
	for k := range driveExportMIMETypes {
		keys = append(keys, k)
	}
	slices.Sort(keys)
	return "Unsupported export format. Supported formats: " + strings.Join(keys, ", ")
}

func fileExt(name string) string {
	for i := len(name) - 1; i >= 0; i-- {
		c := name[i]
		if c == '/' || c == '\\' {
			return ""
		}
		if c == '.' {
			if i == len(name)-1 {
				return ""
			}
			return strings.ToLower(name[i+1:])
		}
	}
	return ""
}

func nameWithoutConvertibleExtension(name string) string {
	ext := fileExt(name)
	if ext == "" {
		return name
	}
	if _, ok := driveConvertibleMIMETypes[ext]; !ok {
		return name
	}
	dotIdx := len(name) - len(ext) - 1
	if dotIdx <= 0 {
		return name
	}
	prev := name[dotIdx-1]
	if prev == '/' || prev == '\\' {
		return name
	}
	return name[:dotIdx]
}

func sharedFolderResult(folderName string) ToolResult {
	return ToolResult{
		Data: map[string]any{
			"error":              "Upload target folder is shared with other users.",
			"shared_folder_name": folderName,
		},
	}
}

func driveErrorText(err error) string {
	var apiErr *driveAPIError
	if errors.As(err, &apiErr) {
		return apiErr.Error()
	}
	return err.Error()
}

func driveLogError(err error) string {
	var apiErr *driveAPIError
	if errors.As(err, &apiErr) {
		return fmt.Sprintf("HTTP %d %q", apiErr.Status, apiErr.Reason)
	}
	var tokErr *driveTokenError
	if errors.As(err, &tokErr) {
		return tokErr.Error()
	}
	var refErr *driveRefusal
	if errors.As(err, &refErr) {
		return refErr.Error()
	}
	if errors.Is(err, errDriveTooLarge) || errors.Is(err, context.DeadlineExceeded) || errors.Is(err, context.Canceled) {
		return err.Error()
	}
	return "error details redacted"
}

func (m *DriveManager) driveFailure(action string, err error) string {
	var refErr *driveRefusal
	if errors.As(err, &refErr) {
		return fmt.Sprintf("Failed to %s: Google Drive is unavailable on this device (%v).", action, refErr)
	}
	if errors.Is(err, ErrAccountSignedOut) {
		return fmt.Sprintf("Failed to %s: the Google account that this chat belongs to is no longer signed in to Gemini on this device.", action)
	}
	var tokErr *driveTokenError
	if errors.As(err, &tokErr) {
		if errors.Is(tokErr, ErrAccountSignedOut) {
			return fmt.Sprintf("Failed to %s: the Google account that this chat belongs to is no longer signed in to Gemini on this device.", action)
		}
		if errors.Is(tokErr, context.DeadlineExceeded) {
			return fmt.Sprintf("Failed to %s: Gemini did not provide a Google sign-in token in time. Try again.", action)
		}
		return fmt.Sprintf("Failed to %s: %s", action, tokErr.Error())
	}
	if errors.Is(err, errDriveTooLarge) {
		return fmt.Sprintf("Failed to %s: the file is larger than %d MB, the most this tool saves.", action, m.maxDownloadBytes()/(1<<20))
	}
	var apiErr *driveAPIError
	if errors.As(err, &apiErr) {
		switch apiErr.Reason {
		case "fileNotDownloadable":
			return fmt.Sprintf("Failed to %s: %v Use export_from_drive for Google Docs, Sheets and Slides files.", action, apiErr)
		case "fileNotExportable":
			return fmt.Sprintf("Failed to %s: %v Use download_from_drive for files that are not Google Docs, Sheets or Slides.", action, apiErr)
		}
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return fmt.Sprintf("Failed to %s: the tool call ran out of time before the transfer finished.", action)
	}
	return fmt.Sprintf("Failed to %s: %s", action, driveErrorText(err))
}

// safeWriteFile writes data to target, rejecting reparse points (symlinks and
// junctions) at target and verifying the resolved path stays within authorized
// roots before truncating.
func safeWriteFile(target string, data []byte, verifyFn func(realPath string) error) error {
	if linfo, err := os.Lstat(target); err == nil {
		if linfo.Mode()&os.ModeSymlink != 0 || linfo.Mode()&os.ModeIrregular != 0 {
			return fmt.Errorf("%w: %s is a reparse point (symlink or junction)", errSymlinkRace, target)
		}
		if !linfo.Mode().IsRegular() {
			return fmt.Errorf("%s is not a regular file", target)
		}
	} else if !os.IsNotExist(err) {
		return err
	}
	if verifyFn != nil {
		realPath := filepath.Clean(target)
		if canon, cerr := ResolveCanonical(target); cerr == nil {
			realPath = canon
		}
		if verr := verifyFn(realPath); verr != nil {
			return fmt.Errorf("%w: %v", errSymlinkRace, verr)
		}
	}
	f, err := os.OpenFile(target, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o644)
	if err != nil {
		return err
	}
	if _, err := f.Write(data); err != nil {
		_ = f.Close()
		return err
	}
	return f.Close()
}
