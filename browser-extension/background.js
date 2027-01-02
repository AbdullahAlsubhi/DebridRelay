// DebridRelay Browser Integration v2.0.2 — Manifest V3 Background Worker
// Works in Chrome, Edge, Brave, Opera, Vivaldi (Service Worker) & Firefox (MV3 Event Page).
//
// Transport:
//   1. Primary: Zero-click Browser Native Messaging (`com.debridrelay.host`), with optional
//      auto-launch of DebridRelay when closed.
//   2. Fallback: Authenticated Localhost HTTP bridge (`127.0.0.1:<port>`) for portable or
//      unpacked local setups.

const ext = globalThis.browser ?? globalThis.chrome;
const IS_CHROMIUM = Boolean(
  globalThis.chrome &&
    globalThis.chrome.downloads &&
    globalThis.chrome.downloads.onDeterminingFilename
);

const NATIVE_HOST_NAME = "com.debridrelay.host";
const DEFAULT_PORT = 45821;
const DEFAULT_SETTINGS = {
  enabled: true,
  catchMagnets: true, // 1-click magnet:? links -> DebridRelay Cloud
  autoWakeApp: true, // Auto-launch DebridRelay if closed when starting a download
  showVideoPopup: true, // Floating video downloader pill on web pages
  videoPopupMinimized: false, // Remember minimized tiny logo state across pages
  minSizeKb: 0, // 0 = catch ALL files
  excludedDomains: [],
  customPort: 0,
  customToken: "",
};

const handledDownloadIds = new Set();
const tabMediaMap = new Map(); // tabId -> Map<normalizedUrl, MediaEntry>
const tabUrlMap = new Map(); // tabId -> last known top-level URL
const requestHeadersCache = new Map(); // url -> { headers, referrer, at }
const altBypassUrls = new Map(); // url -> expiryMs
const altBypassTabs = new Map(); // tabId -> expiryMs
const pausedHosts = new Set(); // Session-only "Pause on this site" hostnames

let cachedBundledConfig = null;
let lastTransportMode = "unknown"; // "native" | "http" | "unknown"

function withTimeout(promise, ms, label = "Timed out") {
  let timer = null;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(label)), ms);
    }),
  ]).finally(() => {
    if (timer !== null) clearTimeout(timer);
  });
}

async function loadBundledConfig() {
  if (cachedBundledConfig) return cachedBundledConfig;
  try {
    const url = ext.runtime.getURL("bridge-config.json");
    const resp = await fetch(url, { cache: "no-store" });
    if (resp.ok) {
      const data = await resp.json();
      cachedBundledConfig = {
        port: Number(data?.port) >= 1024 ? Number(data.port) : DEFAULT_PORT,
        token: typeof data?.token === "string" ? data.token.trim() : "",
      };
      return cachedBundledConfig;
    }
  } catch {
    // Store zips intentionally omit bridge-config.json
  }
  cachedBundledConfig = { port: DEFAULT_PORT, token: "" };
  return cachedBundledConfig;
}

async function getStoredSettings() {
  const data = await ext.storage.local.get(["settings", "recentCaptures"]);
  const merged = {
    ...DEFAULT_SETTINGS,
    ...(data.settings || {}),
  };
  if (typeof merged.showVideoPopup !== "boolean") merged.showVideoPopup = true;
  if (typeof merged.videoPopupMinimized !== "boolean") merged.videoPopupMinimized = false;
  if (typeof merged.catchMagnets !== "boolean") merged.catchMagnets = true;
  if (typeof merged.autoWakeApp !== "boolean") merged.autoWakeApp = true;
  if (!Array.isArray(merged.excludedDomains)) merged.excludedDomains = [];
  const recentCaptures = Array.isArray(data.recentCaptures) ? data.recentCaptures : [];
  return { settings: merged, recentCaptures };
}

async function broadcastVideoStateToTabs(settings) {
  try {
    const tabs = await ext.tabs.query({});
    for (const tab of tabs) {
      if (typeof tab.id !== "number") continue;
      const tabUrl = (tab.url && isHttpUrl(tab.url) ? tab.url : tabUrlMap.get(tab.id)) || "";
      const siteDisabled = Boolean(tabUrl && isDomainExcluded(tabUrl, settings.excludedDomains));
      const videos = siteDisabled ? [] : getTabVideosList(tab.id);
      ext.tabs
        .sendMessage(tab.id, {
          type: "videosUpdated",
          videos,
          showVideoPopup: settings.showVideoPopup && !siteDisabled,
          videoPopupMinimized: Boolean(settings.videoPopupMinimized),
          siteDisabled,
        })
        .catch(() => {});
    }
  } catch {
    // Ignore broadcast failures
  }
}

async function saveStoredSettings(patch) {
  const { settings } = await getStoredSettings();
  const next = { ...settings, ...patch };
  await ext.storage.local.set({ settings: next });
  await updateBadgeFromStatus(next);

  if (
    Object.prototype.hasOwnProperty.call(patch, "showVideoPopup") ||
    Object.prototype.hasOwnProperty.call(patch, "videoPopupMinimized") ||
    Object.prototype.hasOwnProperty.call(patch, "excludedDomains")
  ) {
    await broadcastVideoStateToTabs(next);
  }
  return next;
}

async function resolveBridgeEndpoint(settings) {
  const bundled = await loadBundledConfig();
  const port =
    Number(settings.customPort) >= 1024 && Number(settings.customPort) <= 65535
      ? Number(settings.customPort)
      : bundled.port || DEFAULT_PORT;
  const token =
    typeof settings.customToken === "string" && settings.customToken.trim().length > 0
      ? settings.customToken.trim()
      : bundled.token || "";
  return { port, token, baseUrl: `http://127.0.0.1:${port}` };
}

// ---- Native Messaging + Localhost HTTP Dual Transport ----

function sendNativeRaw(message, timeoutMs = 4000) {
  if (!ext.runtime || typeof ext.runtime.sendNativeMessage !== "function") {
    return Promise.resolve({ available: false, reason: "unsupported" });
  }
  const p = new Promise((resolve) => {
    try {
      let settled = false;
      const done = (val) => {
        if (!settled) {
          settled = true;
          resolve(val);
        }
      };
      const maybePromise = ext.runtime.sendNativeMessage(NATIVE_HOST_NAME, message, (reply) => {
        const lastErr = globalThis.chrome?.runtime?.lastError;
        if (lastErr) {
          done({ available: false, reason: classifyNativeError(lastErr.message) });
        } else if (reply && typeof reply === "object") {
          done({ available: true, data: reply });
        } else {
          done({ available: false, reason: "empty_reply" });
        }
      });
      if (maybePromise && typeof maybePromise.then === "function") {
        maybePromise
          .then((reply) => {
            if (reply && typeof reply === "object") {
              done({ available: true, data: reply });
            } else {
              done({ available: false, reason: "empty_reply" });
            }
          })
          .catch((err) => {
            done({ available: false, reason: classifyNativeError(err?.message || err) });
          });
      }
    } catch (err) {
      resolve({ available: false, reason: classifyNativeError(err?.message || err) });
    }
  });
  return withTimeout(p, timeoutMs, "native_timeout").catch(() => ({
    available: false,
    reason: "timeout",
  }));
}

function classifyNativeError(raw) {
  const msg = String(raw || "");
  if (/not found|no such native application/i.test(msg)) return "not_installed";
  if (/forbidden|access.*denied/i.test(msg)) return "forbidden";
  return "host_error";
}

async function bridgeFetch(endpoint, path, options = {}, timeoutMs = 2000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const headers = new Headers(options.headers || {});
    if (endpoint.token) {
      headers.set("X-DebridRelay-Token", endpoint.token);
    }
    if (options.body && !headers.has("Content-Type")) {
      headers.set("Content-Type", "application/json");
    }
    const resp = await fetch(`${endpoint.baseUrl}${path}`, {
      ...options,
      headers,
      signal: controller.signal,
    });
    const text = await resp.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return { ok: resp.ok, status: resp.status, data: json, raw: text };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      data: null,
      error: err?.name === "AbortError" ? "Timed out" : String(err?.message || err),
    };
  } finally {
    clearTimeout(timer);
  }
}

const ACTION_HTTP_MAP = {
  ping: { method: "GET", path: "/api/v1/ping", timeout: 1500 },
  downloads: { method: "GET", path: "/api/v1/downloads", timeout: 2500 },
  cloud: { method: "GET", path: "/api/v1/cloud", timeout: 5500 },
  download: { method: "POST", path: "/api/v1/download", timeout: 12000 },
  batch_download: { method: "POST", path: "/api/v1/downloads/batch", timeout: 25000 },
  download_action: { method: "POST", path: "/api/v1/downloads/action", timeout: 3000 },
  magnet: { method: "POST", path: "/api/v1/magnet", timeout: 3000 },
  open_app: { method: "POST", path: "/api/v1/app/open", timeout: 2500 },
};

async function desktopCall(action, payload = null, opts = {}) {
  const settings = opts.settings || (await getStoredSettings()).settings;
  const wake = Boolean(opts.wake);
  const nativeTimeout = wake ? 15000 : opts.timeoutMs || 4500;

  // 1. Primary zero-click Native Messaging transport
  const nativeMsg = { action, wake };
  if (payload !== null && payload !== undefined) {
    nativeMsg.payload = payload;
  }
  const nativeRes = await sendNativeRaw(nativeMsg, nativeTimeout);
  if (nativeRes.available && nativeRes.data) {
    lastTransportMode = "native";
    const d = nativeRes.data;
    return {
      ok: Boolean(d.ok),
      transport: "native",
      nativeHostAvailable: true,
      appRunning: d.app_running !== false,
      status: Number(d.http_status || (d.ok ? 200 : 0)),
      data: d,
      error: d.error || "",
    };
  }

  // 2. Automatic Localhost HTTP fallback (works for portable / unpacked local extensions)
  const spec = ACTION_HTTP_MAP[action];
  if (!spec) {
    return { ok: false, transport: "none", nativeHostAvailable: false, appRunning: false, data: null };
  }
  const endpoint = await resolveBridgeEndpoint(settings);
  const httpRes = await bridgeFetch(
    endpoint,
    spec.path,
    {
      method: spec.method,
      body: spec.method === "POST" ? JSON.stringify(payload || {}) : undefined,
    },
    opts.timeoutMs || spec.timeout
  );

  if (httpRes.ok) {
    lastTransportMode = "http";
  }

  return {
    ok: Boolean(httpRes.ok && httpRes.data?.ok !== false),
    transport: "http",
    nativeHostAvailable: false,
    nativeError: nativeRes.reason || "",
    appRunning: httpRes.status > 0,
    status: httpRes.status,
    data: httpRes.data,
    port: endpoint.port,
    hasToken: Boolean(endpoint.token),
    error: httpRes.data?.error || httpRes.error || "",
  };
}

function detectBrowserName() {
  const ua = String(navigator.userAgent || "");
  if (!IS_CHROMIUM || /Firefox\//i.test(ua)) return "Firefox";
  if (/Edg\//i.test(ua)) return "Microsoft Edge";
  if (/OPR\//i.test(ua)) return "Opera";
  if (/Vivaldi\//i.test(ua)) return "Vivaldi";
  if (globalThis.navigator?.brave) return "Brave";
  return "Chrome";
}

async function pingBridge(settings) {
  const res = await desktopCall("ping", null, { settings, wake: false, timeoutMs: 1800 });
  if (res.ok && res.data?.ok) {
    return {
      connected: true,
      transport: res.transport,
      nativeHostAvailable: res.nativeHostAvailable,
      authError: false,
      needsPair: false,
      appRunning: true,
      enabledInApp: res.data.enabled !== false,
      version: res.data.version || "",
      activeDownloads: Number(res.data.active_downloads || 0),
      totalSpeedBps: Number(res.data.total_speed_bps || 0),
      port: Number(res.data.port || res.port || DEFAULT_PORT),
    };
  }

  if (res.nativeHostAvailable && !res.appRunning) {
    return {
      connected: false,
      transport: "native",
      nativeHostAvailable: true,
      authError: false,
      needsPair: false,
      appRunning: false,
      enabledInApp: true,
      port: Number(res.data?.port || DEFAULT_PORT),
      error: "DebridRelay is closed — click Launch or start a download to wake it automatically.",
    };
  }

  if (res.status === 401 || res.status === 403) {
    return {
      connected: false,
      transport: "http",
      nativeHostAvailable: false,
      authError: true,
      needsPair: true,
      appRunning: true,
      enabledInApp: false,
      port: res.port || DEFAULT_PORT,
      error: "Click Connect to pair with DebridRelay.",
    };
  }

  return {
    connected: false,
    transport: res.transport,
    nativeHostAvailable: Boolean(res.nativeHostAvailable),
    authError: false,
    needsPair: false,
    appRunning: false,
    enabledInApp: false,
    port: res.port || DEFAULT_PORT,
    error: "Open DebridRelay desktop app to connect (browser downloads active).",
  };
}

async function startOneClickPairing(settings) {
  const endpoint = await resolveBridgeEndpoint(settings);
  const req = await bridgeFetch(
    { ...endpoint, token: "" },
    "/api/v1/pair/request",
    {
      method: "POST",
      body: JSON.stringify({ browser: detectBrowserName() }),
    },
    3000
  );
  if (!req.ok || !req.data?.request_id) {
    return {
      ok: false,
      status: "unavailable",
      error:
        req.data?.error ||
        "Open DebridRelay desktop app first, then click Connect.",
    };
  }

  const reqId = req.data.request_id;
  const deadline = Date.now() + 65000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 450));
    const poll = await bridgeFetch(
      { ...endpoint, token: "" },
      `/api/v1/pair/poll?id=${encodeURIComponent(reqId)}`,
      { method: "GET" },
      2500
    );
    if (!poll.ok || !poll.data) continue;
    if (poll.data.status === "approved" && typeof poll.data.token === "string" && poll.data.token) {
      const next = await saveStoredSettings({
        customToken: poll.data.token,
        customPort: Number(poll.data.port) >= 1024 ? Number(poll.data.port) : endpoint.port,
      });
      const status = await pingBridge(next);
      await updateBadgeFromStatus(next, status);
      return { ok: true, status: "approved", settings: next, bridgeStatus: status };
    }
    if (poll.data.status === "denied") {
      return { ok: false, status: "denied", error: "Connection request was denied in DebridRelay." };
    }
  }
  return { ok: false, status: "timeout", error: "Pairing timed out — click Connect to try again." };
}

async function updateTabVideoBadge(_tabId) {
  // Keep toolbar badge clean (active download count is managed by updateBadgeFromStatus).
}

async function updateBadgeFromStatus(settings, precomputedStatus = null) {
  try {
    const actionApi = ext.action || ext.browserAction;
    if (!actionApi) return;
    if (!settings.enabled) {
      await actionApi.setBadgeText({ text: "OFF" });
      await actionApi.setBadgeBackgroundColor({ color: "#52525B" });
      return;
    }
    const status = precomputedStatus || (await pingBridge(settings));
    if (status.connected && status.enabledInApp) {
      if (status.activeDownloads > 0) {
        await actionApi.setBadgeText({ text: String(status.activeDownloads) });
        await actionApi.setBadgeBackgroundColor({ color: "#E78A4E" });
      } else {
        await actionApi.setBadgeText({ text: "" });
      }
    } else if (status.authError) {
      await actionApi.setBadgeText({ text: "!" });
      await actionApi.setBadgeBackgroundColor({ color: "#B45309" });
    } else {
      await actionApi.setBadgeText({ text: "" });
    }
  } catch {
    // Ignore badge errors
  }
}

// ---- URL, Domain & Bypass Helpers ----

function isHttpUrl(raw) {
  if (!raw || typeof raw !== "string") return false;
  const lower = raw.trim().toLowerCase();
  return lower.startsWith("http://") || lower.startsWith("https://");
}

function isNonInterceptableScheme(raw) {
  if (!raw || typeof raw !== "string") return true;
  const lower = raw.trim().toLowerCase();
  return (
    lower.startsWith("blob:") ||
    lower.startsWith("data:") ||
    lower.startsWith("filesystem:") ||
    lower.startsWith("chrome:") ||
    lower.startsWith("chrome-extension:") ||
    lower.startsWith("moz-extension:") ||
    lower.startsWith("about:")
  );
}

function extractHostname(rawUrl) {
  try {
    return new URL(rawUrl).hostname.toLowerCase();
  } catch {
    return "";
  }
}

function isDomainExcluded(url, excludedDomains) {
  const host = extractHostname(url);
  if (!host) return false;
  if (pausedHosts.has(host)) return true;
  if (!Array.isArray(excludedDomains) || excludedDomains.length === 0) return false;
  return excludedDomains.some((raw) => {
    const d = String(raw || "").trim().toLowerCase().replace(/^\*\./, "");
    return d && (host === d || host.endsWith(`.${d}`));
  });
}

function registerAltBypass(url, tabId) {
  const exp = Date.now() + 15000;
  if (isHttpUrl(url)) {
    altBypassUrls.set(url, exp);
  }
  if (typeof tabId === "number" && tabId >= 0) {
    altBypassTabs.set(tabId, exp);
  }
  // Prune expired entries lazily
  const now = Date.now();
  for (const [k, v] of altBypassUrls) {
    if (v <= now) altBypassUrls.delete(k);
  }
  for (const [k, v] of altBypassTabs) {
    if (v <= now) altBypassTabs.delete(k);
  }
}

function isAltBypassed(urls, tabId) {
  const now = Date.now();
  for (const u of urls) {
    if (!u) continue;
    const exp = altBypassUrls.get(u);
    if (exp && exp > now) {
      altBypassUrls.delete(u);
      return true;
    }
  }
  if (typeof tabId === "number" && tabId >= 0) {
    const exp = altBypassTabs.get(tabId);
    if (exp && exp > now) {
      altBypassTabs.delete(tabId);
      return true;
    }
  }
  return false;
}

function cleanSuggestedFilename(raw) {
  if (!raw || typeof raw !== "string") return "";
  const parts = raw.split(/[\\/]/).filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1].trim() : "";
}

function sanitizeVideoFilename(title, fallbackExt = "mp4", quality = "") {
  let clean = String(title || "")
    .replace(/^\(\d+\)\s+/, "")
    .replace(/\s+(?:\/|-|\|)\s+(?:X|Twitter|Instagram|TikTok|Twitch|Vimeo|Reddit)\s*$/i, "")
    .replace(/\.(?:m3u8|m3u|mpd)$/i, "")
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (clean.length > 110) clean = clean.slice(0, 110).trim();
  if (!clean) clean = "Video";
  if (quality && !clean.toLowerCase().includes(quality.toLowerCase())) {
    clean = `${clean} (${quality})`;
  }
  const lower = clean.toLowerCase();
  const extLower = fallbackExt.replace(/^\./, "").toLowerCase() || "mp4";
  if (!lower.endsWith(`.${extLower}`) && !/\.(mp4|mkv|webm|mov|m4v|avi|mp3|m4a|flac|ogg)$/.test(lower)) {
    clean = `${clean}.${extLower}`;
  }
  return clean;
}

function isAudioOnlyStreamUrl(rawUrl) {
  const lower = String(rawUrl || "").toLowerCase();
  const [pathOnly, query = ""] = lower.split("#")[0].split("?");
  if (/(?:^|[\/_\-.])(mp4a|aac|opus|ac-?3|ec-?3|aud|audio|audioonly|audio_only)(?:[\/_\-.0-9]|$)/.test(pathOnly)) {
    return true;
  }
  if (/(?:^|&)(?:type|track|media|stream|kind)=audio(?:&|$)/.test(query)) {
    return true;
  }
  if (/(?:^|&)(?:audio_only|only_audio)=(?:1|true)(?:&|$)/.test(query)) {
    return true;
  }
  return false;
}

function isVariantHlsSubPlaylist(rawUrl) {
  const lower = String(rawUrl || "").toLowerCase();
  const pathOnly = lower.split("?")[0].split("#")[0];
  if (/(?:^|[\/._-])(avc1|avc3|vp9|vp09|hev1|hvc1|av01|h264|h265|hevc)(?:[\/._-]|$)/.test(pathOnly)) {
    return true;
  }
  if (/(?:^|[\/._-])\d{3,4}x\d{3,4}(?:[\/._-]|$)/.test(pathOnly)) {
    return true;
  }
  if (/(?:^|[\/._-])(chunklist|variant|media[-_]?\d+|vid|video[-_]only|prog[-_]?index|subplaylist)(?:[\/._-]|$)/.test(pathOnly)) {
    return true;
  }
  const fileName = pathOnly.split("/").pop() || "";
  if (
    !/(master|manifest|playlist|index)/i.test(fileName) &&
    /(?:^|[\/._-])(2160|1440|1080|720|540|480|360|240|144)p(?:[\/._-]|$)/.test(pathOnly)
  ) {
    return true;
  }
  return false;
}

function extractMediaMeta(rawUrl) {
  try {
    const u = new URL(rawUrl);
    const path = u.pathname;
    // Twitter/X video CDN IDs match <video poster=".../ext_tw_video_thumb/<id>/...">
    const twMatch = path.match(
      /\/(?:amplify_video|ext_tw_video|tweet_video|ext_tw_video_thumb|amplify_video_thumb|tweet_video_thumb)\/(\d{8,24})(?:\/|$)/i
    );
    if (twMatch) {
      return { mediaId: twMatch[1], mediaGroup: `twimg:${twMatch[1]}` };
    }
    // Generic long numeric media ID in path
    const numMatch = path.match(/\/(\d{9,24})(?:\/|\.)/);
    const mediaId = numMatch ? numMatch[1] : "";

    // Build normalized group prefix (stripping filename & codec/resolution subfolders)
    const segs = path.split("/").filter(Boolean);
    if (segs.length > 0) segs.pop(); // drop filename
    while (segs.length > 1) {
      const tail = segs[segs.length - 1].toLowerCase();
      if (
        /^(avc1|avc3|vp9|vp09|hev1|hvc1|av01|mp4a|aac|vid|aud|video|audio|hls|dash|\d{3,4}x\d{3,4}|\d{3,4}p|\d{4,7})$/.test(
          tail
        )
      ) {
        segs.pop();
      } else {
        break;
      }
    }
    const mediaGroup = `${u.origin}/${segs.join("/")}`;
    return { mediaId, mediaGroup };
  } catch {
    return { mediaId: "", mediaGroup: "" };
  }
}

function detectQualityTag(url, width = 0, height = 0) {
  const h = Number(height || 0);
  if (h >= 2100) return "4K";
  if (h >= 1400) return "1440p";
  if (h >= 1000) return "1080p";
  if (h >= 700) return "720p";
  if (h >= 460) return "480p";
  if (h >= 340) return "360p";
  const match = String(url || "").match(/(?:^|[^0-9])(2160|1440|1080|720|480|360)p?(?:[^0-9]|$)/i);
  if (match) {
    return match[1] === "2160" ? "4K" : `${match[1]}p`;
  }
  return "";
}

function getHeader(headers, name) {
  if (!Array.isArray(headers)) return "";
  const lower = name.toLowerCase();
  const found = headers.find((h) => h && h.name && h.name.toLowerCase() === lower);
  return found?.value ? String(found.value).trim() : "";
}

function parseContentRangeTotal(val) {
  if (!val) return 0;
  const m = String(val).match(/\/(\d+)\s*$/);
  return m ? Number(m[1]) || 0 : 0;
}

function parseFilenameFromUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    return decodeURIComponent(u.pathname.split("/").filter(Boolean).pop() || "");
  } catch {
    return "";
  }
}

// ---- Request Header Cache (captures Auth, Referer, Origin, Cookie for exact handoff) ----

const CAPTURED_HEADER_NAMES = new Set([
  "authorization",
  "referer",
  "origin",
  "cookie",
  "user-agent",
  "accept-language",
]);

function cacheOutgoingHeaders(url, requestHeaders) {
  if (!isHttpUrl(url) || !Array.isArray(requestHeaders)) return;
  const host = extractHostname(url);
  if (host === "127.0.0.1" || host === "localhost") return;

  const picked = {};
  for (const h of requestHeaders) {
    if (!h?.name || !h?.value) continue;
    const lower = h.name.toLowerCase();
    if (CAPTURED_HEADER_NAMES.has(lower)) {
      picked[lower] = String(h.value);
    }
  }
  if (Object.keys(picked).length === 0) return;

  requestHeadersCache.set(url, { headers: picked, at: Date.now() });
  if (requestHeadersCache.size > 220) {
    const now = Date.now();
    for (const [k, v] of requestHeadersCache) {
      if (now - v.at > 60000 || requestHeadersCache.size > 180) {
        requestHeadersCache.delete(k);
      }
    }
  }
}

function lookupCachedHeaders(urls) {
  const now = Date.now();
  for (const u of urls) {
    if (!u) continue;
    const entry = requestHeadersCache.get(u);
    if (entry && now - entry.at < 90000) {
      return entry.headers;
    }
  }
  return null;
}

// ---- Video, HLS (.m3u8) & DASH (.mpd) Sniffer ----

function isNoisySegmentUrl(rawUrl) {
  const lower = String(rawUrl || "").toLowerCase();
  if (lower.includes("googlevideo.com/videoplayback")) return true;
  const pathOnly = lower.split("?")[0].split("#")[0];
  if (/\.(ts|m4s|cmfv|cmfa|vtt|srt|jpg|jpeg|png|webp|gif|svg|css|js)$/.test(pathOnly)) return true;
  // Reject X/Twitter CMAF/fMP4 init (/0/0/) and timed chunk (/0/3000/) segments ending in .mp4
  if (/\/vid\/(?:avc1|av01|vp9|hevc|hvc1|mp4a)\/\d+\/\d+\//i.test(pathOnly)) return true;
  if (/(?:^|[\/_\-.])(init|initseg|seg|segment|chunk|frag|fragment)[-_]?\d*\.(mp4|m4v|m4a|webm)$/i.test(pathOnly)) {
    return true;
  }
  if (/\/(seg|segment|chunk|frag|fragment)[-_]?\d+/i.test(pathOnly)) return true;
  if (/[?&](bytestart|byteend|range)=/i.test(lower)) return true;
  return false;
}

function isRestrictedVideoHost(rawUrl) {
  if (!IS_CHROMIUM) return false;
  const host = extractHostname(rawUrl);
  if (!host) return false;
  return (
    host === "youtube.com" ||
    host.endsWith(".youtube.com") ||
    host === "youtu.be" ||
    host === "googlevideo.com" ||
    host.endsWith(".googlevideo.com")
  );
}

function classifyMediaResponse(details) {
  if (!details || typeof details.tabId !== "number" || details.tabId < 0) return null;
  const url = details.url || "";
  if (!isHttpUrl(url)) return null;
  const host = extractHostname(url);
  if (host === "127.0.0.1" || host === "localhost") return null;
  if (isRestrictedVideoHost(url) || isRestrictedVideoHost(tabUrlMap.get(details.tabId) || "")) {
    return null;
  }
  if (isNoisySegmentUrl(url)) return null;

  const status = Number(details.statusCode || 0);
  if (status < 200 || status >= 300) return null;

  const contentType = getHeader(details.responseHeaders, "content-type")
    .split(";")[0]
    .trim()
    .toLowerCase();
  const contentLength = Number(getHeader(details.responseHeaders, "content-length") || 0);
  const rangeTotal = parseContentRangeTotal(getHeader(details.responseHeaders, "content-range"));
  const size = rangeTotal > 0 ? rangeTotal : contentLength;

  const pathOnly = url.split("?")[0].split("#")[0].toLowerCase();
  const isHls =
    contentType.includes("mpegurl") ||
    pathOnly.endsWith(".m3u8") ||
    pathOnly.endsWith(".m3u");
  if (isHls) {
    // Never expose audio-only HLS sub-playlists (e.g. X/Twitter /mp4a/128000/*.m3u8) as videos
    if (isAudioOnlyStreamUrl(url)) return null;
    const isVariant = isVariantHlsSubPlaylist(url);
    const { mediaId, mediaGroup } = extractMediaMeta(url);
    return {
      url,
      format: "HLS",
      ext: "mp4",
      mime: contentType || "application/vnd.apple.mpegurl",
      size: 0,
      quality: isVariant ? detectQualityTag(url) : "",
      isStream: true,
      hlsRole: isVariant ? "variant" : "master",
      mediaId,
      mediaGroup,
      priority: isVariant ? 2 : 5,
    };
  }

  const isDash =
    contentType.includes("dash+xml") ||
    pathOnly.endsWith(".mpd");
  if (isDash) {
    if (isAudioOnlyStreamUrl(url)) return null;
    const { mediaId, mediaGroup } = extractMediaMeta(url);
    return {
      url,
      format: "DASH",
      ext: "mp4",
      mime: contentType || "application/dash+xml",
      size: 0,
      quality: detectQualityTag(url),
      isStream: true,
      hlsRole: "master",
      mediaId,
      mediaGroup,
      priority: 4,
    };
  }

  const extMatch = pathOnly.match(/\.(mp4|mkv|webm|mov|m4v|avi|mp3|m4a|flac|ogg)$/);
  const isVideoMime = contentType.startsWith("video/") && contentType !== "video/mp2t";
  const isAudioMime = contentType.startsWith("audio/");

  if (isVideoMime || isAudioMime || extMatch) {
    if (size > 0 && size < 150 * 1024) return null;
    // Skip split DASH/HLS audio-only chunks served over mp4/m4a
    if (isAudioOnlyStreamUrl(url)) return null;
    const ext = extMatch
      ? extMatch[1]
      : contentType.includes("webm")
      ? "webm"
      : contentType.includes("matroska")
      ? "mkv"
      : contentType.includes("quicktime")
      ? "mov"
      : contentType.includes("mpeg") && isAudioMime
      ? "mp3"
      : contentType.includes("flac")
      ? "flac"
      : isAudioMime
      ? "m4a"
      : "mp4";
    const isAudioExt = /^(mp3|m4a|flac|ogg)$/.test(ext) || isAudioMime;
    const { mediaId, mediaGroup } = extractMediaMeta(url);
    return {
      url,
      format: ext.toUpperCase(),
      ext,
      mime: contentType || (isAudioExt ? "audio/mpeg" : "video/mp4"),
      size,
      quality: detectQualityTag(url),
      isStream: false,
      hlsRole: "",
      mediaId,
      mediaGroup,
      priority: isAudioExt ? 1 : 6,
    };
  }

  return null;
}

function getTabVideosList(tabId) {
  const bucket = tabMediaMap.get(tabId);
  if (!bucket || bucket.size === 0) return [];
  const all = Array.from(bucket.values());

  // If a master HLS/DASH playlist (or full muxed MP4) exists for a media group,
  // suppress video-only variant sub-playlists belonging to that same video.
  const groupsWithMaster = new Set();
  for (const item of all) {
    if (item.mediaGroup && (item.hlsRole === "master" || (!item.isStream && (item.priority || 0) >= 6))) {
      groupsWithMaster.add(item.mediaGroup);
    }
  }

  const filtered = all.filter((item) => {
    if (item.hlsRole === "variant" && item.mediaGroup && groupsWithMaster.has(item.mediaGroup)) {
      return false;
    }
    return true;
  });

  // Sort first, then collapse duplicate master playlists for the exact same video (mediaGroup)
  filtered.sort((a, b) => {
    if ((b.priority || 0) !== (a.priority || 0)) return (b.priority || 0) - (a.priority || 0);
    if ((b.size || 0) !== (a.size || 0)) return (b.size || 0) - (a.size || 0);
    return (a.firstSeenAt || a.seenAt || 0) - (b.firstSeenAt || b.seenAt || 0);
  });

  const deduped = [];
  const seenMasterGroups = new Set();
  for (const item of filtered) {
    if (item.mediaGroup && item.hlsRole === "master") {
      if (seenMasterGroups.has(item.mediaGroup)) continue;
      seenMasterGroups.add(item.mediaGroup);
    }
    deduped.push(item);
  }
  return deduped.slice(0, 12);
}

async function addDetectedMedia(tabId, entry) {
  if (typeof tabId !== "number" || tabId < 0 || !isHttpUrl(entry.url)) return;
  if (
    isRestrictedVideoHost(entry.url) ||
    isRestrictedVideoHost(entry.referrer || tabUrlMap.get(tabId) || "")
  ) {
    return;
  }

  let liveTabTitle = "";
  let liveTabUrl = "";
  try {
    const tab = await ext.tabs.get(tabId);
    if (tab?.title) liveTabTitle = tab.title;
    if (tab?.url && isHttpUrl(tab.url)) liveTabUrl = tab.url;
  } catch {
    // Tab closed
  }

  // Track active tab URL and clear stale media when SPA navigation moves to a new page
  if (liveTabUrl) {
    const prevUrl = tabUrlMap.get(tabId);
    const prevNoHash = prevUrl ? prevUrl.split("#")[0] : "";
    const nextNoHash = liveTabUrl.split("#")[0];
    if (prevNoHash && prevNoHash !== nextNoHash) {
      tabMediaMap.delete(tabId);
    }
    tabUrlMap.set(tabId, liveTabUrl);
  }

  let bucket = tabMediaMap.get(tabId);
  if (!bucket) {
    bucket = new Map();
    tabMediaMap.set(tabId, bucket);
  }

  const key = entry.url.replace(/([?&])(range|bytestart|byteend)=[^&]*/gi, "");
  const existing = bucket.get(key);
  const tabTitle = liveTabTitle || existing?.tabTitle || "";
  const tabUrl = liveTabUrl || existing?.referrer || tabUrlMap.get(tabId) || "";

  const urlName = parseFilenameFromUrl(entry.url);
  const urlStem = urlName.replace(/\.(?:m3u8|m3u|mpd|mp4|mkv|webm|mov|m4v|avi)$/i, "");
  const isOpaqueStreamToken =
    Boolean(entry.isStream) &&
    (/^[A-Za-z0-9_-]{8,}$/.test(urlStem) || !/[a-zA-Z]{3,}\s+[a-zA-Z]{2,}/.test(urlStem));
  const genericUrlName =
    !urlName ||
    isOpaqueStreamToken ||
    /^(master|index|playlist|video|stream|media|chunklist|manifest|play|file|download)\b/i.test(urlName) ||
    /^[a-f0-9_-]{14,}\./i.test(urlName);
  const baseTitle = !genericUrlName ? urlName : tabTitle || urlName || "Video";
  const quality = entry.quality || existing?.quality || "";
  const extName = entry.ext || existing?.ext || "mp4";
  const displayName = sanitizeVideoFilename(baseTitle, extName, quality);
  const meta =
    entry.mediaId || entry.mediaGroup
      ? { mediaId: entry.mediaId || "", mediaGroup: entry.mediaGroup || "" }
      : extractMediaMeta(entry.url);

  const now = Date.now();
  const merged = {
    id: existing?.id || `${now.toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
    url: entry.url,
    name: displayName,
    tabTitle,
    referrer: entry.referrer || tabUrl,
    format: entry.format || existing?.format || "MP4",
    ext: extName,
    mime: entry.mime || existing?.mime || "video/mp4",
    size: Math.max(Number(entry.size || 0), Number(existing?.size || 0)),
    quality,
    isStream: Boolean(entry.isStream || existing?.isStream),
    hlsRole: entry.hlsRole || existing?.hlsRole || "",
    mediaId: meta.mediaId || existing?.mediaId || "",
    mediaGroup: meta.mediaGroup || existing?.mediaGroup || "",
    priority: Math.max(Number(entry.priority || 1), Number(existing?.priority || 1)),
    firstSeenAt: existing?.firstSeenAt || now,
    seenAt: now,
  };

  bucket.set(key, merged);
  if (bucket.size > 36) {
    // Prefer pruning low-priority variant entries before masters
    let victimKey = null;
    for (const [k, v] of bucket) {
      if (v.hlsRole === "variant") {
        victimKey = k;
        break;
      }
    }
    if (!victimKey) victimKey = bucket.keys().next().value;
    if (victimKey) bucket.delete(victimKey);
  }

  const videos = getTabVideosList(tabId);
  await updateTabVideoBadge(tabId);

  try {
    const { settings } = await getStoredSettings();
    const siteDisabled = Boolean(tabUrl && isDomainExcluded(tabUrl, settings.excludedDomains));
    ext.tabs
      .sendMessage(tabId, {
        type: "videosUpdated",
        videos: siteDisabled ? [] : videos,
        showVideoPopup: settings.showVideoPopup && !siteDisabled,
        videoPopupMinimized: Boolean(settings.videoPopupMinimized),
        siteDisabled,
      })
      .catch(() => {});
  } catch {
    // Ignore tabs without content script
  }
}

async function fetchHlsQualities(streamUrl, referrer = "") {
  if (!isHttpUrl(streamUrl)) return [];
  const cleanUrl = streamUrl.split("#")[0];
  try {
    const headers = {};
    const cached = lookupCachedHeaders([cleanUrl]);
    if (cached?.authorization) headers["Authorization"] = cached.authorization;
    const resp = await fetch(cleanUrl, {
      credentials: "include",
      headers,
      referrer: isHttpUrl(referrer) ? referrer : undefined,
    });
    if (!resp.ok) return [];
    const text = await resp.text();
    if (!text.includes("#EXT-X-STREAM-INF")) return [];

    const byHeight = new Map();
    const lines = text.split(/\r?\n/).map((l) => l.trim());
    for (const line of lines) {
      if (!line.startsWith("#EXT-X-STREAM-INF:")) continue;
      const resMatch = line.match(/RESOLUTION=(\d+)x(\d+)/i);
      const bwMatch = line.match(/(?:^|,)BANDWIDTH=(\d+)/i);
      const avgBwMatch = line.match(/AVERAGE-BANDWIDTH=(\d+)/i);
      const w = resMatch ? Number(resMatch[1]) : 0;
      const h = resMatch ? Number(resMatch[2]) : 0;
      const bw = avgBwMatch ? Number(avgBwMatch[1]) : bwMatch ? Number(bwMatch[1]) : 0;
      if (h <= 0) continue;
      const existing = byHeight.get(h);
      if (!existing || bw > existing.bandwidth) {
        const bwText =
          bw >= 1_000_000
            ? `${(bw / 1_000_000).toFixed(1)} Mbps`
            : bw >= 1000
            ? `${Math.round(bw / 1000)} kbps`
            : "";
        const label = h >= 2100 ? "4K (2160p)" : `${h}p`;
        const sub = [w && h ? `${w}×${h}` : "", bwText].filter(Boolean).join(" • ");
        byHeight.set(h, { height: h, width: w, bandwidth: bw, label, sub });
      }
    }
    return Array.from(byHeight.values()).sort((a, b) => b.height - a.height || b.bandwidth - a.bandwidth);
  } catch {
    return [];
  }
}

// ---- WebRequest Observers (Read-only, zero page slowdown) ----
if (ext.webRequest) {
  if (ext.webRequest.onSendHeaders) {
    try {
      const extra = IS_CHROMIUM ? ["requestHeaders", "extraHeaders"] : ["requestHeaders"];
      ext.webRequest.onSendHeaders.addListener(
        (details) => {
          cacheOutgoingHeaders(details.url, details.requestHeaders);
        },
        { urls: ["http://*/*", "https://*/*"] },
        extra
      );
    } catch {
      try {
        ext.webRequest.onSendHeaders.addListener(
          (details) => {
            cacheOutgoingHeaders(details.url, details.requestHeaders);
          },
          { urls: ["http://*/*", "https://*/*"] },
          ["requestHeaders"]
        );
      } catch {}
    }
  }

  if (ext.webRequest.onHeadersReceived) {
    try {
      ext.webRequest.onHeadersReceived.addListener(
        (details) => {
          const media = classifyMediaResponse(details);
          if (media) {
            addDetectedMedia(details.tabId, media);
          }
        },
        { urls: ["http://*/*", "https://*/*"] },
        ["responseHeaders"]
      );
    } catch {
      // Ignore if permission absent
    }
  }
}

if (ext.tabs?.onRemoved) {
  ext.tabs.onRemoved.addListener((tabId) => {
    tabMediaMap.delete(tabId);
    tabUrlMap.delete(tabId);
    altBypassTabs.delete(tabId);
  });
}

if (ext.tabs?.onUpdated) {
  ext.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
    if (changeInfo.url && isHttpUrl(changeInfo.url)) {
      const prev = tabUrlMap.get(tabId);
      const prevNoHash = prev ? prev.split("#")[0] : "";
      const nextNoHash = changeInfo.url.split("#")[0];
      if (prevNoHash && prevNoHash !== nextNoHash) {
        tabMediaMap.delete(tabId);
        updateTabVideoBadge(tabId);
      }
      tabUrlMap.set(tabId, changeInfo.url);
    }
    if (changeInfo.status === "loading" && !changeInfo.url && tab?.url) {
      tabMediaMap.delete(tabId);
      updateTabVideoBadge(tabId);
    }
  });
}

async function collectCookiesHeader(urls, incognito = false) {
  if (!ext.cookies || typeof ext.cookies.getAll !== "function") return "";
  let storeId = undefined;
  try {
    if (typeof ext.cookies.getAllCookieStores === "function" && incognito) {
      const stores = await ext.cookies.getAllCookieStores();
      const priv = stores.find((s) => s.id && s.id !== "0" && s.id !== "firefox-default");
      if (priv) storeId = priv.id;
    }
  } catch {}

  const byName = new Map();
  const seenUrls = new Set();
  for (const rawUrl of urls) {
    if (!isHttpUrl(rawUrl) || seenUrls.has(rawUrl)) continue;
    seenUrls.add(rawUrl);
    try {
      const query = storeId ? { url: rawUrl, storeId } : { url: rawUrl };
      const list = await ext.cookies.getAll(query);
      if (Array.isArray(list)) {
        for (const c of list) {
          if (c && c.name && !byName.has(c.name)) {
            byName.set(c.name, `${c.name}=${c.value}`);
          }
        }
      }
    } catch {}
  }
  return Array.from(byName.values()).join("; ");
}

async function recordCapture(entry) {
  try {
    const { recentCaptures } = await getStoredSettings();
    const next = [entry, ...recentCaptures.filter((x) => x.id !== entry.id)].slice(0, 40);
    await ext.storage.local.set({ recentCaptures: next });
  } catch {}
}

async function sendDownloadToDebridRelay({
  url,
  fallbackUrl,
  filename,
  referrer,
  fileSize,
  mime,
  incognito,
  wakeOverride,
}) {
  const { settings } = await getStoredSettings();
  const targetUrl = isHttpUrl(url) ? url : fallbackUrl;
  if (!isHttpUrl(targetUrl)) {
    return { sent: false, reason: "non_http" };
  }

  const cookieUrls = [targetUrl];
  if (
    isHttpUrl(fallbackUrl) &&
    fallbackUrl !== targetUrl &&
    extractHostname(fallbackUrl) === extractHostname(targetUrl)
  ) {
    cookieUrls.push(fallbackUrl);
  }
  if (
    isHttpUrl(referrer) &&
    extractHostname(referrer) === extractHostname(targetUrl)
  ) {
    cookieUrls.push(referrer);
  }

  const cachedHeaders = lookupCachedHeaders([targetUrl, fallbackUrl]);
  const cookies = (await collectCookiesHeader(cookieUrls, incognito)) || cachedHeaders?.cookie || "";
  const extraHeaders = {};
  if (cachedHeaders?.authorization) extraHeaders.authorization = cachedHeaders.authorization;
  if (cachedHeaders?.origin) extraHeaders.origin = cachedHeaders.origin;
  if (cachedHeaders?.["accept-language"]) extraHeaders["accept-language"] = cachedHeaders["accept-language"];

  const effectiveReferrer =
    (isHttpUrl(referrer) ? referrer : "") ||
    (isHttpUrl(cachedHeaders?.referer) ? cachedHeaders.referer : "");

  const payload = {
    url: targetUrl,
    filename: cleanSuggestedFilename(filename) || undefined,
    referrer: effectiveReferrer || undefined,
    user_agent: cachedHeaders?.["user-agent"] || navigator.userAgent || undefined,
    cookies: cookies || undefined,
    headers: Object.keys(extraHeaders).length > 0 ? extraHeaders : undefined,
    file_size: typeof fileSize === "number" && fileSize > 0 ? fileSize : undefined,
    mime: typeof mime === "string" && mime ? mime : undefined,
  };

  const wake = typeof wakeOverride === "boolean" ? wakeOverride : Boolean(settings.autoWakeApp);
  const res = await desktopCall("download", payload, { settings, wake });

  if (res.ok && res.data?.ok) {
    if (!res.data.pending_confirm) {
      await recordCapture({
        id: res.data.id || String(Date.now()),
        name: res.data.name || payload.filename || extractHostname(targetUrl) || "Download",
        host: extractHostname(targetUrl),
        size: payload.file_size || 0,
        at: Date.now(),
      });
    }
    return { sent: true, data: res.data };
  }

  return {
    sent: false,
    status: res.status,
    reason: res.status === 503 ? "disabled_in_app" : res.error || "bridge_unreachable",
  };
}

async function sendBatchToDebridRelay(items, referrerFallback = "") {
  const { settings } = await getStoredSettings();
  const valid = (Array.isArray(items) ? items : [])
    .filter((x) => x && isHttpUrl(x.url))
    .slice(0, 100);
  if (valid.length === 0) return { ok: false, count: 0, error: "No valid links selected" };

  const enriched = [];
  for (const item of valid) {
    const ref = isHttpUrl(item.referrer) ? item.referrer : referrerFallback;
    const cookies = await collectCookiesHeader([item.url, ref], false);
    enriched.push({
      url: item.url,
      filename: cleanSuggestedFilename(item.name || item.filename || "") || undefined,
      referrer: isHttpUrl(ref) ? ref : undefined,
      user_agent: navigator.userAgent || undefined,
      cookies: cookies || undefined,
    });
  }

  const res = await desktopCall(
    "batch_download",
    { items: enriched },
    { settings, wake: Boolean(settings.autoWakeApp) }
  );
  if (res.ok && res.data?.ok) {
    await updateBadgeFromStatus(settings);
    return { ok: true, count: Number(res.data.queued || enriched.length) };
  }
  return { ok: false, count: 0, error: res.error || "DebridRelay is not running" };
}

async function sendMagnetToDebridRelay(url) {
  const { settings } = await getStoredSettings();
  const res = await desktopCall(
    "magnet",
    { url },
    { settings, wake: Boolean(settings.autoWakeApp) }
  );
  return { sent: Boolean(res.ok && res.data?.ok), data: res.data };
}

function shouldInterceptItem(item, settings, activeTabId = -1) {
  if (!settings.enabled) return false;
  const rawUrl = item.finalUrl || item.url || "";
  if (isNonInterceptableScheme(rawUrl)) return false;
  const targetUrl = isHttpUrl(item.finalUrl) ? item.finalUrl : item.url;
  if (!isHttpUrl(targetUrl)) return false;
  const host = extractHostname(targetUrl);
  if (host === "127.0.0.1" || host === "localhost") return false;
  if (isAltBypassed([item.url, item.finalUrl], activeTabId)) return false;
  if (isDomainExcluded(targetUrl, settings.excludedDomains)) return false;
  if (item.referrer && isDomainExcluded(item.referrer, settings.excludedDomains)) return false;

  const minBytes = Math.max(0, Number(settings.minSizeKb || 0)) * 1024;
  if (
    minBytes > 0 &&
    typeof item.fileSize === "number" &&
    item.fileSize > 0 &&
    item.fileSize < minBytes
  ) {
    return false;
  }
  return true;
}

// ---- Chromium Download Interception ----
if (IS_CHROMIUM) {
  chrome.downloads.onDeterminingFilename.addListener((item, suggest) => {
    if (!item || handledDownloadIds.has(item.id)) {
      return false;
    }
    const targetUrl = isHttpUrl(item.finalUrl) ? item.finalUrl : item.url;
    if (!isHttpUrl(targetUrl) || isNonInterceptableScheme(targetUrl)) {
      return false;
    }

    handledDownloadIds.add(item.id);
    setTimeout(() => handledDownloadIds.delete(item.id), 30000);

    (async () => {
      try {
        let activeTabId = -1;
        try {
          const tabs = await ext.tabs.query({ active: true, lastFocusedWindow: true });
          if (tabs?.[0] && typeof tabs[0].id === "number") activeTabId = tabs[0].id;
        } catch {}

        const { settings } = await getStoredSettings();
        if (!shouldInterceptItem(item, settings, activeTabId)) {
          suggest();
          return;
        }

        const result = await sendDownloadToDebridRelay({
          url: targetUrl,
          fallbackUrl: item.url,
          filename: item.filename,
          referrer: item.referrer,
          fileSize: item.fileSize,
          mime: item.mime,
          incognito: Boolean(item.incognito),
        });

        if (result.sent) {
          try {
            await chrome.downloads.cancel(item.id);
          } catch {}
          try {
            await chrome.downloads.erase({ id: item.id });
          } catch {}
          updateBadgeFromStatus(settings);
        } else {
          suggest();
        }
      } catch {
        try {
          suggest();
        } catch {}
      }
    })();

    return true;
  });
} else if (ext.downloads?.onCreated) {
  // ---- Firefox Download Interception ----
  ext.downloads.onCreated.addListener(async (item) => {
    if (!item || handledDownloadIds.has(item.id)) return;
    const targetUrl = isHttpUrl(item.finalUrl) ? item.finalUrl : item.url;
    if (!isHttpUrl(targetUrl) || isNonInterceptableScheme(targetUrl)) return;

    handledDownloadIds.add(item.id);
    setTimeout(() => handledDownloadIds.delete(item.id), 30000);

    let activeTabId = -1;
    try {
      const tabs = await ext.tabs.query({ active: true, currentWindow: true });
      if (tabs?.[0] && typeof tabs[0].id === "number") activeTabId = tabs[0].id;
    } catch {}

    const { settings } = await getStoredSettings();
    if (!shouldInterceptItem(item, settings, activeTabId)) return;

    try {
      await ext.downloads.pause(item.id);
    } catch {}

    const result = await sendDownloadToDebridRelay({
      url: targetUrl,
      fallbackUrl: item.url,
      filename: item.filename,
      referrer: item.referrer,
      fileSize: item.fileSize,
      mime: item.mime,
      incognito: Boolean(item.incognito),
    });

    if (result.sent) {
      try {
        await ext.downloads.cancel(item.id);
      } catch {}
      try {
        await ext.downloads.erase({ id: item.id });
      } catch {}
      updateBadgeFromStatus(settings);
    } else {
      try {
        await ext.downloads.resume(item.id);
      } catch {}
    }
  });
}

// ---- Right-Click Context Menus ----
function registerContextMenus() {
  if (!ext.contextMenus) return;
  try {
    ext.contextMenus.removeAll(() => {
      ext.contextMenus.create({
        id: "debridrelay-download-link",
        title: "Download with DebridRelay",
        contexts: ["link", "image", "video", "audio"],
      });
      ext.contextMenus.create({
        id: "debridrelay-download-selected",
        title: "Download Selected Links with DebridRelay",
        contexts: ["selection"],
      });
      ext.contextMenus.create({
        id: "debridrelay-download-all",
        title: "Download All File Links on Page",
        contexts: ["page"],
      });
      ext.contextMenus.create({
        id: "debridrelay-send-magnet",
        title: "Send Magnet / Torrent to DebridRelay Cloud",
        contexts: ["link"],
        targetUrlPatterns: ["magnet:*", "*://*/*.torrent", "*://*/*.torrent?*"],
      });
    });
  } catch {}
}

if (ext.runtime?.onInstalled) {
  ext.runtime.onInstalled.addListener(() => {
    registerContextMenus();
    getStoredSettings().then(({ settings }) => updateBadgeFromStatus(settings));
  });
}
if (ext.runtime?.onStartup) {
  ext.runtime.onStartup.addListener(() => {
    registerContextMenus();
    getStoredSettings().then(({ settings }) => updateBadgeFromStatus(settings));
  });
}

if (ext.contextMenus?.onClicked) {
  ext.contextMenus.onClicked.addListener(async (info, tab) => {
    if (
      (info.menuItemId === "debridrelay-download-selected" ||
        info.menuItemId === "debridrelay-download-all") &&
      typeof tab?.id === "number"
    ) {
      const mode = info.menuItemId === "debridrelay-download-selected" ? "selection" : "links";
      try {
        const res = await ext.tabs.sendMessage(tab.id, { type: "scanPageAssets", mode });
        if (res?.ok && Array.isArray(res.items) && res.items.length > 0) {
          await sendBatchToDebridRelay(res.items, info.pageUrl || tab?.url || "");
        }
      } catch {}
      return;
    }

    const rawUrl = info.linkUrl || info.srcUrl || "";
    if (!rawUrl) return;
    if (
      info.menuItemId === "debridrelay-send-magnet" ||
      rawUrl.toLowerCase().startsWith("magnet:?")
    ) {
      await sendMagnetToDebridRelay(rawUrl);
      return;
    }
    if (info.menuItemId === "debridrelay-download-link" && isHttpUrl(rawUrl)) {
      await sendDownloadToDebridRelay({
        url: rawUrl,
        fallbackUrl: rawUrl,
        filename: "",
        referrer: info.pageUrl || tab?.url || "",
        fileSize: 0,
        mime: "",
        incognito: Boolean(tab?.incognito),
      });
    }
  });
}

// ---- Popup & Content Script RPC Handler ----
ext.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    try {
      if (msg?.type === "bypassLink") {
        registerAltBypass(msg.url, sender?.tab?.id);
        sendResponse({ ok: true });
        return;
      }

      if (msg?.type === "handleMagnetClick") {
        if (typeof msg.url === "string" && msg.url.toLowerCase().startsWith("magnet:?")) {
          const res = await sendMagnetToDebridRelay(msg.url);
          sendResponse({ ok: res.sent, sent: res.sent });
          return;
        }
        sendResponse({ ok: false, sent: false });
        return;
      }

      if (msg?.type === "getState") {
        const [{ settings, recentCaptures }, bundled] = await Promise.all([
          getStoredSettings(),
          loadBundledConfig(),
        ]);
        const status = await pingBridge(settings);
        await updateBadgeFromStatus(settings, status);
        let activeTabHost = "";
        let activeTabId = -1;
        let tabVideos = [];
        try {
          const tabs = await ext.tabs.query({ active: true, currentWindow: true });
          if (tabs?.[0]) {
            activeTabId = typeof tabs[0].id === "number" ? tabs[0].id : -1;
            if (tabs[0].url && isHttpUrl(tabs[0].url)) {
              activeTabHost = extractHostname(tabs[0].url);
            }
            if (activeTabId >= 0) {
              const tabUrl = tabs[0].url || "";
              const disabled = Boolean(tabUrl && isDomainExcluded(tabUrl, settings.excludedDomains));
              tabVideos = disabled ? [] : getTabVideosList(activeTabId);
            }
          }
        } catch {}
        sendResponse({
          ok: true,
          settings,
          bundled,
          status,
          recentCaptures,
          activeTabHost,
          activeTabId,
          sitePaused: Boolean(activeTabHost && pausedHosts.has(activeTabHost)),
          tabVideos,
          transportMode: lastTransportMode,
        });
        return;
      }

      if (msg?.type === "getDownloads") {
        const { settings, recentCaptures } = await getStoredSettings();
        const res = await desktopCall("downloads", null, { settings, wake: false, timeoutMs: 2500 });
        if (res.ok && res.data?.ok) {
          sendResponse({ ok: true, ...res.data, recentCaptures, transport: res.transport });
        } else {
          sendResponse({
            ok: false,
            recentCaptures,
            appRunning: Boolean(res.appRunning),
            nativeHostAvailable: Boolean(res.nativeHostAvailable),
            error: res.error || "DebridRelay is closed",
          });
        }
        return;
      }

      if (msg?.type === "downloadAction") {
        const { settings } = await getStoredSettings();
        const res = await desktopCall(
          "download_action",
          { action: msg.action, id: msg.id || undefined },
          { settings, wake: false }
        );
        await updateBadgeFromStatus(settings);
        sendResponse({ ok: Boolean(res.ok && res.data?.ok), data: res.data, error: res.error });
        return;
      }

      if (msg?.type === "getCloud") {
        const { settings } = await getStoredSettings();
        const res = await desktopCall("cloud", null, { settings, wake: false, timeoutMs: 5500 });
        if (res.ok && res.data?.ok) {
          sendResponse({ ok: true, ...res.data });
        } else {
          sendResponse({
            ok: false,
            appRunning: Boolean(res.appRunning),
            error: res.error || "Unavailable",
          });
        }
        return;
      }

      if (msg?.type === "openApp") {
        const { settings } = await getStoredSettings();
        const res = await desktopCall(
          "open_app",
          { tab: msg.tab || undefined },
          { settings, wake: true }
        );
        sendResponse({ ok: Boolean(res.ok && res.data?.ok), error: res.error });
        return;
      }

      if (msg?.type === "batchDownload") {
        const res = await sendBatchToDebridRelay(msg.items, msg.referrer || "");
        sendResponse(res);
        return;
      }

      if (msg?.type === "togglePauseSite") {
        const host = String(msg.host || "").trim().toLowerCase();
        if (host) {
          if (pausedHosts.has(host)) pausedHosts.delete(host);
          else pausedHosts.add(host);
        }
        const { settings } = await getStoredSettings();
        await broadcastVideoStateToTabs(settings);
        sendResponse({ ok: true, sitePaused: Boolean(host && pausedHosts.has(host)) });
        return;
      }

      if (msg?.type === "setVideoPopupMinimized") {
        const next = await saveStoredSettings({ videoPopupMinimized: Boolean(msg.minimized) });
        sendResponse({ ok: true, videoPopupMinimized: next.videoPopupMinimized });
        return;
      }

      if (msg?.type === "getMediaQualities") {
        const ref = msg.referrer || sender?.tab?.url || "";
        const qualities = await fetchHlsQualities(msg.url, ref);
        sendResponse({ ok: true, qualities });
        return;
      }

      if (msg?.type === "pageNavigated") {
        const tabId = sender?.tab?.id;
        const nextUrl = isHttpUrl(msg.url) ? msg.url : sender?.tab?.url || "";
        if (typeof tabId === "number" && nextUrl) {
          const prev = tabUrlMap.get(tabId);
          const prevNoHash = prev ? prev.split("#")[0] : "";
          const nextNoHash = nextUrl.split("#")[0];
          if (prevNoHash !== nextNoHash) {
            tabMediaMap.delete(tabId);
            tabUrlMap.set(tabId, nextUrl);
          }
        }
        sendResponse({ ok: true });
        return;
      }

      if (msg?.type === "getTabVideos") {
        const tabId = sender?.tab?.id;
        const tabUrl =
          (sender?.tab?.url && isHttpUrl(sender.tab.url) ? sender.tab.url : tabUrlMap.get(tabId)) || "";
        if (typeof tabId === "number" && tabUrl) {
          const prev = tabUrlMap.get(tabId);
          const prevNoHash = prev ? prev.split("#")[0] : "";
          const nextNoHash = tabUrl.split("#")[0];
          if (prevNoHash && prevNoHash !== nextNoHash) {
            tabMediaMap.delete(tabId);
          }
          tabUrlMap.set(tabId, tabUrl);
        }
        const { settings } = await getStoredSettings();
        const siteDisabled = Boolean(tabUrl && isDomainExcluded(tabUrl, settings.excludedDomains));
        const videos =
          !siteDisabled && typeof tabId === "number" ? getTabVideosList(tabId) : [];
        sendResponse({
          ok: true,
          videos,
          showVideoPopup: settings.showVideoPopup && !siteDisabled,
          videoPopupMinimized: Boolean(settings.videoPopupMinimized),
          siteDisabled,
        });
        return;
      }

      if (msg?.type === "reportDomVideos") {
        const tabId = sender?.tab?.id;
        const { settings } = await getStoredSettings();
        if (typeof tabId === "number" && Array.isArray(msg.videos)) {
          for (const v of msg.videos) {
            if (!v || !isHttpUrl(v.url) || isNoisySegmentUrl(v.url) || isAudioOnlyStreamUrl(v.url)) {
              continue;
            }
            const pathOnly = v.url.split("?")[0].split("#")[0].toLowerCase();
            const isHls = pathOnly.endsWith(".m3u8") || pathOnly.endsWith(".m3u");
            const isDash = pathOnly.endsWith(".mpd");
            const isVariant = isHls && isVariantHlsSubPlaylist(v.url);
            const extMatch = pathOnly.match(/\.(mp4|mkv|webm|mov|m4v|avi)$/);
            const extName = isHls || isDash ? "mp4" : extMatch ? extMatch[1] : "mp4";
            const { mediaId, mediaGroup } = extractMediaMeta(v.url);
            await addDetectedMedia(tabId, {
              url: v.url,
              referrer: v.pageUrl || sender?.tab?.url || "",
              format: isHls ? "HLS" : isDash ? "DASH" : extName.toUpperCase(),
              ext: extName,
              mime: isHls
                ? "application/vnd.apple.mpegurl"
                : isDash
                ? "application/dash+xml"
                : `video/${extName}`,
              size: 0,
              quality: isVariant || (!isHls && !isDash) ? detectQualityTag(v.url, v.width, v.height) : "",
              isStream: isHls || isDash,
              hlsRole: isHls ? (isVariant ? "variant" : "master") : isDash ? "master" : "",
              mediaId,
              mediaGroup,
              priority: isHls ? (isVariant ? 2 : 5) : isDash ? 4 : 6,
            });
          }
        }
        const tabUrl = sender?.tab?.url || tabUrlMap.get(tabId) || "";
        const siteDisabled = Boolean(tabUrl && isDomainExcluded(tabUrl, settings.excludedDomains));
        const videos =
          !siteDisabled && typeof tabId === "number" ? getTabVideosList(tabId) : [];
        sendResponse({
          ok: true,
          videos,
          showVideoPopup: settings.showVideoPopup && !siteDisabled,
          videoPopupMinimized: Boolean(settings.videoPopupMinimized),
          siteDisabled,
        });
        return;
      }

      if (msg?.type === "downloadMedia") {
        const media = msg.media;
        if (!media || !isHttpUrl(media.url)) {
          sendResponse({ ok: false, error: "Invalid media URL" });
          return;
        }
        const audioOnly = Boolean(msg.audioOnly);
        const preferredHeight =
          !audioOnly && Number(msg.preferredHeight) > 0 ? Math.round(Number(msg.preferredHeight)) : 0;
        let targetUrl = media.url.split("#")[0];
        // Safety net: if a CMAF init/chunk URL ever slipped through, upgrade to matching master stream
        if (isNoisySegmentUrl(targetUrl)) {
          const tabId = sender?.tab?.id;
          const mId = media.mediaId || extractMediaMeta(targetUrl).mediaId;
          const list = typeof tabId === "number" ? getTabVideosList(tabId) : [];
          const better =
            list.find((v) => mId && v.mediaId === mId && !isNoisySegmentUrl(v.url)) ||
            list.find((v) => !isNoisySegmentUrl(v.url));
          if (better) {
            targetUrl = better.url.split("#")[0];
          }
        }
        let filename = media.name || "";
        if (audioOnly) {
          const base = String(filename || media.tabTitle || "Audio")
            .replace(/\.(mp4|mkv|webm|mov|m4v|avi|m3u8|m3u|mpd|mp3|m4a|flac|ogg)$/i, "")
            .trim() || "Audio";
          filename = `${base}.mp3`;
        } else if (preferredHeight > 0) {
          targetUrl = `${targetUrl}#dr_height=${preferredHeight}`;
          const tag = preferredHeight >= 2100 ? "4K" : `${preferredHeight}p`;
          const base = String(filename || media.tabTitle || "Video")
            .replace(/\.(mp4|mkv|webm|mov|m4v|avi|m3u8|m3u|mpd)$/i, "")
            .trim() || "Video";
          filename = base.toLowerCase().includes(tag.toLowerCase())
            ? `${base}.mp4`
            : `${base} (${tag}).mp4`;
        }
        const res = await sendDownloadToDebridRelay({
          url: targetUrl,
          fallbackUrl: targetUrl,
          filename,
          referrer: media.referrer || sender?.tab?.url || "",
          fileSize: audioOnly || preferredHeight > 0 ? 0 : Number(media.size || 0),
          mime: audioOnly ? "audio/mpeg" : media.mime || "",
          incognito: Boolean(sender?.tab?.incognito),
        });
        sendResponse({ ok: res.sent, data: res.data, reason: res.reason });
        return;
      }

      if (msg?.type === "hideVideoPopupAlways") {
        const next = await saveStoredSettings({ showVideoPopup: false });
        sendResponse({ ok: true, settings: next });
        return;
      }

      if (msg?.type === "updateSettings") {
        const next = await saveStoredSettings(msg.patch || {});
        const status = await pingBridge(next);
        await updateBadgeFromStatus(next, status);
        sendResponse({ ok: true, settings: next, status });
        return;
      }

      if (msg?.type === "startPairing") {
        const { settings } = await getStoredSettings();
        const result = await startOneClickPairing(settings);
        sendResponse(result);
        return;
      }

      if (msg?.type === "clearRecent") {
        await ext.storage.local.set({ recentCaptures: [] });
        sendResponse({ ok: true });
        return;
      }

      sendResponse({ ok: false, error: "Unknown message type" });
    } catch (err) {
      sendResponse({ ok: false, error: String(err?.message || err) });
    }
  })();
  return true;
});
