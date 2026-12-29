"""Embedded Android media extractor powered by Chaquopy Python 3.13 + yt-dlp.

Resolves video/audio stream metadata, playlists, and direct MP4/M4A/HLS stream URLs
without requiring external desktop binaries or a JavaScript runtime. High-resolution
adaptive MP4 + M4A tracks are downloaded in Rust and muxed losslessly on-device via
Android's built-in MediaExtractor + MediaMuxer.
"""

import json
import os
import sys

try:
    import certifi

    _CAFILE = certifi.where()
    os.environ.setdefault("SSL_CERT_FILE", _CAFILE)
    os.environ.setdefault("REQUESTS_CA_BUNDLE", _CAFILE)
except Exception:
    _CAFILE = None


def _inject_override_zip(app_files_dir=""):
    if not app_files_dir:
        return
    override_zip = os.path.join(app_files_dir, "yt-dlp-override.zip")
    if os.path.isfile(override_zip) and override_zip not in sys.path:
        sys.path.insert(0, override_zip)


def _normalize_height_bucket(h):
    if h >= 2000:
        return 2160
    if h >= 1350:
        return 1440
    if h >= 1000:
        return 1080
    if h >= 680:
        return 720
    if h >= 440:
        return 480
    if h >= 320:
        return 360
    return 240


def _fmt_size(fmt):
    s = fmt.get("filesize") or fmt.get("filesize_approx") or 0
    try:
        return int(s) if s and s > 0 else 0
    except Exception:
        return 0


def _is_android_muxable_mp4_video(fmt):
    """Returns True for MP4 video streams natively supported by Android MediaMuxer."""
    ext = (fmt.get("ext") or "").lower()
    vcodec = (fmt.get("vcodec") or "none").lower()
    proto = (fmt.get("protocol") or "").lower()
    url = fmt.get("url") or ""
    if not url or not url.startswith(("http://", "https://")):
        return False
    if vcodec == "none" or proto in ("mhtml", ""):
        return False
    if "m3u8" in proto or "dash" in proto and not ext:
        return False
    if ext == "mp4" and (
        vcodec.startswith("avc")
        or vcodec.startswith("h264")
        or vcodec.startswith("hev")
        or vcodec.startswith("hvc")
        or vcodec.startswith("av01")
        or vcodec.startswith("mp4v")
    ):
        return True
    return False


def _is_android_muxable_audio(fmt):
    ext = (fmt.get("ext") or "").lower()
    acodec = (fmt.get("acodec") or "none").lower()
    vcodec = (fmt.get("vcodec") or "none").lower()
    proto = (fmt.get("protocol") or "").lower()
    url = fmt.get("url") or ""
    if not url or not url.startswith(("http://", "https://")):
        return False
    if acodec == "none" or vcodec != "none":
        return False
    if "m3u8" in proto:
        return False
    return ext in ("m4a", "mp4") or acodec.startswith("mp4a") or acodec.startswith("aac")


def _is_progressive_mp4(fmt):
    ext = (fmt.get("ext") or "").lower()
    vcodec = (fmt.get("vcodec") or "none").lower()
    acodec = (fmt.get("acodec") or "none").lower()
    proto = (fmt.get("protocol") or "").lower()
    url = fmt.get("url") or ""
    if not url or not url.startswith(("http://", "https://")):
        return False
    if vcodec == "none" or acodec == "none":
        return False
    if "m3u8" in proto:
        return False
    return ext == "mp4"


def _is_hls_video(fmt):
    proto = (fmt.get("protocol") or "").lower()
    vcodec = (fmt.get("vcodec") or "none").lower()
    url = fmt.get("url") or ""
    if not url or not url.startswith(("http://", "https://")):
        return False
    return ("m3u8" in proto or ".m3u8" in url.lower()) and vcodec != "none"


def _video_codec_rank(vcodec):
    vc = (vcodec or "").lower()
    # Prefer H.264 (universal Android hardware decode + MediaMuxer), then HEVC, then AV1
    if vc.startswith("avc") or vc.startswith("h264"):
        return 3
    if vc.startswith("hev") or vc.startswith("hvc"):
        return 2
    if vc.startswith("av01"):
        return 1
    return 0


def _clean_headers(raw_headers):
    out = {}
    if isinstance(raw_headers, dict):
        for k, v in raw_headers.items():
            if k and v is not None:
                out[str(k)] = str(v)
    return out


def _base_ydl_opts():
    return {
        "quiet": True,
        "no_warnings": True,
        "skip_download": True,
        "noplaylist": True,
        "socket_timeout": 20,
        "retries": 2,
        "nocheckcertificate": False,
        "cachedir": False,
    }


def is_available(app_files_dir=""):
    _inject_override_zip(app_files_dir)
    try:
        import yt_dlp  # noqa: F401

        return True
    except Exception:
        return False


def probe_media(url, app_files_dir=""):
    _inject_override_zip(app_files_dir)
    try:
        import yt_dlp

        opts = _base_ydl_opts()
        with yt_dlp.YoutubeDL(opts) as ydl:
            info = ydl.extract_info(url, download=False)
        if not isinstance(info, dict):
            return json.dumps({"ok": False, "error": "Could not extract media metadata"})
        # If a playlist URL was passed directly to single-media probe, inspect first entry
        if info.get("_type") == "playlist" and info.get("entries"):
            first = next((e for e in info["entries"] if isinstance(e, dict)), None)
            if first:
                info = first

        title = (info.get("title") or "Video").strip() or "Video"
        uploader = (info.get("uploader") or info.get("channel") or "").strip() or None
        dur_raw = info.get("duration")
        duration_seconds = int(round(dur_raw)) if isinstance(dur_raw, (int, float)) and dur_raw > 0 else None
        thumb = (info.get("thumbnail") or "").strip()
        thumbnail = thumb if thumb.startswith(("http://", "https://")) else None
        webpage_url = (info.get("webpage_url") or url).strip() or url
        extractor = info.get("extractor_key") or info.get("extractor") or None

        formats = info.get("formats") or []
        best_audio_bytes = 0
        for fmt in formats:
            if _is_android_muxable_audio(fmt):
                sz = _fmt_size(fmt)
                if sz > best_audio_bytes:
                    best_audio_bytes = sz
        if best_audio_bytes == 0:
            for fmt in formats:
                if (fmt.get("vcodec") or "none") == "none" and (fmt.get("acodec") or "none") != "none":
                    sz = _fmt_size(fmt)
                    if sz > best_audio_bytes:
                        best_audio_bytes = sz

        video_by_height = {}
        for fmt in formats:
            if not (_is_android_muxable_mp4_video(fmt) or _is_progressive_mp4(fmt) or _is_hls_video(fmt)):
                continue
            h = fmt.get("height")
            if not isinstance(h, (int, float)) or h < 144:
                continue
            bucket = _normalize_height_bucket(int(h))
            sz = _fmt_size(fmt)
            acodec = (fmt.get("acodec") or "none").lower()
            est = sz + best_audio_bytes if (acodec == "none" and sz > 0) else sz
            if est > video_by_height.get(bucket, -1):
                video_by_height[bucket] = est

        # Fallback if extractor only returned top-level url without formats array
        if not video_by_height and info.get("url"):
            h = info.get("height")
            if isinstance(h, (int, float)) and h >= 144:
                video_by_height[_normalize_height_bucket(int(h))] = _fmt_size(info)

        presets = []
        top_height = max(video_by_height.keys()) if video_by_height else None
        top_est = max(video_by_height.values()) if video_by_height else 0
        presets.append(
            {
                "key": "best",
                "label": "Best Quality (MP4)",
                "ext": "mp4",
                "height": top_height,
                "approx_bytes": top_est if top_est > 0 else None,
                "is_audio_only": False,
            }
        )

        for h in sorted(video_by_height.keys(), reverse=True):
            est = video_by_height[h]
            tag_map = {
                2160: "4K (2160p)",
                1440: "1440p QHD",
                1080: "1080p HD",
                720: "720p HD",
            }
            tag = tag_map.get(h, f"{h}p")
            presets.append(
                {
                    "key": str(h),
                    "label": f"{tag} (MP4)",
                    "ext": "mp4",
                    "height": h,
                    "approx_bytes": est if est > 0 else None,
                    "is_audio_only": False,
                }
            )

        presets.append(
            {
                "key": "audio_m4a",
                "label": "Audio Only (M4A)",
                "ext": "m4a",
                "height": None,
                "approx_bytes": best_audio_bytes if best_audio_bytes > 0 else None,
                "is_audio_only": True,
            }
        )

        return json.dumps(
            {
                "ok": True,
                "info": {
                    "title": title,
                    "uploader": uploader,
                    "duration_seconds": duration_seconds,
                    "thumbnail": thumbnail,
                    "webpage_url": webpage_url,
                    "extractor": extractor,
                    "presets": presets,
                },
            },
            ensure_ascii=False,
        )
    except Exception as e:
        return json.dumps({"ok": False, "error": str(e)}, ensure_ascii=False)


def probe_playlist(url, max_entries=100, app_files_dir=""):
    _inject_override_zip(app_files_dir)
    try:
        import yt_dlp

        limit = max(1, min(int(max_entries or 100), 200))
        opts = {
            "quiet": True,
            "no_warnings": True,
            "skip_download": True,
            "extract_flat": "in_playlist",
            "playlistend": limit,
            "socket_timeout": 20,
            "retries": 2,
            "cachedir": False,
        }
        with yt_dlp.YoutubeDL(opts) as ydl:
            info = ydl.extract_info(url, download=False)
        if not isinstance(info, dict):
            return json.dumps({"ok": False, "error": "Could not read playlist"}, ensure_ascii=False)

        raw_entries = info.get("entries")
        if raw_entries is None:
            raw_entries = [info]
        else:
            raw_entries = list(raw_entries)[:limit]

        entries = []
        for idx, item in enumerate(raw_entries):
            if not isinstance(item, dict):
                continue
            item_url = item.get("webpage_url") or item.get("url") or ""
            item_id = str(item.get("id") or f"item-{idx + 1}")
            if item_url and not item_url.startswith(("http://", "https://")):
                ie = (item.get("ie_key") or info.get("extractor_key") or "").lower()
                if "youtube" in ie:
                    item_url = f"https://www.youtube.com/watch?v={item_url}"
                else:
                    continue
            if not item_url:
                continue
            title = (item.get("title") or "").strip()
            if not title or title in ("[Deleted video]", "[Private video]"):
                continue
            dur_raw = item.get("duration")
            duration_seconds = int(round(dur_raw)) if isinstance(dur_raw, (int, float)) and dur_raw > 0 else None
            uploader = (item.get("uploader") or item.get("channel") or "").strip() or None
            thumb = (item.get("thumbnail") or "").strip()
            if not thumb:
                thumbs = item.get("thumbnails")
                if isinstance(thumbs, list) and thumbs:
                    tlast = thumbs[-1]
                    if isinstance(tlast, dict):
                        thumb = (tlast.get("url") or "").strip()
            thumbnail = thumb if thumb.startswith(("http://", "https://")) else None
            entries.append(
                {
                    "id": item_id,
                    "title": title,
                    "url": item_url,
                    "duration_seconds": duration_seconds,
                    "uploader": uploader,
                    "thumbnail": thumbnail,
                }
            )

        if not entries:
            return json.dumps({"ok": False, "error": "No downloadable videos found in playlist"}, ensure_ascii=False)

        return json.dumps(
            {
                "ok": True,
                "playlist": {
                    "title": (info.get("title") or "Playlist").strip() or "Playlist",
                    "uploader": (info.get("uploader") or info.get("channel") or "").strip() or None,
                    "webpage_url": (info.get("webpage_url") or url).strip() or url,
                    "entries": entries,
                },
            },
            ensure_ascii=False,
        )
    except Exception as e:
        return json.dumps({"ok": False, "error": str(e)}, ensure_ascii=False)


def resolve_stream(url, format_key="best", app_files_dir=""):
    _inject_override_zip(app_files_dir)
    try:
        import yt_dlp

        opts = _base_ydl_opts()
        with yt_dlp.YoutubeDL(opts) as ydl:
            info = ydl.extract_info(url, download=False)
        if not isinstance(info, dict):
            return json.dumps({"ok": False, "error": "Could not extract stream URL"}, ensure_ascii=False)
        if info.get("_type") == "playlist" and info.get("entries"):
            first = next((e for e in info["entries"] if isinstance(e, dict)), None)
            if first:
                info = first

        title = (info.get("title") or "Video").strip() or "Video"
        base_headers = _clean_headers(info.get("http_headers"))
        formats = info.get("formats") or []
        key = (format_key or "best").strip().lower()

        # 1. Audio-only download (M4A direct — plays natively on Android without FFmpeg!)
        if key in ("audio_m4a", "audio_mp3"):
            audio_cands = [f for f in formats if _is_android_muxable_audio(f)]
            if not audio_cands:
                audio_cands = [
                    f
                    for f in formats
                    if (f.get("vcodec") or "none") == "none"
                    and (f.get("acodec") or "none") != "none"
                    and (f.get("url") or "").startswith(("http://", "https://"))
                    and "m3u8" not in (f.get("protocol") or "").lower()
                ]
            if audio_cands:
                best_a = max(
                    audio_cands,
                    key=lambda f: (
                        1 if (f.get("ext") or "").lower() == "m4a" else 0,
                        float(f.get("abr") or f.get("tbr") or 0),
                        _fmt_size(f),
                    ),
                )
                hdrs = dict(base_headers)
                hdrs.update(_clean_headers(best_a.get("http_headers")))
                ext = (best_a.get("ext") or "m4a").lower()
                if ext == "mp4":
                    ext = "m4a"
                return json.dumps(
                    {
                        "ok": True,
                        "stream": {
                            "title": title,
                            "ext": ext,
                            "video_url": best_a["url"],
                            "video_headers": hdrs,
                            "audio_url": None,
                            "audio_headers": {},
                            "approx_bytes": _fmt_size(best_a) or None,
                            "is_audio_only": True,
                        },
                    },
                    ensure_ascii=False,
                )

        max_height = None
        if key.isdigit():
            max_height = int(key)

        # Find best compatible M4A audio track for adaptive MP4 muxing
        mux_audios = [f for f in formats if _is_android_muxable_audio(f)]
        best_audio = (
            max(
                mux_audios,
                key=lambda f: (
                    1 if (f.get("acodec") or "").lower().startswith("mp4a") else 0,
                    float(f.get("abr") or f.get("tbr") or 0),
                    _fmt_size(f),
                ),
            )
            if mux_audios
            else None
        )

        # 2. Prefer adaptive MP4 (H.264 / HEVC / AV1) + M4A audio (lossless MediaMuxer remux!)
        def _height_ok(fmt):
            h = fmt.get("height") or 0
            if max_height is None:
                return h >= 144
            return 144 <= h <= max_height + 20

        adaptive_mp4s = [
            f
            for f in formats
            if _is_android_muxable_mp4_video(f)
            and (f.get("acodec") or "none").lower() == "none"
            and _height_ok(f)
        ]
        # Prefer H.264/HEVC for <=1080p (universal hardware decode), allow AV1 for >1080p
        if adaptive_mp4s and best_audio is not None:
            best_v = max(
                adaptive_mp4s,
                key=lambda f: (
                    int(f.get("height") or 0),
                    _video_codec_rank(f.get("vcodec")),
                    float(f.get("fps") or 0),
                    float(f.get("vbr") or f.get("tbr") or 0),
                ),
            )
            vh = dict(base_headers)
            vh.update(_clean_headers(best_v.get("http_headers")))
            ah = dict(base_headers)
            ah.update(_clean_headers(best_audio.get("http_headers")))
            total_est = _fmt_size(best_v) + _fmt_size(best_audio)
            return json.dumps(
                {
                    "ok": True,
                    "stream": {
                        "title": title,
                        "ext": "mp4",
                        "video_url": best_v["url"],
                        "video_headers": vh,
                        "audio_url": best_audio["url"],
                        "audio_headers": ah,
                        "approx_bytes": total_est if total_est > 0 else None,
                        "is_audio_only": False,
                    },
                },
                ensure_ascii=False,
            )

        # 3. Progressive MP4 (already muxed video + audio, e.g. X/TikTok/Reddit/YouTube 360p)
        prog_mp4s = [f for f in formats if _is_progressive_mp4(f) and _height_ok(f)]
        if not prog_mp4s:
            prog_mp4s = [f for f in formats if _is_progressive_mp4(f)]
        if prog_mp4s:
            best_p = max(
                prog_mp4s,
                key=lambda f: (
                    int(f.get("height") or 0),
                    float(f.get("tbr") or 0),
                    _fmt_size(f),
                ),
            )
            vh = dict(base_headers)
            vh.update(_clean_headers(best_p.get("http_headers")))
            return json.dumps(
                {
                    "ok": True,
                    "stream": {
                        "title": title,
                        "ext": "mp4",
                        "video_url": best_p["url"],
                        "video_headers": vh,
                        "audio_url": None,
                        "audio_headers": {},
                        "approx_bytes": _fmt_size(best_p) or None,
                        "is_audio_only": False,
                    },
                },
                ensure_ascii=False,
            )

        # 4. HLS (.m3u8) fallback (handled natively by our pure-Rust parallel HLS engine!)
        hls_cands = [f for f in formats if _is_hls_video(f) and _height_ok(f)]
        if not hls_cands:
            hls_cands = [f for f in formats if _is_hls_video(f)]
        if hls_cands:
            best_h = max(
                hls_cands,
                key=lambda f: (int(f.get("height") or 0), float(f.get("tbr") or 0)),
            )
            vh = dict(base_headers)
            vh.update(_clean_headers(best_h.get("http_headers")))
            return json.dumps(
                {
                    "ok": True,
                    "stream": {
                        "title": title,
                        "ext": "mp4",
                        "video_url": best_h["url"],
                        "video_headers": vh,
                        "audio_url": None,
                        "audio_headers": {},
                        "approx_bytes": _fmt_size(best_h) or None,
                        "is_audio_only": False,
                    },
                },
                ensure_ascii=False,
            )

        # 5. Direct top-level URL fallback
        direct_url = info.get("url") or ""
        if direct_url.startswith(("http://", "https://")):
            return json.dumps(
                {
                    "ok": True,
                    "stream": {
                        "title": title,
                        "ext": (info.get("ext") or "mp4").lower(),
                        "video_url": direct_url,
                        "video_headers": base_headers,
                        "audio_url": None,
                        "audio_headers": {},
                        "approx_bytes": _fmt_size(info) or None,
                        "is_audio_only": False,
                    },
                },
                ensure_ascii=False,
            )

        return json.dumps(
            {"ok": False, "error": "No compatible video/audio streams found for this link"},
            ensure_ascii=False,
        )
    except Exception as e:
        return json.dumps({"ok": False, "error": str(e)}, ensure_ascii=False)
