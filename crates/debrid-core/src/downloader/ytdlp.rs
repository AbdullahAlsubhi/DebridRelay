//! Built-in desktop media engine for web video pages & lossless stream muxing.
//!
//! Automatically provisions and refreshes the required local media binaries silently
//! in `%LOCALAPPDATA%\DebridRelay\bin` (Windows) or `~/.local/share/DebridRelay/bin`
//! (Linux) on first launch and on demand, keeping the desktop installer small while
//! requiring zero manual setup from the user.

use std::collections::{BTreeMap, HashMap};
use std::io::Read;
use std::path::PathBuf;
use std::sync::{Arc, OnceLock};
use std::time::{Duration, SystemTime};

use flate2::read::GzDecoder;
use serde::{Deserialize, Serialize};
use tokio::sync::Mutex;

use crate::error::{DebridError, Result};

const YTDLP_TASK_PREFIX: &str = "ytdlp://";
const REFRESH_INTERVAL_SECS: u64 = 7 * 24 * 60 * 60;

static PROVISION_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
static EMBEDDED_MEDIA_RUNNER: OnceLock<Arc<dyn EmbeddedMediaRunner>> = OnceLock::new();

/// Host-provided embedded media runtime (used on Android via Chaquopy Python + MediaMuxer
/// so mobile devices support YouTube / web video downloads & playlists with zero desktop binaries).
pub trait EmbeddedMediaRunner: Send + Sync {
    fn is_available(&self) -> bool;
    fn probe_media(&self, url: &str) -> std::result::Result<String, String>;
    fn probe_playlist(&self, url: &str, max_entries: usize) -> std::result::Result<String, String>;
    fn resolve_stream(&self, url: &str, format_key: &str) -> std::result::Result<String, String>;
    fn mux_mp4(
        &self,
        video_path: &str,
        audio_path: &str,
        output_path: &str,
    ) -> std::result::Result<(), String>;
}

pub fn register_embedded_media_runner(runner: Arc<dyn EmbeddedMediaRunner>) {
    let _ = EMBEDDED_MEDIA_RUNNER.set(runner);
}

pub fn embedded_media_runner() -> Option<Arc<dyn EmbeddedMediaRunner>> {
    EMBEDDED_MEDIA_RUNNER.get().cloned()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PlaylistEntry {
    pub id: String,
    pub title: String,
    pub url: String,
    pub duration_seconds: Option<u64>,
    pub uploader: Option<String>,
    pub thumbnail: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PlaylistInfo {
    pub title: String,
    pub uploader: Option<String>,
    pub webpage_url: String,
    pub entries: Vec<PlaylistEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ResolvedMediaStream {
    pub title: String,
    pub ext: String,
    pub video_url: String,
    #[serde(default)]
    pub video_headers: HashMap<String, String>,
    pub audio_url: Option<String>,
    #[serde(default)]
    pub audio_headers: HashMap<String, String>,
    pub approx_bytes: Option<u64>,
    #[serde(default)]
    pub is_audio_only: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct YtdlpStatus {
    pub available: bool,
    pub path: Option<String>,
    pub ffmpeg_available: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct YtdlpFormatPreset {
    pub key: String,
    pub label: String,
    pub ext: String,
    pub height: Option<u32>,
    pub approx_bytes: Option<u64>,
    pub is_audio_only: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct YtdlpMediaInfo {
    pub title: String,
    pub uploader: Option<String>,
    pub duration_seconds: Option<u64>,
    pub thumbnail: Option<String>,
    pub webpage_url: String,
    pub extractor: Option<String>,
    pub presets: Vec<YtdlpFormatPreset>,
}

/// Builds an internal `ytdlp://<format_key>|<real_url>` task URL for SQLite persistence.
pub fn encode_ytdlp_task_url(format_key: &str, real_url: &str) -> String {
    let clean_key: String = format_key
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
        .collect();
    let key = if clean_key.is_empty() {
        "best".to_string()
    } else {
        clean_key
    };
    format!("{YTDLP_TASK_PREFIX}{key}|{}", real_url.trim())
}

/// Parses `ytdlp://<format_key>|<real_url>` into `(format_key, real_url)`.
pub fn parse_ytdlp_task_url(url: &str) -> Option<(&str, &str)> {
    let rest = url.strip_prefix(YTDLP_TASK_PREFIX)?;
    let (key, real_url) = rest.split_once('|')?;
    let trimmed = real_url.trim();
    if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
        Some((key.trim(), trimmed))
    } else {
        None
    }
}

fn managed_bin_dir() -> Option<PathBuf> {
    #[cfg(target_os = "android")]
    {
        return None;
    }
    #[cfg(not(target_os = "android"))]
    {
        dirs::data_local_dir().map(|d| d.join("DebridRelay").join("bin"))
    }
}

pub fn managed_ytdlp_path() -> Option<PathBuf> {
    let bin_name = if cfg!(windows) { "yt-dlp.exe" } else { "yt-dlp" };
    managed_bin_dir().map(|d| d.join(bin_name))
}

pub fn managed_ffmpeg_path() -> Option<PathBuf> {
    let bin_name = if cfg!(windows) { "ffmpeg.exe" } else { "ffmpeg" };
    managed_bin_dir().map(|d| d.join(bin_name))
}

pub fn find_ytdlp_binary() -> Option<PathBuf> {
    #[cfg(target_os = "android")]
    {
        return None;
    }
    #[cfg(not(target_os = "android"))]
    {
        let bin_name = if cfg!(windows) { "yt-dlp.exe" } else { "yt-dlp" };

        if let Ok(exe) = std::env::current_exe() {
            if let Some(dir) = exe.parent() {
                for cand in [
                    dir.join("resources").join("bin").join(bin_name),
                    dir.join("bin").join(bin_name),
                    dir.join(bin_name),
                ] {
                    if cand.is_file() {
                        return Some(cand);
                    }
                }
            }
        }

        if let Some(managed) = managed_ytdlp_path() {
            if managed.is_file() {
                return Some(managed);
            }
        }

        if let Some(paths) = std::env::var_os("PATH") {
            for p in std::env::split_paths(&paths) {
                let cand = p.join(bin_name);
                if cand.is_file() {
                    return Some(cand);
                }
            }
        }

        #[cfg(target_os = "macos")]
        {
            for dir in ["/opt/homebrew/bin", "/usr/local/bin"] {
                let cand = PathBuf::from(dir).join(bin_name);
                if cand.is_file() {
                    return Some(cand);
                }
            }
        }

        None
    }
}

pub fn get_status() -> YtdlpStatus {
    if let Some(runner) = embedded_media_runner() {
        let avail = runner.is_available();
        return YtdlpStatus {
            available: avail,
            path: avail.then(|| "embedded-android".to_string()),
            ffmpeg_available: avail,
        };
    }
    let found = find_ytdlp_binary();
    let ffmpeg_available = crate::subtitles::sync::find_ffmpeg_binary().is_some();
    YtdlpStatus {
        available: found.is_some(),
        path: found.map(|p| p.to_string_lossy().to_string()),
        ffmpeg_available,
    }
}

fn is_file_older_than(path: &PathBuf, max_age_secs: u64) -> bool {
    let Ok(meta) = std::fs::metadata(path) else {
        return true;
    };
    let Ok(modified) = meta.modified() else {
        return false;
    };
    SystemTime::now()
        .duration_since(modified)
        .map(|d| d.as_secs() >= max_age_secs)
        .unwrap_or(false)
}

async fn download_ytdlp_binary(client: &reqwest::Client) -> Result<()> {
    #[cfg(target_os = "android")]
    {
        let _ = client;
        return Ok(());
    }
    #[cfg(not(target_os = "android"))]
    {
        let dest = managed_ytdlp_path().ok_or_else(|| {
            DebridError::Other("Could not determine local media engine directory.".into())
        })?;
        if let Some(parent) = dest.parent() {
            std::fs::create_dir_all(parent)?;
        }

        let download_url = if cfg!(target_os = "windows") {
            "https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe"
        } else if cfg!(target_os = "macos") {
            "https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_macos"
        } else {
            "https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_linux"
        };

        let resp = client
            .get(download_url)
            .timeout(Duration::from_secs(180))
            .send()
            .await?;
        if !resp.status().is_success() {
            return Err(DebridError::Other(format!(
                "Failed to prepare media extractor (HTTP {})",
                resp.status()
            )));
        }
        let bytes = resp.bytes().await?;
        if bytes.len() < 1024 * 1024 {
            return Err(DebridError::Other(
                "Prepared media extractor file was unexpectedly small.".into(),
            ));
        }

        #[cfg(target_os = "windows")]
        if &bytes[0..2] != b"MZ" {
            return Err(DebridError::Other(
                "Prepared media extractor file is invalid.".into(),
            ));
        }

        let tmp = dest.with_extension("tmp");
        std::fs::write(&tmp, &bytes)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o755));
        }
        if dest.exists() {
            let _ = std::fs::remove_file(&dest);
        }
        std::fs::rename(&tmp, &dest)?;
        Ok(())
    }
}

async fn download_ffmpeg_binary(client: &reqwest::Client) -> Result<()> {
    #[cfg(target_os = "android")]
    {
        let _ = client;
        return Ok(());
    }
    #[cfg(not(target_os = "android"))]
    {
        let dest = managed_ffmpeg_path().ok_or_else(|| {
            DebridError::Other("Could not determine local media processor directory.".into())
        })?;
        if let Some(parent) = dest.parent() {
            std::fs::create_dir_all(parent)?;
        }

        let download_url = if cfg!(target_os = "windows") {
            "https://github.com/eugeneware/ffmpeg-static/releases/latest/download/ffmpeg-win32-x64.gz"
        } else if cfg!(target_os = "macos") {
            if cfg!(target_arch = "aarch64") {
                "https://github.com/eugeneware/ffmpeg-static/releases/latest/download/ffmpeg-darwin-arm64.gz"
            } else {
                "https://github.com/eugeneware/ffmpeg-static/releases/latest/download/ffmpeg-darwin-x64.gz"
            }
        } else {
            "https://github.com/eugeneware/ffmpeg-static/releases/latest/download/ffmpeg-linux-x64.gz"
        };

        let resp = client
            .get(download_url)
            .timeout(Duration::from_secs(240))
            .send()
            .await?;
        if !resp.status().is_success() {
            return Err(DebridError::Other(format!(
                "Failed to prepare media processor (HTTP {})",
                resp.status()
            )));
        }
        let gz_bytes = resp.bytes().await?;
        if gz_bytes.len() < 4 * 1024 * 1024 {
            return Err(DebridError::Other(
                "Prepared media processor archive was unexpectedly small.".into(),
            ));
        }

        let dest_clone = dest.clone();
        tokio::task::spawn_blocking(move || -> Result<()> {
            let mut decoder = GzDecoder::new(&gz_bytes[..]);
            let mut out = Vec::with_capacity(80 * 1024 * 1024);
            decoder.read_to_end(&mut out)?;
            if out.len() < 5 * 1024 * 1024 {
                return Err(DebridError::Other(
                    "Decompressed media processor was unexpectedly small.".into(),
                ));
            }
            #[cfg(target_os = "windows")]
            if &out[0..2] != b"MZ" {
                return Err(DebridError::Other(
                    "Decompressed media processor is not a valid Windows executable.".into(),
                ));
            }
            #[cfg(target_os = "linux")]
            if &out[0..4] != b"\x7fELF" {
                return Err(DebridError::Other(
                    "Decompressed media processor is not a valid Linux binary.".into(),
                ));
            }
            #[cfg(target_os = "macos")]
            if !matches!(
                &out[0..4],
                b"\xcf\xfa\xed\xfe" | b"\xfe\xed\xfa\xcf" | b"\xca\xfe\xba\xbe" | b"\xbe\xba\xfe\xca"
            ) {
                return Err(DebridError::Other(
                    "Decompressed media processor is not a valid macOS binary.".into(),
                ));
            }
            let tmp = dest_clone.with_extension("tmp");
            std::fs::write(&tmp, &out)?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o755));
            }
            if dest_clone.exists() {
                let _ = std::fs::remove_file(&dest_clone);
            }
            std::fs::rename(&tmp, &dest_clone)?;
            Ok(())
        })
        .await
        .map_err(|e| DebridError::Other(format!("Media processor setup panicked: {e}")))??;

        Ok(())
    }
}

/// Silently ensures both local media binaries are present (and refreshes the managed
/// media extractor periodically in the background). Single-flight guarded so concurrent
/// callers wait cleanly on the same preparation pass without duplicating downloads.
pub async fn ensure_media_tools_ready(
    client: &reqwest::Client,
    allow_periodic_refresh: bool,
) -> Result<YtdlpStatus> {
    #[cfg(target_os = "android")]
    {
        let _ = (client, allow_periodic_refresh);
        return Ok(get_status());
    }
    #[cfg(not(target_os = "android"))]
    {
        let lock = PROVISION_LOCK.get_or_init(|| Mutex::new(()));
        let _guard = lock.lock().await;

        let need_extractor = match find_ytdlp_binary() {
            None => true,
            Some(ref p) => {
                allow_periodic_refresh
                    && managed_ytdlp_path().as_ref().is_some_and(|m| m == p)
                    && is_file_older_than(p, REFRESH_INTERVAL_SECS)
            }
        };
        if need_extractor {
            if let Err(e) = download_ytdlp_binary(client).await {
                if find_ytdlp_binary().is_none() {
                    return Err(e);
                }
                tracing::warn!("Background media engine refresh skipped: {e}");
            }
        }

        if crate::subtitles::sync::find_ffmpeg_binary().is_none() {
            if let Err(e) = download_ffmpeg_binary(client).await {
                tracing::warn!("Background media processor setup warning: {e}");
            }
        }

        Ok(get_status())
    }
}

pub fn configure_hidden_tokio_cmd(cmd: &mut tokio::process::Command) {
    #[cfg(target_os = "windows")]
    {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    #[cfg(not(target_os = "windows"))]
    let _ = cmd;
}

/// Probes a video page URL and extracts curated quality presets (auto-provisioning first if needed).
pub async fn probe_media_url(client: &reqwest::Client, url: &str) -> Result<YtdlpMediaInfo> {
    let trimmed = url.trim();
    if !trimmed.starts_with("http://") && !trimmed.starts_with("https://") {
        return Err(DebridError::InvalidInput(
            "Video URL must start with http:// or https://".into(),
        ));
    }

    if let Some(runner) = embedded_media_runner() {
        let url_owned = trimmed.to_string();
        let raw_json = tokio::task::spawn_blocking(move || runner.probe_media(&url_owned))
            .await
            .map_err(|e| DebridError::Other(format!("Media probe task panicked: {e}")))?
            .map_err(DebridError::Other)?;
        let parsed: serde_json::Value = serde_json::from_str(&raw_json)
            .map_err(|e| DebridError::Other(format!("Invalid media probe response: {e}")))?;
        if !parsed.get("ok").and_then(|v| v.as_bool()).unwrap_or(false) {
            let msg = parsed
                .get("error")
                .and_then(|v| v.as_str())
                .unwrap_or("Could not read media details from this URL");
            return Err(DebridError::Other(msg.to_string()));
        }
        let info_val = parsed
            .get("info")
            .cloned()
            .ok_or_else(|| DebridError::Other("Missing media info payload".into()))?;
        let info: YtdlpMediaInfo = serde_json::from_value(info_val)
            .map_err(|e| DebridError::Other(format!("Could not decode media info: {e}")))?;
        return Ok(info);
    }

    if find_ytdlp_binary().is_none() || crate::subtitles::sync::find_ffmpeg_binary().is_none() {
        let _ = ensure_media_tools_ready(client, false).await;
    }

    let ytdlp = find_ytdlp_binary().ok_or_else(|| {
        DebridError::Other(
            "Built-in media engine is still initializing — please try again in a moment.".into(),
        )
    })?;

    let mut cmd = tokio::process::Command::new(&ytdlp);
    cmd.args([
        "--dump-single-json",
        "--no-playlist",
        "--no-warnings",
        "--skip-download",
        "--",
        trimmed,
    ])
    .stdout(std::process::Stdio::piped())
    .stderr(std::process::Stdio::piped());
    configure_hidden_tokio_cmd(&mut cmd);

    let output = tokio::time::timeout(Duration::from_secs(30), cmd.output())
        .await
        .map_err(|_| DebridError::Other("Timed out checking video URL (30s).".into()))?
        .map_err(|e| DebridError::Other(format!("Could not run media engine: {e}")))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        let brief = stderr
            .lines()
            .rev()
            .find(|l| !l.trim().is_empty())
            .unwrap_or("Could not read media details from this URL");
        return Err(DebridError::Other(brief.to_string()));
    }

    let json: serde_json::Value = serde_json::from_slice(&output.stdout)
        .map_err(|e| DebridError::Other(format!("Invalid media metadata: {e}")))?;

    let title = json
        .get("title")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("Video")
        .to_string();
    let uploader = json
        .get("uploader")
        .or_else(|| json.get("channel"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let duration_seconds = json
        .get("duration")
        .and_then(|v| v.as_f64())
        .filter(|d| *d > 0.0)
        .map(|d| d.round() as u64);
    let thumbnail = json
        .get("thumbnail")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| s.starts_with("http://") || s.starts_with("https://"))
        .map(str::to_string);
    let webpage_url = json
        .get("webpage_url")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(trimmed)
        .to_string();
    let extractor = json
        .get("extractor_key")
        .or_else(|| json.get("extractor"))
        .and_then(|v| v.as_str())
        .map(str::to_string);

    let ffmpeg_ready = crate::subtitles::sync::find_ffmpeg_binary().is_some();

    let mut best_audio_bytes: u64 = 0;
    let mut video_by_height: BTreeMap<u32, u64> = BTreeMap::new();

    if let Some(formats) = json.get("formats").and_then(|v| v.as_array()) {
        for fmt in formats {
            let vcodec = fmt.get("vcodec").and_then(|v| v.as_str()).unwrap_or("none");
            let acodec = fmt.get("acodec").and_then(|v| v.as_str()).unwrap_or("none");
            let size = fmt
                .get("filesize")
                .or_else(|| fmt.get("filesize_approx"))
                .and_then(|v| v.as_u64())
                .unwrap_or(0);

            if vcodec == "none" && acodec != "none" {
                if size > best_audio_bytes {
                    best_audio_bytes = size;
                }
                continue;
            }
            if vcodec != "none" {
                if let Some(h) = fmt.get("height").and_then(|v| v.as_u64()).map(|h| h as u32) {
                    if h >= 144 {
                        let bucket = normalize_height_bucket(h);
                        let est = if acodec == "none" {
                            size.saturating_add(best_audio_bytes)
                        } else {
                            size
                        };
                        let entry = video_by_height.entry(bucket).or_insert(0);
                        if est > *entry {
                            *entry = est;
                        }
                    }
                }
            }
        }
    }

    let mut presets = Vec::new();
    let top_est = video_by_height
        .values()
        .copied()
        .max()
        .filter(|&b| b > 0);
    presets.push(YtdlpFormatPreset {
        key: "best".into(),
        label: "Best Quality (MP4)".into(),
        ext: "mp4".into(),
        height: video_by_height.keys().next_back().copied(),
        approx_bytes: top_est,
        is_audio_only: false,
    });

    for (&h, &est) in video_by_height.iter().rev() {
        let tag = match h {
            2160 => "4K (2160p)".to_string(),
            1440 => "1440p QHD".to_string(),
            1080 => "1080p HD".to_string(),
            720 => "720p HD".to_string(),
            _ => format!("{h}p"),
        };
        presets.push(YtdlpFormatPreset {
            key: h.to_string(),
            label: format!("{tag} (MP4)"),
            ext: "mp4".into(),
            height: Some(h),
            approx_bytes: (est > 0).then_some(est),
            is_audio_only: false,
        });
    }

    if ffmpeg_ready {
        presets.push(YtdlpFormatPreset {
            key: "audio_mp3".into(),
            label: "Audio Only (MP3)".into(),
            ext: "mp3".into(),
            height: None,
            approx_bytes: (best_audio_bytes > 0).then_some(best_audio_bytes),
            is_audio_only: true,
        });
    }
    presets.push(YtdlpFormatPreset {
        key: "audio_m4a".into(),
        label: "Audio Only (M4A)".into(),
        ext: "m4a".into(),
        height: None,
        approx_bytes: (best_audio_bytes > 0).then_some(best_audio_bytes),
        is_audio_only: true,
    });

    Ok(YtdlpMediaInfo {
        title,
        uploader,
        duration_seconds,
        thumbnail,
        webpage_url,
        extractor,
        presets,
    })
}

/// Probes a playlist or channel URL quickly using flat extraction (up to `max_entries` items)
/// so the user can pick specific videos + quality before queuing.
pub async fn probe_playlist_url(
    client: &reqwest::Client,
    url: &str,
    max_entries: usize,
) -> Result<PlaylistInfo> {
    let trimmed = url.trim();
    if !trimmed.starts_with("http://") && !trimmed.starts_with("https://") {
        return Err(DebridError::InvalidInput(
            "Playlist URL must start with http:// or https://".into(),
        ));
    }
    let limit = max_entries.clamp(1, 200);

    if let Some(runner) = embedded_media_runner() {
        let url_owned = trimmed.to_string();
        let raw_json =
            tokio::task::spawn_blocking(move || runner.probe_playlist(&url_owned, limit))
                .await
                .map_err(|e| DebridError::Other(format!("Playlist probe task panicked: {e}")))?
                .map_err(DebridError::Other)?;
        let parsed: serde_json::Value = serde_json::from_str(&raw_json)
            .map_err(|e| DebridError::Other(format!("Invalid playlist response: {e}")))?;
        if !parsed.get("ok").and_then(|v| v.as_bool()).unwrap_or(false) {
            let msg = parsed
                .get("error")
                .and_then(|v| v.as_str())
                .unwrap_or("Could not read playlist");
            return Err(DebridError::Other(msg.to_string()));
        }
        let pl_val = parsed
            .get("playlist")
            .cloned()
            .ok_or_else(|| DebridError::Other("Missing playlist payload".into()))?;
        let playlist: PlaylistInfo = serde_json::from_value(pl_val)
            .map_err(|e| DebridError::Other(format!("Could not decode playlist: {e}")))?;
        return Ok(playlist);
    }

    if find_ytdlp_binary().is_none() {
        let _ = ensure_media_tools_ready(client, false).await;
    }
    let ytdlp = find_ytdlp_binary().ok_or_else(|| {
        DebridError::Other(
            "Built-in media engine is still initializing — please try again in a moment.".into(),
        )
    })?;

    let limit_str = limit.to_string();
    let mut cmd = tokio::process::Command::new(&ytdlp);
    cmd.args([
        "--flat-playlist",
        "--dump-single-json",
        "--no-warnings",
        "--skip-download",
        "--playlist-end",
        &limit_str,
        "--",
        trimmed,
    ])
    .stdout(std::process::Stdio::piped())
    .stderr(std::process::Stdio::piped());
    configure_hidden_tokio_cmd(&mut cmd);

    let output = tokio::time::timeout(Duration::from_secs(35), cmd.output())
        .await
        .map_err(|_| DebridError::Other("Timed out loading playlist (35s).".into()))?
        .map_err(|e| DebridError::Other(format!("Could not run media engine: {e}")))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        let brief = stderr
            .lines()
            .rev()
            .find(|l| !l.trim().is_empty())
            .unwrap_or("Could not read playlist from this URL");
        return Err(DebridError::Other(brief.to_string()));
    }

    let json: serde_json::Value = serde_json::from_slice(&output.stdout)
        .map_err(|e| DebridError::Other(format!("Invalid playlist metadata: {e}")))?;

    let pl_title = json
        .get("title")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("Playlist")
        .to_string();
    let pl_uploader = json
        .get("uploader")
        .or_else(|| json.get("channel"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let webpage_url = json
        .get("webpage_url")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(trimmed)
        .to_string();
    let root_extractor = json
        .get("extractor_key")
        .or_else(|| json.get("extractor"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_ascii_lowercase();

    let raw_entries: Vec<&serde_json::Value> =
        if let Some(arr) = json.get("entries").and_then(|v| v.as_array()) {
            arr.iter().take(limit).collect()
        } else {
            vec![&json]
        };

    let mut entries = Vec::new();
    for (idx, item) in raw_entries.into_iter().enumerate() {
        let raw_url = item
            .get("webpage_url")
            .or_else(|| item.get("url"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .unwrap_or("");
        let item_id = item
            .get("id")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| format!("item-{}", idx + 1));

        let item_url = if raw_url.starts_with("http://") || raw_url.starts_with("https://") {
            raw_url.to_string()
        } else if !raw_url.is_empty() {
            let ie = item
                .get("ie_key")
                .and_then(|v| v.as_str())
                .unwrap_or(&root_extractor)
                .to_ascii_lowercase();
            if ie.contains("youtube") {
                format!("https://www.youtube.com/watch?v={raw_url}")
            } else {
                continue;
            }
        } else {
            continue;
        };

        let title = item
            .get("title")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .unwrap_or("");
        if title.is_empty() || title == "[Deleted video]" || title == "[Private video]" {
            continue;
        }

        let duration_seconds = item
            .get("duration")
            .and_then(|v| v.as_f64())
            .filter(|d| *d > 0.0)
            .map(|d| d.round() as u64);
        let uploader = item
            .get("uploader")
            .or_else(|| item.get("channel"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let thumbnail = item
            .get("thumbnail")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| s.starts_with("http://") || s.starts_with("https://"))
            .map(str::to_string)
            .or_else(|| {
                item.get("thumbnails")
                    .and_then(|v| v.as_array())
                    .and_then(|arr| arr.last())
                    .and_then(|t| t.get("url"))
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| s.starts_with("http://") || s.starts_with("https://"))
                    .map(str::to_string)
            });

        entries.push(PlaylistEntry {
            id: item_id,
            title: title.to_string(),
            url: item_url,
            duration_seconds,
            uploader,
            thumbnail,
        });
    }

    if entries.is_empty() {
        return Err(DebridError::Other(
            "No downloadable videos found in this playlist.".into(),
        ));
    }

    Ok(PlaylistInfo {
        title: pl_title,
        uploader: pl_uploader,
        webpage_url,
        entries,
    })
}

/// Resolves direct stream URLs via the embedded Android media runner.
pub async fn resolve_embedded_media_stream(
    url: &str,
    format_key: &str,
) -> Result<ResolvedMediaStream> {
    let runner = embedded_media_runner().ok_or_else(|| {
        DebridError::Other("Embedded media engine is not available on this platform.".into())
    })?;
    let u = url.trim().to_string();
    let k = format_key.trim().to_string();
    let raw_json = tokio::task::spawn_blocking(move || runner.resolve_stream(&u, &k))
        .await
        .map_err(|e| DebridError::Other(format!("Media resolve task panicked: {e}")))?
        .map_err(DebridError::Other)?;
    let parsed: serde_json::Value = serde_json::from_str(&raw_json)
        .map_err(|e| DebridError::Other(format!("Invalid stream resolve response: {e}")))?;
    if !parsed.get("ok").and_then(|v| v.as_bool()).unwrap_or(false) {
        let msg = parsed
            .get("error")
            .and_then(|v| v.as_str())
            .unwrap_or("Could not resolve playable stream URL");
        return Err(DebridError::Other(msg.to_string()));
    }
    let stream_val = parsed
        .get("stream")
        .cloned()
        .ok_or_else(|| DebridError::Other("Missing stream payload".into()))?;
    let stream: ResolvedMediaStream = serde_json::from_value(stream_val)
        .map_err(|e| DebridError::Other(format!("Could not decode stream metadata: {e}")))?;
    Ok(stream)
}

fn normalize_height_bucket(h: u32) -> u32 {
    if h >= 2000 {
        2160
    } else if h >= 1350 {
        1440
    } else if h >= 1000 {
        1080
    } else if h >= 680 {
        720
    } else if h >= 440 {
        480
    } else if h >= 320 {
        360
    } else {
        240
    }
}

pub fn build_format_args(format_key: &str, ffmpeg_available: bool) -> Vec<String> {
    match format_key {
        "audio_mp3" if ffmpeg_available => vec![
            "-f".into(),
            "ba/b".into(),
            "-x".into(),
            "--audio-format".into(),
            "mp3".into(),
            "--audio-quality".into(),
            "0".into(),
        ],
        "audio_m4a" | "audio_mp3" => vec!["-f".into(), "ba[ext=m4a]/ba/b".into()],
        "best" => {
            if ffmpeg_available {
                vec![
                    "-f".into(),
                    "bv*[ext=mp4]+ba[ext=m4a]/bv*+ba/b".into(),
                    "--merge-output-format".into(),
                    "mp4".into(),
                ]
            } else {
                vec!["-f".into(), "b[ext=mp4]/b".into()]
            }
        }
        other => {
            if let Ok(h) = other.parse::<u32>() {
                if ffmpeg_available {
                    vec![
                        "-f".into(),
                        format!("bv*[height<={h}][ext=mp4]+ba[ext=m4a]/bv*[height<={h}]+ba/b[height<={h}]/bv*+ba/b"),
                        "--merge-output-format".into(),
                        "mp4".into(),
                    ]
                } else {
                    vec!["-f".into(), format!("b[height<={h}][ext=mp4]/b[height<={h}]/b")]
                }
            } else if ffmpeg_available {
                vec![
                    "-f".into(),
                    "bv*[ext=mp4]+ba[ext=m4a]/bv*+ba/b".into(),
                    "--merge-output-format".into(),
                    "mp4".into(),
                ]
            } else {
                vec!["-f".into(), "b[ext=mp4]/b".into()]
            }
        }
    }
}

pub fn parse_progress_line(line: &str) -> Option<(u64, u64, u64, Option<u64>)> {
    let rest = line.trim().strip_prefix("DRPROG|")?;
    let mut parts = rest.split('|');
    let dl = parts
        .next()
        .and_then(|s| s.trim().parse::<f64>().ok())
        .filter(|v| v.is_finite() && *v >= 0.0)
        .unwrap_or(0.0) as u64;
    let tot1 = parts
        .next()
        .and_then(|s| s.trim().parse::<f64>().ok())
        .filter(|v| v.is_finite() && *v > 0.0)
        .unwrap_or(0.0) as u64;
    let tot2 = parts
        .next()
        .and_then(|s| s.trim().parse::<f64>().ok())
        .filter(|v| v.is_finite() && *v > 0.0)
        .unwrap_or(0.0) as u64;
    let speed = parts
        .next()
        .and_then(|s| s.trim().parse::<f64>().ok())
        .filter(|v| v.is_finite() && *v >= 0.0)
        .unwrap_or(0.0) as u64;
    let eta = parts
        .next()
        .and_then(|s| s.trim().parse::<f64>().ok())
        .filter(|v| v.is_finite() && *v >= 0.0)
        .map(|v| v.round() as u64);
    let total = if tot1 > 0 { tot1 } else { tot2 };
    Some((dl, total, speed, eta))
}
