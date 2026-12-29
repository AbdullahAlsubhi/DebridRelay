export type SmartAddMode = "magnet" | "hoster" | "direct" | "video";

export interface SmartLinkMatch {
  mode: SmartAddMode;
  value: string;
  isTorrentUrl: boolean;
  count: number;
  kindLabel: string;
}

const KNOWN_DEBRID_HOSTERS = [
  "1fichier.com",
  "rapidgator.net",
  "rg.to",
  "mega.nz",
  "mediafire.com",
  "nitroflare.com",
  "turbobit.net",
  "katfile.com",
  "ddownload.com",
  "pixeldrain.com",
  "gofile.io",
  "krakenfiles.com",
  "buzzheavier.com",
  "fuckingfast.co",
  "datanodes.to",
  "uploadgig.com",
  "alfafile.net",
  "filefactory.com",
  "hitfile.net",
  "mexa.sh",
  "send.cm",
  "qiwi.gg",
  "vikingfile.com",
  "fikper.com",
  "hexload.com",
  "drop.download",
  "uptobox.com",
  "bunkr.cr",
  "bunkr.si",
  "bunkr.sk",
];

const NON_VIDEO_DIRECT_EXT_RE =
  /\.(zip|rar|7z|tar|gz|tgz|bz2|xz|zst|iso|img|exe|msi|dmg|pkg|deb|rpm|appimage|apk|pdf|epub|torrent|bin|cab|nsp|xci|rom|pak|m3u8|mpd|mp4|mkv|webm|mov|avi|mp3|m4a|flac|wav)(\?.*)?$/i;

function hostMatches(host: string, domain: string): boolean {
  return host === domain || host.endsWith(`.${domain}`);
}

function isVideoPageUrl(parsed: URL): boolean {
  const host = parsed.hostname.toLowerCase().replace(/^www\./, "");
  const path = parsed.pathname;
  const pathLower = path.toLowerCase();

  // Direct file links (including .mp4/.m3u8/.torrent/.zip) should stay Direct or Torrent
  if (NON_VIDEO_DIRECT_EXT_RE.test(pathLower)) {
    return false;
  }

  if (hostMatches(host, "youtu.be")) {
    return path.length > 1;
  }
  if (hostMatches(host, "youtube.com")) {
    return (
      /^\/(watch|shorts\/|live\/|embed\/|v\/)/i.test(path) ||
      parsed.searchParams.has("v")
    );
  }
  if (hostMatches(host, "x.com") || hostMatches(host, "twitter.com")) {
    return /\/status\/\d+/i.test(path) || /^\/i\/(broadcasts|spaces|status)\//i.test(path);
  }
  if (hostMatches(host, "reddit.com") || hostMatches(host, "redd.it")) {
    return host === "v.redd.it" || /\/comments\/|\/s\//i.test(path);
  }
  if (hostMatches(host, "instagram.com")) {
    return /^\/(reel|reels|p|tv|stories)\//i.test(path);
  }
  if (hostMatches(host, "facebook.com") || hostMatches(host, "fb.watch")) {
    return (
      hostMatches(host, "fb.watch") ||
      /^\/(watch|reel|videos|share\/[vr]|.*\/videos\/)/i.test(path)
    );
  }
  if (
    hostMatches(host, "tiktok.com") ||
    hostMatches(host, "twitch.tv") ||
    hostMatches(host, "vimeo.com") ||
    hostMatches(host, "dailymotion.com") ||
    hostMatches(host, "dai.ly") ||
    hostMatches(host, "soundcloud.com") ||
    hostMatches(host, "kick.com") ||
    hostMatches(host, "bilibili.com") ||
    hostMatches(host, "b23.tv") ||
    hostMatches(host, "rumble.com") ||
    hostMatches(host, "odysee.com") ||
    hostMatches(host, "streamable.com") ||
    hostMatches(host, "nicovideo.jp") ||
    hostMatches(host, "bandcamp.com")
  ) {
    return path.length > 1;
  }

  return false;
}

function classifySingleLine(line: string): {
  mode: SmartAddMode;
  isTorrentUrl: boolean;
  kindLabel: string;
} | null {
  const trimmed = line.trim();
  if (!trimmed || trimmed.length > 4000 || /\s/.test(trimmed)) {
    return null;
  }

  // 1. Magnet URI
  if (/^magnet:\?/i.test(trimmed)) {
    return { mode: "magnet", isTorrentUrl: false, kindLabel: "Magnet" };
  }

  // 2. Bare BitTorrent InfoHash (40-char SHA1 hex or 32-char Base32 with digits)
  if (/^[a-fA-F0-9]{40}$/.test(trimmed) || /^(?=.*[2-7])[A-Za-z2-7]{32}$/.test(trimmed)) {
    return { mode: "magnet", isTorrentUrl: false, kindLabel: "Magnet" };
  }

  // 3. HTTP / HTTPS URLs only (plain text queries never match)
  if (!/^https?:\/\//i.test(trimmed)) {
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  const host = parsed.hostname.toLowerCase().replace(/^www\./, "");
  if (!host || (!host.includes(".") && host !== "localhost")) {
    return null;
  }

  // 4. Remote .torrent URL -> handled by Rust's add_magnet_or_torrent_url in Magnet mode
  const pathLower = parsed.pathname.toLowerCase();
  if (pathLower.endsWith(".torrent")) {
    return { mode: "magnet", isTorrentUrl: true, kindLabel: "Torrent" };
  }

  // 5. Known Debrid Hoster URLs
  if (KNOWN_DEBRID_HOSTERS.some((d) => hostMatches(host, d))) {
    return { mode: "hoster", isTorrentUrl: false, kindLabel: "Hoster" };
  }

  // 6. Supported Video / Audio Page URLs
  if (isVideoPageUrl(parsed)) {
    return { mode: "video", isTorrentUrl: false, kindLabel: "Video" };
  }

  // 7. Any other valid HTTP/HTTPS URL -> Direct Download
  return { mode: "direct", isTorrentUrl: false, kindLabel: "Direct URL" };
}

/**
 * Classifies pasted or typed input as a downloadable link (Video, Magnet, Torrent URL,
 * Debrid Hoster, or Direct URL), or returns `null` for ordinary search text.
 * Supports single links and multi-line link batches (every non-empty line must be a link).
 */
export function classifySmartInput(raw: string | null | undefined): SmartLinkMatch | null {
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const lines = trimmed
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  if (lines.length === 0) return null;

  const classified = lines.map(classifySingleLine);
  if (classified.some((c) => c === null)) {
    return null;
  }

  const first = classified[0]!;
  // Multi-line video links are not batch-probed individually; keep single video as "video",
  // and fall back multi-line mixed URLs to the first link's mode (or "direct" if multiple video URLs).
  const mode: SmartAddMode =
    lines.length > 1 && first.mode === "video" ? "direct" : first.mode;

  return {
    mode,
    value: lines.join("\n"),
    isTorrentUrl: first.isTorrentUrl,
    count: lines.length,
    kindLabel:
      lines.length > 1 && first.mode === "video" ? "Direct URL" : first.kindLabel,
  };
}
