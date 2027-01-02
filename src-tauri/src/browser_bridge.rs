use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::RwLock;

use debrid_core::models::{generate_bridge_token, DEFAULT_BROWSER_BRIDGE_PORT};
use debrid_core::AppEngine;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BrowserBridgeStatus {
    pub running: bool,
    pub enabled: bool,
    pub port: u16,
    pub token: String,
    pub extension_dir: String,
    pub firefox_extension_dir: String,
    #[serde(default)]
    pub extension_connected: bool,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct BrowserCapturedEvent {
    pub id: String,
    pub name: String,
    pub host: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct BrowserConfirmDownloadEvent {
    pub url: String,
    pub filename: Option<String>,
    pub file_size: Option<u64>,
    pub headers: Option<HashMap<String, String>>,
    #[serde(default)]
    pub source_provider: Option<debrid_core::models::DebridProviderKind>,
}

#[derive(Debug, Clone, Serialize)]
pub struct BrowserNoticeEvent {
    pub level: String,
    pub title: String,
    pub detail: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct BrowserPairRequestEvent {
    pub request_id: String,
    pub browser: String,
    pub origin: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PairDecision {
    Pending,
    Approved,
    Denied,
}

#[derive(Debug, Clone)]
struct PairEntry {
    origin: String,
    browser: String,
    created_at: Instant,
    decision: PairDecision,
}

const PAIR_REQUEST_TTL: Duration = Duration::from_secs(90);

/// Official signed Chrome Web Store extension origin (cryptographically bound to our CWS key;
/// works across Chrome, Brave, Edge, Vivaldi, Opera, and Arc).
const OFFICIAL_CWS_ORIGIN: &str = "chrome-extension://ppggmdhkdcnbcjfnggjhogpaaefllhja";
/// Official signed Microsoft Edge Add-ons Store extension origin.
const OFFICIAL_EDGE_ORIGIN: &str = "chrome-extension://pofiifdljmookcbibcbnapendocfoppg";

#[derive(Clone)]
pub struct BrowserBridgeState {
    inner: Arc<RwLock<BridgeRuntime>>,
}

struct BridgeRuntime {
    running: bool,
    port: u16,
    extension_dir: PathBuf,
    firefox_extension_dir: PathBuf,
    extension_connected: bool,
    error: Option<String>,
    pending_pairs: HashMap<String, PairEntry>,
}

impl BrowserBridgeState {
    pub fn new(extension_dir: PathBuf, port: u16) -> Self {
        let firefox_extension_dir = extension_dir.join("firefox");
        Self {
            inner: Arc::new(RwLock::new(BridgeRuntime {
                running: false,
                port,
                extension_dir,
                firefox_extension_dir,
                extension_connected: false,
                error: None,
                pending_pairs: HashMap::new(),
            })),
        }
    }

    pub async fn mark_client_seen(&self, app: &AppHandle) {
        let mut should_emit = false;
        {
            let mut rt = self.inner.write().await;
            if !rt.extension_connected {
                rt.extension_connected = true;
                should_emit = true;
            }
        }
        if should_emit {
            let _ = app.emit("browser:connected", true);
        }
    }

    pub async fn create_pair_request(
        &self,
        origin: String,
        browser: String,
    ) -> (String, String, bool) {
        let mut rt = self.inner.write().await;
        rt.pending_pairs
            .retain(|_, entry| entry.created_at.elapsed() < PAIR_REQUEST_TTL);
        let auto_approve = origin.eq_ignore_ascii_case(OFFICIAL_CWS_ORIGIN)
            || origin.eq_ignore_ascii_case(OFFICIAL_EDGE_ORIGIN);
        let initial_decision = if auto_approve {
            PairDecision::Approved
        } else {
            PairDecision::Pending
        };
        if let Some((existing_id, existing)) = rt
            .pending_pairs
            .iter_mut()
            .find(|(_, e)| e.origin == origin && e.decision == initial_decision)
        {
            existing.created_at = Instant::now();
            if !browser.is_empty() {
                existing.browser = browser;
            }
            return (existing_id.clone(), existing.browser.clone(), auto_approve);
        }
        let id = generate_bridge_token();
        let clean_browser = if browser.trim().is_empty() {
            if origin.to_ascii_lowercase().starts_with("moz-extension://") {
                "Firefox".to_string()
            } else {
                "Browser".to_string()
            }
        } else {
            browser.trim().chars().take(40).collect()
        };
        rt.pending_pairs.insert(
            id.clone(),
            PairEntry {
                origin,
                browser: clean_browser.clone(),
                created_at: Instant::now(),
                decision: initial_decision,
            },
        );
        (id, clean_browser, auto_approve)
    }

    pub async fn respond_pair_request(&self, request_id: &str, approve: bool) -> bool {
        let mut rt = self.inner.write().await;
        rt.pending_pairs
            .retain(|_, entry| entry.created_at.elapsed() < PAIR_REQUEST_TTL);
        if let Some(entry) = rt.pending_pairs.get_mut(request_id) {
            entry.decision = if approve {
                PairDecision::Approved
            } else {
                PairDecision::Denied
            };
            entry.created_at = Instant::now();
            true
        } else {
            false
        }
    }

    pub async fn poll_pair_request(&self, request_id: &str, origin: Option<&str>) -> PairDecision {
        let mut rt = self.inner.write().await;
        rt.pending_pairs
            .retain(|_, entry| entry.created_at.elapsed() < PAIR_REQUEST_TTL);
        let Some(entry) = rt.pending_pairs.get(request_id) else {
            return PairDecision::Denied;
        };
        if let Some(orig) = origin {
            if !entry.origin.eq_ignore_ascii_case(orig) {
                return PairDecision::Denied;
            }
        }
        match entry.decision {
            PairDecision::Pending => PairDecision::Pending,
            PairDecision::Approved => {
                rt.pending_pairs.remove(request_id);
                PairDecision::Approved
            }
            PairDecision::Denied => {
                rt.pending_pairs.remove(request_id);
                PairDecision::Denied
            }
        }
    }

    pub async fn status(&self, engine: &AppEngine) -> BrowserBridgeStatus {
        let rt = self.inner.read().await;
        let settings = engine.get_settings().unwrap_or_default();
        BrowserBridgeStatus {
            running: rt.running,
            enabled: settings.browser_integration_enabled,
            port: rt.port,
            token: settings.browser_bridge_token,
            extension_dir: rt.extension_dir.to_string_lossy().to_string(),
            firefox_extension_dir: rt.firefox_extension_dir.to_string_lossy().to_string(),
            extension_connected: rt.extension_connected,
            error: rt.error.clone(),
        }
    }

    pub async fn extension_dirs(&self) -> (PathBuf, PathBuf) {
        let rt = self.inner.read().await;
        (rt.extension_dir.clone(), rt.firefox_extension_dir.clone())
    }
}

/// Resolves the clean user-accessible directory where the ready-to-load browser extension is synced.
pub fn resolve_extension_dir(app_data_dir: &Path) -> PathBuf {
    #[cfg(target_os = "windows")]
    {
        if !debrid_core::is_windows_portable_mode() {
            if let Ok(local_app) = std::env::var("LOCALAPPDATA") {
                let trimmed = local_app.trim();
                if !trimmed.is_empty() {
                    return PathBuf::from(trimmed)
                        .join("DebridRelay")
                        .join("browser-extension");
                }
            }
        }
    }
    app_data_dir.join("browser-extension")
}

// Embedded MV3 extension assets (zero extra bundle config needed across Windows & Linux!)
#[cfg(not(any(target_os = "android", target_os = "ios")))]
const EXT_MANIFEST_CHROMIUM: &str = include_str!("../../browser-extension/manifest.json");
#[cfg(not(any(target_os = "android", target_os = "ios")))]
const EXT_MANIFEST_FIREFOX: &str = include_str!("../../browser-extension/manifest.firefox.json");
#[cfg(not(any(target_os = "android", target_os = "ios")))]
const EXT_BACKGROUND_JS: &str = include_str!("../../browser-extension/background.js");
#[cfg(not(any(target_os = "android", target_os = "ios")))]
const EXT_MEDIA_HOOK_JS: &str = include_str!("../../browser-extension/media-hook.js");
#[cfg(not(any(target_os = "android", target_os = "ios")))]
const EXT_PAGE_JS: &str = include_str!("../../browser-extension/page.js");
#[cfg(not(any(target_os = "android", target_os = "ios")))]
const EXT_CONTENT_JS: &str = include_str!("../../browser-extension/content.js");
#[cfg(not(any(target_os = "android", target_os = "ios")))]
const EXT_POPUP_HTML: &str = include_str!("../../browser-extension/popup.html");
#[cfg(not(any(target_os = "android", target_os = "ios")))]
const EXT_POPUP_CSS: &str = include_str!("../../browser-extension/popup.css");
#[cfg(not(any(target_os = "android", target_os = "ios")))]
const EXT_POPUP_JS: &str = include_str!("../../browser-extension/popup.js");
#[cfg(not(any(target_os = "android", target_os = "ios")))]
const EXT_ICON_16: &[u8] = include_bytes!("../../browser-extension/icons/icon16.png");
#[cfg(not(any(target_os = "android", target_os = "ios")))]
const EXT_ICON_32: &[u8] = include_bytes!("../../browser-extension/icons/icon32.png");
#[cfg(not(any(target_os = "android", target_os = "ios")))]
const EXT_ICON_48: &[u8] = include_bytes!("../../browser-extension/icons/icon48.png");
#[cfg(not(any(target_os = "android", target_os = "ios")))]
const EXT_ICON_64: &[u8] = include_bytes!("../../browser-extension/icons/icon64.png");
#[cfg(not(any(target_os = "android", target_os = "ios")))]
const EXT_ICON_128: &[u8] = include_bytes!("../../browser-extension/icons/icon128.png");

/// Writes/updates the ready-to-load browser extension files (both Chromium & Firefox variants)
/// along with the auto-paired `bridge-config.json` so users never have to paste tokens manually.
#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub fn sync_extension_files(extension_dir: &Path, port: u16, token: &str) -> std::io::Result<()> {
    let effective_port = if port >= 1024 {
        port
    } else {
        DEFAULT_BROWSER_BRIDGE_PORT
    };
    let config_json = serde_json::to_string_pretty(&serde_json::json!({
        "port": effective_port,
        "token": token,
    }))
    .unwrap_or_else(|_| format!("{{\"port\":{effective_port},\"token\":\"\"}}"));

    let write_variant = |dir: &Path, manifest: &str| -> std::io::Result<()> {
        let icons_dir = dir.join("icons");
        std::fs::create_dir_all(&icons_dir)?;
        std::fs::write(dir.join("manifest.json"), manifest.as_bytes())?;
        std::fs::write(dir.join("background.js"), EXT_BACKGROUND_JS.as_bytes())?;
        std::fs::write(dir.join("media-hook.js"), EXT_MEDIA_HOOK_JS.as_bytes())?;
        std::fs::write(dir.join("page.js"), EXT_PAGE_JS.as_bytes())?;
        std::fs::write(dir.join("content.js"), EXT_CONTENT_JS.as_bytes())?;
        std::fs::write(dir.join("popup.html"), EXT_POPUP_HTML.as_bytes())?;
        std::fs::write(dir.join("popup.css"), EXT_POPUP_CSS.as_bytes())?;
        std::fs::write(dir.join("popup.js"), EXT_POPUP_JS.as_bytes())?;
        std::fs::write(dir.join("bridge-config.json"), config_json.as_bytes())?;
        std::fs::write(icons_dir.join("icon16.png"), EXT_ICON_16)?;
        std::fs::write(icons_dir.join("icon32.png"), EXT_ICON_32)?;
        std::fs::write(icons_dir.join("icon48.png"), EXT_ICON_48)?;
        std::fs::write(icons_dir.join("icon64.png"), EXT_ICON_64)?;
        std::fs::write(icons_dir.join("icon128.png"), EXT_ICON_128)?;
        Ok(())
    };

    write_variant(extension_dir, EXT_MANIFEST_CHROMIUM)?;
    write_variant(&extension_dir.join("firefox"), EXT_MANIFEST_FIREFOX)?;
    let _ = crate::native_host::register_native_messaging_hosts(extension_dir, effective_port, token);
    Ok(())
}

#[cfg(any(target_os = "android", target_os = "ios"))]
pub fn sync_extension_files(_extension_dir: &Path, _port: u16, _token: &str) -> std::io::Result<()> {
    Ok(())
}

#[cfg(any(target_os = "android", target_os = "ios"))]
pub fn spawn_bridge(_app: AppHandle, _state: BrowserBridgeState) {}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub fn spawn_bridge(app: AppHandle, state: BrowserBridgeState) {
    tauri::async_runtime::spawn(async move {
        let Some(engine) = app.try_state::<AppEngine>() else {
            return;
        };
        let (port, token) = match engine.ensure_browser_bridge_credentials().await {
            Ok(creds) => creds,
            Err(e) => {
                let mut rt = state.inner.write().await;
                rt.running = false;
                rt.error = Some(format!("Failed to initialize bridge credentials: {e}"));
                return;
            }
        };

        {
            let rt = state.inner.read().await;
            let _ = sync_extension_files(&rt.extension_dir, port, &token);
        }

        let bind_addr = format!("127.0.0.1:{port}");
        let listener = match tokio::net::TcpListener::bind(&bind_addr).await {
            Ok(l) => {
                let mut rt = state.inner.write().await;
                rt.running = true;
                rt.port = port;
                rt.error = None;
                tracing::info!("Browser integration bridge listening on http://{bind_addr}");
                l
            }
            Err(e) => {
                let mut rt = state.inner.write().await;
                rt.running = false;
                rt.port = port;
                rt.error = Some(format!("Port {port} unavailable: {e}"));
                tracing::warn!("Browser bridge failed to bind {bind_addr}: {e}");
                return;
            }
        };

        loop {
            let Ok((socket, _peer)) = listener.accept().await else {
                tokio::time::sleep(std::time::Duration::from_millis(100)).await;
                continue;
            };
            let app_clone = app.clone();
            tokio::spawn(async move {
                let _ = tokio::time::timeout(
                    std::time::Duration::from_secs(30),
                    handle_connection(socket, app_clone),
                )
                .await;
            });
        }
    });
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
mod server {
    use std::collections::HashMap;

    use serde::Deserialize;
    use tauri::{AppHandle, Emitter, Manager};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpStream;

    use debrid_core::AppEngine;

    use super::{
        BrowserBridgeState, BrowserCapturedEvent, BrowserConfirmDownloadEvent, BrowserNoticeEvent,
        BrowserPairRequestEvent, PairDecision,
    };

    enum FinalizeOutcome {
        PendingConfirm { name: String, duplicate: bool },
        Started { id: String, name: String },
        Error(String),
    }

    #[allow(clippy::too_many_arguments)]
    async fn finalize_browser_download(
        app: &AppHandle,
        engine: &AppEngine,
        settings: &debrid_core::models::AppSettings,
        url: String,
        filename: Option<String>,
        file_size: Option<u64>,
        headers_opt: Option<HashMap<String, String>>,
        source_provider: Option<debrid_core::models::DebridProviderKind>,
    ) -> FinalizeOutcome {
        let snap = engine.get_downloads_snapshot().await;
        let duplicate_found =
            has_existing_download_duplicate(&snap.tasks, &url, filename.as_deref());
        let should_prompt_ui = settings.ask_save_location || duplicate_found;

        if should_prompt_ui {
            let display_name = filename.clone().unwrap_or_else(|| {
                url.split('?')
                    .next()
                    .and_then(|u| u.rsplit('/').next())
                    .filter(|s| !s.is_empty())
                    .unwrap_or("Download")
                    .to_string()
            });
            let _ = app.emit(
                "browser:confirm-download",
                &BrowserConfirmDownloadEvent {
                    url,
                    filename,
                    file_size,
                    headers: headers_opt,
                    source_provider,
                },
            );
            if let Some(win) = app.get_webview_window("main") {
                let _ = win.unminimize();
                let _ = win.show();
                let _ = win.set_focus();
            }
            return FinalizeOutcome::PendingConfirm {
                name: display_name,
                duplicate: duplicate_found,
            };
        }

        match engine
            .enqueue_direct_download_with_provider(
                url,
                filename,
                None,
                source_provider,
                None,
                None,
                headers_opt,
            )
            .await
        {
            Ok(task) => {
                let _ = app.emit(
                    "browser:captured",
                    &BrowserCapturedEvent {
                        id: task.id.clone(),
                        name: task.name.clone(),
                        host: task.remote_host.clone(),
                    },
                );
                if settings.browser_bring_to_front {
                    if let Some(win) = app.get_webview_window("main") {
                        let _ = win.unminimize();
                        let _ = win.show();
                        let _ = win.set_focus();
                    }
                }
                FinalizeOutcome::Started {
                    id: task.id,
                    name: task.name,
                }
            }
            Err(e) => FinalizeOutcome::Error(e.to_string()),
        }
    }

    fn normalize_dup_filename(raw: &str) -> String {
        let trimmed = raw.trim().to_ascii_lowercase();
        if trimmed.is_empty() {
            return String::new();
        }
        // Strip trailing " (1)", " (2)" collision suffix before extension
        let (stem, ext) = match trimmed.rsplit_once('.') {
            Some((s, e)) if !s.is_empty() && e.len() <= 8 => (s, format!(".{e}")),
            _ => (trimmed.as_str(), String::new()),
        };
        let clean_stem = if let Some(open) = stem.rfind(" (") {
            let tail = &stem[open + 2..];
            if let Some(num) = tail.strip_suffix(')') {
                if !num.is_empty() && num.chars().all(|c| c.is_ascii_digit()) {
                    stem[..open].trim()
                } else {
                    stem
                }
            } else {
                stem
            }
        } else {
            stem
        };
        format!("{clean_stem}{ext}")
    }

    fn is_audio_ext(name: &str) -> bool {
        let lower = name.trim().to_ascii_lowercase();
        lower.ends_with(".mp3") || lower.ends_with(".m4a") || lower.ends_with(".flac") || lower.ends_with(".ogg")
    }

    fn has_existing_download_duplicate(
        tasks: &[debrid_core::models::DownloadTask],
        url: &str,
        filename: Option<&str>,
    ) -> bool {
        use debrid_core::models::DownloadStatus;
        let url_norm = url.trim().to_ascii_lowercase();
        let req_name = filename.map(normalize_dup_filename).unwrap_or_default();
        let req_audio = filename.map(is_audio_ext).unwrap_or(false);

        tasks.iter().any(|t| {
            if matches!(t.status, DownloadStatus::Failed | DownloadStatus::Cancelled) {
                return false;
            }
            if !url_norm.is_empty()
                && t.url.trim().to_ascii_lowercase() == url_norm
                && is_audio_ext(&t.name) == req_audio
            {
                return true;
            }
            if !req_name.is_empty()
                && req_name.len() >= 4
                && normalize_dup_filename(&t.name) == req_name
            {
                return true;
            }
            false
        })
    }

    const MAX_REQUEST_BYTES: usize = 256 * 1024;

    #[derive(Debug, Deserialize, Default)]
    struct BrowserPairPayload {
        #[serde(default)]
        browser: String,
    }

    #[derive(Debug, Deserialize)]
    struct BrowserDownloadPayload {
        url: String,
        #[serde(default)]
        filename: Option<String>,
        #[serde(default)]
        referrer: Option<String>,
        #[serde(default)]
        user_agent: Option<String>,
        #[serde(default)]
        cookies: Option<String>,
        #[serde(default)]
        headers: Option<HashMap<String, String>>,
        #[serde(default)]
        file_size: Option<u64>,
    }

    #[derive(Debug, Deserialize)]
    struct BrowserMagnetPayload {
        url: String,
    }

    #[derive(Debug, Deserialize)]
    struct BrowserDownloadActionPayload {
        action: String,
        #[serde(default)]
        id: Option<String>,
    }

    #[derive(Debug, Deserialize)]
    struct BrowserBatchDownloadPayload {
        items: Vec<BrowserDownloadPayload>,
    }

    #[derive(Debug, Deserialize, Default)]
    struct BrowserOpenAppPayload {
        #[serde(default)]
        tab: Option<String>,
    }

    fn ct_eq(a: &str, b: &str) -> bool {
        let ab = a.as_bytes();
        let bb = b.as_bytes();
        if ab.len() != bb.len() || ab.is_empty() {
            return false;
        }
        let mut diff = 0u8;
        for (&x, &y) in ab.iter().zip(bb.iter()) {
            diff |= x ^ y;
        }
        diff == 0
    }

    fn allowed_origin(origin: Option<&str>) -> Option<&str> {
        let Some(raw) = origin else {
            return None;
        };
        let lower = raw.trim().to_ascii_lowercase();
        if lower.starts_with("chrome-extension://")
            || lower.starts_with("moz-extension://")
            || lower.starts_with("extension://")
        {
            Some(raw.trim())
        } else {
            None
        }
    }

    async fn write_response(
        socket: &mut TcpStream,
        status: u16,
        reason: &str,
        body: &str,
        cors_origin: Option<&str>,
    ) {
        let mut hdr = format!(
            "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n",
            body.len()
        );
        if let Some(orig) = cors_origin {
            hdr.push_str(&format!(
                "Access-Control-Allow-Origin: {orig}\r\nAccess-Control-Allow-Methods: GET, POST, OPTIONS\r\nAccess-Control-Allow-Headers: Content-Type, X-DebridRelay-Token\r\nVary: Origin\r\n"
            ));
        }
        hdr.push_str("\r\n");
        let _ = socket.write_all(hdr.as_bytes()).await;
        if !body.is_empty() {
            let _ = socket.write_all(body.as_bytes()).await;
        }
        let _ = socket.flush().await;
    }

    pub async fn handle_connection(mut socket: TcpStream, app: AppHandle) {
        let mut buf = Vec::with_capacity(4096);
        let mut tmp = [0u8; 4096];
        let mut header_end: Option<usize> = None;
        let mut content_length: usize = 0;

        loop {
            let n = match socket.read(&mut tmp).await {
                Ok(0) => break,
                Ok(n) => n,
                Err(_) => return,
            };
            if buf.len().saturating_add(n) > MAX_REQUEST_BYTES {
                write_response(
                    &mut socket,
                    413,
                    "Payload Too Large",
                    r#"{"ok":false,"error":"Payload too large"}"#,
                    None,
                )
                .await;
                return;
            }
            buf.extend_from_slice(&tmp[..n]);

            if header_end.is_none() {
                if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                    header_end = Some(pos + 4);
                    let hdr_text = String::from_utf8_lossy(&buf[..pos]);
                    for line in hdr_text.lines().skip(1) {
                        if let Some((k, v)) = line.split_once(':') {
                            if k.trim().eq_ignore_ascii_case("content-length") {
                                content_length = v.trim().parse::<usize>().unwrap_or(0);
                            }
                        }
                    }
                    if content_length > MAX_REQUEST_BYTES {
                        write_response(
                            &mut socket,
                            413,
                            "Payload Too Large",
                            r#"{"ok":false,"error":"Payload too large"}"#,
                            None,
                        )
                        .await;
                        return;
                    }
                }
            }

            if let Some(end) = header_end {
                if buf.len() >= end.saturating_add(content_length) {
                    break;
                }
            }
        }

        let Some(end) = header_end else {
            return;
        };

        let head_str = String::from_utf8_lossy(&buf[..end - 4]);
        let mut lines = head_str.lines();
        let Some(req_line) = lines.next() else {
            return;
        };
        let mut parts = req_line.split_whitespace();
        let method = parts.next().unwrap_or("");
        let raw_path = parts.next().unwrap_or("/");
        let path = raw_path.split('?').next().unwrap_or(raw_path);

        let mut headers = HashMap::<String, String>::new();
        for line in lines {
            if let Some((k, v)) = line.split_once(':') {
                headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
            }
        }

        // Strict Origin check: block all web-page origins (`http://`, `https://`) from hitting localhost!
        let raw_origin = headers.get("origin").map(|s| s.as_str());
        if let Some(orig) = raw_origin {
            if allowed_origin(Some(orig)).is_none() {
                write_response(
                    &mut socket,
                    403,
                    "Forbidden",
                    r#"{"ok":false,"error":"Web origins are not permitted"}"#,
                    None,
                )
                .await;
                return;
            }
        }
        let cors_origin = allowed_origin(raw_origin);

        if method.eq_ignore_ascii_case("OPTIONS") {
            write_response(&mut socket, 204, "No Content", "", cors_origin).await;
            return;
        }

        let Some(engine) = app.try_state::<AppEngine>() else {
            write_response(
                &mut socket,
                503,
                "Service Unavailable",
                r#"{"ok":false,"error":"Engine unavailable"}"#,
                cors_origin,
            )
            .await;
            return;
        };

        let settings = engine.get_settings().unwrap_or_default();
        let body_slice = &buf[end..buf.len().min(end + content_length)];

        // One-click pairing flow for store-installed extensions (read-only package without pre-baked token).
        // Strictly restricted to `chrome-extension://` / `moz-extension://` / `extension://` origins AND
        // requires explicit user click on "Allow" inside the DebridRelay desktop window!
        if path == "/api/v1/pair/request" && method.eq_ignore_ascii_case("POST") {
            let Some(orig) = cors_origin else {
                write_response(
                    &mut socket,
                    403,
                    "Forbidden",
                    r#"{"ok":false,"error":"Extension origin required for pairing"}"#,
                    None,
                )
                .await;
                return;
            };
            if !settings.browser_integration_enabled {
                write_response(
                    &mut socket,
                    503,
                    "Service Unavailable",
                    r#"{"ok":false,"error":"Browser integration is disabled in DebridRelay"}"#,
                    cors_origin,
                )
                .await;
                return;
            }
            let Some(bridge) = app.try_state::<BrowserBridgeState>() else {
                write_response(
                    &mut socket,
                    503,
                    "Service Unavailable",
                    r#"{"ok":false,"error":"Bridge state unavailable"}"#,
                    cors_origin,
                )
                .await;
                return;
            };
            let payload: BrowserPairPayload =
                serde_json::from_slice(body_slice).unwrap_or_default();
            let (request_id, browser_label, auto_approved) = bridge
                .create_pair_request(orig.to_string(), payload.browser)
                .await;
            if !auto_approved {
                let _ = app.emit(
                    "browser:pair-request",
                    &BrowserPairRequestEvent {
                        request_id: request_id.clone(),
                        browser: browser_label,
                        origin: orig.to_string(),
                    },
                );
                if let Some(win) = app.get_webview_window("main") {
                    let _ = win.unminimize();
                    let _ = win.show();
                    let _ = win.set_focus();
                }
            }
            let resp = serde_json::json!({
                "ok": true,
                "request_id": request_id,
                "status": if auto_approved { "approved" } else { "pending" },
            })
            .to_string();
            write_response(&mut socket, 200, "OK", &resp, cors_origin).await;
            return;
        }

        if path == "/api/v1/pair/poll" && method.eq_ignore_ascii_case("GET") {
            // Note: Web origins (`http://`, `https://`) were already rejected with 403 above.
            // Chromium MV3 service workers with `host_permissions` omit the `Origin` header on
            // simple `GET` requests, so we authenticate the poll via the unguessable 256-bit
            // one-time `request_id` (and also verify `Origin` whenever the browser sends it).
            let query = raw_path.split_once('?').map(|(_, q)| q).unwrap_or("");
            let req_id = query
                .split('&')
                .find_map(|pair| pair.strip_prefix("id="))
                .unwrap_or("")
                .trim();
            if req_id.len() < 16 {
                write_response(
                    &mut socket,
                    400,
                    "Bad Request",
                    r#"{"ok":false,"error":"Missing pair request id"}"#,
                    cors_origin,
                )
                .await;
                return;
            }
            let Some(bridge) = app.try_state::<BrowserBridgeState>() else {
                write_response(
                    &mut socket,
                    503,
                    "Service Unavailable",
                    r#"{"ok":false,"error":"Bridge state unavailable"}"#,
                    cors_origin,
                )
                .await;
                return;
            };
            let resp = match bridge.poll_pair_request(req_id, cors_origin).await {
                PairDecision::Pending => serde_json::json!({
                    "ok": true,
                    "status": "pending",
                }),
                PairDecision::Approved => serde_json::json!({
                    "ok": true,
                    "status": "approved",
                    "token": settings.browser_bridge_token,
                    "port": settings.browser_bridge_port,
                }),
                PairDecision::Denied => serde_json::json!({
                    "ok": true,
                    "status": "denied",
                }),
            }
            .to_string();
            write_response(&mut socket, 200, "OK", &resp, cors_origin).await;
            return;
        }

        let supplied_token = headers
            .get("x-debridrelay-token")
            .map(|s| s.as_str())
            .unwrap_or("");
        if !ct_eq(supplied_token, settings.browser_bridge_token.trim()) {
            write_response(
                &mut socket,
                401,
                "Unauthorized",
                r#"{"ok":false,"error":"Invalid pairing token","needs_pair":true,"app":"DebridRelay"}"#,
                cors_origin,
            )
            .await;
            return;
        }

        if let Some(bridge) = app.try_state::<BrowserBridgeState>() {
            bridge.mark_client_seen(&app).await;
        }

        match (method, path) {
            ("GET", "/api/v1/ping") => {
                let snap = engine.get_downloads_snapshot().await;
                let resp = serde_json::json!({
                    "ok": true,
                    "app": "DebridRelay",
                    "version": env!("CARGO_PKG_VERSION"),
                    "enabled": settings.browser_integration_enabled,
                    "active_downloads": snap.active_count,
                    "total_speed_bps": snap.total_speed_bytes_per_sec,
                })
                .to_string();
                write_response(&mut socket, 200, "OK", &resp, cors_origin).await;
            }
            ("POST", "/api/v1/download") => {
                if !settings.browser_integration_enabled {
                    write_response(
                        &mut socket,
                        503,
                        "Service Unavailable",
                        r#"{"ok":false,"error":"Browser integration is disabled in DebridRelay"}"#,
                        cors_origin,
                    )
                    .await;
                    return;
                }
                let payload: BrowserDownloadPayload = match serde_json::from_slice(body_slice) {
                    Ok(p) => p,
                    Err(e) => {
                        let resp = serde_json::json!({
                            "ok": false,
                            "error": format!("Invalid JSON payload: {e}"),
                        })
                        .to_string();
                        write_response(&mut socket, 400, "Bad Request", &resp, cors_origin).await;
                        return;
                    }
                };
                let trimmed_url = payload.url.trim().to_string();
                let lower_url = trimmed_url.to_ascii_lowercase();
                if !lower_url.starts_with("http://") && !lower_url.starts_with("https://") {
                    write_response(
                        &mut socket,
                        400,
                        "Bad Request",
                        r#"{"ok":false,"error":"Only http:// and https:// download URLs are supported"}"#,
                        cors_origin,
                    )
                    .await;
                    return;
                }

                let mut req_headers = payload.headers.unwrap_or_default();
                if let Some(cookies) = payload.cookies.filter(|s| !s.trim().is_empty()) {
                    req_headers.insert("cookie".into(), cookies);
                }
                if let Some(referer) = payload.referrer.filter(|s| !s.trim().is_empty()) {
                    req_headers.insert("referer".into(), referer);
                }
                if let Some(ua) = payload.user_agent.filter(|s| !s.trim().is_empty()) {
                    req_headers.insert("user-agent".into(), ua);
                }
                let headers_opt = if req_headers.is_empty() {
                    None
                } else {
                    Some(req_headers)
                };

                let mut clean_name = payload
                    .filename
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty());

                // Automatic Debrid unrestrict for known file hosters (Rapidgator, 1fichier, Mega,
                // Nitroflare, Katfile, DDownload, etc.) so right-clicking or capturing a hoster
                // link in Firefox/Chrome unlocks the real file instead of saving an HTML page.
                let mut resolved_url = trimmed_url;
                let mut effective_headers = headers_opt;
                let mut resolved_provider: Option<debrid_core::models::DebridProviderKind> = None;

                if debrid_core::is_debrid_hoster_url(&resolved_url) {
                    let has_account = !engine.list_accounts().unwrap_or_default().is_empty();
                    if !has_account {
                        let msg = "Connect a Debrid account (AllDebrid, Real-Debrid, TorBox, or Premiumize) in Settings to unlock file hoster links.";
                        let _ = app.emit(
                            "browser:notice",
                            &BrowserNoticeEvent {
                                level: "error".into(),
                                title: "Debrid account required".into(),
                                detail: msg.into(),
                            },
                        );
                        let resp = serde_json::json!({
                            "ok": false,
                            "error": msg,
                        })
                        .to_string();
                        write_response(&mut socket, 400, "Bad Request", &resp, cors_origin).await;
                        return;
                    }

                    // Run unlock in a background task with a 2.2s fast-path window so already-installed
                    // v2.0.2 extensions (3s HTTP timeout) never time out on slower Debrid API calls.
                    let (tx, rx) = tokio::sync::oneshot::channel();
                    let app_bg = app.clone();
                    let settings_bg = settings.clone();
                    let hoster_url_bg = resolved_url.clone();
                    let fallback_name_bg = clean_name.clone();
                    let file_size_bg = payload.file_size;

                    tokio::spawn(async move {
                        let Some(eng) = app_bg.try_state::<AppEngine>() else {
                            return;
                        };
                        let res = eng.resolve_hoster_for_download(&hoster_url_bg).await;
                        // If the HTTP handler is still waiting, hand the result straight back.
                        // Otherwise (slow API > 2.2s), finish seamlessly in the background!
                        if let Err(res) = tx.send(res) {
                            match res {
                                Ok(debrid_core::ResolvedBrowserHoster::DirectUrl {
                                    url,
                                    filename,
                                    provider,
                                }) => {
                                    let chosen_name = filename.or(fallback_name_bg);
                                    if let FinalizeOutcome::Error(err) = finalize_browser_download(
                                        &app_bg,
                                        &eng,
                                        &settings_bg,
                                        url,
                                        chosen_name,
                                        file_size_bg,
                                        None,
                                        Some(provider),
                                    )
                                    .await
                                    {
                                        let _ = app_bg.emit(
                                            "browser:notice",
                                            &BrowserNoticeEvent {
                                                level: "error".into(),
                                                title: "Download failed".into(),
                                                detail: err,
                                            },
                                        );
                                    }
                                }
                                Ok(debrid_core::ResolvedBrowserHoster::QueuedInCloud {
                                    name,
                                    provider,
                                    ..
                                }) => {
                                    let _ = app_bg.emit(
                                        "browser:notice",
                                        &BrowserNoticeEvent {
                                            level: "info".into(),
                                            title: format!(
                                                "Sent to {} Cloud",
                                                provider.display_name()
                                            ),
                                            detail: name,
                                        },
                                    );
                                }
                                Err(e) => {
                                    let _ = app_bg.emit(
                                        "browser:notice",
                                        &BrowserNoticeEvent {
                                            level: "error".into(),
                                            title: "Could not unlock hoster link".into(),
                                            detail: e.to_string(),
                                        },
                                    );
                                }
                            }
                        }
                    });

                    match tokio::time::timeout(std::time::Duration::from_millis(2200), rx).await {
                        Ok(Ok(Ok(debrid_core::ResolvedBrowserHoster::DirectUrl {
                            url,
                            filename,
                            provider,
                        }))) => {
                            resolved_url = url;
                            if filename.is_some() {
                                clean_name = filename;
                            }
                            effective_headers = None;
                            resolved_provider = Some(provider);
                        }
                        Ok(Ok(Ok(debrid_core::ResolvedBrowserHoster::QueuedInCloud {
                            item_id,
                            name,
                            provider,
                        }))) => {
                            let _ = app.emit(
                                "browser:notice",
                                &BrowserNoticeEvent {
                                    level: "info".into(),
                                    title: format!("Sent to {} Cloud", provider.display_name()),
                                    detail: name.clone(),
                                },
                            );
                            let resp = serde_json::json!({
                                "ok": true,
                                "id": item_id,
                                "name": name,
                                "cloud_queued": true,
                            })
                            .to_string();
                            write_response(&mut socket, 200, "OK", &resp, cors_origin).await;
                            return;
                        }
                        Ok(Ok(Err(e))) => {
                            let err_msg = e.to_string();
                            let _ = app.emit(
                                "browser:notice",
                                &BrowserNoticeEvent {
                                    level: "error".into(),
                                    title: "Could not unlock hoster link".into(),
                                    detail: err_msg.clone(),
                                },
                            );
                            let resp = serde_json::json!({
                                "ok": false,
                                "error": err_msg,
                            })
                            .to_string();
                            write_response(
                                &mut socket,
                                422,
                                "Unprocessable Entity",
                                &resp,
                                cors_origin,
                            )
                            .await;
                            return;
                        }
                        Err(_) => {
                            // Still unlocking in background — return quickly so extension doesn't time out.
                            let resp = serde_json::json!({
                                "ok": true,
                                "pending_confirm": true,
                                "unlocking": true,
                                "name": clean_name.unwrap_or_else(|| "Unlocking via Debrid…".to_string()),
                            })
                            .to_string();
                            write_response(&mut socket, 200, "OK", &resp, cors_origin).await;
                            return;
                        }
                        Ok(Err(_)) => {
                            write_response(
                                &mut socket,
                                500,
                                "Internal Server Error",
                                r#"{"ok":false,"error":"Hoster unlock worker closed unexpectedly"}"#,
                                cors_origin,
                            )
                            .await;
                            return;
                        }
                    }
                }

                match finalize_browser_download(
                    &app,
                    &engine,
                    &settings,
                    resolved_url,
                    clean_name,
                    payload.file_size,
                    effective_headers,
                    resolved_provider,
                )
                .await
                {
                    FinalizeOutcome::PendingConfirm { name, duplicate } => {
                        let resp = serde_json::json!({
                            "ok": true,
                            "pending_confirm": true,
                            "duplicate": duplicate,
                            "name": name,
                        })
                        .to_string();
                        write_response(&mut socket, 200, "OK", &resp, cors_origin).await;
                    }
                    FinalizeOutcome::Started { id, name } => {
                        let resp = serde_json::json!({
                            "ok": true,
                            "id": id,
                            "name": name,
                        })
                        .to_string();
                        write_response(&mut socket, 200, "OK", &resp, cors_origin).await;
                    }
                    FinalizeOutcome::Error(err) => {
                        let resp = serde_json::json!({
                            "ok": false,
                            "error": err,
                        })
                        .to_string();
                        write_response(
                            &mut socket,
                            500,
                            "Internal Server Error",
                            &resp,
                            cors_origin,
                        )
                        .await;
                    }
                }
            }
            ("POST", "/api/v1/magnet") => {
                if !settings.browser_integration_enabled {
                    write_response(
                        &mut socket,
                        503,
                        "Service Unavailable",
                        r#"{"ok":false,"error":"Browser integration is disabled in DebridRelay"}"#,
                        cors_origin,
                    )
                    .await;
                    return;
                }
                let payload: BrowserMagnetPayload = match serde_json::from_slice(body_slice) {
                    Ok(p) => p,
                    Err(e) => {
                        let resp = serde_json::json!({
                            "ok": false,
                            "error": format!("Invalid JSON payload: {e}"),
                        })
                        .to_string();
                        write_response(&mut socket, 400, "Bad Request", &resp, cors_origin).await;
                        return;
                    }
                };
                let raw_url = payload.url.trim().to_string();
                let lower = raw_url.to_ascii_lowercase();
                if !lower.starts_with("magnet:?")
                    && !lower.starts_with("http://")
                    && !lower.starts_with("https://")
                {
                    write_response(
                        &mut socket,
                        400,
                        "Bad Request",
                        r#"{"ok":false,"error":"Unsupported link scheme"}"#,
                        cors_origin,
                    )
                    .await;
                    return;
                }

                let intake = crate::ExternalIntake {
                    kind: "magnet".into(),
                    value: raw_url,
                    file_name: None,
                    data_base64: None,
                };
                if let Some(pending) = app.try_state::<crate::PendingIntake>() {
                    if let Ok(mut g) = pending.0.lock() {
                        g.push(intake.clone());
                    }
                }
                let _ = app.emit("app:external-intake", &vec![intake]);
                if let Some(win) = app.get_webview_window("main") {
                    let _ = win.unminimize();
                    let _ = win.show();
                    let _ = win.set_focus();
                }
                write_response(&mut socket, 200, "OK", r#"{"ok":true}"#, cors_origin).await;
            }
            ("GET", "/api/v1/downloads") => {
                use debrid_core::models::DownloadStatus;

                let snap = engine.get_downloads_snapshot().await;
                let mut tasks = snap.tasks;
                let active_count = tasks
                    .iter()
                    .filter(|t| {
                        matches!(
                            t.status,
                            DownloadStatus::Downloading
                                | DownloadStatus::Starting
                                | DownloadStatus::Queued
                                | DownloadStatus::Paused
                        )
                    })
                    .count();
                let completed_count = tasks
                    .iter()
                    .filter(|t| matches!(t.status, DownloadStatus::Completed))
                    .count();
                let failed_count = tasks
                    .iter()
                    .filter(|t| {
                        matches!(t.status, DownloadStatus::Failed | DownloadStatus::Cancelled)
                    })
                    .count();
                let total_count = tasks.len();

                let rank = |s: &DownloadStatus| -> u8 {
                    match s {
                        DownloadStatus::Downloading => 0,
                        DownloadStatus::Starting => 1,
                        DownloadStatus::Queued => 2,
                        DownloadStatus::Paused => 3,
                        DownloadStatus::Failed | DownloadStatus::Cancelled => 4,
                        DownloadStatus::Completed => 5,
                    }
                };
                tasks.sort_by(|a, b| {
                    rank(&a.status)
                        .cmp(&rank(&b.status))
                        .then_with(|| b.created_at.cmp(&a.created_at))
                });
                tasks.truncate(50);

                let compact_tasks: Vec<serde_json::Value> = tasks
                    .into_iter()
                    .map(|t| {
                        serde_json::json!({
                            "id": t.id,
                            "name": t.name,
                            "status": t.status,
                            "downloaded_bytes": t.downloaded_bytes,
                            "total_bytes": t.total_bytes,
                            "speed_bytes_per_sec": t.speed_bytes_per_sec,
                            "eta_seconds": t.eta_seconds,
                            "error": t.error,
                            "remote_host": t.remote_host,
                            "source_provider": t.source_provider,
                            "file_path": t.file_path,
                            "created_at": t.created_at,
                            "completed_at": t.completed_at,
                        })
                    })
                    .collect();

                let resp = serde_json::json!({
                    "ok": true,
                    "total_speed_bps": snap.total_speed_bytes_per_sec,
                    "counts": {
                        "all": total_count,
                        "active": active_count,
                        "completed": completed_count,
                        "failed": failed_count,
                    },
                    "tasks": compact_tasks,
                })
                .to_string();
                write_response(&mut socket, 200, "OK", &resp, cors_origin).await;
            }
            ("POST", "/api/v1/downloads/action") => {
                let payload: BrowserDownloadActionPayload = match serde_json::from_slice(body_slice) {
                    Ok(p) => p,
                    Err(e) => {
                        let resp = serde_json::json!({
                            "ok": false,
                            "error": format!("Invalid JSON payload: {e}"),
                        })
                        .to_string();
                        write_response(&mut socket, 400, "Bad Request", &resp, cors_origin).await;
                        return;
                    }
                };
                let act = payload.action.trim().to_ascii_lowercase();
                let res: Result<serde_json::Value, String> = match act.as_str() {
                    "pause" => {
                        let id = payload.id.as_deref().unwrap_or("").trim();
                        engine
                            .pause_download(id)
                            .await
                            .map(|_| serde_json::json!({"ok": true}))
                            .map_err(|e| e.to_string())
                    }
                    "resume" => {
                        let id = payload.id.as_deref().unwrap_or("").trim();
                        engine
                            .resume_download(id)
                            .await
                            .map(|_| serde_json::json!({"ok": true}))
                            .map_err(|e| e.to_string())
                    }
                    "remove" => {
                        let id = payload.id.as_deref().unwrap_or("").trim();
                        engine
                            .remove_download(id, false)
                            .await
                            .map(|_| serde_json::json!({"ok": true}))
                            .map_err(|e| e.to_string())
                    }
                    "open" | "reveal" => {
                        let id = payload.id.as_deref().unwrap_or("").trim();
                        let snap = engine.get_downloads_snapshot().await;
                        match snap.tasks.into_iter().find(|t| t.id == id) {
                            Some(task) => {
                                let target_path = if task.file_path.trim().is_empty() {
                                    task.save_dir
                                } else {
                                    task.file_path
                                };
                                let io_res = if act == "open" {
                                    crate::commands::open_file_path(target_path)
                                } else {
                                    crate::commands::reveal_in_folder(target_path)
                                };
                                io_res.map(|_| serde_json::json!({"ok": true}))
                            }
                            None => Err("Download task not found".into()),
                        }
                    }
                    "clear_completed" => engine
                        .clear_completed_downloads()
                        .await
                        .map(|n| serde_json::json!({"ok": true, "cleared": n}))
                        .map_err(|e| e.to_string()),
                    "pause_all" => engine
                        .pause_all_downloads()
                        .await
                        .map(|n| serde_json::json!({"ok": true, "count": n}))
                        .map_err(|e| e.to_string()),
                    "resume_all" => engine
                        .resume_all_downloads()
                        .await
                        .map(|n| serde_json::json!({"ok": true, "count": n}))
                        .map_err(|e| e.to_string()),
                    _ => Err(format!("Unknown action: {act}")),
                };

                match res {
                    Ok(v) => write_response(&mut socket, 200, "OK", &v.to_string(), cors_origin).await,
                    Err(e) => {
                        let resp = serde_json::json!({"ok": false, "error": e}).to_string();
                        write_response(&mut socket, 400, "Bad Request", &resp, cors_origin).await;
                    }
                }
            }
            ("POST", "/api/v1/downloads/batch") => {
                if !settings.browser_integration_enabled {
                    write_response(
                        &mut socket,
                        503,
                        "Service Unavailable",
                        r#"{"ok":false,"error":"Browser integration is disabled in DebridRelay"}"#,
                        cors_origin,
                    )
                    .await;
                    return;
                }
                let payload: BrowserBatchDownloadPayload = match serde_json::from_slice(body_slice) {
                    Ok(p) => p,
                    Err(e) => {
                        let resp = serde_json::json!({
                            "ok": false,
                            "error": format!("Invalid JSON payload: {e}"),
                        })
                        .to_string();
                        write_response(&mut socket, 400, "Bad Request", &resp, cors_origin).await;
                        return;
                    }
                };
                let mut queued = 0usize;
                for item in payload.items.into_iter().take(100) {
                    let trimmed_url = item.url.trim().to_string();
                    let lower_url = trimmed_url.to_ascii_lowercase();
                    if !lower_url.starts_with("http://") && !lower_url.starts_with("https://") {
                        continue;
                    }
                    let mut req_headers = item.headers.unwrap_or_default();
                    if let Some(cookies) = item.cookies.filter(|s| !s.trim().is_empty()) {
                        req_headers.insert("cookie".into(), cookies);
                    }
                    if let Some(referer) = item.referrer.filter(|s| !s.trim().is_empty()) {
                        req_headers.insert("referer".into(), referer);
                    }
                    if let Some(ua) = item.user_agent.filter(|s| !s.trim().is_empty()) {
                        req_headers.insert("user-agent".into(), ua);
                    }
                    let headers_opt = if req_headers.is_empty() {
                        None
                    } else {
                        Some(req_headers)
                    };
                    let mut clean_name = item
                        .filename
                        .map(|s| s.trim().to_string())
                        .filter(|s| !s.is_empty());
                    let mut final_url = trimmed_url;
                    let mut final_headers = headers_opt;
                    let mut source_provider: Option<debrid_core::models::DebridProviderKind> = None;

                    if debrid_core::is_debrid_hoster_url(&final_url) {
                        match engine.resolve_hoster_for_download(&final_url).await {
                            Ok(debrid_core::ResolvedBrowserHoster::DirectUrl {
                                url,
                                filename,
                                provider,
                            }) => {
                                final_url = url;
                                if filename.is_some() {
                                    clean_name = filename;
                                }
                                final_headers = None;
                                source_provider = Some(provider);
                            }
                            Ok(debrid_core::ResolvedBrowserHoster::QueuedInCloud { .. }) => {
                                queued += 1;
                                continue;
                            }
                            Err(e) => {
                                tracing::warn!("Batch hoster unlock failed for {final_url}: {e}");
                                continue;
                            }
                        }
                    }

                    if engine
                        .enqueue_direct_download_with_provider(
                            final_url,
                            clean_name,
                            None,
                            source_provider,
                            None,
                            None,
                            final_headers,
                        )
                        .await
                        .is_ok()
                    {
                        queued += 1;
                    }
                }
                if queued > 0 && settings.browser_bring_to_front {
                    if let Some(win) = app.get_webview_window("main") {
                        let _ = win.unminimize();
                        let _ = win.show();
                        let _ = win.set_focus();
                    }
                    let _ = app.emit("browser:navigate-tab", "downloads");
                }
                let resp = serde_json::json!({
                    "ok": queued > 0,
                    "queued": queued,
                })
                .to_string();
                write_response(&mut socket, 200, "OK", &resp, cors_origin).await;
            }
            ("GET", "/api/v1/cloud") => {
                let accounts = engine.list_accounts().unwrap_or_default();
                let active = accounts
                    .iter()
                    .find(|a| a.is_active)
                    .or_else(|| accounts.first());
                let Some(acc) = active else {
                    write_response(
                        &mut socket,
                        200,
                        "OK",
                        r#"{"ok":false,"error":"No Debrid account connected"}"#,
                        cors_origin,
                    )
                    .await;
                    return;
                };
                let items_res = tokio::time::timeout(
                    std::time::Duration::from_secs(5),
                    engine.list_cloud_items(Some(&acc.id)),
                )
                .await;
                let items: Vec<serde_json::Value> = match items_res {
                    Ok(Ok(list)) => list
                        .into_iter()
                        .take(12)
                        .map(|it| {
                            serde_json::json!({
                                "id": it.id,
                                "name": it.name,
                                "size": it.size,
                                "download_ready": it.download_ready,
                                "cached": it.cached,
                                "files_count": it.files.len(),
                                "kind": it.kind,
                            })
                        })
                        .collect(),
                    _ => Vec::new(),
                };
                let resp = serde_json::json!({
                    "ok": true,
                    "provider": acc.provider_name,
                    "account_label": acc.label,
                    "items": items,
                })
                .to_string();
                write_response(&mut socket, 200, "OK", &resp, cors_origin).await;
            }
            ("POST", "/api/v1/app/open") => {
                let payload: BrowserOpenAppPayload =
                    serde_json::from_slice(body_slice).unwrap_or_default();
                if let Some(tab) = payload.tab.as_deref().map(str::trim) {
                    if matches!(
                        tab,
                        "home" | "search" | "cloud" | "downloads" | "watchlist" | "settings"
                    ) {
                        let _ = app.emit("browser:navigate-tab", tab);
                    }
                }
                if let Some(win) = app.get_webview_window("main") {
                    let _ = win.unminimize();
                    let _ = win.show();
                    let _ = win.set_focus();
                }
                write_response(&mut socket, 200, "OK", r#"{"ok":true}"#, cors_origin).await;
            }
            _ => {
                write_response(
                    &mut socket,
                    404,
                    "Not Found",
                    r#"{"ok":false,"error":"Unknown endpoint"}"#,
                    cors_origin,
                )
                .await;
            }
        }
    }
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
use server::handle_connection;
