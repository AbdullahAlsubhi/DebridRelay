//! Zero-click Browser Native Messaging host & cross-platform auto-registration.
//!
//! When Chrome, Edge, Brave, Opera, Vivaldi, or Firefox launches `debridrelay.exe`
//! via its registered `com.debridrelay.host` Native Messaging manifest, `main()`
//! detects the browser arguments *before* initializing Tauri/WebView2/SQLite and
//! enters [`run_stdio_host`].
//!
//! This gives DebridRelay:
//! - Zero-click, tokenless pairing for the Chrome Web Store & Firefox Add-ons extensions
//! - Optional auto-launch of DebridRelay when a download or magnet link is triggered while closed
//! - Zero extra binaries to ship in NSIS/MSI/AppImage/deb/rpm installers

use std::io::{self, Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

pub const NATIVE_HOST_NAME: &str = "com.debridrelay.host";
pub const OFFICIAL_CHROME_ORIGIN: &str =
    "chrome-extension://ppggmdhkdcnbcjfnggjhogpaaefllhja/";
pub const OFFICIAL_EDGE_ORIGIN: &str =
    "chrome-extension://pofiifdljmookcbibcbnapendocfoppg/";
pub const OFFICIAL_FIREFOX_ID: &str = "extension@debridrelay.app";

const MAX_NATIVE_MESSAGE_BYTES: usize = 4 * 1024 * 1024;
const WAKE_TIMEOUT: Duration = Duration::from_secs(12);

#[derive(Debug, Clone, Serialize, Deserialize)]
struct BridgeHostConfig {
    port: u16,
    token: String,
    exe: String,
}

/// Returns `true` when the process was invoked by a browser's Native Messaging host launcher.
pub fn should_run_as_native_host() -> bool {
    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        let lower = arg.trim().trim_matches('"').to_ascii_lowercase();
        if lower == "--native-host"
            || lower.starts_with("chrome-extension://")
            || lower == OFFICIAL_FIREFOX_ID
            || lower.ends_with("com.debridrelay.host.json")
            || lower.ends_with("com.debridrelay.host.firefox.json")
        {
            return true;
        }
    }
    false
}

/// Resolves the shared directory where `bridge-host.json` and the native host manifests live.
pub fn resolve_host_dir(extension_dir: Option<&Path>) -> PathBuf {
    if let Some(ext_dir) = extension_dir {
        if let Some(parent) = ext_dir.parent() {
            if !parent.as_os_str().is_empty() {
                return parent.to_path_buf();
            }
        }
    }
    #[cfg(target_os = "windows")]
    {
        if let Some(portable_dir) = debrid_core::windows_portable_data_dir() {
            return portable_dir;
        }
        if let Ok(local_app) = std::env::var("LOCALAPPDATA") {
            let trimmed = local_app.trim();
            if !trimmed.is_empty() {
                return PathBuf::from(trimmed).join("DebridRelay");
            }
        }
    }
    #[cfg(target_os = "macos")]
    {
        if let Ok(home) = std::env::var("HOME") {
            let trimmed = home.trim();
            if !trimmed.is_empty() {
                return PathBuf::from(trimmed)
                    .join("Library")
                    .join("Application Support")
                    .join("app.debridrelay.desktop");
            }
        }
    }
    #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
    {
        if let Ok(xdg) = std::env::var("XDG_DATA_HOME") {
            let trimmed = xdg.trim();
            if !trimmed.is_empty() {
                return PathBuf::from(trimmed).join("app.debridrelay.desktop");
            }
        }
        if let Ok(home) = std::env::var("HOME") {
            let trimmed = home.trim();
            if !trimmed.is_empty() {
                return PathBuf::from(trimmed)
                    .join(".local")
                    .join("share")
                    .join("app.debridrelay.desktop");
            }
        }
    }
    std::env::temp_dir().join("DebridRelay")
}

fn host_config_path(extension_dir: Option<&Path>) -> PathBuf {
    resolve_host_dir(extension_dir).join("bridge-host.json")
}

fn current_executable_for_host() -> Option<String> {
    #[cfg(target_os = "linux")]
    if let Ok(appimage) = std::env::var("APPIMAGE") {
        let trimmed = appimage.trim();
        if !trimmed.is_empty() && Path::new(trimmed).exists() {
            return Some(trimmed.to_string());
        }
    }
    let raw = std::env::current_exe().ok()?.to_string_lossy().to_string();
    let clean = raw.strip_prefix(r"\\?\").unwrap_or(&raw).to_string();
    if clean.is_empty() {
        None
    } else {
        Some(clean)
    }
}

/// Writes `bridge-host.json`, the Chromium & Firefox Native Messaging host manifests,
/// and registers them in per-user browser locations (zero admin rights required).
pub fn register_native_messaging_hosts(
    extension_dir: &Path,
    port: u16,
    token: &str,
) -> io::Result<()> {
    let host_dir = resolve_host_dir(Some(extension_dir));
    std::fs::create_dir_all(&host_dir)?;

    let exe_path = current_executable_for_host().unwrap_or_default();
    if exe_path.is_empty() {
        return Ok(());
    }

    let cfg = BridgeHostConfig {
        port,
        token: token.to_string(),
        exe: exe_path.clone(),
    };
    let cfg_bytes = serde_json::to_vec_pretty(&cfg).unwrap_or_default();
    let cfg_path = host_dir.join("bridge-host.json");
    std::fs::write(&cfg_path, &cfg_bytes)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&cfg_path, std::fs::Permissions::from_mode(0o600));
    }

    let chromium_manifest = serde_json::to_string_pretty(&json!({
        "name": NATIVE_HOST_NAME,
        "description": "DebridRelay Native Messaging Host",
        "path": exe_path,
        "type": "stdio",
        "allowed_origins": [OFFICIAL_CHROME_ORIGIN, OFFICIAL_EDGE_ORIGIN]
    }))
    .unwrap_or_default();

    let firefox_manifest = serde_json::to_string_pretty(&json!({
        "name": NATIVE_HOST_NAME,
        "description": "DebridRelay Native Messaging Host",
        "path": exe_path,
        "type": "stdio",
        "allowed_extensions": [OFFICIAL_FIREFOX_ID]
    }))
    .unwrap_or_default();

    let chromium_manifest_path = host_dir.join(format!("{NATIVE_HOST_NAME}.json"));
    let firefox_manifest_path = host_dir.join(format!("{NATIVE_HOST_NAME}.firefox.json"));
    std::fs::write(&chromium_manifest_path, chromium_manifest.as_bytes())?;
    std::fs::write(&firefox_manifest_path, firefox_manifest.as_bytes())?;

    #[cfg(target_os = "windows")]
    {
        let chromium_str = chromium_manifest_path.to_string_lossy().to_string();
        let firefox_str = firefox_manifest_path.to_string_lossy().to_string();
        let chromium_keys = [
            format!(r"Software\Google\Chrome\NativeMessagingHosts\{NATIVE_HOST_NAME}"),
            format!(r"Software\Microsoft\Edge\NativeMessagingHosts\{NATIVE_HOST_NAME}"),
            format!(r"Software\BraveSoftware\Brave-Browser\NativeMessagingHosts\{NATIVE_HOST_NAME}"),
            format!(r"Software\Chromium\NativeMessagingHosts\{NATIVE_HOST_NAME}"),
            format!(r"Software\Vivaldi\NativeMessagingHosts\{NATIVE_HOST_NAME}"),
        ];
        for key in &chromium_keys {
            let _ = write_hkcu_default_string(key, &chromium_str);
        }
        let mozilla_key = format!(r"Software\Mozilla\NativeMessagingHosts\{NATIVE_HOST_NAME}");
        let _ = write_hkcu_default_string(&mozilla_key, &firefox_str);
    }

    #[cfg(target_os = "linux")]
    {
        if let Ok(home) = std::env::var("HOME") {
            let home_path = PathBuf::from(home.trim());
            if !home.trim().is_empty() {
                let chromium_dirs = [
                    home_path.join(".config/google-chrome/NativeMessagingHosts"),
                    home_path.join(".config/chromium/NativeMessagingHosts"),
                    home_path.join(".config/BraveSoftware/Brave-Browser/NativeMessagingHosts"),
                    home_path.join(".config/microsoft-edge/NativeMessagingHosts"),
                    home_path.join(".config/vivaldi/NativeMessagingHosts"),
                ];
                let filename = format!("{NATIVE_HOST_NAME}.json");
                for dir in &chromium_dirs {
                    if std::fs::create_dir_all(dir).is_ok() {
                        let _ = std::fs::write(dir.join(&filename), chromium_manifest.as_bytes());
                    }
                }
                let ff_dir = home_path.join(".mozilla/native-messaging-hosts");
                if std::fs::create_dir_all(&ff_dir).is_ok() {
                    let _ = std::fs::write(ff_dir.join(&filename), firefox_manifest.as_bytes());
                }
            }
        }
    }

    #[cfg(target_os = "macos")]
    {
        if let Ok(home) = std::env::var("HOME") {
            let trimmed = home.trim();
            if !trimmed.is_empty() {
                let app_support = PathBuf::from(trimmed).join("Library/Application Support");
                let chromium_dirs = [
                    app_support.join("Google/Chrome/NativeMessagingHosts"),
                    app_support.join("Chromium/NativeMessagingHosts"),
                    app_support.join("BraveSoftware/Brave-Browser/NativeMessagingHosts"),
                    app_support.join("Microsoft Edge/NativeMessagingHosts"),
                    app_support.join("Vivaldi/NativeMessagingHosts"),
                    app_support.join("Arc/User Data/NativeMessagingHosts"),
                ];
                let filename = format!("{NATIVE_HOST_NAME}.json");
                for dir in &chromium_dirs {
                    if std::fs::create_dir_all(dir).is_ok() {
                        let _ = std::fs::write(dir.join(&filename), chromium_manifest.as_bytes());
                    }
                }
                let ff_dir = app_support.join("Mozilla/NativeMessagingHosts");
                if std::fs::create_dir_all(&ff_dir).is_ok() {
                    let _ = std::fs::write(ff_dir.join(&filename), firefox_manifest.as_bytes());
                }
            }
        }
    }

    Ok(())
}

#[cfg(target_os = "windows")]
fn write_hkcu_default_string(subkey: &str, value: &str) -> io::Result<()> {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;

    type Hkey = isize;
    const HKEY_CURRENT_USER: Hkey = -2147483647isize; // 0x80000001
    const KEY_WRITE: u32 = 0x20006;
    const REG_SZ: u32 = 1;

    #[link(name = "advapi32")]
    extern "system" {
        fn RegCreateKeyExW(
            hkey: Hkey,
            lp_sub_key: *const u16,
            reserved: u32,
            lp_class: *const u16,
            dw_options: u32,
            sam_desired: u32,
            lp_security_attributes: *const std::ffi::c_void,
            phk_result: *mut Hkey,
            lpdw_disposition: *mut u32,
        ) -> i32;
        fn RegSetValueExW(
            hkey: Hkey,
            lp_value_name: *const u16,
            reserved: u32,
            dw_type: u32,
            lp_data: *const u8,
            cb_data: u32,
        ) -> i32;
        fn RegCloseKey(hkey: Hkey) -> i32;
    }

    let subkey_w: Vec<u16> = OsStr::new(subkey).encode_wide().chain(Some(0)).collect();
    let value_w: Vec<u16> = OsStr::new(value).encode_wide().chain(Some(0)).collect();
    let mut hkey: Hkey = 0;
    let mut disposition: u32 = 0;

    unsafe {
        let rc = RegCreateKeyExW(
            HKEY_CURRENT_USER,
            subkey_w.as_ptr(),
            0,
            std::ptr::null(),
            0,
            KEY_WRITE,
            std::ptr::null(),
            &mut hkey,
            &mut disposition,
        );
        if rc != 0 {
            return Err(io::Error::from_raw_os_error(rc));
        }
        let byte_len = (value_w.len() * 2) as u32;
        let rc2 = RegSetValueExW(
            hkey,
            std::ptr::null(),
            0,
            REG_SZ,
            value_w.as_ptr() as *const u8,
            byte_len,
        );
        RegCloseKey(hkey);
        if rc2 != 0 {
            return Err(io::Error::from_raw_os_error(rc2));
        }
    }
    Ok(())
}

// ---- Stdio Native Messaging Loop ----

fn read_native_message<R: Read>(reader: &mut R) -> io::Result<Option<Value>> {
    let mut len_buf = [0u8; 4];
    match reader.read_exact(&mut len_buf) {
        Ok(()) => {}
        Err(e) if e.kind() == io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(e) => return Err(e),
    }
    let len = u32::from_le_bytes(len_buf) as usize;
    if len == 0 {
        return Ok(None);
    }
    if len > MAX_NATIVE_MESSAGE_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "Native message exceeds maximum size",
        ));
    }
    let mut body = vec![0u8; len];
    reader.read_exact(&mut body)?;
    let val: Value = serde_json::from_slice(&body)
        .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e.to_string()))?;
    Ok(Some(val))
}

fn write_native_message<W: Write>(writer: &mut W, value: &Value) -> io::Result<()> {
    let bytes = serde_json::to_vec(value)
        .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e.to_string()))?;
    let len = bytes.len() as u32;
    writer.write_all(&len.to_le_bytes())?;
    writer.write_all(&bytes)?;
    writer.flush()
}

fn load_host_config() -> Option<BridgeHostConfig> {
    let path = host_config_path(None);
    let raw = std::fs::read(&path).ok()?;
    serde_json::from_slice::<BridgeHostConfig>(&raw).ok()
}

fn spawn_desktop_app(cfg: Option<&BridgeHostConfig>) -> bool {
    let exe = cfg
        .map(|c| c.exe.clone())
        .filter(|s| !s.trim().is_empty() && Path::new(s).exists())
        .or_else(current_executable_for_host);
    let Some(exe_path) = exe else {
        return false;
    };
    let mut cmd = std::process::Command::new(&exe_path);
    cmd.stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const DETACHED_PROCESS: u32 = 0x0000_0008;
        const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
        cmd.creation_flags(DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP);
    }
    cmd.spawn().is_ok()
}

fn send_http_request(
    port: u16,
    token: &str,
    method: &str,
    path: &str,
    body: Option<&str>,
    io_timeout: Duration,
) -> Result<(u16, Value), String> {
    let addr: SocketAddr = format!("127.0.0.1:{port}")
        .parse()
        .map_err(|e: std::net::AddrParseError| e.to_string())?;
    let mut stream =
        TcpStream::connect_timeout(&addr, Duration::from_millis(600)).map_err(|e| e.to_string())?;
    let _ = stream.set_read_timeout(Some(io_timeout));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(3)));

    let body_bytes = body.unwrap_or("").as_bytes();
    let mut req = format!(
        "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nX-DebridRelay-Token: {token}\r\nConnection: close\r\n"
    );
    if !body_bytes.is_empty() || method == "POST" {
        req.push_str(&format!(
            "Content-Type: application/json\r\nContent-Length: {}\r\n",
            body_bytes.len()
        ));
    }
    req.push_str("\r\n");

    stream
        .write_all(req.as_bytes())
        .map_err(|e| e.to_string())?;
    if !body_bytes.is_empty() {
        stream.write_all(body_bytes).map_err(|e| e.to_string())?;
    }
    stream.flush().map_err(|e| e.to_string())?;

    let mut raw_resp = Vec::with_capacity(4096);
    stream
        .read_to_end(&mut raw_resp)
        .map_err(|e| e.to_string())?;

    let Some(split) = raw_resp.windows(4).position(|w| w == b"\r\n\r\n") else {
        return Err("Malformed HTTP response from DebridRelay".into());
    };
    let head = String::from_utf8_lossy(&raw_resp[..split]);
    let status = head
        .lines()
        .next()
        .and_then(|l| l.split_whitespace().nth(1))
        .and_then(|s| s.parse::<u16>().ok())
        .unwrap_or(500);
    let resp_body = &raw_resp[split + 4..];
    let parsed: Value = serde_json::from_slice(resp_body).unwrap_or_else(|_| {
        json!({
            "ok": (200..300).contains(&status),
            "raw": String::from_utf8_lossy(resp_body),
        })
    });
    Ok((status, parsed))
}

fn dispatch_native_request(msg: &Value) -> Value {
    let action = msg
        .get("action")
        .and_then(|v| v.as_str())
        .unwrap_or("ping")
        .trim();

    let default_wake = matches!(
        action,
        "download" | "batch_download" | "magnet" | "open_app"
    );
    let allow_wake = msg
        .get("wake")
        .and_then(|v| v.as_bool())
        .unwrap_or(default_wake);

    let (method, path, body_val, io_timeout): (&str, &str, Option<Value>, Duration) = match action
    {
        "ping" => ("GET", "/api/v1/ping", None, Duration::from_secs(2)),
        "downloads" => ("GET", "/api/v1/downloads", None, Duration::from_secs(3)),
        "cloud" => ("GET", "/api/v1/cloud", None, Duration::from_secs(6)),
        "download" => (
            "POST",
            "/api/v1/download",
            Some(msg.get("payload").cloned().unwrap_or_else(|| msg.clone())),
            Duration::from_secs(12),
        ),
        "batch_download" => (
            "POST",
            "/api/v1/downloads/batch",
            Some(msg.get("payload").cloned().unwrap_or_else(|| msg.clone())),
            Duration::from_secs(25),
        ),
        "download_action" => (
            "POST",
            "/api/v1/downloads/action",
            Some(msg.get("payload").cloned().unwrap_or_else(|| msg.clone())),
            Duration::from_secs(5),
        ),
        "magnet" => (
            "POST",
            "/api/v1/magnet",
            Some(msg.get("payload").cloned().unwrap_or_else(|| msg.clone())),
            Duration::from_secs(5),
        ),
        "open_app" => (
            "POST",
            "/api/v1/app/open",
            Some(msg.get("payload").cloned().unwrap_or_else(|| msg.clone())),
            Duration::from_secs(3),
        ),
        other => {
            return json!({
                "ok": false,
                "native_host": true,
                "error": format!("Unknown action: {other}"),
            });
        }
    };

    let body_str = body_val.map(|v| v.to_string());
    let mut cfg = load_host_config();
    let port = cfg.as_ref().map(|c| c.port).unwrap_or(45821);
    let token = cfg.as_ref().map(|c| c.token.as_str()).unwrap_or("");

    // Fast path: desktop app is already running
    if !token.is_empty() {
        if let Ok((status, mut data)) =
            send_http_request(port, token, method, path, body_str.as_deref(), io_timeout)
        {
            if let Some(obj) = data.as_object_mut() {
                obj.insert("native_host".into(), Value::Bool(true));
                obj.insert("http_status".into(), json!(status));
                obj.insert("port".into(), json!(port));
            }
            return data;
        }
    }

    if !allow_wake {
        return json!({
            "ok": false,
            "app_running": false,
            "native_host": true,
            "port": port,
            "error": "DebridRelay is not running",
        });
    }

    // Wake DebridRelay cleanly and wait until the local bridge is accepting requests
    if !spawn_desktop_app(cfg.as_ref()) {
        return json!({
            "ok": false,
            "app_running": false,
            "native_host": true,
            "error": "Could not start DebridRelay desktop app",
        });
    }

    let deadline = Instant::now() + WAKE_TIMEOUT;
    while Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(180));
        cfg = load_host_config().or(cfg);
        if let Some(ref c) = cfg {
            if !c.token.is_empty() {
                if let Ok((status, mut data)) = send_http_request(
                    c.port,
                    &c.token,
                    method,
                    path,
                    body_str.as_deref(),
                    io_timeout,
                ) {
                    if let Some(obj) = data.as_object_mut() {
                        obj.insert("native_host".into(), Value::Bool(true));
                        obj.insert("woke_app".into(), Value::Bool(true));
                        obj.insert("http_status".into(), json!(status));
                        obj.insert("port".into(), json!(c.port));
                    }
                    return data;
                }
            }
        }
    }

    json!({
        "ok": false,
        "app_running": false,
        "native_host": true,
        "error": "Timed out waiting for DebridRelay to start",
    })
}

/// Runs the Native Messaging stdin/stdout JSON frame loop until EOF.
pub fn run_stdio_host() {
    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut reader = io::BufReader::new(stdin.lock());
    let mut writer = stdout.lock();

    loop {
        match read_native_message(&mut reader) {
            Ok(Some(msg)) => {
                let mut reply = dispatch_native_request(&msg);
                if let Some(req_id) = msg.get("id").cloned() {
                    if let Some(obj) = reply.as_object_mut() {
                        obj.insert("id".into(), req_id);
                    }
                }
                if write_native_message(&mut writer, &reply).is_err() {
                    break;
                }
            }
            Ok(None) => break,
            Err(_) => break,
        }
    }
}
