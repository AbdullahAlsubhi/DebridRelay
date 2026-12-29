use std::collections::HashMap;
use std::path::{Path, PathBuf};

use url::Url;

pub fn is_hls_url(url: &str) -> bool {
    let without_hash = url.split('#').next().unwrap_or(url);
    let path_only = without_hash.split('?').next().unwrap_or(without_hash);
    let lower = path_only.trim().to_ascii_lowercase();
    lower.ends_with(".m3u8") || lower.ends_with(".m3u")
}

pub fn normalize_hls_filename(name: &str) -> String {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return "video.mp4".to_string();
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.ends_with(".m3u8") {
        let stem = &trimmed[..trimmed.len() - 5];
        return format!("{}.mp4", if stem.is_empty() { "video" } else { stem });
    }
    if lower.ends_with(".m3u") {
        let stem = &trimmed[..trimmed.len() - 4];
        return format!("{}.mp4", if stem.is_empty() { "video" } else { stem });
    }
    if lower.ends_with(".mp4")
        || lower.ends_with(".mkv")
        || lower.ends_with(".webm")
        || lower.ends_with(".ts")
        || lower.ends_with(".mp3")
        || lower.ends_with(".m4a")
    {
        return trimmed.to_string();
    }
    format!("{trimmed}.mp4")
}

pub fn hls_stage_dir(file_path: &str) -> PathBuf {
    PathBuf::from(format!("{file_path}.debridhls_stage"))
}

#[derive(Debug, Clone)]
pub struct HlsVariant {
    pub bandwidth: u64,
    pub height: Option<u32>,
    pub url: String,
    pub audio_group: Option<String>,
}

/// Strips an optional `#dr_height=<px>` quality hint from a stream URL before HTTP fetch.
pub fn extract_preferred_height(url: &str) -> (String, Option<u32>) {
    if let Some((base, frag)) = url.split_once('#') {
        for part in frag.split('&') {
            if let Some(val) = part.strip_prefix("dr_height=") {
                if let Ok(h) = val.trim().parse::<u32>() {
                    if h > 0 {
                        return (base.to_string(), Some(h));
                    }
                }
            }
        }
        return (base.to_string(), None);
    }
    (url.to_string(), None)
}

pub fn select_video_variant<'a>(
    variants: &'a [HlsVariant],
    preferred_height: Option<u32>,
) -> Option<&'a HlsVariant> {
    if variants.is_empty() {
        return None;
    }
    let Some(target_h) = preferred_height else {
        return variants.first();
    };
    if let Some(exact) = variants.iter().find(|v| v.height == Some(target_h)) {
        return Some(exact);
    }
    variants
        .iter()
        .filter(|v| v.height.is_some())
        .min_by_key(|v| v.height.unwrap_or(0).abs_diff(target_h))
        .or_else(|| variants.first())
}

#[derive(Debug, Clone)]
pub struct HlsAudioTrack {
    pub group_id: String,
    pub url: String,
    pub is_default: bool,
}

#[derive(Debug, Clone)]
pub enum ParsedM3u8 {
    Master {
        variants: Vec<HlsVariant>,
        audio_tracks: Vec<HlsAudioTrack>,
        has_separate_audio: bool,
    },
    Media {
        init_url: Option<String>,
        segments: Vec<String>,
        encrypted: bool,
        total_duration_secs: f64,
    },
}

pub fn select_audio_track<'a>(
    variant: &HlsVariant,
    tracks: &'a [HlsAudioTrack],
) -> Option<&'a HlsAudioTrack> {
    if tracks.is_empty() {
        return None;
    }
    if let Some(ref grp) = variant.audio_group {
        if let Some(t) = tracks.iter().find(|t| t.group_id == *grp && t.is_default) {
            return Some(t);
        }
        if let Some(t) = tracks.iter().find(|t| t.group_id == *grp) {
            return Some(t);
        }
    }
    tracks
        .iter()
        .find(|t| t.is_default)
        .or_else(|| tracks.first())
}

fn resolve_uri(base: &Url, raw: &str) -> Option<String> {
    let cleaned = raw.trim().trim_matches('"').trim_matches('\'');
    if cleaned.is_empty() {
        return None;
    }
    if cleaned.starts_with("http://") || cleaned.starts_with("https://") {
        return Some(cleaned.to_string());
    }
    base.join(cleaned).ok().map(|u| u.to_string())
}

fn extract_attr(line: &str, key: &str) -> Option<String> {
    let needle = format!("{key}=");
    let idx = line.find(&needle)?;
    let rest = &line[idx + needle.len()..];
    if let Some(stripped) = rest.strip_prefix('"') {
        let end = stripped.find('"')?;
        Some(stripped[..end].to_string())
    } else {
        let end = rest.find(',').unwrap_or(rest.len());
        Some(rest[..end].trim().to_string())
    }
}

pub fn parse_m3u8(base_url: &str, content: &str) -> Option<ParsedM3u8> {
    let base = Url::parse(base_url).ok()?;
    let lines: Vec<&str> = content.lines().map(|l| l.trim()).collect();
    if !lines.iter().any(|l| l.starts_with("#EXTM3U")) {
        return None;
    }

    let is_master = lines.iter().any(|l| l.starts_with("#EXT-X-STREAM-INF"));
    if is_master {
        let mut variants = Vec::new();
        let mut audio_tracks = Vec::new();
        let mut has_separate_audio = false;
        let mut pending_variant: Option<(u64, Option<u32>, Option<String>)> = None;

        for line in &lines {
            if line.starts_with("#EXT-X-MEDIA:") {
                let upper = line.to_ascii_uppercase();
                if upper.contains("TYPE=AUDIO") && upper.contains("URI=") {
                    has_separate_audio = true;
                    if let Some(raw_uri) = extract_attr(line, "URI") {
                        if let Some(url) = resolve_uri(&base, &raw_uri) {
                            let group_id = extract_attr(line, "GROUP-ID").unwrap_or_default();
                            let is_default = extract_attr(line, "DEFAULT")
                                .map(|v| v.eq_ignore_ascii_case("YES"))
                                .unwrap_or(false)
                                || extract_attr(line, "AUTOSELECT")
                                    .map(|v| v.eq_ignore_ascii_case("YES"))
                                    .unwrap_or(false);
                            audio_tracks.push(HlsAudioTrack {
                                group_id,
                                url,
                                is_default,
                            });
                        }
                    }
                }
            } else if line.starts_with("#EXT-X-STREAM-INF:") {
                let bw = extract_attr(line, "BANDWIDTH")
                    .and_then(|v| v.parse::<u64>().ok())
                    .unwrap_or(0);
                let height = extract_attr(line, "RESOLUTION").and_then(|res| {
                    res.split(['x', 'X'])
                        .nth(1)
                        .and_then(|h| h.trim().parse::<u32>().ok())
                });
                let audio_group = extract_attr(line, "AUDIO");
                pending_variant = Some((bw, height, audio_group));
            } else if !line.is_empty() && !line.starts_with('#') {
                if let Some((bw, height, audio_group)) = pending_variant.take() {
                    if let Some(url) = resolve_uri(&base, line) {
                        variants.push(HlsVariant {
                            bandwidth: bw,
                            height,
                            url,
                            audio_group,
                        });
                    }
                }
            }
        }
        variants.sort_by(|a, b| b.bandwidth.cmp(&a.bandwidth));
        return Some(ParsedM3u8::Master {
            variants,
            audio_tracks,
            has_separate_audio,
        });
    }

    let mut init_url: Option<String> = None;
    let mut segments = Vec::new();
    let mut encrypted = false;
    let mut total_duration_secs = 0.0f64;

    for line in &lines {
        if line.is_empty() {
            continue;
        }
        if line.starts_with("#EXT-X-KEY:") {
            if let Some(method) = extract_attr(line, "METHOD") {
                if !method.eq_ignore_ascii_case("NONE") {
                    encrypted = true;
                }
            }
        } else if line.starts_with("#EXT-X-MAP:") {
            if let Some(uri) = extract_attr(line, "URI") {
                init_url = resolve_uri(&base, &uri);
            }
        } else if let Some(rest) = line.strip_prefix("#EXTINF:") {
            if let Some(dur) = rest.split(',').next().and_then(|s| s.trim().parse::<f64>().ok()) {
                if dur.is_finite() && dur > 0.0 {
                    total_duration_secs += dur;
                }
            }
        } else if !line.starts_with('#') {
            if let Some(url) = resolve_uri(&base, line) {
                segments.push(url);
            }
        }
    }

    Some(ParsedM3u8::Media {
        init_url,
        segments,
        encrypted,
        total_duration_secs,
    })
}

/// Formats `Cookie`, `Referer`, `User-Agent`, `Authorization` into FFmpeg's `-headers` CRLF string.
pub fn format_ffmpeg_headers(headers: Option<&HashMap<String, String>>) -> Option<String> {
    let map = headers?;
    let mut out = String::new();
    for (k, v) in map {
        let lower = k.trim().to_ascii_lowercase();
        let header_name = match lower.as_str() {
            "cookie" => "Cookie",
            "referer" => "Referer",
            "user-agent" => "User-Agent",
            "authorization" => "Authorization",
            "origin" => "Origin",
            _ => continue,
        };
        let val = v.trim();
        if !val.is_empty() && !val.contains('\r') && !val.contains('\n') {
            out.push_str(header_name);
            out.push_str(": ");
            out.push_str(val);
            out.push_str("\r\n");
        }
    }
    if out.is_empty() {
        None
    } else {
        Some(out)
    }
}

/// Remuxes a concatenated MPEG-TS / fMP4 stream into a lossless fast-start `.mp4` using FFmpeg.
/// Returns `Ok(true)` if remux succeeded, `Ok(false)` if FFmpeg is unavailable or failed.
pub fn remux_stream_to_mp4(ffmpeg: &Path, input_raw: &Path, output_mp4: &Path) -> bool {
    let run_cmd = |with_aac_bsf: bool| -> bool {
        let mut cmd = std::process::Command::new(ffmpeg);
        cmd.args(["-v", "error", "-y", "-i"])
            .arg(input_raw)
            .args(["-c", "copy"]);
        if with_aac_bsf {
            cmd.args(["-bsf:a", "aac_adtstoasc"]);
        }
        cmd.args(["-movflags", "+faststart", "-f", "mp4"])
            .arg(output_mp4);
        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x0800_0000);
        }
        cmd.status().map(|s| s.success()).unwrap_or(false)
            && std::fs::metadata(output_mp4)
                .map(|m| m.len() > 0)
                .unwrap_or(false)
    };

    if run_cmd(true) {
        return true;
    }
    let _ = std::fs::remove_file(output_mp4);
    run_cmd(false)
}

/// Losslessly muxes local staged video and audio streams into a fast-start `.mp4` using FFmpeg.
/// Works completely offline (requires no network protocols in the bundled FFmpeg build).
pub fn mux_video_audio_to_mp4(
    ffmpeg: &Path,
    video_raw: &Path,
    audio_raw: &Path,
    output_mp4: &Path,
) -> bool {
    let run_cmd = |with_aac_bsf: bool| -> bool {
        let mut cmd = std::process::Command::new(ffmpeg);
        cmd.args(["-v", "error", "-y", "-i"])
            .arg(video_raw)
            .arg("-i")
            .arg(audio_raw)
            .args(["-c", "copy", "-map", "0:v:0", "-map", "1:a:0"]);
        if with_aac_bsf {
            cmd.args(["-bsf:a", "aac_adtstoasc"]);
        }
        cmd.args(["-movflags", "+faststart", "-f", "mp4"])
            .arg(output_mp4);
        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x0800_0000);
        }
        cmd.status().map(|s| s.success()).unwrap_or(false)
            && std::fs::metadata(output_mp4)
                .map(|m| m.len() > 0)
                .unwrap_or(false)
    };

    // Try raw copy first (fMP4 / raw AAC), then fallback with ADTS-to-ASC (MPEG-TS AAC)
    if run_cmd(false) {
        return true;
    }
    let _ = std::fs::remove_file(output_mp4);
    run_cmd(true)
}

/// Checks whether a local file's leading magic bytes look like a video container (MP4/MOV/WebM/MKV/AVI/TS)
/// rather than raw MP3/ID3 audio.
pub fn is_video_container_bytes(path: &Path) -> bool {
    use std::io::Read;
    let Ok(mut f) = std::fs::File::open(path) else {
        return false;
    };
    let mut buf = [0u8; 16];
    let Ok(n) = f.read(&mut buf) else {
        return false;
    };
    if n < 8 {
        return false;
    }
    // MP4 / M4V / MOV / fMP4: "ftyp" at offset 4
    if &buf[4..8] == b"ftyp" {
        // Distinguish pure audio-only M4A brand from video containers (still fine to convert to MP3!)
        return true;
    }
    // Matroska / WebM EBML header
    if buf[0] == 0x1A && buf[1] == 0x45 && buf[2] == 0xDF && buf[3] == 0xA3 {
        return true;
    }
    // AVI / RIFF
    if &buf[0..4] == b"RIFF" && n >= 12 && &buf[8..12] == b"AVI " {
        return true;
    }
    // FLV
    if &buf[0..3] == b"FLV" {
        return true;
    }
    false
}

/// Extracts or transcodes an audio track from a local staged media file into `.mp3` (always using
/// `libmp3lame` so bundled FFmpeg builds never write empty Media Foundation headers) or `.m4a`.
pub fn extract_audio_to_file(ffmpeg: &Path, input_raw: &Path, output_audio: &Path) -> bool {
    let is_mp3 = output_audio
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.eq_ignore_ascii_case("mp3"))
        .unwrap_or(false);

    if is_mp3 {
        let mut cmd = std::process::Command::new(ffmpeg);
        cmd.args(["-v", "error", "-y", "-i"])
            .arg(input_raw)
            .args(["-vn", "-c:a", "libmp3lame", "-q:a", "2"])
            .arg(output_audio);
        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x0800_0000);
        }
        let ok = cmd.status().map(|s| s.success()).unwrap_or(false)
            && std::fs::metadata(output_audio)
                .map(|m| m.len() > 2048)
                .unwrap_or(false);
        if !ok {
            let _ = std::fs::remove_file(output_audio);
        }
        return ok;
    }

    // M4A output: try lossless copy first (fMP4 / raw AAC), then ADTS-to-ASC, then AAC re-encode
    let run_m4a = |mode: u8| -> bool {
        let mut cmd = std::process::Command::new(ffmpeg);
        cmd.args(["-v", "error", "-y", "-i"])
            .arg(input_raw)
            .arg("-vn");
        match mode {
            0 => {
                cmd.args(["-c:a", "copy", "-movflags", "+faststart", "-f", "mp4"]);
            }
            1 => {
                cmd.args([
                    "-c:a",
                    "copy",
                    "-bsf:a",
                    "aac_adtstoasc",
                    "-movflags",
                    "+faststart",
                    "-f",
                    "mp4",
                ]);
            }
            _ => {
                cmd.args(["-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart", "-f", "mp4"]);
            }
        }
        cmd.arg(output_audio);
        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x0800_0000);
        }
        cmd.status().map(|s| s.success()).unwrap_or(false)
            && std::fs::metadata(output_audio)
                .map(|m| m.len() > 1024)
                .unwrap_or(false)
    };

    for mode in 0..=2 {
        if run_m4a(mode) {
            return true;
        }
        let _ = std::fs::remove_file(output_audio);
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_multitrack_master_and_matches_audio_group() {
        let m3u8 = r#"#EXTM3U
#EXT-X-VERSION:6
#EXT-X-INDEPENDENT-SEGMENTS
#EXT-X-MEDIA:NAME="Audio",TYPE=AUDIO,GROUP-ID="audio-128000",AUTOSELECT=YES,URI="/v/123/pl/mp4a/128000/a1.m3u8"
#EXT-X-MEDIA:NAME="Audio",TYPE=AUDIO,GROUP-ID="audio-64000",AUTOSELECT=YES,URI="/v/123/pl/mp4a/64000/a2.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=1383759,RESOLUTION=1280x720,AUDIO="audio-128000"
/v/123/pl/avc1/1280x720/v1.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=395063,RESOLUTION=640x360,AUDIO="audio-64000"
/v/123/pl/avc1/640x360/v2.m3u8
"#;
        let parsed = parse_m3u8("https://video.example.com/v/123/pl/master.m3u8", m3u8).unwrap();
        match parsed {
            ParsedM3u8::Master {
                variants,
                audio_tracks,
                has_separate_audio,
            } => {
                assert!(has_separate_audio);
                assert_eq!(variants.len(), 2);
                assert_eq!(audio_tracks.len(), 2);
                let best = &variants[0];
                assert!(best.url.ends_with("/v1.m3u8"));
                assert_eq!(best.height, Some(720));
                assert_eq!(best.audio_group.as_deref(), Some("audio-128000"));
                let audio = select_audio_track(best, &audio_tracks).unwrap();
                assert_eq!(audio.url, "https://video.example.com/v/123/pl/mp4a/128000/a1.m3u8");

                let picked_360 = select_video_variant(&variants, Some(360)).unwrap();
                assert!(picked_360.url.ends_with("/v2.m3u8"));
                let audio_360 = select_audio_track(picked_360, &audio_tracks).unwrap();
                assert_eq!(audio_360.url, "https://video.example.com/v/123/pl/mp4a/64000/a2.m3u8");

                let (clean, h) = extract_preferred_height(
                    "https://video.example.com/master.m3u8?tag=14#dr_height=360",
                );
                assert_eq!(clean, "https://video.example.com/master.m3u8?tag=14");
                assert_eq!(h, Some(360));
            }
            _ => panic!("Expected Master playlist"),
        }
    }
}
