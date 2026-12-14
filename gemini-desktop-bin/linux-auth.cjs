// SPDX-License-Identifier: MIT
'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const OAUTH_AUTH_ENDPOINT = 'https://accounts.google.com/o/oauth2/auth';
const OAUTH_TOKEN_ENDPOINT = 'https://www.googleapis.com/oauth2/v4/token';
const OAUTH_USERINFO_ENDPOINT = 'https://www.googleapis.com/oauth2/v2/userinfo';
const COOKIE_EXCHANGE_ENDPOINT = 'https://accounts.google.com/webcredential/scopedCredentialExchange';

const OAUTH_DEFAULT_CLIENT_ID = '839509190550-l232s7lupkp6f57818eshd7u4sl4920h.apps.googleusercontent.com';
const OAUTH_SECRET_ENC = [
  0x1d, 0x15, 0x19, 0x09, 0x0a, 0x02, 0x77, 0x39, 0x3e, 0x3f, 0x38, 0x6a,
  0x1d, 0x19, 0x31, 0x0e, 0x17, 0x16, 0x03, 0x1c, 0x0e, 0x1f, 0x32, 0x11,
  0x1b, 0x69, 0x6b, 0x2a, 0x32, 0x1c, 0x19, 0x18, 0x08, 0x29, 0x34,
];
const OAUTH_SCOPES_ARRAY = Object.freeze([
  'openid',
  'https://www.googleapis.com/auth/userinfo.email',
  'https://www.googleapis.com/auth/userinfo.profile',
  'https://www.googleapis.com/auth/assistant',
  'https://www.googleapis.com/auth/client_channel',
  'https://www.googleapis.com/auth/gemini',
  'https://www.googleapis.com/auth/experimentsandconfigs',
  'https://www.googleapis.com/auth/cclog',
  'https://www.googleapis.com/auth/supportcontent',
  'https://www.googleapis.com/auth/flexible-api',
  'https://www.googleapis.com/auth/drive',
]);
// flexible-api is an FST authorization meta-scope and is not echoed back in tokenResp.scope.
const REQUIRED_UPSTREAM_SCOPES = Object.freeze([
  'https://www.googleapis.com/auth/userinfo.email',
  'https://www.googleapis.com/auth/userinfo.profile',
  'https://www.googleapis.com/auth/assistant',
  'https://www.googleapis.com/auth/experimentsandconfigs',
  'https://www.googleapis.com/auth/cclog',
  'https://www.googleapis.com/auth/supportcontent',
  'https://www.googleapis.com/auth/drive',
]);
const OAUTH_DEFAULT_SCOPES = OAUTH_SCOPES_ARRAY.join(' ');

const CREDENTIAL_CONTEXT_DEFAULT = 1;
const ACCOUNTS_SCHEMA_VERSION = 1;
const CONNECTOR_ACCOUNT_KEY_PREFIX = 'gemini-win-connector-acct-v1';

const TOKEN_VALID_MARGIN_MS = 60_000;
const TOKEN_PROACTIVE_LEAD_MS = 120_000;
const COOKIE_VALID_INIT_MARGIN_MS = 300_000;
const COOKIE_PROACTIVE_LEAD_MS = 300_000;
const OAUTH_TIMEOUT_MS = 180_000;
const COOKIE_EXCHANGE_TIMEOUT_MS = 12_000;
const TOKEN_FETCH_TIMEOUT_MS = 12_000;
const USERINFO_FETCH_TIMEOUT_MS = 8_000;
const MAX_TIMER_DELAY_MS = 2_147_483_647;
const MIN_TIMER_DELAY_MS = 5_000;

const SigninStatus = Object.freeze({
  SIGNIN_STATUS_UNSPECIFIED: 0,
  SIGNIN_STATUS_WAITING_FOR_KEYCHAIN: 1,
  SIGNIN_STATUS_AUTH_INITIALIZING: 2,
  SIGNIN_STATUS_NO_ACTIVE_ACCOUNT: 3,
  SIGNIN_STATUS_NEEDS_ACCESS_TOKEN_REFRESH: 4,
  SIGNIN_STATUS_REFRESHING_ACCESS_TOKEN: 5,
  SIGNIN_STATUS_NEEDS_BROWSER_OAUTH: 6,
  SIGNIN_STATUS_WAITING_FOR_BROWSER_OAUTH: 7,
  SIGNIN_STATUS_UNRECOVERABLE_ERROR: 8,
  SIGNIN_STATUS_SIGNED_IN: 9,
  SIGNIN_STATUS_NEEDS_COOKIE_EXCHANGE: 10,
});

const OAUTH_HTML_MESSAGES = {
  en: {
    ok_title: 'Signed in to Gemini',
    ok_detail: 'Sign-in succeeded. You can close this browser tab and return to Gemini.',
    fail_title: 'Sign-in Failed',
    fail_detail: 'Unable to complete sign-in. Please return to Gemini and try again.',
  },
  zh_CN: {
    ok_title: '已登录 Gemini',
    ok_detail: '登录成功，你可以关闭此浏览器标签页并返回 Gemini。',
    fail_title: '登录失败',
    fail_detail: '无法完成登录，请返回 Gemini 重试。',
  },
  zh_TW: {
    ok_title: '已登入 Gemini',
    ok_detail: '登入成功，你可以關閉此瀏覽器分頁並返回 Gemini。',
    fail_title: '登入失敗',
    fail_detail: '無法完成登入，請返回 Gemini 重試。',
  },
  ja: {
    ok_title: 'Gemini にログインしました',
    ok_detail: 'ログインが完了しました。このタブを閉じて Gemini に戻ることができます。',
    fail_title: 'ログインに失敗しました',
    fail_detail: 'ログインを完了できませんでした。Gemini からもう一度お試しください。',
  },
  ko: {
    ok_title: 'Gemini에 로그인됨',
    ok_detail: '로그인이 완료되었습니다. 이 브라우저 탭을 닫고 Gemini로 돌아가세요.',
    fail_title: '로그인 실패',
    fail_detail: '로그인을 완료할 수 없습니다. Gemini에서 다시 시도하세요.',
  },
};

// --- Runtime State ---

let initialized = false;
let initAsyncInFlight = false;
let quitHookRegistered = false;
let authUpdateCallback = null;
let authUpdateScheduled = false;
let bridgeHooks = null;

let accounts = [];
let activeUserAlias = '';
let signinStatus = SigninStatus.SIGNIN_STATUS_UNSPECIFIED;
let stateVersion = 0;
let inMemoryCredentialStore = false;

let pendingOAuth = null;
let activeRefreshPromise = null;
let activeRefreshAlias = '';
let accessTokenTimer = null;
let cookieRefreshTimer = null;
let retryRefreshTimer = null;
let retryAttempt = 0;
let cookieRetryTimer = null;
let cookieRetryAttempt = 0;
let powerMonitorHookRegistered = false;
let proactiveCookieRefreshPending = false;
let proactiveCookieRefreshActive = false;

function setProactiveCookieRefresh(active) {
  const val = Boolean(active);
  proactiveCookieRefreshPending = val;
  proactiveCookieRefreshActive = val;
}

function isProactiveCookieRefreshActive() {
  return proactiveCookieRefreshActive;
}

function consumeProactiveCookieRefresh() {
  const pending = proactiveCookieRefreshPending;
  proactiveCookieRefreshPending = false;
  return pending;
}

// --- Lazy Environment Helpers ---

function getElectron() {
  try {
    return require('electron');
  } catch {
    return null;
  }
}

function getLinuxModule() {
  try {
    return require('./linux.cjs');
  } catch {
    return null;
  }
}

function getConfigDir() {
  const linux = getLinuxModule();
  if (linux && typeof linux.configDir === 'function') {
    return linux.configDir();
  }
  return path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'gemini-desktop');
}

function getStateDir() {
  const linux = getLinuxModule();
  if (linux && typeof linux.stateDir === 'function') {
    return linux.stateDir();
  }
  return path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state'), 'gemini-desktop');
}

function accountsFilePath() {
  return path.join(getConfigDir(), 'accounts.json');
}

function legacyConnectorAuthPath() {
  return path.join(getConfigDir(), 'connector-auth.json');
}

function getAppVersion() {
  try {
    const ver = getElectron()?.app?.getVersion?.();
    if (ver && typeof ver === 'string' && ver.trim()) return ver.trim();
  } catch {}
  return '1.25.1';
}

function isTruthyEnv(name) {
  const v = String(process.env[name] || '').trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'yes' || v === 'on';
}

function isNativeSignInEnabled() {
  return !isTruthyEnv('GEMINI_DISABLE_NATIVE_SIGN_IN');
}

function oauthClientId() {
  return process.env.GEMINI_OAUTH_CLIENT_ID || OAUTH_DEFAULT_CLIENT_ID;
}

function oauthClientSecret() {
  return process.env.GEMINI_OAUTH_CLIENT_SECRET || Buffer.from(OAUTH_SECRET_ENC.map(b => b ^ 0x5a)).toString('utf8');
}

function computeConnectorAccountKey(credentialContext, userAlias) {
  const alias = typeof userAlias === 'string' ? userAlias.trim() : '';
  if (!alias) return '';
  const ctx = typeof credentialContext === 'number' && Number.isFinite(credentialContext)
    ? Math.trunc(credentialContext)
    : CREDENTIAL_CONTEXT_DEFAULT;
  return crypto
    .createHash('sha256')
    .update(`${CONNECTOR_ACCOUNT_KEY_PREFIX}:${ctx}:${alias}`, 'utf8')
    .digest('hex');
}

// --- Locale & Completion HTML ---

function resolveLocale() {
  let raw = '';
  try {
    raw = getElectron()?.app?.getLocale?.() || '';
  } catch {}
  if (!raw) raw = process.env.LC_ALL || process.env.LC_MESSAGES || process.env.LANG || '';
  const norm = String(raw).split('.')[0].trim().replace(/-/g, '_').toLowerCase();
  if (!norm) return 'en';
  if (norm === 'zh' || norm === 'zh_cn' || norm === 'zh_sg' || norm.startsWith('zh_hans')) return 'zh_CN';
  if (norm === 'zh_tw' || norm === 'zh_hk' || norm === 'zh_mo' || norm.startsWith('zh_hant')) return 'zh_TW';
  if (norm === 'ja' || norm.startsWith('ja_')) return 'ja';
  if (norm === 'ko' || norm.startsWith('ko_')) return 'ko';
  return 'en';
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, ch => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[ch]));
}

function completionHtml(ok, detailOverride) {
  const dict = OAUTH_HTML_MESSAGES[resolveLocale()] || OAUTH_HTML_MESSAGES.en;
  const title = ok ? dict.ok_title : dict.fail_title;
  const detail = ok ? dict.ok_detail : (detailOverride || dict.fail_detail);
  return `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(title)}</title><style>body{font-family:system-ui,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;background:#131314;color:#e3e3e3}.card{max-width:420px;padding:28px 32px;border-radius:16px;background:#1e1f20;border:1px solid #3c4043;text-align:center}h1{font-size:18px;margin:0 0 10px}p{font-size:14px;color:#c4c7c5;line-height:1.5;margin:0}</style></head><body><div class="card"><h1>${escapeHtml(title)}</h1><p>${escapeHtml(detail)}</p>${ok ? '<script>setTimeout(()=>window.close(),1500)</script>' : ''}</div></body></html>`;
}

// --- Fetch & JWT Utilities ---

function getFetchImpl() {
  try {
    const electron = require('electron');
    if (electron && electron.app && typeof electron.app.isReady === 'function' && electron.app.isReady() &&
        electron.net && typeof electron.net.fetch === 'function') {
      return electron.net.fetch.bind(electron.net);
    }
  } catch {}
  return fetch;
}

async function fetchWithTimeout(url, options, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    return await getFetchImpl()(url, {
      ...options,
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

async function fetchTextWithTimeout(url, options, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const resp = await getFetchImpl()(url, {
      ...options,
      signal: controller.signal,
    });
    const text = await resp.text();
    return {resp, text};
  } finally {
    clearTimeout(timer);
  }
}

function decodeJwtPayload(jwt) {
  if (typeof jwt !== 'string') return null;
  const parts = jwt.split('.');
  if (parts.length < 2) return null;
  try {
    return JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}

async function fetchUserProfile(accessToken, idToken) {
  const claims = decodeJwtPayload(idToken) || {};
  const profile = {
    gaiaId: String(claims.sub || ''),
    email: String(claims.email || ''),
    profileName: String(claims.name || ''),
    profilePhotoUrl: String(claims.picture || ''),
    hostedDomain: String(claims.hd || ''),
  };

  if (accessToken && (!profile.gaiaId || !profile.email || !profile.profileName || !profile.profilePhotoUrl)) {
    try {
      const {resp, text} = await fetchTextWithTimeout(
        OAUTH_USERINFO_ENDPOINT,
        {headers: {Authorization: `Bearer ${accessToken}`}},
        USERINFO_FETCH_TIMEOUT_MS,
      );
      if (resp.ok) {
        const info = JSON.parse(text);
        if (info && typeof info === 'object') {
          if (!profile.gaiaId && (info.id || info.sub)) profile.gaiaId = String(info.id || info.sub);
          if (!profile.email && info.email) profile.email = String(info.email);
          if (!profile.profileName && info.name) profile.profileName = String(info.name);
          if (!profile.profilePhotoUrl && info.picture) profile.profilePhotoUrl = String(info.picture);
          if (!profile.hostedDomain && info.hd) profile.hostedDomain = String(info.hd);
        }
      }
    } catch {}
  }

  return profile;
}

function parseScopes(rawScope) {
  if (typeof rawScope === 'string' && rawScope.trim()) {
    const list = rawScope.trim().split(/\s+/).filter(Boolean);
    if (list.length > 0) return list;
  }
  return [...OAUTH_SCOPES_ARRAY];
}

function isInvalidGrantError(status, rawText) {
  if (status !== 400 && status !== 401) return false;
  let errCode = '';
  try {
    const cleaned = String(rawText || '').replace(/^\)\]\}'\r?\n?/, '').trim();
    const parsed = JSON.parse(cleaned);
    errCode = String(parsed?.error || parsed?.error_description || '').toLowerCase();
  } catch {
    errCode = String(rawText || '').toLowerCase();
  }
  return errCode.includes('invalid_grant') || errCode.includes('unauthorized_client');
}

// --- Account Store & Persistence ---

function hasMissingRequiredScopes(acct) {
  if (!acct) return false;
  if (acct.clientId && acct.clientId !== OAUTH_DEFAULT_CLIENT_ID) return false;
  if (!Array.isArray(acct.scopes) || acct.scopes.length === 0) return true;
  const granted = new Set(acct.scopes);
  return REQUIRED_UPSTREAM_SCOPES.some(scope => !granted.has(scope));
}

function findAccount(userAlias) {
  if (!userAlias) return null;
  return accounts.find(a => a.userAlias === userAlias) || null;
}

function sanitizeStoredAccount(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const alias = typeof raw.userAlias === 'string' ? raw.userAlias.trim() : '';
  if (!alias) return null;
  const accessExp = Number(raw.accessTokenExpirationTimeMs);
  const cookieExp = Number(raw.signinCookiesExpirationTimeMs);
  const acct = {
    userAlias: alias,
    credentialContext: Number.isFinite(Number(raw.credentialContext))
      ? Math.trunc(Number(raw.credentialContext))
      : CREDENTIAL_CONTEXT_DEFAULT,
    gaiaId: String(raw.gaiaId || ''),
    email: String(raw.email || ''),
    refreshToken: String(raw.refreshToken || ''),
    accessToken: String(raw.accessToken || ''),
    accessTokenExpirationTimeMs: Number.isFinite(accessExp) && accessExp > 0 ? accessExp : 0,
    hasSigninCookies: Boolean(raw.hasSigninCookies),
    signinCookiesExpirationTimeMs: Number.isFinite(cookieExp) && cookieExp > 0 ? cookieExp : 0,
    scopes: Array.isArray(raw.scopes) && raw.scopes.length > 0
      ? raw.scopes.map(s => String(s)).filter(Boolean)
      : [],
    profileName: String(raw.profileName || ''),
    profilePhotoUrl: String(raw.profilePhotoUrl || ''),
    hostedDomain: String(raw.hostedDomain || ''),
  };
  if (typeof raw.clientId === 'string' && raw.clientId.trim() && raw.clientId.trim() !== OAUTH_DEFAULT_CLIENT_ID) {
    acct.clientId = raw.clientId.trim();
    if (typeof raw.clientSecret === 'string' && raw.clientSecret) {
      acct.clientSecret = raw.clientSecret;
    }
  }
  return acct;
}

function toPublicAccountInfo(acct) {
  if (!acct) return null;
  const accessExp = Number(acct.accessTokenExpirationTimeMs);
  const hasAccessToken = Boolean(acct.accessToken);
  const cookieExp = Number(acct.signinCookiesExpirationTimeMs);
  const hasSigninCookies = Boolean(acct.hasSigninCookies);
  return {
    userAlias: String(acct.userAlias || ''),
    credentialContext: Number.isFinite(Number(acct.credentialContext))
      ? Math.trunc(Number(acct.credentialContext))
      : CREDENTIAL_CONTEXT_DEFAULT,
    gaiaId: String(acct.gaiaId || ''),
    email: String(acct.email || ''),
    hasRefreshToken: Boolean(acct.refreshToken),
    hasAccessToken,
    accessTokenExpirationTimeMs: hasAccessToken && Number.isFinite(accessExp) && accessExp > 0 ? accessExp : 0,
    hasSigninCookies,
    signinCookiesExpirationTimeMs: hasSigninCookies && Number.isFinite(cookieExp) && cookieExp > 0 ? cookieExp : 0,
    scopes: Array.isArray(acct.scopes) ? [...acct.scopes] : [],
    profileName: String(acct.profileName || ''),
    profilePhotoUrl: String(acct.profilePhotoUrl || ''),
    hostedDomain: String(acct.hostedDomain || ''),
  };
}

function persistAccounts() {
  const filename = accountsFilePath();
  const payload = {
    version: ACCOUNTS_SCHEMA_VERSION,
    activeUserAlias,
    accounts: accounts.map(a => {
      const entry = {
        userAlias: a.userAlias,
        credentialContext: a.credentialContext,
        gaiaId: a.gaiaId,
        email: a.email,
        refreshToken: a.refreshToken,
        accessToken: a.accessToken,
        accessTokenExpirationTimeMs: a.accessTokenExpirationTimeMs,
        hasSigninCookies: a.hasSigninCookies,
        signinCookiesExpirationTimeMs: a.signinCookiesExpirationTimeMs,
        scopes: a.scopes,
        profileName: a.profileName,
        profilePhotoUrl: a.profilePhotoUrl,
        hostedDomain: a.hostedDomain,
      };
      if (a.clientId && a.clientId !== OAUTH_DEFAULT_CLIENT_ID) {
        entry.clientId = a.clientId;
        if (a.clientSecret) entry.clientSecret = a.clientSecret;
      }
      return entry;
    }),
  };

  let tmp = '';
  try {
    fs.mkdirSync(path.dirname(filename), {recursive: true, mode: 0o700});
    tmp = `${filename}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, {mode: 0o600});
    try { fs.chmodSync(tmp, 0o600); } catch {}
    fs.renameSync(tmp, filename);
    inMemoryCredentialStore = false;
    return true;
  } catch (err) {
    inMemoryCredentialStore = true;
    if (tmp) {
      try { fs.rmSync(tmp, {force: true}); } catch {}
    }
    console.error('[linux-auth] Cannot persist accounts store:', err?.code || err?.message || 'write_error');
    return false;
  }
}

function loadAccountsFromDisk() {
  const filename = accountsFilePath();
  try {
    const raw = fs.readFileSync(filename, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && Array.isArray(parsed.accounts)) {
      const seen = new Set();
      const loaded = [];
      for (const item of parsed.accounts) {
        const clean = sanitizeStoredAccount(item);
        if (clean && !seen.has(clean.userAlias)) {
          seen.add(clean.userAlias);
          loaded.push(clean);
        }
      }
      accounts = loaded;
      const savedActive = typeof parsed.activeUserAlias === 'string' ? parsed.activeUserAlias.trim() : '';
      activeUserAlias = savedActive && seen.has(savedActive) ? savedActive : '';
      inMemoryCredentialStore = false;
      return {loaded: true, migrated: false};
    }
  } catch (err) {
    if (err && err.code !== 'ENOENT') {
      console.warn('[linux-auth] Failed to read accounts store:', err.code || err.message);
      accounts = [];
      activeUserAlias = '';
      return {loaded: false, migrated: false};
    }
  }

  // accounts.json does not exist yet: attempt read-only one-time import from legacy connector-auth.json
  try {
    const legacyRaw = fs.readFileSync(legacyConnectorAuthPath(), 'utf8');
    const legacy = JSON.parse(legacyRaw);
    if (legacy && typeof legacy === 'object' && typeof legacy.refreshToken === 'string' && legacy.refreshToken.trim()) {
      const migrated = sanitizeStoredAccount({
        userAlias: 'user1',
        credentialContext: CREDENTIAL_CONTEXT_DEFAULT,
        gaiaId: '',
        email: String(legacy.email || ''),
        refreshToken: legacy.refreshToken.trim(),
        accessToken: typeof legacy.accessToken === 'string' ? legacy.accessToken : '',
        accessTokenExpirationTimeMs: Number(legacy.expiresAtMs) || 0,
        hasSigninCookies: false,
        signinCookiesExpirationTimeMs: 0,
        scopes: Array.isArray(legacy.scopes) ? legacy.scopes : [],
        profileName: '',
        profilePhotoUrl: '',
        hostedDomain: '',
        clientId: legacy.clientId,
        clientSecret: legacy.clientSecret,
      });
      if (migrated) {
        accounts = [migrated];
        activeUserAlias = 'user1';
        persistAccounts();
        return {loaded: true, migrated: true};
      }
    }
  } catch {}

  accounts = [];
  activeUserAlias = '';
  return {loaded: false, migrated: false};
}

// --- Async Notification & Bridge Helpers ---

function notifyBridgeAuthChanged() {
  if (!bridgeHooks || typeof bridgeHooks.onAuthChanged !== 'function') return;
  try {
    const res = bridgeHooks.onAuthChanged();
    if (res && typeof res.catch === 'function') res.catch(() => {});
  } catch {}
}

function scheduleAuthUpdate() {
  if (authUpdateScheduled) return;
  authUpdateScheduled = true;
  queueMicrotask(() => {
    authUpdateScheduled = false;
    const cb = authUpdateCallback;
    if (typeof cb === 'function') {
      try {
        cb();
      } catch (err) {
        console.error('[linux-auth] authUpdateCallback error:', err?.message || err);
      }
    }
    notifyBridgeAuthChanged();
  });
}

function syncActiveTokenToBridge() {
  if (!bridgeHooks || typeof bridgeHooks.setToken !== 'function') return;
  const active = findAccount(activeUserAlias);
  if (active && active.accessToken && Number(active.accessTokenExpirationTimeMs) > Date.now()) {
    const accountKey = computeConnectorAccountKey(active.credentialContext, active.userAlias);
    if (accountKey) {
      try {
        bridgeHooks.setToken(active.accessToken, Number(active.accessTokenExpirationTimeMs) || 0, accountKey);
      } catch {}
    }
  }
}

// --- Proactive Timers & Cleanup ---

function clearCookieRetryTimer() {
  if (cookieRetryTimer !== null) {
    clearTimeout(cookieRetryTimer);
    cookieRetryTimer = null;
  }
}

function clearProactiveTimers() {
  if (accessTokenTimer !== null) {
    clearTimeout(accessTokenTimer);
    accessTokenTimer = null;
  }
  if (cookieRefreshTimer !== null) {
    clearTimeout(cookieRefreshTimer);
    cookieRefreshTimer = null;
  }
  if (retryRefreshTimer !== null) {
    clearTimeout(retryRefreshTimer);
    retryRefreshTimer = null;
  }
  clearCookieRetryTimer();
}

function scheduleProactiveTimers() {
  clearProactiveTimers();
  const active = findAccount(activeUserAlias);
  if (!active || !active.refreshToken) return;

  const now = Date.now();
  const tokenExp = Number(active.accessTokenExpirationTimeMs) || 0;
  if (tokenExp > 0) {
    const delay = Math.min(MAX_TIMER_DELAY_MS, Math.max(MIN_TIMER_DELAY_MS, tokenExp - TOKEN_PROACTIVE_LEAD_MS - now));
    accessTokenTimer = setTimeout(() => {
      accessTokenTimer = null;
      argoLib.forceRefreshAccessToken('proactive_token_refresh');
    }, delay);
    accessTokenTimer.unref?.();
  }

  const cookieExp = Number(active.signinCookiesExpirationTimeMs) || 0;
  if (active.hasSigninCookies && cookieExp > 0 && signinStatus === SigninStatus.SIGNIN_STATUS_SIGNED_IN) {
    const delay = Math.min(MAX_TIMER_DELAY_MS, Math.max(MIN_TIMER_DELAY_MS, cookieExp - COOKIE_PROACTIVE_LEAD_MS - now));
    const scheduledAlias = active.userAlias;
    cookieRefreshTimer = setTimeout(() => {
      cookieRefreshTimer = null;
      const cur = findAccount(activeUserAlias);
      if (!cur || cur.userAlias !== scheduledAlias) return;
      if (signinStatus !== SigninStatus.SIGNIN_STATUS_SIGNED_IN) return;
      cur.hasSigninCookies = false;
      cur.signinCookiesExpirationTimeMs = 0;
      setProactiveCookieRefresh(true);
      signinStatus = SigninStatus.SIGNIN_STATUS_NEEDS_COOKIE_EXCHANGE;
      stateVersion++;
      persistAccounts();
      scheduleAuthUpdate();
    }, delay);
    cookieRefreshTimer.unref?.();
  }
}

function scheduleRetryRefresh() {
  if (retryRefreshTimer !== null) {
    clearTimeout(retryRefreshTimer);
    retryRefreshTimer = null;
  }
  const active = findAccount(activeUserAlias);
  if (!active || !active.refreshToken) return;
  const delay = Math.min(300_000, 3_000 * (2 ** Math.min(retryAttempt, 6)));
  retryAttempt = Math.min(retryAttempt + 1, 7);
  const scheduledAlias = active.userAlias;
  retryRefreshTimer = setTimeout(() => {
    retryRefreshTimer = null;
    if (activeUserAlias !== scheduledAlias) return;
    argoLib.forceRefreshAccessToken('retry_backoff');
  }, delay);
  retryRefreshTimer.unref?.();
}

function notifyCookieExchangeFailed(wasProactive) {
  if (signinStatus !== SigninStatus.SIGNIN_STATUS_NEEDS_COOKIE_EXCHANGE) return;
  const active = findAccount(activeUserAlias);
  if (!active || !active.refreshToken) return;
  clearCookieRetryTimer();
  const delay = Math.min(300_000, 5_000 * (2 ** Math.min(cookieRetryAttempt, 6)));
  cookieRetryAttempt = Math.min(cookieRetryAttempt + 1, 7);
  const scheduledAlias = active.userAlias;
  const keepProactive = Boolean(wasProactive || proactiveCookieRefreshActive);
  cookieRetryTimer = setTimeout(() => {
    cookieRetryTimer = null;
    if (activeUserAlias !== scheduledAlias) return;
    if (signinStatus !== SigninStatus.SIGNIN_STATUS_NEEDS_COOKIE_EXCHANGE) return;
    setProactiveCookieRefresh(keepProactive);
    scheduleAuthUpdate();
  }, delay);
  cookieRetryTimer.unref?.();
}

function handlePowerResume() {
  if (!initialized || initAsyncInFlight || pendingOAuth) return;
  const active = findAccount(activeUserAlias);
  if (!active || !active.refreshToken) return;
  if (
    signinStatus !== SigninStatus.SIGNIN_STATUS_SIGNED_IN &&
    signinStatus !== SigninStatus.SIGNIN_STATUS_NEEDS_COOKIE_EXCHANGE &&
    signinStatus !== SigninStatus.SIGNIN_STATUS_NEEDS_ACCESS_TOKEN_REFRESH
  ) {
    return;
  }
  const now = Date.now();
  const tokenExp = Number(active.accessTokenExpirationTimeMs) || 0;
  if (!active.accessToken || tokenExp <= now + TOKEN_PROACTIVE_LEAD_MS) {
    argoLib.forceRefreshAccessToken('power_resume');
    return;
  }
  if (signinStatus === SigninStatus.SIGNIN_STATUS_NEEDS_COOKIE_EXCHANGE) {
    clearCookieRetryTimer();
    setProactiveCookieRefresh(proactiveCookieRefreshActive || Boolean(active.hasSigninCookies));
    scheduleAuthUpdate();
    return;
  }
  const cookieExp = Number(active.signinCookiesExpirationTimeMs) || 0;
  if (active.hasSigninCookies && cookieExp <= now + COOKIE_PROACTIVE_LEAD_MS) {
    active.hasSigninCookies = false;
    active.signinCookiesExpirationTimeMs = 0;
    setProactiveCookieRefresh(true);
    signinStatus = SigninStatus.SIGNIN_STATUS_NEEDS_COOKIE_EXCHANGE;
    stateVersion++;
    persistAccounts();
    scheduleAuthUpdate();
    return;
  }
  scheduleProactiveTimers();
}

function cleanupOnQuit() {
  cookieRetryAttempt = 0;
  setProactiveCookieRefresh(false);
  clearProactiveTimers();
  if (powerMonitorHookRegistered) {
    powerMonitorHookRegistered = false;
    try {
      getElectron()?.powerMonitor?.removeListener?.('resume', handlePowerResume);
    } catch {}
  }
  cancelPendingOAuthInternal({restoreStatus: false, notify: false});
}

// --- Single-Flight Access Token Refresh ---

function refreshAccessTokenInternal(reason, {silentInit = false} = {}) {
  const targetAlias = activeUserAlias;
  const target = findAccount(targetAlias);
  if (!target) return Promise.resolve(false);

  if (!target.refreshToken) {
    clearProactiveTimers();
    if (signinStatus !== SigninStatus.SIGNIN_STATUS_NEEDS_BROWSER_OAUTH) {
      signinStatus = SigninStatus.SIGNIN_STATUS_NEEDS_BROWSER_OAUTH;
      stateVersion++;
    }
    if (!silentInit) scheduleAuthUpdate();
    return Promise.resolve(false);
  }

  if (activeRefreshPromise && activeRefreshAlias === targetAlias) {
    return activeRefreshPromise;
  }

  if (retryRefreshTimer !== null) {
    clearTimeout(retryRefreshTimer);
    retryRefreshTimer = null;
  }

  if (!silentInit) {
    signinStatus = SigninStatus.SIGNIN_STATUS_REFRESHING_ACCESS_TOKEN;
    stateVersion++;
    scheduleAuthUpdate();
  }

  const clientId = target.clientId || oauthClientId();
  const clientSecret = target.clientSecret || oauthClientSecret();
  const refreshToken = target.refreshToken;

  const promise = (async () => {
    try {
      const body = new URLSearchParams({
        grant_type: 'refresh_token',
        client_id: clientId,
        client_secret: clientSecret,
        refresh_token: refreshToken,
      });
      const {resp, text} = await fetchTextWithTimeout(
        OAUTH_TOKEN_ENDPOINT,
        {
          method: 'POST',
          headers: {'Content-Type': 'application/x-www-form-urlencoded'},
          body: body.toString(),
        },
        TOKEN_FETCH_TIMEOUT_MS,
      );
      const acct = findAccount(targetAlias);
      if (!acct) return false;

      if (!resp.ok) {
        console.warn('[linux-auth] Access token refresh failed:', resp.status, reason || '');
        if (isInvalidGrantError(resp.status, text)) {
          acct.refreshToken = '';
          acct.accessToken = '';
          acct.accessTokenExpirationTimeMs = 0;
          acct.hasSigninCookies = false;
          acct.signinCookiesExpirationTimeMs = 0;
          persistAccounts();
          if (activeUserAlias === targetAlias) {
            cookieRetryAttempt = 0;
            setProactiveCookieRefresh(false);
            clearProactiveTimers();
            signinStatus = SigninStatus.SIGNIN_STATUS_NEEDS_BROWSER_OAUTH;
            stateVersion++;
            if (!silentInit) scheduleAuthUpdate();
          }
          return false;
        }
        if (activeUserAlias === targetAlias) {
          if (silentInit) {
            scheduleRetryRefresh();
            return false;
          }
          if (hasMissingRequiredScopes(acct)) {
            setProactiveCookieRefresh(false);
            clearProactiveTimers();
            signinStatus = SigninStatus.SIGNIN_STATUS_NEEDS_BROWSER_OAUTH;
            stateVersion++;
            scheduleAuthUpdate();
            return false;
          }
          const tokenStillValid = Boolean(acct.accessToken) && Number(acct.accessTokenExpirationTimeMs) > Date.now() + 10_000;
          if (tokenStillValid) {
            const hadSigninCookies = Boolean(acct.hasSigninCookies);
            const cookiesValid = hadSigninCookies && Number(acct.signinCookiesExpirationTimeMs) > Date.now() + TOKEN_VALID_MARGIN_MS;
            setProactiveCookieRefresh((hadSigninCookies || proactiveCookieRefreshActive) && !cookiesValid);
            signinStatus = cookiesValid
              ? SigninStatus.SIGNIN_STATUS_SIGNED_IN
              : SigninStatus.SIGNIN_STATUS_NEEDS_COOKIE_EXCHANGE;
          } else {
            signinStatus = SigninStatus.SIGNIN_STATUS_NEEDS_ACCESS_TOKEN_REFRESH;
          }
          stateVersion++;
          scheduleRetryRefresh();
          scheduleAuthUpdate();
        }
        return false;
      }

      let tokenResp = null;
      try {
        tokenResp = JSON.parse(text);
      } catch {}
      if (!tokenResp || typeof tokenResp.access_token !== 'string' || !tokenResp.access_token) {
        if (activeUserAlias === targetAlias) {
          if (!silentInit) {
            signinStatus = SigninStatus.SIGNIN_STATUS_NEEDS_ACCESS_TOKEN_REFRESH;
            stateVersion++;
            scheduleAuthUpdate();
          }
          scheduleRetryRefresh();
        }
        return false;
      }

      const expiresIn = Number(tokenResp.expires_in);
      const ttlMs = (Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : 3600) * 1000;
      acct.accessToken = tokenResp.access_token;
      acct.accessTokenExpirationTimeMs = Date.now() + ttlMs;
      if (typeof tokenResp.refresh_token === 'string' && tokenResp.refresh_token) {
        acct.refreshToken = tokenResp.refresh_token;
      }
      if (typeof tokenResp.scope === 'string' && tokenResp.scope.trim()) {
        acct.scopes = parseScopes(tokenResp.scope);
      }
      if (typeof tokenResp.id_token === 'string' && tokenResp.id_token) {
        const claims = decodeJwtPayload(tokenResp.id_token);
        if (claims) {
          if (!acct.gaiaId && claims.sub) acct.gaiaId = String(claims.sub);
          if (!acct.email && claims.email) acct.email = String(claims.email);
          if (!acct.profileName && claims.name) acct.profileName = String(claims.name);
          if (!acct.profilePhotoUrl && claims.picture) acct.profilePhotoUrl = String(claims.picture);
          if (!acct.hostedDomain && claims.hd) acct.hostedDomain = String(claims.hd);
        }
      }

      retryAttempt = 0;
      persistAccounts();

      if (activeUserAlias === targetAlias) {
        if (silentInit) {
          return true;
        }
        if (hasMissingRequiredScopes(acct)) {
          console.info('[linux-auth] Detected missing required scopes after refresh; browser OAuth re-consent required');
          setProactiveCookieRefresh(false);
          clearProactiveTimers();
          signinStatus = SigninStatus.SIGNIN_STATUS_NEEDS_BROWSER_OAUTH;
          stateVersion++;
          scheduleAuthUpdate();
          return true;
        }
        const hadSigninCookies = Boolean(acct.hasSigninCookies);
        const cookiesValid = hadSigninCookies && Number(acct.signinCookiesExpirationTimeMs) > Date.now() + TOKEN_VALID_MARGIN_MS;
        if (!cookiesValid) {
          acct.hasSigninCookies = false;
          acct.signinCookiesExpirationTimeMs = 0;
        }
        setProactiveCookieRefresh((hadSigninCookies || proactiveCookieRefreshActive) && !cookiesValid);
        signinStatus = cookiesValid
          ? SigninStatus.SIGNIN_STATUS_SIGNED_IN
          : SigninStatus.SIGNIN_STATUS_NEEDS_COOKIE_EXCHANGE;
        stateVersion++;
        scheduleProactiveTimers();
        scheduleAuthUpdate();
      }
      return true;
    } catch (err) {
      console.warn('[linux-auth] Access token refresh error:', err?.name || err?.code || 'network_error');
      const acct = findAccount(targetAlias);
      if (acct && activeUserAlias === targetAlias) {
        if (silentInit) {
          scheduleRetryRefresh();
          return false;
        }
        if (hasMissingRequiredScopes(acct)) {
          setProactiveCookieRefresh(false);
          clearProactiveTimers();
          signinStatus = SigninStatus.SIGNIN_STATUS_NEEDS_BROWSER_OAUTH;
          stateVersion++;
          scheduleAuthUpdate();
          return false;
        }
        const tokenStillValid = Boolean(acct.accessToken) && Number(acct.accessTokenExpirationTimeMs) > Date.now() + 10_000;
        if (tokenStillValid) {
          const hadSigninCookies = Boolean(acct.hasSigninCookies);
          const cookiesValid = hadSigninCookies && Number(acct.signinCookiesExpirationTimeMs) > Date.now() + TOKEN_VALID_MARGIN_MS;
          setProactiveCookieRefresh((hadSigninCookies || proactiveCookieRefreshActive) && !cookiesValid);
          signinStatus = cookiesValid
            ? SigninStatus.SIGNIN_STATUS_SIGNED_IN
            : SigninStatus.SIGNIN_STATUS_NEEDS_COOKIE_EXCHANGE;
        } else {
          signinStatus = SigninStatus.SIGNIN_STATUS_NEEDS_ACCESS_TOKEN_REFRESH;
        }
        stateVersion++;
        scheduleRetryRefresh();
        scheduleAuthUpdate();
      }
      return false;
    } finally {
      if (activeRefreshPromise === promise) {
        activeRefreshPromise = null;
        activeRefreshAlias = '';
      }
    }
  })();

  activeRefreshPromise = promise;
  activeRefreshAlias = targetAlias;
  return promise;
}

// --- Pending OAuth Flow Management ---

function computeFallbackStatusForActive() {
  const active = findAccount(activeUserAlias);
  if (!active) return SigninStatus.SIGNIN_STATUS_NO_ACTIVE_ACCOUNT;
  if (!active.refreshToken || hasMissingRequiredScopes(active)) return SigninStatus.SIGNIN_STATUS_NEEDS_BROWSER_OAUTH;
  const now = Date.now();
  if (!active.accessToken || Number(active.accessTokenExpirationTimeMs) <= now + TOKEN_VALID_MARGIN_MS) {
    return SigninStatus.SIGNIN_STATUS_NEEDS_ACCESS_TOKEN_REFRESH;
  }
  if (active.hasSigninCookies && Number(active.signinCookiesExpirationTimeMs) > now + TOKEN_VALID_MARGIN_MS) {
    return SigninStatus.SIGNIN_STATUS_SIGNED_IN;
  }
  return SigninStatus.SIGNIN_STATUS_NEEDS_COOKIE_EXCHANGE;
}

function cancelPendingOAuthInternal({result = {code: 1, message: 'Cancelled'}, restoreStatus = true, notify = true} = {}) {
  const current = pendingOAuth;
  if (!current) return null;
  pendingOAuth = null;
  current.abort(result, {restoreStatus, notify});
  return current.priorStatus;
}

function settleWithCallback(callback, result) {
  if (typeof callback === 'function') {
    try {
      callback(result);
    } catch (err) {
      console.error('[linux-auth] OAuth callback error:', err?.message || err);
    }
  }
  return result;
}

function runBrowserOAuthFlow({mode, userAlias, expectedGaiaId, loginHint, callback}) {
  let inheritedPriorStatus = null;
  if (pendingOAuth) {
    inheritedPriorStatus = cancelPendingOAuthInternal({
      result: {code: 1, message: 'Superseded by new OAuth'},
      restoreStatus: false,
      notify: false,
    });
  }

  const priorStatus = inheritedPriorStatus !== null ? inheritedPriorStatus : signinStatus;
  const shouldSetWaitingStatus =
    mode === 'reauth' ||
    activeUserAlias === '' ||
    signinStatus === SigninStatus.SIGNIN_STATUS_NO_ACTIVE_ACCOUNT ||
    signinStatus === SigninStatus.SIGNIN_STATUS_NEEDS_BROWSER_OAUTH ||
    signinStatus === SigninStatus.SIGNIN_STATUS_UNRECOVERABLE_ERROR;

  if (shouldSetWaitingStatus) {
    signinStatus = SigninStatus.SIGNIN_STATUS_WAITING_FOR_BROWSER_OAUTH;
    stateVersion++;
    scheduleAuthUpdate();
  }

  return new Promise(resolve => {
    const verifier = crypto.randomBytes(32).toString('base64url');
    const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
    const state = crypto.randomBytes(16).toString('hex');
    const clientId = oauthClientId();
    const clientSecret = oauthClientSecret();

    let settled = false;
    let timeoutHandle = null;
    let server = null;

    const restoreAfterAbort = () => {
      let nextStatus;
      if (!activeUserAlias || !findAccount(activeUserAlias)) {
        nextStatus = SigninStatus.SIGNIN_STATUS_NO_ACTIVE_ACCOUNT;
      } else if (mode === 'reauth') {
        nextStatus = SigninStatus.SIGNIN_STATUS_NEEDS_BROWSER_OAUTH;
      } else if (priorStatus !== SigninStatus.SIGNIN_STATUS_WAITING_FOR_BROWSER_OAUTH) {
        nextStatus = priorStatus;
      } else {
        nextStatus = computeFallbackStatusForActive();
      }
      if (signinStatus !== nextStatus) {
        signinStatus = nextStatus;
        stateVersion++;
        return true;
      }
      return false;
    };

    const finish = (result, {restoreStatus = false, notify = false, forceClose = false} = {}) => {
      if (settled) return;
      settled = true;
      if (pendingOAuth === flowHandle) pendingOAuth = null;
      if (timeoutHandle !== null) {
        clearTimeout(timeoutHandle);
        timeoutHandle = null;
      }
      if (server) {
        try { server.close(); } catch {}
        try {
          if (forceClose) server.closeAllConnections?.();
          else server.closeIdleConnections?.();
        } catch {}
        server = null;
      }
      const changed = restoreStatus ? restoreAfterAbort() : false;
      if (notify || changed) scheduleAuthUpdate();
      settleWithCallback(callback, result);
      resolve(result);
    };

    const flowHandle = {
      priorStatus,
      abort: (result, opts) => finish(result, {...opts, forceClose: true}),
    };
    pendingOAuth = flowHandle;

    const sendHtml = (res, statusCode, ok, detail) => {
      try {
        res.writeHead(statusCode, {
          'Content-Type': 'text/html; charset=utf-8',
          'Connection': 'close',
          'Cache-Control': 'no-store',
        });
        res.end(completionHtml(ok, detail));
      } catch {}
    };

    server = http.createServer(async (req, res) => {
      try {
        const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
        if (reqUrl.pathname !== '/') {
          res.writeHead(404, {'Connection': 'close'});
          res.end();
          return;
        }
        if (settled) {
          sendHtml(res, 410, false);
          return;
        }

        const errParam = reqUrl.searchParams.get('error');
        if (errParam) {
          sendHtml(res, 200, false, `OAuth error: ${errParam}`);
          const code = errParam === 'access_denied' ? 7 : 16;
          finish(
            {code, message: errParam === 'access_denied' ? 'Access denied' : `OAuth error: ${errParam}`},
            {restoreStatus: true, notify: true},
          );
          return;
        }

        const code = reqUrl.searchParams.get('code');
        const gotState = reqUrl.searchParams.get('state');
        if (!code || gotState !== state) {
          sendHtml(res, 400, false, 'Invalid or mismatched OAuth state.');
          finish({code: 16, message: 'Invalid or mismatched OAuth state'}, {restoreStatus: true, notify: true});
          return;
        }

        const addr = server?.address?.();
        const port = addr && typeof addr === 'object' ? addr.port : 0;
        const redirectUri = `http://127.0.0.1:${port}/`;

        let resp;
        let text;
        try {
          const body = new URLSearchParams({
            grant_type: 'authorization_code',
            client_id: clientId,
            client_secret: clientSecret,
            code,
            code_verifier: verifier,
            redirect_uri: redirectUri,
          });
          ({resp, text} = await fetchTextWithTimeout(
            OAUTH_TOKEN_ENDPOINT,
            {
              method: 'POST',
              headers: {'Content-Type': 'application/x-www-form-urlencoded'},
              body: body.toString(),
            },
            TOKEN_FETCH_TIMEOUT_MS,
          ));
        } catch {
          if (settled) {
            sendHtml(res, 200, false);
            return;
          }
          sendHtml(res, 502, false, 'Network error during token exchange.');
          finish({code: 14, message: 'Network error during token exchange'}, {restoreStatus: true, notify: true});
          return;
        }

        if (settled) {
          sendHtml(res, 200, false);
          return;
        }

        if (!resp.ok) {
          sendHtml(res, 500, false, `Token exchange failed (${resp.status}).`);
          finish({code: 16, message: `Token exchange failed (${resp.status})`}, {restoreStatus: true, notify: true});
          return;
        }

        let tokenResp = null;
        try {
          tokenResp = JSON.parse(text);
        } catch {}

        if (!tokenResp || typeof tokenResp.access_token !== 'string' || !tokenResp.access_token) {
          sendHtml(res, 500, false, 'No access token returned.');
          finish({code: 16, message: 'No access token returned'}, {restoreStatus: true, notify: true});
          return;
        }

        const profile = await fetchUserProfile(tokenResp.access_token, tokenResp.id_token);
        if (settled) {
          sendHtml(res, 200, false);
          return;
        }

        const expiresIn = Number(tokenResp.expires_in);
        const expiresAtMs = Date.now() + (Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : 3600) * 1000;
        const scopes = parseScopes(tokenResp.scope);

        if (mode === 'reauth') {
          const active = findAccount(userAlias);
          if (!active || activeUserAlias !== userAlias) {
            sendHtml(res, 200, false);
            finish({code: 1, message: 'Active account changed during OAuth'}, {restoreStatus: false, notify: false});
            return;
          }
          if (expectedGaiaId && profile.gaiaId && expectedGaiaId !== profile.gaiaId) {
            sendHtml(res, 200, false, 'Signed in with a different Google account.');
            signinStatus = SigninStatus.SIGNIN_STATUS_NEEDS_BROWSER_OAUTH;
            stateVersion++;
            finish(
              {code: 9, legacyCode: 100, message: 'Received unexpected Gaia ID'},
              {restoreStatus: false, notify: true},
            );
            return;
          }

          active.gaiaId = profile.gaiaId || active.gaiaId;
          active.email = profile.email || active.email;
          active.profileName = profile.profileName || active.profileName;
          active.profilePhotoUrl = profile.profilePhotoUrl || active.profilePhotoUrl;
          active.hostedDomain = profile.hostedDomain || active.hostedDomain;
          active.accessToken = tokenResp.access_token;
          active.accessTokenExpirationTimeMs = expiresAtMs;
          if (typeof tokenResp.refresh_token === 'string' && tokenResp.refresh_token) {
            active.refreshToken = tokenResp.refresh_token;
          }
          active.scopes = scopes;
          active.hasSigninCookies = false;
          active.signinCookiesExpirationTimeMs = 0;

          retryAttempt = 0;
          setProactiveCookieRefresh(false);
          signinStatus = SigninStatus.SIGNIN_STATUS_NEEDS_COOKIE_EXCHANGE;
          stateVersion++;
          persistAccounts();
          scheduleProactiveTimers();
          sendHtml(res, 200, true);
          finish({code: 0}, {restoreStatus: false, notify: true});
          return;
        }

        // mode === 'new'
        if (profile.gaiaId) {
          const existing = accounts.find(a => a.gaiaId && a.gaiaId === profile.gaiaId);
          if (existing) {
            existing.email = profile.email || existing.email;
            existing.profileName = profile.profileName || existing.profileName;
            existing.profilePhotoUrl = profile.profilePhotoUrl || existing.profilePhotoUrl;
            existing.hostedDomain = profile.hostedDomain || existing.hostedDomain;
            existing.accessToken = tokenResp.access_token;
            existing.accessTokenExpirationTimeMs = expiresAtMs;
            if (typeof tokenResp.refresh_token === 'string' && tokenResp.refresh_token) {
              existing.refreshToken = tokenResp.refresh_token;
            }
            existing.scopes = scopes;
            stateVersion++;
            persistAccounts();

            let notifyNeeded = false;
            if (existing.userAlias === activeUserAlias) {
              setProactiveCookieRefresh(false);
              const cookiesValid = Boolean(existing.hasSigninCookies) && Number(existing.signinCookiesExpirationTimeMs) > Date.now() + TOKEN_VALID_MARGIN_MS;
              signinStatus = cookiesValid
                ? SigninStatus.SIGNIN_STATUS_SIGNED_IN
                : SigninStatus.SIGNIN_STATUS_NEEDS_COOKIE_EXCHANGE;
              scheduleProactiveTimers();
              notifyNeeded = true;
            } else {
              notifyNeeded = restoreAfterAbort();
            }

            sendHtml(res, 200, true);
            finish(
              {
                code: 6,
                existingUserAlias: existing.userAlias,
                message: 'Account with this gaia ID already exists',
              },
              {restoreStatus: false, notify: notifyNeeded},
            );
            return;
          }
        }

        const newAccount = {
          userAlias,
          credentialContext: CREDENTIAL_CONTEXT_DEFAULT,
          gaiaId: profile.gaiaId,
          email: profile.email,
          refreshToken: typeof tokenResp.refresh_token === 'string' ? tokenResp.refresh_token : '',
          accessToken: tokenResp.access_token,
          accessTokenExpirationTimeMs: expiresAtMs,
          hasSigninCookies: false,
          signinCookiesExpirationTimeMs: 0,
          scopes,
          profileName: profile.profileName,
          profilePhotoUrl: profile.profilePhotoUrl,
          hostedDomain: profile.hostedDomain,
        };
        if (clientId !== OAUTH_DEFAULT_CLIENT_ID) {
          newAccount.clientId = clientId;
          newAccount.clientSecret = clientSecret;
        }
        accounts.push(newAccount);
        stateVersion++;

        let notifyNeeded = false;
        if (activeUserAlias === '') {
          // First account: auto-activate and trigger cookie exchange
          activeUserAlias = userAlias;
          retryAttempt = 0;
          setProactiveCookieRefresh(false);
          signinStatus = SigninStatus.SIGNIN_STATUS_NEEDS_COOKIE_EXCHANGE;
          scheduleProactiveTimers();
          notifyNeeded = true;
        } else {
          // Adding 2nd+ account while another is active: DO NOT switch activeUserAlias here.
          // Upstream bg() -> Lg(n) -> jb(n, true) calls setActiveAccount() + Ri() cookie clear.
          notifyNeeded = restoreAfterAbort();
        }

        persistAccounts();
        sendHtml(res, 200, true);
        finish({code: 0}, {restoreStatus: false, notify: notifyNeeded});
      } catch (err) {
        sendHtml(res, 500, false);
        finish(
          {code: 16, message: err?.message || 'Unexpected OAuth error'},
          {restoreStatus: true, notify: true},
        );
      }
    });

    server.on('error', () => {
      finish(
        {code: 10, legacyCode: 288, message: 'Failed to start local auth callback server'},
        {restoreStatus: true, notify: true},
      );
    });

    server.listen(0, '127.0.0.1', () => {
      if (settled) {
        try { server?.close(); } catch {}
        return;
      }
      const addr = server.address();
      const port = addr && typeof addr === 'object' ? addr.port : 0;
      const redirectUri = `http://127.0.0.1:${port}/`;
      const params = new URLSearchParams({
        client_id: clientId,
        redirect_uri: redirectUri,
        response_type: 'code',
        scope: OAUTH_DEFAULT_SCOPES,
        code_challenge: challenge,
        code_challenge_method: 'S256',
        access_type: 'offline',
        prompt: mode === 'reauth' ? 'consent' : 'select_account consent',
        state,
      });
      if (mode === 'reauth' && loginHint) {
        params.set('login_hint', loginHint);
      }

      const authUrl = `${OAUTH_AUTH_ENDPOINT}?${params.toString()}`;
      const shell = getElectron()?.shell;
      if (!shell || typeof shell.openExternal !== 'function') {
        finish(
          {code: 10, legacyCode: 289, message: 'System browser opener unavailable'},
          {restoreStatus: true, notify: true},
        );
        return;
      }
      Promise.resolve(shell.openExternal(authUrl)).catch(() => {
        finish(
          {code: 10, legacyCode: 289, message: 'Failed to open system browser'},
          {restoreStatus: true, notify: true},
        );
      });
    });

    timeoutHandle = setTimeout(() => {
      finish({code: 4, message: 'OAuth consent timed out'}, {restoreStatus: true, notify: true});
    }, OAUTH_TIMEOUT_MS);
    timeoutHandle.unref?.();
  });
}

// --- argoLib (21 Windows N-API compatible methods) ---

const argoLib = {
  initialize(cb) {
    if (typeof cb === 'function') {
      authUpdateCallback = cb;
    }

    if (!quitHookRegistered) {
      const app = getElectron()?.app;
      if (app && typeof app.on === 'function') {
        quitHookRegistered = true;
        app.on('before-quit', cleanupOnQuit);
      }
    }

    if (!powerMonitorHookRegistered) {
      const electron = getElectron();
      const app = electron?.app;
      const attachPowerMonitor = () => {
        if (powerMonitorHookRegistered) return;
        try {
          const pm = getElectron()?.powerMonitor;
          if (pm && typeof pm.on === 'function') {
            powerMonitorHookRegistered = true;
            pm.on('resume', handlePowerResume);
          }
        } catch {}
      };
      if (app && typeof app.isReady === 'function') {
        if (app.isReady()) {
          attachPowerMonitor();
        } else if (typeof app.once === 'function') {
          app.once('ready', attachPowerMonitor);
        }
      } else {
        attachPowerMonitor();
      }
    }

    if (initialized) {
      if (
        !initAsyncInFlight &&
        signinStatus !== SigninStatus.SIGNIN_STATUS_UNSPECIFIED &&
        signinStatus !== SigninStatus.SIGNIN_STATUS_WAITING_FOR_KEYCHAIN &&
        signinStatus !== SigninStatus.SIGNIN_STATUS_AUTH_INITIALIZING
      ) {
        scheduleAuthUpdate();
      }
      return true;
    }

    initialized = true;
    cookieRetryAttempt = 0;
    setProactiveCookieRefresh(false);
    const {migrated} = loadAccountsFromDisk();
    stateVersion++;

    const active = findAccount(activeUserAlias);
    if (!active) {
      signinStatus = SigninStatus.SIGNIN_STATUS_NO_ACTIVE_ACCOUNT;
      scheduleAuthUpdate();
      return true;
    }

    if (!active.refreshToken || (!migrated && hasMissingRequiredScopes(active))) {
      if (active.refreshToken && hasMissingRequiredScopes(active)) {
        console.info('[linux-auth] Detected missing required scopes for active account; browser OAuth re-consent required');
      }
      signinStatus = SigninStatus.SIGNIN_STATUS_NEEDS_BROWSER_OAUTH;
      scheduleAuthUpdate();
      return true;
    }

    const now = Date.now();
    const hasValidAccessToken = Boolean(active.accessToken) && Number(active.accessTokenExpirationTimeMs) > now + TOKEN_VALID_MARGIN_MS;

    if (hasValidAccessToken && !(migrated && !active.gaiaId)) {
      const cookiesValid = Boolean(active.hasSigninCookies) && Number(active.signinCookiesExpirationTimeMs) > now + COOKIE_VALID_INIT_MARGIN_MS;
      if (!cookiesValid) {
        active.hasSigninCookies = false;
        active.signinCookiesExpirationTimeMs = 0;
      }
      signinStatus = cookiesValid
        ? SigninStatus.SIGNIN_STATUS_SIGNED_IN
        : SigninStatus.SIGNIN_STATUS_NEEDS_COOKIE_EXCHANGE;
      scheduleProactiveTimers();
      scheduleAuthUpdate();
      return true;
    }

    // Need async refresh and/or migration userinfo before notifying initial ready status
    signinStatus = SigninStatus.SIGNIN_STATUS_AUTH_INITIALIZING;
    initAsyncInFlight = true;
    const initAlias = active.userAlias;

    (async () => {
      try {
        let refreshedOk = hasValidAccessToken;
        if (!hasValidAccessToken) {
          refreshedOk = await refreshAccessTokenInternal('initialize', {silentInit: true});
        }
        const cur = findAccount(initAlias);
        if (!cur || activeUserAlias !== initAlias) return;

        if (refreshedOk && cur.accessToken && (!cur.gaiaId || (migrated && !cur.profileName))) {
          const profile = await fetchUserProfile(cur.accessToken, '');
          if (activeUserAlias !== initAlias) return;
          if (profile.gaiaId && !cur.gaiaId) cur.gaiaId = profile.gaiaId;
          if (profile.email && !cur.email) cur.email = profile.email;
          if (profile.profileName && !cur.profileName) cur.profileName = profile.profileName;
          if (profile.profilePhotoUrl && !cur.profilePhotoUrl) cur.profilePhotoUrl = profile.profilePhotoUrl;
          if (profile.hostedDomain && !cur.hostedDomain) cur.hostedDomain = profile.hostedDomain;
          persistAccounts();
        }

        if (signinStatus === SigninStatus.SIGNIN_STATUS_AUTH_INITIALIZING) {
          if (refreshedOk && hasMissingRequiredScopes(cur)) {
            console.info('[linux-auth] Detected missing required scopes after refresh; browser OAuth re-consent required');
            setProactiveCookieRefresh(false);
            clearProactiveTimers();
            signinStatus = SigninStatus.SIGNIN_STATUS_NEEDS_BROWSER_OAUTH;
          } else if (refreshedOk) {
            const cookiesValid = Boolean(cur.hasSigninCookies) && Number(cur.signinCookiesExpirationTimeMs) > Date.now() + COOKIE_VALID_INIT_MARGIN_MS;
            if (!cookiesValid) {
              cur.hasSigninCookies = false;
              cur.signinCookiesExpirationTimeMs = 0;
              persistAccounts();
            }
            signinStatus = cookiesValid
              ? SigninStatus.SIGNIN_STATUS_SIGNED_IN
              : SigninStatus.SIGNIN_STATUS_NEEDS_COOKIE_EXCHANGE;
            scheduleProactiveTimers();
          } else {
            signinStatus = cur.refreshToken
              ? SigninStatus.SIGNIN_STATUS_NEEDS_ACCESS_TOKEN_REFRESH
              : SigninStatus.SIGNIN_STATUS_NEEDS_BROWSER_OAUTH;
          }
          stateVersion++;
        }
      } catch {
        if (activeUserAlias === initAlias && signinStatus === SigninStatus.SIGNIN_STATUS_AUTH_INITIALIZING) {
          const cur = findAccount(initAlias);
          signinStatus = cur?.refreshToken
            ? SigninStatus.SIGNIN_STATUS_NEEDS_ACCESS_TOKEN_REFRESH
            : SigninStatus.SIGNIN_STATUS_NEEDS_BROWSER_OAUTH;
          stateVersion++;
          scheduleRetryRefresh();
        }
      } finally {
        initAsyncInFlight = false;
        scheduleAuthUpdate();
      }
    })();

    return true;
  },

  setAuthUpdateCallback(cb) {
    authUpdateCallback = typeof cb === 'function' ? cb : null;
  },

  getAccountManagementState() {
    return {
      storedAccounts: accounts.map(toPublicAccountInfo),
      defaultCredentialContext: CREDENTIAL_CONTEXT_DEFAULT,
      activeUserAlias,
      signinStatus,
    };
  },

  getActiveAccountInfo() {
    return toPublicAccountInfo(findAccount(activeUserAlias));
  },

  getRuntimeAuthInfo() {
    return {
      signinStatus,
      accountInfo: toPublicAccountInfo(findAccount(activeUserAlias)),
    };
  },

  getAccountManagementStateVersion() {
    return stateVersion;
  },

  getAccountCount() {
    return accounts.length;
  },

  isActiveAccountSignedIn() {
    const active = findAccount(activeUserAlias);
    if (!active) return false;
    if (signinStatus === SigninStatus.SIGNIN_STATUS_SIGNED_IN) return true;
    if (
      signinStatus === SigninStatus.SIGNIN_STATUS_NEEDS_COOKIE_EXCHANGE &&
      Boolean(active.accessToken) &&
      Number(active.accessTokenExpirationTimeMs) > Date.now()
    ) {
      return true;
    }
    return false;
  },

  isUsingInMemoryCredentialStore() {
    return inMemoryCredentialStore;
  },

  getAccessToken() {
    return findAccount(activeUserAlias)?.accessToken || '';
  },

  getActiveAccountGaiaId() {
    return findAccount(activeUserAlias)?.gaiaId || '';
  },

  startNewOAuth(userAlias, callback) {
    if (!initialized) {
      const res = {code: 9, message: 'Auth module not initialized'};
      settleWithCallback(callback, res);
      return Promise.resolve(res);
    }
    const alias = typeof userAlias === 'string' ? userAlias.trim() : '';
    if (!alias) {
      const res = {code: 3, message: 'Invalid user alias'};
      settleWithCallback(callback, res);
      return Promise.resolve(res);
    }
    if (findAccount(alias)) {
      const res = {code: 6, existingUserAlias: alias, message: 'Account already exists'};
      settleWithCallback(callback, res);
      return Promise.resolve(res);
    }
    return runBrowserOAuthFlow({
      mode: 'new',
      userAlias: alias,
      expectedGaiaId: '',
      loginHint: '',
      callback,
    });
  },

  restartOAuthForActiveAccount(callback) {
    if (!initialized) {
      const res = {code: 9, message: 'Auth module not initialized'};
      settleWithCallback(callback, res);
      return Promise.resolve(res);
    }
    const active = findAccount(activeUserAlias);
    if (!active) {
      const res = {code: 9, message: 'No active account'};
      settleWithCallback(callback, res);
      return Promise.resolve(res);
    }
    return runBrowserOAuthFlow({
      mode: 'reauth',
      userAlias: active.userAlias,
      expectedGaiaId: active.gaiaId || '',
      loginHint: active.email || '',
      callback,
    });
  },

  cancelPendingOAuth() {
    cancelPendingOAuthInternal({
      result: {code: 1, message: 'Cancelled'},
      restoreStatus: true,
      notify: true,
    });
  },

  forceRefreshAccessToken(reason) {
    refreshAccessTokenInternal(reason || 'force_refresh').catch(() => {});
  },

  startCookieExchange(callback) {
    const active = findAccount(activeUserAlias);
    if (!active || !active.refreshToken) {
      const res = {status: {ok: false, code: 9, message: 'No refresh token available'}};
      settleWithCallback(callback, res);
      return Promise.resolve(res);
    }

    const targetAlias = active.userAlias;
    const refreshToken = active.refreshToken;

    return (async () => {
      let result;
      try {
        const body = new URLSearchParams({refresh_token: refreshToken});
        const {resp, text: rawText} = await fetchTextWithTimeout(
          COOKIE_EXCHANGE_ENDPOINT,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/x-www-form-urlencoded',
              'User-Agent': `GeminiDesktop/${getAppVersion()}`,
            },
            body: body.toString(),
          },
          COOKIE_EXCHANGE_TIMEOUT_MS,
        );
        if (!resp.ok) {
          console.warn('[linux-auth] Cookie exchange HTTP failure:', resp.status);
          if (isInvalidGrantError(resp.status, rawText)) {
            const acct = findAccount(targetAlias);
            if (acct) {
              acct.refreshToken = '';
              acct.accessToken = '';
              acct.accessTokenExpirationTimeMs = 0;
              acct.hasSigninCookies = false;
              acct.signinCookiesExpirationTimeMs = 0;
              persistAccounts();
            }
            if (activeUserAlias === targetAlias) {
              cookieRetryAttempt = 0;
              setProactiveCookieRefresh(false);
              clearProactiveTimers();
              signinStatus = SigninStatus.SIGNIN_STATUS_NEEDS_BROWSER_OAUTH;
              stateVersion++;
              scheduleAuthUpdate();
            }
            result = {status: {ok: false, code: 9, message: 'Refresh token invalid or revoked'}};
          } else {
            result = {status: {ok: false, code: 13, message: `Cookie exchange HTTP ${resp.status}`}};
          }
        } else {
          const cleaned = rawText.replace(/^\)\]\}'\r?\n?/, '').trim();
          let parsed = null;
          try {
            parsed = JSON.parse(cleaned);
          } catch {}
          if (!parsed || typeof parsed.cookie_url !== 'string' || !parsed.cookie_url) {
            result = {status: {ok: false, code: 13, message: 'Missing cookie_url in response'}};
          } else {
            const expiresIn = Number(parsed.expires_in);
            const ttlMs = (Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : 3599) * 1000;
            result = {
              status: {ok: true, code: 0},
              data: {
                signinUrl: parsed.cookie_url,
                expirationTimeMs: Date.now() + ttlMs,
              },
            };
          }
        }
      } catch (err) {
        console.warn('[linux-auth] Cookie exchange network error:', err?.name || err?.code || 'network_error');
        result = {status: {ok: false, code: 14, message: 'Cookie exchange network or timeout error'}};
      }

      settleWithCallback(callback, result);
      return result;
    })();
  },

  reportCookieExchangeComplete(expirationTimeMs) {
    cookieRetryAttempt = 0;
    clearCookieRetryTimer();
    setProactiveCookieRefresh(false);
    const active = findAccount(activeUserAlias);
    if (!active) return;
    const exp = Number(expirationTimeMs);
    active.hasSigninCookies = true;
    active.signinCookiesExpirationTimeMs = Number.isFinite(exp) && exp > Date.now() ? exp : Date.now() + 3599_000;
    signinStatus = SigninStatus.SIGNIN_STATUS_SIGNED_IN;
    stateVersion++;
    persistAccounts();
    scheduleProactiveTimers();
    scheduleAuthUpdate();
  },

  setActiveAccount(userAlias) {
    if (!initialized || typeof userAlias !== 'string') return false;
    const target = findAccount(userAlias);
    if (!target) return false;

    cancelPendingOAuthInternal({restoreStatus: false, notify: false});
    clearProactiveTimers();
    retryAttempt = 0;
    cookieRetryAttempt = 0;
    setProactiveCookieRefresh(false);

    activeUserAlias = target.userAlias;
    target.hasSigninCookies = false;
    target.signinCookiesExpirationTimeMs = 0;
    stateVersion++;

    const now = Date.now();
    if (!target.refreshToken || hasMissingRequiredScopes(target)) {
      if (target.refreshToken && hasMissingRequiredScopes(target)) {
        console.info('[linux-auth] Detected missing required scopes on account switch; browser OAuth re-consent required');
      }
      signinStatus = SigninStatus.SIGNIN_STATUS_NEEDS_BROWSER_OAUTH;
    } else if (target.accessToken && Number(target.accessTokenExpirationTimeMs) > now + TOKEN_VALID_MARGIN_MS) {
      signinStatus = SigninStatus.SIGNIN_STATUS_SIGNED_IN;
      scheduleProactiveTimers();
    } else if (target.refreshToken) {
      signinStatus = SigninStatus.SIGNIN_STATUS_NEEDS_ACCESS_TOKEN_REFRESH;
      const targetAlias = target.userAlias;
      queueMicrotask(() => {
        if (activeUserAlias === targetAlias) {
          refreshAccessTokenInternal('set_active_account').catch(() => {});
        }
      });
    } else {
      signinStatus = SigninStatus.SIGNIN_STATUS_NEEDS_BROWSER_OAUTH;
    }

    persistAccounts();
    scheduleAuthUpdate();
    return true;
  },

  removeActiveAccount(callback) {
    cancelPendingOAuthInternal({restoreStatus: false, notify: false});
    clearProactiveTimers();
    retryAttempt = 0;
    cookieRetryAttempt = 0;
    setProactiveCookieRefresh(false);

    if (activeUserAlias) {
      accounts = accounts.filter(a => a.userAlias !== activeUserAlias);
    }
    activeUserAlias = '';
    signinStatus = SigninStatus.SIGNIN_STATUS_NO_ACTIVE_ACCOUNT;
    stateVersion++;
    persistAccounts();
    scheduleAuthUpdate();

    if (typeof callback === 'function') {
      try {
        callback();
      } catch (err) {
        console.error('[linux-auth] removeActiveAccount callback error:', err?.message || err);
      }
    }
    return Promise.resolve();
  },

  removeAccount(userAlias, callback) {
    const alias = typeof userAlias === 'string' ? userAlias : '';
    const wasActive = Boolean(alias) && alias === activeUserAlias;
    if (wasActive) {
      cancelPendingOAuthInternal({restoreStatus: false, notify: false});
      clearProactiveTimers();
      retryAttempt = 0;
      cookieRetryAttempt = 0;
      setProactiveCookieRefresh(false);
      activeUserAlias = '';
      signinStatus = SigninStatus.SIGNIN_STATUS_NO_ACTIVE_ACCOUNT;
    }
    const prevLen = accounts.length;
    if (alias) {
      accounts = accounts.filter(a => a.userAlias !== alias);
    }
    if (wasActive || accounts.length !== prevLen) {
      stateVersion++;
      persistAccounts();
      scheduleAuthUpdate();
    }

    if (typeof callback === 'function') {
      try {
        callback();
      } catch (err) {
        console.error('[linux-auth] removeAccount callback error:', err?.message || err);
      }
    }
    return Promise.resolve();
  },

  removeAllAccounts(callback) {
    cancelPendingOAuthInternal({restoreStatus: false, notify: false});
    clearProactiveTimers();
    retryAttempt = 0;
    cookieRetryAttempt = 0;
    setProactiveCookieRefresh(false);

    accounts = [];
    activeUserAlias = '';
    signinStatus = SigninStatus.SIGNIN_STATUS_NO_ACTIVE_ACCOUNT;
    stateVersion++;
    persistAccounts();
    scheduleAuthUpdate();

    if (typeof callback === 'function') {
      try {
        callback();
      } catch (err) {
        console.error('[linux-auth] removeAllAccounts callback error:', err?.message || err);
      }
    }
    return Promise.resolve();
  },
};

// --- Native Addon Attachment & Connector Bridge ---

function attachArgoLib(addon) {
  if (!addon || typeof addon !== 'object') return null;
  const hasLocalDir = typeof addon.getGeminiLocalAppDataDirectory === 'function';
  if (Object.isExtensible(addon)) {
    addon.argoLib = argoLib;
    if (!hasLocalDir) {
      addon.getGeminiLocalAppDataDirectory = () => getStateDir();
    }
    return addon;
  }
  return {
    ...addon,
    argoLib,
    ...(hasLocalDir ? {} : {getGeminiLocalAppDataDirectory: () => getStateDir()}),
  };
}

function initConnectorBridge(hooks) {
  bridgeHooks = hooks || null;
  if (process.env.GEMINI_ACCESS_TOKEN && bridgeHooks && typeof bridgeHooks.setToken === 'function') {
    const accountKey = computeConnectorAccountKey(CREDENTIAL_CONTEXT_DEFAULT, 'env-token');
    try {
      bridgeHooks.setToken(process.env.GEMINI_ACCESS_TOKEN, Date.now() + 3600_000, accountKey);
    } catch {}
    notifyBridgeAuthChanged();
  }
}

function connectorAuthFields() {
  const linux = getLinuxModule();
  const sandbox = linux && typeof linux.getSandboxPolicy === 'function'
    ? linux.getSandboxPolicy()
    : {
        commandSandbox: true,
        restrictFileTools: true,
        browserTools: false,
        browserScriptTools: false,
        useAntigravityMcp: true,
        fileBackups: false,
      };
  const tasksAuthorized = Boolean(
    bridgeHooks?.isAuthenticated?.() ||
    argoLib.isActiveAccountSignedIn() ||
    process.env.GEMINI_ACCESS_TOKEN,
  );
  const tasksAccountEmail = String(argoLib.getActiveAccountInfo()?.email || '').trim();
  return {
    ...sandbox,
    tasksAuthorized,
    tasksAccountEmail,
    tasksNativeSignIn: true,
  };
}

function allocateNextUserAlias() {
  const used = new Set(accounts.map(a => a.userAlias));
  const dataRoot = path.join(getStateDir(), 'Config', 'Data');
  let n = 1;
  for (;;) {
    const candidate = `user${n}`;
    if (!used.has(candidate)) {
      let existsOnDisk = false;
      try {
        existsOnDisk = fs.existsSync(path.join(dataRoot, candidate));
      } catch {}
      if (!existsOnDisk) return candidate;
    }
    n++;
  }
}

async function authorizeTasks() {
  if (process.env.GEMINI_ACCESS_TOKEN) {
    if (bridgeHooks && typeof bridgeHooks.setToken === 'function') {
      const accountKey = computeConnectorAccountKey(CREDENTIAL_CONTEXT_DEFAULT, 'env-token');
      try {
        bridgeHooks.setToken(process.env.GEMINI_ACCESS_TOKEN, Date.now() + 3600_000, accountKey);
      } catch {}
    }
    notifyBridgeAuthChanged();
    return {ok: true};
  }

  if (!initialized) {
    argoLib.initialize(authUpdateCallback);
  }

  const active = findAccount(activeUserAlias);
  const missingScopes = hasMissingRequiredScopes(active);
  if (!missingScopes && active && active.accessToken && Number(active.accessTokenExpirationTimeMs) > Date.now() + TOKEN_VALID_MARGIN_MS) {
    if (bridgeHooks?.isAuthenticated?.()) {
      return {ok: true};
    }
    syncActiveTokenToBridge();
    if (bridgeHooks?.isAuthenticated?.()) {
      notifyBridgeAuthChanged();
      return {ok: true};
    }
  }

  if (!missingScopes && active && active.refreshToken) {
    const refreshed = await refreshAccessTokenInternal('authorize_tasks');
    if (refreshed) {
      syncActiveTokenToBridge();
      notifyBridgeAuthChanged();
      return {ok: true};
    }
  }

  const currentActive = findAccount(activeUserAlias);
  if (currentActive) {
    const res = await argoLib.restartOAuthForActiveAccount();
    if (res && res.code === 0) {
      syncActiveTokenToBridge();
      notifyBridgeAuthChanged();
      return {ok: true};
    }
    return {ok: false, error: res?.message || String(res?.code ?? 'oauth_failed')};
  }

  const alias = allocateNextUserAlias();
  const res = await argoLib.startNewOAuth(alias);
  if (res && res.code === 6 && res.existingUserAlias) {
    argoLib.setActiveAccount(res.existingUserAlias);
  }
  if (res && (res.code === 0 || res.code === 6)) {
    syncActiveTokenToBridge();
    notifyBridgeAuthChanged();
    return {ok: true};
  }
  return {ok: false, error: res?.message || String(res?.code ?? 'oauth_failed')};
}

module.exports = {
  argoLib,
  attachArgoLib,
  isNativeSignInEnabled,
  consumeProactiveCookieRefresh,
  isProactiveCookieRefreshActive,
  notifyCookieExchangeFailed,
  handlePowerResume,
  initConnectorBridge,
  connectorAuthFields,
  authorizeTasks,
  SigninStatus,
};
