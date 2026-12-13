package tools

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	defaultSkillUploadURL    = "https://push.clients6.google.com/upload/"
	defaultSkillUploadPushID = "feeds/or3baakvdgsg4i"
	skillUploadTenantID      = "agent_skills"

	maxSkillArchiveBytes  = 50 << 20
	maxSkillExtractBytes  = 100 << 20
	maxSkillExtractFiles  = 2000
	skillHTTPTimeout      = 60 * time.Second
	skillTokenWaitTimeout = 15 * time.Second
	scottyChunkSize       = 8 << 20
	skillRegistryVersion  = 1
)

// SkillTokenProvider supplies OAuth2 bearer tokens and invalidates expired tokens.
type SkillTokenProvider interface {
	AccessToken(ctx context.Context) (string, error)
	MarkInvalid()
}

type skillCacheRegistryFile struct {
	Version int                          `json:"version"`
	Skills  map[string]cachedSkillRecord `json:"skills"`
}

type cachedSkillRecord struct {
	SkillName   string    `json:"skillName"`
	BlobID      string    `json:"blobID,omitempty"`
	InstalledAt time.Time `json:"installedAt"`
}

// DefaultSkillsCacheDir returns $XDG_CACHE_HOME/gemini-desktop/skills or ~/.cache/gemini-desktop/skills.
func DefaultSkillsCacheDir() (string, error) {
	if cacheHome := strings.TrimSpace(os.Getenv("XDG_CACHE_HOME")); cacheHome != "" {
		return filepath.Join(cacheHome, "gemini-desktop", "skills"), nil
	}
	home, err := os.UserHomeDir()
	if err != nil || strings.TrimSpace(home) == "" {
		return "", errors.New("cannot determine user home directory")
	}
	return filepath.Join(home, ".cache", "gemini-desktop", "skills"), nil
}

// SkillManager implements install_cloud_skill and package_and_upload_skill (capability 524).
type SkillManager struct {
	mu                    sync.Mutex
	cacheDir              string
	registryPath          string
	tokens                SkillTokenProvider
	httpClient            *http.Client
	uploadURL             string
	uploadPushID          string
	allowInsecureLoopback bool
	logger                *log.Logger
}

// NewSkillManager constructs a SkillManager with redirect sanitization and persistent JSON registry.
func NewSkillManager(cacheDir string, tokens SkillTokenProvider, logger *log.Logger) *SkillManager {
	if logger == nil {
		logger = log.Default()
	}
	dir := strings.TrimSpace(cacheDir)
	if dir == "" {
		if def, err := DefaultSkillsCacheDir(); err == nil {
			dir = def
		}
	}
	var regPath string
	if dir != "" {
		dir = filepath.Clean(dir)
		regPath = filepath.Join(dir, "registry.json")
	}
	pushID := strings.TrimSpace(os.Getenv("GEMINI_SKILL_UPLOAD_FEED"))
	if pushID == "" {
		pushID = defaultSkillUploadPushID
	}

	m := &SkillManager{
		cacheDir:     dir,
		registryPath: regPath,
		tokens:       tokens,
		uploadURL:    defaultSkillUploadURL,
		uploadPushID: pushID,
		logger:       logger,
	}
	m.httpClient = &http.Client{
		Timeout:       skillHTTPTimeout,
		CheckRedirect: m.checkRedirect,
	}
	return m
}

// CacheDir returns the canonical cache directory if configured, or empty string.
func (m *SkillManager) CacheDir() string {
	if m == nil {
		return ""
	}
	m.mu.Lock()
	dir := m.cacheDir
	m.mu.Unlock()
	if dir == "" {
		return ""
	}
	if canon, err := ResolveCanonical(dir); err == nil {
		return canon
	}
	return filepath.Clean(dir)
}

func (m *SkillManager) checkRedirect(req *http.Request, via []*http.Request) error {
	if len(via) >= 10 {
		return errors.New("stopped after 10 redirects")
	}
	if !m.isAllowedRemoteURL(req.URL) {
		return fmt.Errorf("disallowed redirect URL scheme or host: %s", req.URL.Scheme)
	}
	// Stop on SSO login redirects so caller can detect auth expiry and refresh token once.
	if isSSOHost(req.URL.Host) {
		return http.ErrUseLastResponse
	}
	if !m.isTrustedAuthHost(req.URL.Host) {
		req.Header.Del("Authorization")
	}
	return nil
}

func (m *SkillManager) isAllowedRemoteURL(u *url.URL) bool {
	if u == nil || strings.TrimSpace(u.Host) == "" {
		return false
	}
	scheme := strings.ToLower(strings.TrimSpace(u.Scheme))
	if scheme == "https" {
		return true
	}
	return m.allowInsecureLoopback && scheme == "http" && isLoopbackHost(u.Host)
}

func (m *SkillManager) isTrustedAuthHost(hostPort string) bool {
	if m.allowInsecureLoopback && isLoopbackHost(hostPort) {
		return true
	}
	return isTrustedGoogleHost(hostPort)
}

func hostWithoutPort(hostPort string) string {
	h := strings.TrimSpace(hostPort)
	if h == "" {
		return ""
	}
	if parsedHost, _, err := net.SplitHostPort(h); err == nil {
		h = parsedHost
	}
	h = strings.TrimPrefix(h, "[")
	h = strings.TrimSuffix(h, "]")
	return strings.ToLower(strings.TrimSuffix(h, "."))
}

func isLoopbackHost(hostPort string) bool {
	h := hostWithoutPort(hostPort)
	return h == "127.0.0.1" || h == "localhost" || h == "::1"
}

func isSSOHost(hostPort string) bool {
	h := hostWithoutPort(hostPort)
	return h == "accounts.google.com" || h == "login.corp.google.com"
}

func isTrustedGoogleHost(hostPort string) bool {
	h := hostWithoutPort(hostPort)
	if h == "" {
		return false
	}
	suffixes := []string{
		".google.com",
		".googleplex.com",
		".corp.google.com",
		".usercontent.google.com",
		".googleapis.com",
	}
	for _, sfx := range suffixes {
		if h == strings.TrimPrefix(sfx, ".") || strings.HasSuffix(h, sfx) {
			return true
		}
	}
	return false
}

// validateSkillName rejects empty, traversal, hidden, separator, or non-[A-Za-z0-9._-] names.
func validateSkillName(name string) bool {
	if name == "" || len(name) > 128 {
		return false
	}
	if name == "." || name == ".." || strings.HasPrefix(name, ".") || strings.Contains(name, "..") {
		return false
	}
	for i := 0; i < len(name); i++ {
		c := name[i]
		valid := (c >= 'a' && c <= 'z') ||
			(c >= 'A' && c <= 'Z') ||
			(c >= '0' && c <= '9') ||
			c == '.' || c == '_' || c == '-'
		if !valid {
			return false
		}
	}
	return true
}

func (m *SkillManager) ensureCacheDirLocked() (string, error) {
	if strings.TrimSpace(m.cacheDir) == "" {
		return "", errors.New("skills cache directory is not configured")
	}
	if err := os.MkdirAll(m.cacheDir, 0o700); err != nil {
		return "", err
	}
	canon, err := ResolveCanonical(m.cacheDir)
	if err != nil {
		return "", err
	}
	m.cacheDir = canon
	m.registryPath = filepath.Join(canon, "registry.json")
	return canon, nil
}

func (m *SkillManager) loadRegistryLocked() skillCacheRegistryFile {
	reg := skillCacheRegistryFile{
		Version: skillRegistryVersion,
		Skills:  make(map[string]cachedSkillRecord),
	}
	if m.registryPath == "" {
		return reg
	}
	raw, err := os.ReadFile(m.registryPath)
	if err != nil {
		return reg
	}
	var loaded skillCacheRegistryFile
	if err := json.Unmarshal(raw, &loaded); err != nil || loaded.Skills == nil {
		return reg
	}
	reg.Skills = loaded.Skills
	return reg
}

func (m *SkillManager) saveRegistryLocked(reg skillCacheRegistryFile) error {
	if m.registryPath == "" {
		return errors.New("registry path is not set")
	}
	reg.Version = skillRegistryVersion
	if reg.Skills == nil {
		reg.Skills = make(map[string]cachedSkillRecord)
	}
	data, err := json.MarshalIndent(reg, "", "  ")
	if err != nil {
		return err
	}
	data = append(data, '\n')
	tmpPath := filepath.Join(m.cacheDir, ".registry.json.tmp")
	if err := os.WriteFile(tmpPath, data, 0o600); err != nil {
		return err
	}
	return os.Rename(tmpPath, m.registryPath)
}

func (m *SkillManager) isUpToDateLocked(cacheDir, skillName, blobID string) (string, bool) {
	if blobID == "" || !validateSkillName(skillName) {
		return "", false
	}
	reg := m.loadRegistryLocked()
	rec, ok := reg.Skills[skillName]
	if !ok || rec.BlobID == "" || rec.BlobID != blobID {
		return "", false
	}
	targetDir := filepath.Join(cacheDir, skillName)
	st, err := os.Stat(targetDir)
	if err != nil || !st.IsDir() {
		return "", false
	}
	return targetDir, true
}

func (m *SkillManager) accessToken(ctx context.Context) (string, error) {
	if m.tokens == nil {
		return "", errors.New("no OAuth token provider configured")
	}
	waitCtx, cancel := context.WithTimeout(ctx, skillTokenWaitTimeout)
	defer cancel()
	tok, err := m.tokens.AccessToken(waitCtx)
	if err != nil {
		return "", err
	}
	if strings.TrimSpace(tok) == "" {
		return "", errors.New("empty OAuth access token")
	}
	return tok, nil
}

// InstallCloudSkill downloads, validates, and caches a cloud skill ZIP into the local skills cache.
func (m *SkillManager) InstallCloudSkill(ctx context.Context, _ ExecContext, args map[string]any) ToolResult {
	skillName, ok := ArgString(args, "skill_name", "SkillName")
	if !ok || strings.TrimSpace(skillName) == "" {
		return SoftError("Missing required parameter: skill_name")
	}
	skillName = strings.TrimSpace(skillName)
	if !validateSkillName(skillName) {
		return SoftError("install_cloud_skill failed: invalid skill_name %q.", skillName)
	}

	rawURL, ok := ArgString(args, "file_download_url", "FileDownloadUrl")
	if !ok || strings.TrimSpace(rawURL) == "" {
		return SoftError("install_cloud_skill failed: file_download_url is missing or malformed.")
	}
	parsedURL, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil || !m.isAllowedRemoteURL(parsedURL) {
		return SoftError("install_cloud_skill failed: file_download_url is missing or malformed.")
	}

	blobID, _ := ArgString(args, "blob_id", "BlobId")
	blobID = strings.TrimSpace(blobID)

	m.mu.Lock()
	cacheDir, err := m.ensureCacheDirLocked()
	if err != nil {
		m.mu.Unlock()
		return SoftError("install_cloud_skill failed: could not open the skills cache for %s: %v", skillName, err)
	}
	if targetDir, upToDate := m.isUpToDateLocked(cacheDir, skillName, blobID); upToDate {
		m.mu.Unlock()
		return ToolResult{Data: map[string]any{
			"location": targetDir,
			"status":   "ALREADY_INSTALLED",
		}}
	}
	m.mu.Unlock()

	archiveBytes, err := m.downloadRemoteSkillData(ctx, parsedURL.String())
	if err != nil {
		return SoftError("install_cloud_skill failed: could not install %s: %v", skillName, err)
	}

	m.mu.Lock()
	defer m.mu.Unlock()
	cacheDir, err = m.ensureCacheDirLocked()
	if err != nil {
		return SoftError("install_cloud_skill failed: could not open the skills cache for %s: %v", skillName, err)
	}
	targetDir, err := m.installArchiveAtomicLocked(cacheDir, skillName, blobID, archiveBytes)
	if err != nil {
		return SoftError("install_cloud_skill failed: could not install %s: %v", skillName, err)
	}
	return ToolResult{Data: map[string]any{
		"location": targetDir,
		"status":   "INSTALLED",
	}}
}

func (m *SkillManager) downloadRemoteSkillData(ctx context.Context, rawURL string) ([]byte, error) {
	for attempt := 0; attempt < 2; attempt++ {
		tok, err := m.accessToken(ctx)
		if err != nil {
			return nil, fmt.Errorf("oauth token unavailable: %w", err)
		}
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, rawURL, nil)
		if err != nil {
			return nil, err
		}
		if m.isTrustedAuthHost(req.URL.Host) {
			req.Header.Set("Authorization", "Bearer "+tok)
		}

		resp, err := m.httpClient.Do(req)
		if err != nil {
			return nil, err
		}

		body, readErr := readLimitedBody(resp.Body, maxSkillArchiveBytes+1)
		_ = resp.Body.Close()

		if isAuthOrSSOFailure(resp) {
			if attempt == 0 && m.tokens != nil {
				m.tokens.MarkInvalid()
				continue
			}
			return nil, fmt.Errorf("authentication failed (HTTP %d)", resp.StatusCode)
		}
		if resp.StatusCode < 200 || resp.StatusCode >= 300 {
			return nil, fmt.Errorf("remote download returned HTTP %d", resp.StatusCode)
		}
		if readErr != nil {
			return nil, readErr
		}
		if len(body) == 0 {
			return nil, errors.New("downloaded archive is empty")
		}
		if len(body) > maxSkillArchiveBytes {
			return nil, fmt.Errorf("archive exceeds maximum size of %d bytes", maxSkillArchiveBytes)
		}
		ct := strings.ToLower(strings.TrimSpace(strings.Split(resp.Header.Get("Content-Type"), ";")[0]))
		if !isAllowedArchiveMIME(ct) {
			return nil, fmt.Errorf("invalid archive MIME type: %s", ct)
		}
		if !hasZIPMagicBytes(body) {
			return nil, errors.New("downloaded file is missing ZIP magic bytes")
		}
		return body, nil
	}
	return nil, errors.New("download failed after auth refresh")
}

func isAuthOrSSOFailure(resp *http.Response) bool {
	if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden {
		return true
	}
	if resp.Request != nil && resp.Request.URL != nil && isSSOHost(resp.Request.URL.Host) {
		return true
	}
	if resp.StatusCode >= 300 && resp.StatusCode < 400 {
		if loc := resp.Header.Get("Location"); loc != "" {
			if lu, err := url.Parse(loc); err == nil && isSSOHost(lu.Host) {
				return true
			}
		}
	}
	ct := strings.ToLower(strings.TrimSpace(strings.Split(resp.Header.Get("Content-Type"), ";")[0]))
	if ct == "text/html" && resp.Request != nil && resp.Request.URL != nil && isSSOHost(resp.Request.URL.Host) {
		return true
	}
	return false
}

func isAllowedArchiveMIME(ct string) bool {
	switch ct {
	case "", "application/zip", "application/x-zip-compressed", "application/octet-stream", "binary/octet-stream", "multipart/x-zip":
		return true
	default:
		return false
	}
}

func hasZIPMagicBytes(b []byte) bool {
	if len(b) < 4 {
		return false
	}
	return b[0] == 'P' && b[1] == 'K' &&
		((b[2] == 0x03 && b[3] == 0x04) ||
			(b[2] == 0x05 && b[3] == 0x06) ||
			(b[2] == 0x07 && b[3] == 0x08))
}

func readLimitedBody(r io.Reader, limit int64) ([]byte, error) {
	return io.ReadAll(io.LimitReader(r, limit))
}

type validatedZipEntry struct {
	file    *zip.File
	relPath string
}

func (m *SkillManager) installArchiveAtomicLocked(cacheDir, skillName, blobID string, archiveBytes []byte) (string, error) {
	zr, err := zip.NewReader(bytes.NewReader(archiveBytes), int64(len(archiveBytes)))
	if err != nil {
		return "", fmt.Errorf("invalid zip archive: %w", err)
	}

	entries, err := validateAndUnwrapZipEntries(zr.File)
	if err != nil {
		return "", err
	}

	stagingRoot := filepath.Join(cacheDir, ".staging")
	if err := os.MkdirAll(stagingRoot, 0o700); err != nil {
		return "", err
	}
	suffix := randomHex4()
	stagingDir := filepath.Join(stagingRoot, skillName+"-"+suffix)
	if err := os.MkdirAll(stagingDir, 0o755); err != nil {
		return "", err
	}
	cleanupStaging := true
	defer func() {
		if cleanupStaging {
			_ = os.RemoveAll(stagingDir)
		}
	}()

	var extractedFiles int
	var totalBytes int64
	for _, ent := range entries {
		dest := filepath.Join(stagingDir, filepath.FromSlash(ent.relPath))
		if !IsWithin(stagingDir, dest) {
			return "", fmt.Errorf("path traversal rejected: %s", ent.relPath)
		}
		if ent.file.FileInfo().IsDir() {
			if err := os.MkdirAll(dest, 0o755); err != nil {
				return "", err
			}
			continue
		}
		extractedFiles++
		if extractedFiles > maxSkillExtractFiles {
			return "", fmt.Errorf("archive exceeds max file count (%d)", maxSkillExtractFiles)
		}
		if err := os.MkdirAll(filepath.Dir(dest), 0o755); err != nil {
			return "", err
		}
		mode := fs.FileMode(0o644)
		if ent.file.Mode()&0o111 != 0 {
			mode = 0o755
		}
		rc, err := ent.file.Open()
		if err != nil {
			return "", err
		}
		n, copyErr := writeZipEntryFile(dest, rc, mode, maxSkillExtractBytes-totalBytes)
		_ = rc.Close()
		if copyErr != nil {
			return "", copyErr
		}
		totalBytes += n
	}
	if extractedFiles == 0 {
		return "", errors.New("archive contains no extractable files")
	}

	targetDir := filepath.Join(cacheDir, skillName)
	backupDir := filepath.Join(stagingRoot, skillName+"_backup_"+suffix)
	hasExisting := false
	if _, err := os.Lstat(targetDir); err == nil {
		hasExisting = true
		if err := os.Rename(targetDir, backupDir); err != nil {
			return "", fmt.Errorf("backup existing skill dir: %w", err)
		}
	}

	if err := os.Rename(stagingDir, targetDir); err != nil {
		if hasExisting {
			_ = os.Rename(backupDir, targetDir)
		}
		return "", fmt.Errorf("promote staged skill dir: %w", err)
	}
	cleanupStaging = false
	if hasExisting {
		_ = os.RemoveAll(backupDir)
	}

	reg := m.loadRegistryLocked()
	reg.Skills[skillName] = cachedSkillRecord{
		SkillName:   skillName,
		BlobID:      blobID,
		InstalledAt: time.Now().UTC(),
	}
	if err := m.saveRegistryLocked(reg); err != nil {
		return "", fmt.Errorf("persist skill registry: %w", err)
	}
	return targetDir, nil
}

func writeZipEntryFile(dest string, rc io.Reader, mode fs.FileMode, remainingBudget int64) (int64, error) {
	if remainingBudget < 0 {
		return 0, fmt.Errorf("extracted archive exceeds %d bytes", maxSkillExtractBytes)
	}
	out, err := os.OpenFile(dest, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, mode)
	if err != nil {
		return 0, err
	}
	n, copyErr := io.Copy(out, io.LimitReader(rc, remainingBudget+1))
	closeErr := out.Close()
	if copyErr != nil {
		return n, copyErr
	}
	if closeErr != nil {
		return n, closeErr
	}
	if n > remainingBudget {
		return n, fmt.Errorf("extracted archive exceeds %d bytes", maxSkillExtractBytes)
	}
	return n, nil
}

func validateAndUnwrapZipEntries(files []*zip.File) ([]validatedZipEntry, error) {
	var valid []validatedZipEntry
	hasRootSkillMD := false
	topDirs := make(map[string]bool)
	hasTopSkillMD := false

	for _, f := range files {
		rawName := strings.ReplaceAll(f.Name, "\\", "/")
		if strings.ContainsRune(rawName, 0) {
			return nil, errors.New("zip entry contains NUL byte")
		}
		if strings.HasPrefix(rawName, "/") || (len(rawName) >= 2 && rawName[1] == ':') {
			return nil, fmt.Errorf("zip entry uses absolute path: %s", f.Name)
		}
		cleaned := path.Clean(strings.TrimSuffix(rawName, "/"))
		if cleaned == "." || cleaned == "" {
			continue
		}
		if cleaned == ".." || strings.HasPrefix(cleaned, "../") || strings.Contains(cleaned, "/../") {
			return nil, fmt.Errorf("zip entry contains traversal segment: %s", f.Name)
		}
		if isSkillJunkPath(cleaned) {
			continue
		}
		if f.Mode()&os.ModeSymlink != 0 {
			return nil, fmt.Errorf("zip symlinks are not allowed: %s", f.Name)
		}
		if !f.FileInfo().IsDir() {
			if cleaned == "SKILL.md" {
				hasRootSkillMD = true
			}
			parts := strings.Split(cleaned, "/")
			topDirs[parts[0]] = true
			if len(parts) == 2 && parts[1] == "SKILL.md" {
				hasTopSkillMD = true
			}
		} else {
			parts := strings.Split(cleaned, "/")
			if len(parts) == 1 {
				topDirs[parts[0]] = true
			}
		}
		valid = append(valid, validatedZipEntry{file: f, relPath: cleaned})
	}

	if len(valid) == 0 {
		return nil, errors.New("archive empty after cleaning junk entries")
	}

	// Unwrap single wrapper directory if SKILL.md lives at <top>/SKILL.md rather than root.
	if !hasRootSkillMD && len(topDirs) == 1 && hasTopSkillMD {
		var wrapper string
		for k := range topDirs {
			wrapper = k
		}
		unwrapped := make([]validatedZipEntry, 0, len(valid))
		prefix := wrapper + "/"
		for _, ent := range valid {
			if ent.relPath == wrapper {
				continue
			}
			if strings.HasPrefix(ent.relPath, prefix) {
				ent.relPath = strings.TrimPrefix(ent.relPath, prefix)
				unwrapped = append(unwrapped, ent)
			}
		}
		return unwrapped, nil
	}
	return valid, nil
}

func isSkillJunkPath(slashRel string) bool {
	parts := strings.Split(slashRel, "/")
	for _, p := range parts {
		if p == "__MACOSX" || p == ".DS_Store" || p == ".git" || strings.HasPrefix(p, "._") {
			return true
		}
	}
	return false
}

// PackageAndUploadSkill validates, zips, and uploads a workspace skill directory via Scotty.
func (m *SkillManager) PackageAndUploadSkill(ctx context.Context, execCtx ExecContext, folders *FolderStore, args map[string]any) ToolResult {
	rawDir, ok := ArgString(args, "skill_dir", "SkillDir")
	if !ok || strings.TrimSpace(rawDir) == "" {
		return SoftError("Missing required parameter: skill_dir")
	}
	rawDir = strings.TrimSpace(rawDir)
	if !filepath.IsAbs(rawDir) {
		return SoftError("package_and_upload_skill failed: skill_dir must be an absolute path.")
	}
	if HasTraversal(rawDir) {
		return SoftError("package_and_upload_skill failed: skill_dir must be inside the task workspace ($GEMINI_WORKSPACE_DIR). Write the skill files there and try again.")
	}

	if folders == nil {
		return SoftError("package_and_upload_skill failed: skill_dir must be inside the task workspace ($GEMINI_WORKSPACE_DIR). Write the skill files there and try again.")
	}
	taskDir, err := folders.ChatTaskDir(execCtx.AccountKey, execCtx.ChatID)
	if err != nil || taskDir == "" {
		return SoftError("package_and_upload_skill failed: skill_dir must be inside the task workspace ($GEMINI_WORKSPACE_DIR). Write the skill files there and try again.")
	}

	st, err := os.Stat(rawDir)
	if err != nil || !st.IsDir() {
		return SoftError("package_and_upload_skill failed: skill_dir is not an existing directory.")
	}
	realSkillDir, err := filepath.EvalSymlinks(rawDir)
	if err != nil {
		return SoftError("package_and_upload_skill failed: skill_dir is not an existing directory.")
	}
	realSkillDir = filepath.Clean(realSkillDir)
	if !IsWithin(taskDir, realSkillDir) {
		return SoftError("package_and_upload_skill failed: skill_dir must be inside the task workspace ($GEMINI_WORKSPACE_DIR). Write the skill files there and try again.")
	}

	fileNames, skillContent, localOnly, pkgErrMsg := collectSkillPackageFiles(realSkillDir, taskDir)
	if localOnly {
		return SoftError("package_and_upload_skill failed: this skill is marked local_only and cannot be uploaded to the cloud.")
	}
	if pkgErrMsg != "" {
		return SoftError("%s", pkgErrMsg)
	}

	zipBytes, err := buildSkillZip(realSkillDir, fileNames)
	if err != nil {
		return SoftError("package_and_upload_skill failed: could not package the skill directory.")
	}
	if ctx.Err() != nil {
		return SoftError("package_and_upload_skill failed: cancelled before the upload started.")
	}

	blobID, err := m.uploadSkillZip(ctx, zipBytes, filepath.Base(realSkillDir)+".zip")
	if err != nil {
		if errors.Is(err, context.Canceled) {
			return SoftError("package_and_upload_skill failed: cancelled before the upload started.")
		}
		if m.logger != nil {
			m.logger.Printf("[tools] package_and_upload_skill upload error: %v", err)
		}
		return SoftError("package_and_upload_skill failed: could not upload the skill archive.")
	}

	isSingleFile := "false"
	if len(fileNames) == 1 && fileNames[0] == "SKILL.md" && skillContent != "" {
		isSingleFile = "true"
	}
	return ToolResult{Data: map[string]any{
		"blob_id":        blobID,
		"is_single_file": isSingleFile,
		"skill_content":  skillContent,
		"file_names":     fileNames,
	}}
}

func collectSkillPackageFiles(realSkillDir, taskDir string) (fileNames []string, skillContent string, localOnly bool, errMsg string) {
	var symlinkEscaped bool
	var walkFailed bool
	_ = filepath.WalkDir(realSkillDir, func(p string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			walkFailed = true
			return nil
		}
		if p == realSkillDir {
			return nil
		}
		rel, err := filepath.Rel(realSkillDir, p)
		if err != nil {
			walkFailed = true
			return nil
		}
		slashRel := filepath.ToSlash(rel)
		if isSkillJunkPath(slashRel) {
			if d.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		if d.Type()&fs.ModeSymlink != 0 {
			realTarget, rerr := filepath.EvalSymlinks(p)
			if rerr != nil || !IsWithin(realSkillDir, filepath.Clean(realTarget)) || !IsWithin(taskDir, filepath.Clean(realTarget)) {
				symlinkEscaped = true
				return fs.SkipAll
			}
			info, serr := os.Stat(realTarget)
			if serr != nil {
				symlinkEscaped = true
				return fs.SkipAll
			}
			if info.IsDir() {
				// Collect files within symlinked subdir that stayed inside realSkillDir.
				return nil
			}
			fileNames = append(fileNames, slashRel)
			return nil
		}
		if d.IsDir() {
			return nil
		}
		fileNames = append(fileNames, slashRel)
		return nil
	})
	if symlinkEscaped {
		return nil, "", false, "package_and_upload_skill failed: skill_dir must be inside the task workspace ($GEMINI_WORKSPACE_DIR). Write the skill files there and try again."
	}
	if walkFailed && len(fileNames) == 0 {
		return nil, "", false, "package_and_upload_skill failed: could not package the skill directory."
	}
	sort.Strings(fileNames)
	if len(fileNames) == 0 {
		return nil, "", false, "package_and_upload_skill failed: skill_dir contains no files to package."
	}

	skillMDPath := filepath.Join(realSkillDir, "SKILL.md")
	if raw, err := os.ReadFile(skillMDPath); err == nil {
		skillContent = string(raw)
		if isSkillMarkedLocalOnly(skillContent) {
			return nil, "", true, ""
		}
	}
	return fileNames, skillContent, false, ""
}

func isSkillMarkedLocalOnly(content string) bool {
	normalized := strings.ReplaceAll(strings.TrimPrefix(content, "\xef\xbb\xbf"), "\r\n", "\n")
	lines := strings.Split(normalized, "\n")
	if len(lines) < 3 || strings.TrimSpace(lines[0]) != "---" {
		return false
	}
	for i := 1; i < len(lines); i++ {
		trimmed := strings.TrimSpace(lines[i])
		if trimmed == "---" {
			break
		}
		k, v, ok := strings.Cut(trimmed, ":")
		if !ok {
			continue
		}
		if strings.TrimSpace(k) != "local_only" {
			continue
		}
		val := strings.TrimSpace(v)
		val = strings.Trim(val, `"'`)
		if strings.EqualFold(val, "true") {
			return true
		}
	}
	return false
}

func buildSkillZip(realSkillDir string, fileNames []string) ([]byte, error) {
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	for _, rel := range fileNames {
		abs := filepath.Join(realSkillDir, filepath.FromSlash(rel))
		info, err := os.Stat(abs)
		if err != nil {
			_ = zw.Close()
			return nil, err
		}
		hdr, err := zip.FileInfoHeader(info)
		if err != nil {
			_ = zw.Close()
			return nil, err
		}
		hdr.Name = rel
		hdr.Method = zip.Deflate
		w, err := zw.CreateHeader(hdr)
		if err != nil {
			_ = zw.Close()
			return nil, err
		}
		f, err := os.Open(abs)
		if err != nil {
			_ = zw.Close()
			return nil, err
		}
		_, copyErr := io.Copy(w, io.LimitReader(f, maxSkillArchiveBytes+1))
		_ = f.Close()
		if copyErr != nil {
			_ = zw.Close()
			return nil, copyErr
		}
		if buf.Len() > maxSkillArchiveBytes {
			_ = zw.Close()
			return nil, fmt.Errorf("skill archive exceeds %d bytes", maxSkillArchiveBytes)
		}
	}
	if err := zw.Close(); err != nil {
		return nil, err
	}
	if buf.Len() == 0 {
		return nil, errors.New("empty skill zip")
	}
	if buf.Len() > maxSkillArchiveBytes {
		return nil, fmt.Errorf("skill archive exceeds %d bytes", maxSkillArchiveBytes)
	}
	return buf.Bytes(), nil
}

func (m *SkillManager) uploadSkillZip(ctx context.Context, zipBytes []byte, fileName string) (string, error) {
	if len(zipBytes) == 0 {
		return "", errors.New("cannot upload empty skill zip")
	}
	for attempt := 0; attempt < 2; attempt++ {
		tok, err := m.accessToken(ctx)
		if err != nil {
			return "", err
		}
		blobID, authFailed, err := m.performScottyUpload(ctx, tok, zipBytes, fileName)
		if authFailed {
			if attempt == 0 && m.tokens != nil {
				m.tokens.MarkInvalid()
				continue
			}
			return "", errors.New("upload authentication failed")
		}
		if err != nil {
			return "", err
		}
		return blobID, nil
	}
	return "", errors.New("upload failed after auth refresh")
}

func (m *SkillManager) performScottyUpload(ctx context.Context, tok string, data []byte, fileName string) (blobID string, authFailed bool, err error) {
	startReq, err := http.NewRequestWithContext(ctx, http.MethodPost, m.uploadURL, nil)
	if err != nil {
		return "", false, err
	}
	startReq.Header.Set("Authorization", "Bearer "+tok)
	startReq.Header.Set("Push-ID", m.uploadPushID)
	startReq.Header.Set("X-Tenant-Id", skillUploadTenantID)
	startReq.Header.Set("X-Goog-Upload-Protocol", "resumable")
	startReq.Header.Set("X-Goog-Upload-Command", "start")
	startReq.Header.Set("X-Goog-Upload-Content-Length", strconv.Itoa(len(data)))
	startReq.Header.Set("X-Goog-Upload-Content-Type", "application/zip")
	if fileName != "" {
		startReq.Header.Set("X-Goog-Upload-File-Name", fileName)
	}

	startResp, err := m.httpClient.Do(startReq)
	if err != nil {
		return "", false, err
	}
	startBody, startReadErr := readLimitedBody(startResp.Body, 1<<20)
	_ = startResp.Body.Close()

	if startResp.StatusCode == http.StatusUnauthorized || startResp.StatusCode == http.StatusForbidden {
		return "", true, fmt.Errorf("scotty start HTTP %d", startResp.StatusCode)
	}
	if startResp.StatusCode < 200 || startResp.StatusCode >= 300 {
		return "", false, fmt.Errorf("scotty start HTTP %d", startResp.StatusCode)
	}
	if startReadErr != nil {
		return "", false, startReadErr
	}
	if strings.EqualFold(strings.TrimSpace(startResp.Header.Get("X-Goog-Upload-Status")), "final") {
		id := strings.TrimSpace(string(startBody))
		if id == "" {
			return "", false, errors.New("empty blob id in scotty start response")
		}
		return id, false, nil
	}

	sessionURLStr := strings.TrimSpace(startResp.Header.Get("X-Goog-Upload-URL"))
	if sessionURLStr == "" {
		return "", false, errors.New("missing X-Goog-Upload-URL header")
	}
	sessionURL, err := url.Parse(sessionURLStr)
	if err != nil || !m.isAllowedRemoteURL(sessionURL) {
		return "", false, errors.New("invalid X-Goog-Upload-URL")
	}

	chunkSize := len(data)
	if granStr := strings.TrimSpace(startResp.Header.Get("X-Goog-Upload-Chunk-Granularity")); granStr != "" {
		if gran, gerr := strconv.Atoi(granStr); gerr == nil && gran > 0 && len(data) > scottyChunkSize {
			aligned := (scottyChunkSize / gran) * gran
			if aligned < gran {
				aligned = gran
			}
			chunkSize = aligned
		}
	}

	offset := 0
	for offset < len(data) {
		end := offset + chunkSize
		if end > len(data) {
			end = len(data)
		}
		finalChunk := end == len(data)
		cmd := "upload"
		if finalChunk {
			cmd = "upload, finalize"
		}

		chunkReq, err := http.NewRequestWithContext(ctx, http.MethodPut, sessionURL.String(), bytes.NewReader(data[offset:end]))
		if err != nil {
			return "", false, err
		}
		chunkReq.ContentLength = int64(end - offset)
		chunkReq.Header.Set("Content-Type", "application/zip")
		chunkReq.Header.Set("X-Goog-Upload-Offset", strconv.Itoa(offset))
		chunkReq.Header.Set("X-Goog-Upload-Command", cmd)
		if m.isTrustedAuthHost(sessionURL.Host) {
			chunkReq.Header.Set("Authorization", "Bearer "+tok)
		}

		chunkResp, err := m.httpClient.Do(chunkReq)
		if err != nil {
			return "", false, err
		}
		chunkBody, chunkReadErr := readLimitedBody(chunkResp.Body, 1<<20)
		_ = chunkResp.Body.Close()

		if chunkResp.StatusCode == http.StatusUnauthorized || chunkResp.StatusCode == http.StatusForbidden {
			return "", true, fmt.Errorf("scotty upload HTTP %d", chunkResp.StatusCode)
		}
		if chunkResp.StatusCode < 200 || chunkResp.StatusCode >= 300 {
			return "", false, fmt.Errorf("scotty upload HTTP %d", chunkResp.StatusCode)
		}
		if chunkReadErr != nil {
			return "", false, chunkReadErr
		}
		offset = end
		if finalChunk {
			id := strings.TrimSpace(string(chunkBody))
			if id == "" {
				return "", false, errors.New("empty blob id in scotty upload response")
			}
			return id, false, nil
		}
	}
	return "", false, errors.New("scotty upload finished without final chunk")
}

func randomHex4() string {
	var b [4]byte
	_, _ = rand.Read(b[:])
	return hex.EncodeToString(b[:])
}
