import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  CheckSquare,
  ClipboardPaste,
  FileUp,
  Film,
  Globe,
  Link2,
  ListVideo,
  Loader2,
  Magnet,
  Search,
  Square,
  X,
} from "lucide-react";
import { api } from "../lib/api";
import {
  fileToBase64,
  formatBytes,
  isTorrentJunkFile,
  joinFolderPath,
  sanitizeFolderName,
} from "../lib/format";
import { COUNT_FILES, COUNT_ITEMS, formatPlural, useI18n } from "../lib/i18n";
import {
  classifySmartInput,
  isDedicatedPlaylistUrl,
  isPlaylistUrl,
} from "../lib/smartLink";
import type { CloudItem, PlaylistInfo, SaveChoice, YtdlpMediaInfo } from "../types";

export type QuickAddMode = "magnet" | "torrent_file" | "hoster" | "direct" | "video";

export interface QuickAddPrefill {
  input: string;
  mode?: QuickAddMode;
  autoProbe?: boolean;
  nonce: number;
}

interface QuickAddModalProps {
  open: boolean;
  isAndroid?: boolean;
  prefill?: QuickAddPrefill | null;
  onClose: () => void;
  requestSaveDir: (
    itemName: string,
    sizeHint?: number,
    opts?: { url?: string; isMultiFile?: boolean }
  ) => Promise<SaveChoice | null>;
  onCloudAdded: () => void;
  onNeedsFilePick: (item: CloudItem, saveDir: string | null) => void;
  onDownloadStarted: () => void;
  onNotify: (type: "success" | "error" | "info", title: string, detail?: string) => void;
}

type AddMode = QuickAddMode;

const BATCH_VIDEO_QUALITIES = [
  { key: "best", label: "Best (MP4)", ext: "mp4", desktopOnly: false },
  { key: "1080", label: "1080p HD", ext: "mp4", desktopOnly: false },
  { key: "720", label: "720p HD", ext: "mp4", desktopOnly: false },
  { key: "480", label: "480p", ext: "mp4", desktopOnly: false },
  { key: "audio_mp3", label: "Audio (MP3)", ext: "mp3", desktopOnly: true },
  { key: "audio_m4a", label: "Audio (M4A)", ext: "m4a", desktopOnly: false },
] as const;

function formatDurationClock(secs?: number | null): string {
  if (!secs || secs <= 0) return "";
  const h = Math.floor(secs / 3600);
  const m = Math.floor((secs % 3600) / 60);
  const s = Math.floor(secs % 60);
  const pad = (n: number) => String(n).padStart(2, "0");
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

export function QuickAddModal({
  open,
  isAndroid = false,
  prefill = null,
  onClose,
  requestSaveDir,
  onCloudAdded,
  onNeedsFilePick,
  onDownloadStarted,
  onNotify,
}: QuickAddModalProps) {
  const { lang, t } = useI18n();
  const [mode, setMode] = useState<AddMode>("magnet");
  const [input, setInput] = useState("");
  const [customName, setCustomName] = useState("");
  const [autoDownload, setAutoDownload] = useState(true);
  const [onlyIfCached, setOnlyIfCached] = useState(false);
  const [torrentFile, setTorrentFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [uncheckedLinks, setUncheckedLinks] = useState<Set<number>>(new Set());

  // Built-in video-page & playlist state (works on both desktop & Android!)
  const [probingVideo, setProbingVideo] = useState(false);
  const [videoInfo, setVideoInfo] = useState<YtdlpMediaInfo | null>(null);
  const [videoProbeErr, setVideoProbeErr] = useState<string | null>(null);
  const [selectedPresetKey, setSelectedPresetKey] = useState<string>("best");

  // Playlist / batch grabber state
  const [videoScope, setVideoScope] = useState<"single" | "playlist">("single");
  const [probingPlaylist, setProbingPlaylist] = useState(false);
  const [playlistInfo, setPlaylistInfo] = useState<PlaylistInfo | null>(null);
  const [playlistErr, setPlaylistErr] = useState<string | null>(null);
  const [uncheckedPlaylistIds, setUncheckedPlaylistIds] = useState<Set<string>>(new Set());
  const [playlistFilter, setPlaylistFilter] = useState("");
  const [playlistQualityKey, setPlaylistQualityKey] = useState<string>("best");
  const [playlistSubfolder, setPlaylistSubfolder] = useState(true);

  // Smart auto-detection guards (never fight manual tab switches or double-probe)
  const manualOverrideForInputRef = useRef<string | null>(null);
  const lastAutoProbedUrlRef = useRef<string | null>(null);
  const lastAutoProbedPlaylistRef = useRef<string | null>(null);
  const appliedPrefillNonceRef = useRef<number | null>(null);
  const probeSeqRef = useRef(0);
  const playlistSeqRef = useRef(0);

  const trimmedSingleUrl = input.trim();
  const detectedSmart = useMemo(() => classifySmartInput(input), [input]);
  const singleLineUrl = !trimmedSingleUrl.includes("\n") ? trimmedSingleUrl : "";
  const urlHasPlaylist = Boolean(singleLineUrl && isPlaylistUrl(singleLineUrl));
  const urlIsDedicatedPlaylist = Boolean(singleLineUrl && isDedicatedPlaylistUrl(singleLineUrl));
  const looksLikeVideoPage = Boolean(singleLineUrl && detectedSmart?.mode === "video");

  const batchQualityOptions = useMemo(
    () => BATCH_VIDEO_QUALITIES.filter((q) => !isAndroid || !q.desktopOnly),
    [isAndroid]
  );

  const handleProbeVideo = useCallback(async (overrideUrl?: string) => {
    const target = (overrideUrl ?? input).trim();
    if (!target.startsWith("http://") && !target.startsWith("https://")) return;
    const seq = ++probeSeqRef.current;
    lastAutoProbedUrlRef.current = target;
    setProbingVideo(true);
    setVideoProbeErr(null);
    try {
      const info = await api.probeMediaUrl(target);
      if (probeSeqRef.current !== seq) return;
      setVideoInfo(info);
      setSelectedPresetKey(info.presets[0]?.key || "best");
    } catch (e) {
      if (probeSeqRef.current !== seq) return;
      setVideoInfo(null);
      setVideoProbeErr(String(e));
    } finally {
      if (probeSeqRef.current === seq) {
        setProbingVideo(false);
      }
    }
  }, [input]);

  const handleProbePlaylist = useCallback(async (overrideUrl?: string) => {
    const target = (overrideUrl ?? input).trim();
    if (!target.startsWith("http://") && !target.startsWith("https://")) return;
    const seq = ++playlistSeqRef.current;
    lastAutoProbedPlaylistRef.current = target;
    setProbingPlaylist(true);
    setPlaylistErr(null);
    try {
      const info = await api.probePlaylistUrl(target, 100);
      if (playlistSeqRef.current !== seq) return;
      setPlaylistInfo(info);
      setUncheckedPlaylistIds(new Set());
      setPlaylistFilter("");
    } catch (e) {
      if (playlistSeqRef.current !== seq) return;
      setPlaylistInfo(null);
      setPlaylistErr(String(e));
    } finally {
      if (playlistSeqRef.current === seq) {
        setProbingPlaylist(false);
      }
    }
  }, [input]);

  // Apply external prefill (e.g. when a user pastes a link directly into Search)
  useEffect(() => {
    if (!open) {
      probeSeqRef.current++;
      playlistSeqRef.current++;
      appliedPrefillNonceRef.current = null;
      manualOverrideForInputRef.current = null;
      lastAutoProbedUrlRef.current = null;
      lastAutoProbedPlaylistRef.current = null;
      setInput("");
      setCustomName("");
      setTorrentFile(null);
      setVideoInfo(null);
      setVideoProbeErr(null);
      setProbingVideo(false);
      setVideoScope("single");
      setPlaylistInfo(null);
      setPlaylistErr(null);
      setProbingPlaylist(false);
      setUncheckedPlaylistIds(new Set());
      setPlaylistFilter("");
      return;
    }
    if (!prefill || appliedPrefillNonceRef.current === prefill.nonce) return;
    appliedPrefillNonceRef.current = prefill.nonce;
    const cleanInput = prefill.input.trim();
    const smart = classifySmartInput(cleanInput);
    const nextMode: AddMode = prefill.mode ?? smart?.mode ?? "magnet";
    const dedicatedPl = !cleanInput.includes("\n") && isDedicatedPlaylistUrl(cleanInput);
    manualOverrideForInputRef.current = null;
    lastAutoProbedUrlRef.current = null;
    lastAutoProbedPlaylistRef.current = null;
    setInput(cleanInput);
    setMode(nextMode);
    setCustomName("");
    setVideoInfo(null);
    setVideoProbeErr(null);
    setPlaylistInfo(null);
    setPlaylistErr(null);
    setVideoScope(dedicatedPl ? "playlist" : "single");
    if (nextMode === "video" && prefill.autoProbe !== false && cleanInput && !cleanInput.includes("\n")) {
      if (dedicatedPl) {
        void handleProbePlaylist(cleanInput);
      } else {
        void handleProbeVideo(cleanInput);
      }
    }
  }, [open, prefill, handleProbeVideo, handleProbePlaylist]);

  // Auto-switch tab when user pastes/types a recognizable link (unless user manually overrode tab for this exact input)
  useEffect(() => {
    if (!open || mode === "torrent_file") return;
    const trimmed = input.trim();
    if (!trimmed) {
      manualOverrideForInputRef.current = null;
      lastAutoProbedUrlRef.current = null;
      lastAutoProbedPlaylistRef.current = null;
      return;
    }
    if (manualOverrideForInputRef.current === trimmed) return;
    if (detectedSmart && detectedSmart.mode !== mode) {
      setMode(detectedSmart.mode);
    }
  }, [open, input, mode, detectedSmart]);

  useEffect(() => {
    if (mode !== "video") return;
    setVideoInfo(null);
    setVideoProbeErr(null);
    setPlaylistInfo(null);
    setPlaylistErr(null);
    if (urlIsDedicatedPlaylist) {
      setVideoScope("playlist");
    } else if (!urlHasPlaylist) {
      setVideoScope("single");
    }
  }, [input, mode, urlIsDedicatedPlaylist, urlHasPlaylist]);

  // Auto-fetch single video qualities OR playlist items when a single URL is entered in Video URL mode
  useEffect(() => {
    if (!open || mode !== "video") return;
    if (!looksLikeVideoPage || !singleLineUrl) return;
    if (videoScope === "playlist" && urlHasPlaylist) {
      if (lastAutoProbedPlaylistRef.current === singleLineUrl) return;
      const timer = setTimeout(() => {
        if (lastAutoProbedPlaylistRef.current !== singleLineUrl) {
          void handleProbePlaylist(singleLineUrl);
        }
      }, 220);
      return () => clearTimeout(timer);
    }
    if (videoScope === "single" && !urlIsDedicatedPlaylist) {
      if (lastAutoProbedUrlRef.current === singleLineUrl) return;
      const timer = setTimeout(() => {
        if (lastAutoProbedUrlRef.current !== singleLineUrl) {
          void handleProbeVideo(singleLineUrl);
        }
      }, 220);
      return () => clearTimeout(timer);
    }
  }, [
    open,
    mode,
    looksLikeVideoPage,
    singleLineUrl,
    videoScope,
    urlHasPlaylist,
    urlIsDedicatedPlaylist,
    handleProbeVideo,
    handleProbePlaylist,
  ]);

  const parsedLinks = useMemo(() => {
    if (mode === "torrent_file") return [];
    const rawLines = input
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0);
    // Deduplicate identical pasted lines while preserving order
    return Array.from(new Set(rawLines));
  }, [input, mode]);

  const isMultiLink = parsedLinks.length > 1;

  useEffect(() => {
    setUncheckedLinks(new Set());
  }, [input, mode]);

  const selectedLinks = useMemo(
    () => parsedLinks.filter((_, idx) => !uncheckedLinks.has(idx)),
    [parsedLinks, uncheckedLinks]
  );

  const visiblePlaylistEntries = useMemo(() => {
    if (!playlistInfo) return [];
    const q = playlistFilter.trim().toLowerCase();
    if (!q) return playlistInfo.entries;
    return playlistInfo.entries.filter(
      (e) =>
        e.title.toLowerCase().includes(q) ||
        (e.uploader || "").toLowerCase().includes(q)
    );
  }, [playlistInfo, playlistFilter]);

  const selectedPlaylistEntries = useMemo(() => {
    if (!playlistInfo) return [];
    return playlistInfo.entries.filter((e) => !uncheckedPlaylistIds.has(e.id));
  }, [playlistInfo, uncheckedPlaylistIds]);

  const togglePlaylistEntry = (id: string) => {
    setUncheckedPlaylistIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleAllPlaylistEntries = () => {
    if (!playlistInfo) return;
    const visibleIds = visiblePlaylistEntries.map((e) => e.id);
    const allChecked = visibleIds.every((id) => !uncheckedPlaylistIds.has(id));
    setUncheckedPlaylistIds((prev) => {
      const next = new Set(prev);
      for (const id of visibleIds) {
        if (allChecked) next.add(id);
        else next.delete(id);
      }
      return next;
    });
  };

  const toggleLinkIdx = (idx: number) => {
    setUncheckedLinks((prev) => {
      const next = new Set(prev);
      if (next.has(idx)) next.delete(idx);
      else next.add(idx);
      return next;
    });
  };

  const toggleAllLinks = () => {
    if (selectedLinks.length === parsedLinks.length) {
      setUncheckedLinks(new Set(parsedLinks.map((_, i) => i)));
    } else {
      setUncheckedLinks(new Set());
    }
  };

  const linkShortLabel = (raw: string) => {
    const dn = /[?&]dn=([^&]+)/i.exec(raw);
    if (dn) {
      try {
        return decodeURIComponent(dn[1].replace(/\+/g, " "));
      } catch {
        return dn[1];
      }
    }
    try {
      const u = new URL(raw);
      const seg = u.pathname.split("/").filter(Boolean).pop();
      if (seg) return decodeURIComponent(seg);
      return u.hostname;
    } catch {
      return raw.length > 64 ? `${raw.slice(0, 61)}...` : raw;
    }
  };

  if (!open) return null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      const targets = isMultiLink ? selectedLinks : parsedLinks;
      if (mode === "magnet") {
        if (targets.length === 0) throw new Error(t("quickAdd.errMagnet"));
        const magnets = targets.map((v) =>
          /^magnet:/i.test(v) || /^https?:\/\//i.test(v)
            ? v
            : `magnet:?xt=urn:btih:${v}`
        );

        if (magnets.length === 1) {
          const magnet = magnets[0];
          if (autoDownload && !onlyIfCached) {
            const choice = await requestSaveDir(customName.trim() || "Magnet Download");
            if (choice === null) return;
            const outcome = await api.sendAndDownload(
              magnet,
              customName.trim() || null,
              true,
              choice.dir,
              choice.fetchSubtitles
            );
            onCloudAdded();
            if (outcome.started_downloads.length > 0) {
              onNotify(
                "success",
                t("toast.instantDownloadStarted"),
                outcome.started_downloads[0].name
              );
              onDownloadStarted();
            } else if (outcome.needs_file_selection && outcome.item) {
              onNotify("info", t("toast.cachedPickFiles"), t("toast.cachedPickFilesDetail"));
              onClose();
              onNeedsFilePick(outcome.item, choice.dir);
              return;
            } else {
              onNotify("success", t("toast.sentToCloud"), outcome.added.message);
            }
          } else {
            const res = await api.addMagnet(
              magnet,
              onlyIfCached,
              customName.trim() || null
            );
            onCloudAdded();
            onNotify("success", t("toast.addedToCloud"), res.message);
          }
        } else {
          let choice: SaveChoice | null = null;
          if (autoDownload && !onlyIfCached) {
            choice = await requestSaveDir(formatPlural(lang, magnets.length, COUNT_ITEMS));
            if (choice === null) return;
          }
          let started = 0;
          let addedCloud = 0;
          let failed = 0;
          for (const magnet of magnets) {
            try {
              if (autoDownload && !onlyIfCached && choice) {
                const outcome = await api.sendAndDownload(
                  magnet,
                  null,
                  true,
                  choice.dir,
                  choice.fetchSubtitles
                );
                if (outcome.started_downloads.length > 0) {
                  started += outcome.started_downloads.length;
                } else if (outcome.needs_file_selection && outcome.item) {
                  const realFiles = outcome.item.files.filter(
                    (f) =>
                      !isTorrentJunkFile(f.short_name, f.size) &&
                      !isTorrentJunkFile(f.name, f.size)
                  );
                  const filesToQueue = realFiles.length > 0 ? realFiles : outcome.item.files;
                  const targetDir =
                    filesToQueue.length >= 2
                      ? joinFolderPath(choice.dir, sanitizeFolderName(outcome.item.name))
                      : choice.dir;
                  for (const f of filesToQueue) {
                    await api.downloadCloudFile({
                      itemId: outcome.item.id,
                      fileId: f.id,
                      fileName: f.short_name,
                      kind: outcome.item.kind,
                      zip: false,
                      accountId: outcome.item.account_id,
                      saveDir: targetDir,
                      fetchSubtitles: choice.fetchSubtitles,
                      relativePath: f.name,
                      rootFolder: outcome.item.name,
                      expectedMd5: f.md5 ?? null,
                    });
                    started++;
                  }
                } else {
                  addedCloud++;
                }
              } else {
                await api.addMagnet(magnet, onlyIfCached, null);
                addedCloud++;
              }
            } catch {
              failed++;
            }
          }
          onCloudAdded();
          if (started > 0) {
            onNotify(
              "success",
              t("filePicker.queued", { files: formatPlural(lang, started, COUNT_FILES) }),
              failed > 0 ? t("toast.failedCount", { count: failed }) : undefined
            );
            onDownloadStarted();
          } else if (addedCloud > 0) {
            onNotify("success", t("toast.addedToCloud"), formatPlural(lang, addedCloud, COUNT_ITEMS));
          } else if (failed > 0) {
            throw new Error(t("toast.failedCount", { count: failed }));
          }
        }
      } else if (mode === "torrent_file") {
        if (!torrentFile) throw new Error(t("quickAdd.errTorrent"));
        const b64 = await fileToBase64(torrentFile);
        const res = await api.addTorrentFileBase64(
          torrentFile.name,
          b64,
          onlyIfCached
        );
        onCloudAdded();
        onNotify("success", t("toast.torrentUploaded"), res.message);
      } else if (mode === "hoster") {
        if (targets.length === 0) throw new Error(t("quickAdd.errHoster"));
        let choice: SaveChoice | null = null;
        if (autoDownload) {
          const label =
            targets.length === 1
              ? targets[0].split("/").pop() || "Debrid Link"
              : formatPlural(lang, targets.length, COUNT_ITEMS);
          choice = await requestSaveDir(label);
          if (choice === null) return;
        }
        let started = 0;
        let sent = 0;
        let failed = 0;
        let firstName = "";
        for (const val of targets) {
          try {
            const outcome = await api.addWebLink(
              val,
              autoDownload,
              choice?.dir ?? null,
              choice?.fetchSubtitles
            );
            if (outcome.started_downloads.length > 0) {
              if (!firstName) firstName = outcome.started_downloads[0].name;
              started += outcome.started_downloads.length;
            } else {
              sent++;
            }
          } catch {
            failed++;
          }
        }
        onCloudAdded();
        if (started > 0) {
          onNotify(
            "success",
            targets.length === 1
              ? t("toast.unlockedDownloading")
              : t("filePicker.queued", { files: formatPlural(lang, started, COUNT_FILES) }),
            targets.length === 1 ? firstName : failed > 0 ? t("toast.failedCount", { count: failed }) : undefined
          );
          onDownloadStarted();
        } else if (sent > 0) {
          onNotify("success", t("toast.webLinkSent"), formatPlural(lang, sent, COUNT_ITEMS));
        } else if (failed > 0) {
          throw new Error(t("toast.failedCount", { count: failed }));
        }
      } else if (mode === "direct") {
        if (targets.length === 0) throw new Error(t("quickAdd.errDirect"));
        const label =
          targets.length === 1
            ? customName.trim() || targets[0].split("/").pop()?.split("?")[0] || "Direct Download"
            : formatPlural(lang, targets.length, COUNT_ITEMS);
        const choice = await requestSaveDir(label, undefined, {
          url: targets.length === 1 ? targets[0] : undefined,
        });
        if (choice === null) return;
        let started = 0;
        let failed = 0;
        let firstName = "";
        for (const val of targets) {
          try {
            const task = await api.enqueueDirectDownload({
              url: val,
              name: targets.length === 1 ? customName.trim() || null : null,
              saveDir: choice.dir,
              fetchSubtitles: choice.fetchSubtitles,
            });
            if (!firstName) firstName = task.name;
            started++;
          } catch {
            failed++;
          }
        }
        if (started > 0) {
          onNotify(
            "success",
            targets.length === 1
              ? t("toast.multiDownloadStarted")
              : t("filePicker.queued", { files: formatPlural(lang, started, COUNT_FILES) }),
            targets.length === 1 ? firstName : failed > 0 ? t("toast.failedCount", { count: failed }) : undefined
          );
          onDownloadStarted();
        } else if (failed > 0) {
          throw new Error(t("toast.failedCount", { count: failed }));
        }
      } else if (mode === "video") {
        // Case 1: Multi-line batch of video URLs
        if (isMultiLink) {
          const validTargets = selectedLinks.filter(
            (u) => u.startsWith("http://") || u.startsWith("https://")
          );
          if (validTargets.length === 0) throw new Error(t("quickAdd.errDirect"));
          const qOpt =
            batchQualityOptions.find((q) => q.key === playlistQualityKey) ??
            batchQualityOptions[0];
          const choice = await requestSaveDir(
            formatPlural(lang, validTargets.length, COUNT_ITEMS),
            undefined,
            { isMultiFile: true }
          );
          if (choice === null) return;
          let started = 0;
          let failed = 0;
          for (const val of validTargets) {
            try {
              await api.enqueueYtdlpDownload({
                url: val,
                title: null,
                formatKey: qOpt.key,
                ext: qOpt.ext,
                saveDir: choice.dir,
                fetchSubtitles: choice.fetchSubtitles,
              });
              started++;
            } catch {
              failed++;
            }
          }
          if (started > 0) {
            onNotify(
              "success",
              t("filePicker.queued", { files: formatPlural(lang, started, COUNT_FILES) }),
              failed > 0 ? t("toast.failedCount", { count: failed }) : undefined
            );
            onDownloadStarted();
          } else if (failed > 0) {
            throw new Error(t("toast.failedCount", { count: failed }));
          }
        } else if (videoScope === "playlist" && playlistInfo) {
          // Case 2: Loaded playlist with checked entries
          if (selectedPlaylistEntries.length === 0) {
            throw new Error(t("quickAdd.selectAtLeastOne"));
          }
          const qOpt =
            batchQualityOptions.find((q) => q.key === playlistQualityKey) ??
            batchQualityOptions[0];
          const choice = await requestSaveDir(playlistInfo.title, undefined, {
            isMultiFile: true,
          });
          if (choice === null) return;
          const targetDir = playlistSubfolder
            ? joinFolderPath(choice.dir, sanitizeFolderName(playlistInfo.title))
            : choice.dir;
          let started = 0;
          let failed = 0;
          for (const entry of selectedPlaylistEntries) {
            try {
              await api.enqueueYtdlpDownload({
                url: entry.url,
                title: entry.title,
                formatKey: qOpt.key,
                ext: qOpt.ext,
                saveDir: targetDir,
                fetchSubtitles: choice.fetchSubtitles,
              });
              started++;
            } catch {
              failed++;
            }
          }
          if (started > 0) {
            onNotify(
              "success",
              t("filePicker.queued", { files: formatPlural(lang, started, COUNT_FILES) }),
              failed > 0 ? t("toast.failedCount", { count: failed }) : playlistInfo.title
            );
            onDownloadStarted();
            setPlaylistInfo(null);
          } else if (failed > 0) {
            throw new Error(t("toast.failedCount", { count: failed }));
          }
        } else {
          // Case 3: Single video URL
          const targetUrl = input.trim();
          if (!targetUrl.startsWith("http://") && !targetUrl.startsWith("https://")) {
            throw new Error(t("quickAdd.errDirect"));
          }
          const preset =
            videoInfo?.presets.find((p) => p.key === selectedPresetKey) ??
            videoInfo?.presets[0] ?? {
              key: "best",
              ext: "mp4",
              approx_bytes: null,
            };
          const baseTitle = customName.trim() || videoInfo?.title || "Video";
          const suggestedFile = baseTitle.toLowerCase().endsWith(`.${preset.ext}`)
            ? baseTitle
            : `${baseTitle}.${preset.ext}`;
          const choice = await requestSaveDir(suggestedFile, preset.approx_bytes ?? undefined, {
            url: videoInfo?.webpage_url || targetUrl,
          });
          if (choice === null) return;
          const task = await api.enqueueYtdlpDownload({
            url: videoInfo?.webpage_url || targetUrl,
            title: baseTitle,
            formatKey: preset.key,
            ext: preset.ext,
            saveDir: choice.dir,
            fetchSubtitles: choice.fetchSubtitles,
          });
          onNotify("success", t("toast.multiDownloadStarted"), task.name);
          onDownloadStarted();
          setVideoInfo(null);
        }
      }

      setInput("");
      setCustomName("");
      setTorrentFile(null);
      onClose();
    } catch (err) {
      onNotify("error", t("toast.actionFailed"), String(err));
    } finally {
      setBusy(false);
    }
  };

  const handlePaste = async () => {
    try {
      let text = await api.readClipboardText(true);
      if (!text && navigator.clipboard?.readText) {
        text = await navigator.clipboard.readText();
      }
      if (text?.trim()) {
        const cleaned = text.trim();
        manualOverrideForInputRef.current = null;
        setInput(cleaned);
        const smart = classifySmartInput(cleaned);
        if (smart) {
          setMode(smart.mode);
        }
      } else {
        onNotify("info", t("quickAdd.clipboardEmpty"));
      }
    } catch {
      onNotify("info", t("quickAdd.tapHoldPaste"));
    }
  };

  return (
    <div
      className="db-backdrop-enter fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/80 md:backdrop-blur-sm p-2 sm:p-4"
      onClick={() => {
        if (!busy) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={t("quickAdd.title")}
        onClick={(e) => e.stopPropagation()}
        className="db-modal-enter w-full max-w-lg max-h-[90vh] flex flex-col rounded-2xl border border-white/[0.1] bg-[#111622] shadow-2xl overflow-hidden"
      >
        <div className="flex items-center justify-between px-4 sm:px-5 py-3.5 border-b border-white/[0.07]">
          <h2 className="text-sm font-semibold text-white">{t("quickAdd.title")}</h2>
          <button
            onClick={onClose}
            className="min-h-[36px] min-w-[36px] flex items-center justify-center rounded-lg text-slate-400 hover:text-white hover:bg-white/[0.06] cursor-pointer"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Mode Tabs */}
        <div className="grid grid-cols-5 gap-1 p-2 border-b border-white/[0.06] bg-[#0d111a]">
          {[
            { id: "magnet" as const, label: t("quickAdd.tab.magnet"), icon: Magnet },
            { id: "torrent_file" as const, label: t("quickAdd.tab.torrent"), icon: FileUp },
            { id: "hoster" as const, label: t("quickAdd.tab.hoster"), icon: Globe },
            { id: "direct" as const, label: t("quickAdd.tab.direct"), icon: Link2 },
            { id: "video" as const, label: "Video URL", icon: Film },
          ].map((tab) => {
            const Icon = tab.icon;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => {
                  const trimmed = input.trim();
                  if (trimmed) {
                    manualOverrideForInputRef.current = trimmed;
                  }
                  setMode(tab.id);
                }}
                className={`min-h-[40px] flex flex-col sm:flex-row items-center justify-center gap-1 sm:gap-1.5 rounded-lg py-1.5 px-1 text-[11px] sm:text-xs font-medium transition-colors cursor-pointer ${
                  mode === tab.id
                    ? "bg-indigo-600/20 text-indigo-300 border border-indigo-500/30"
                    : "text-slate-400 hover:text-slate-200 hover:bg-white/[0.04] border border-transparent"
                }`}
              >
                <Icon className="h-3.5 w-3.5" />
                <span dir={tab.id === "torrent_file" ? "ltr" : undefined}>{tab.label}</span>
              </button>
            );
          })}
        </div>

        <form onSubmit={handleSubmit} className="p-4 sm:p-5 space-y-4 overflow-y-auto">
          {mode === "torrent_file" ? (
            <label className="flex flex-col items-center justify-center gap-2 rounded-xl border-2 border-dashed border-white/[0.12] hover:border-indigo-500/50 bg-[#0d111a] px-4 py-8 text-center cursor-pointer transition-colors">
              <FileUp className="h-7 w-7 text-indigo-400" />
              <div className="text-xs font-medium text-slate-200">
                {torrentFile ? torrentFile.name : t("quickAdd.pickTorrent")}
              </div>
              <div className="text-[11px] text-slate-500">
                {t("quickAdd.torrentHint")}
              </div>
              <input
                type="file"
                accept=".torrent"
                className="hidden"
                onChange={(e) => setTorrentFile(e.target.files?.[0] ?? null)}
              />
            </label>
          ) : (
            <div>
              <div className="flex items-center justify-between gap-2 mb-1.5">
                <div className="flex items-center gap-2 min-w-0">
                  <label className="block text-xs font-medium text-slate-300 truncate">
                    {mode === "magnet"
                      ? t("quickAdd.magnetLabel")
                      : mode === "hoster"
                      ? t("quickAdd.hosterLabel")
                      : mode === "video"
                      ? "Video Page URL"
                      : t("quickAdd.directLabel")}
                  </label>
                  {detectedSmart && detectedSmart.mode === mode && (
                    <span className="inline-flex items-center rounded-md border border-[#E78A4E]/35 bg-[#E78A4E]/12 px-1.5 py-0.5 text-[10px] font-semibold text-[#E78A4E] shrink-0">
                      {detectedSmart.kindLabel}
                    </span>
                  )}
                </div>
                <button
                  type="button"
                  onClick={handlePaste}
                  className="inline-flex items-center gap-1 rounded-md border border-indigo-500/35 bg-indigo-500/15 px-2.5 py-1 text-[11px] font-semibold text-indigo-200 hover:bg-indigo-500/25 cursor-pointer shrink-0"
                >
                  <ClipboardPaste className="h-3 w-3" />
                  <span>{t("common.paste")}</span>
                </button>
              </div>
              <textarea
                rows={isMultiLink ? 4 : 3}
                dir={input.trim() ? "ltr" : undefined}
                value={input}
                onChange={(e) => setInput(e.target.value)}
                placeholder={
                  mode === "magnet" ? t("quickAdd.magnetPlaceholder") : "https://..."
                }
                autoFocus
                className="w-full rounded-xl border border-white/[0.1] bg-[#0b0e16] px-3 py-2.5 text-xs font-mono text-slate-100 placeholder:text-slate-500 focus:border-indigo-500 focus:outline-none resize-none"
              />
              <p className="mt-1 text-[10px] text-slate-500">
                {mode === "video"
                  ? t("quickAdd.videoBatchHint")
                  : t("quickAdd.multiLinksHint")}
              </p>

              {mode === "direct" && looksLikeVideoPage && (
                <div className="mt-2 flex items-center justify-between gap-2 rounded-xl border border-[#E78A4E]/35 bg-[#E78A4E]/10 px-3 py-2 text-xs">
                  <span className="text-[#EAE0CC]">
                    {t("quickAdd.videoDetected")}
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      setMode("video");
                      if (urlIsDedicatedPlaylist) {
                        setVideoScope("playlist");
                        void handleProbePlaylist(singleLineUrl);
                      } else {
                        void handleProbeVideo(singleLineUrl);
                      }
                    }}
                    className="rounded-lg bg-[#E78A4E] hover:bg-[#F09B63] px-2.5 py-1 text-[11px] font-semibold text-[#1B1B1E] cursor-pointer shrink-0"
                  >
                    {urlIsDedicatedPlaylist ? t("quickAdd.loadPlaylist") : t("quickAdd.chooseQuality")}
                  </button>
                </div>
              )}

              {mode === "video" && isMultiLink && (
                <div className="mt-3 rounded-xl border border-white/[0.1] bg-[#0b0e16] p-3 space-y-2">
                  <div className="text-[11px] font-semibold text-[#EAE0CC]">
                    {t("quickAdd.batchQualityLabel")}
                  </div>
                  <div className="grid grid-cols-3 gap-1.5">
                    {batchQualityOptions.map((q) => {
                      const active = playlistQualityKey === q.key;
                      return (
                        <button
                          key={q.key}
                          type="button"
                          onClick={() => setPlaylistQualityKey(q.key)}
                          className={`rounded-lg border px-2 py-1.5 text-[11px] font-medium transition-colors cursor-pointer ${
                            active
                              ? "border-[#E78A4E] bg-[#E78A4E]/18 text-[#EAE0CC]"
                              : "border-white/[0.08] bg-white/[0.03] text-slate-300 hover:bg-white/[0.07]"
                          }`}
                        >
                          {q.label}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {mode === "video" && !isMultiLink && (
                <div className="mt-3 space-y-2.5">
                  {/* Single Video vs Full Playlist switcher when URL includes a playlist */}
                  {urlHasPlaylist && !urlIsDedicatedPlaylist && (
                    <div className="inline-flex rounded-lg border border-white/[0.1] bg-[#0b0e16] p-0.5 text-[11px]">
                      <button
                        type="button"
                        onClick={() => {
                          setVideoScope("single");
                          if (!videoInfo && singleLineUrl) void handleProbeVideo(singleLineUrl);
                        }}
                        className={`rounded-md px-2.5 py-1 font-semibold cursor-pointer transition-colors ${
                          videoScope === "single"
                            ? "bg-[#E78A4E] text-[#1B1B1E]"
                            : "text-slate-400 hover:text-white"
                        }`}
                      >
                        {t("quickAdd.singleVideo")}
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setVideoScope("playlist");
                          if (!playlistInfo && singleLineUrl) void handleProbePlaylist(singleLineUrl);
                        }}
                        className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 font-semibold cursor-pointer transition-colors ${
                          videoScope === "playlist"
                            ? "bg-[#E78A4E] text-[#1B1B1E]"
                            : "text-slate-400 hover:text-white"
                        }`}
                      >
                        <ListVideo className="h-3 w-3" />
                        <span>{t("quickAdd.fullPlaylist")}</span>
                      </button>
                    </div>
                  )}

                  {videoScope === "playlist" ? (
                    <>
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[11px] text-slate-400">
                          {t("quickAdd.playlistReady")}
                        </span>
                        <button
                          type="button"
                          disabled={
                            probingPlaylist ||
                            (!singleLineUrl.startsWith("http://") &&
                              !singleLineUrl.startsWith("https://"))
                          }
                          onClick={() => void handleProbePlaylist()}
                          className="db-press inline-flex items-center gap-1.5 rounded-lg border border-[#E78A4E]/40 bg-[#E78A4E]/15 hover:bg-[#E78A4E]/25 px-3 py-1 text-[11px] font-semibold text-[#EAE0CC] disabled:opacity-40 cursor-pointer"
                        >
                          {probingPlaylist && <Loader2 className="h-3 w-3 animate-spin" />}
                          <span>
                            {probingPlaylist ? t("quickAdd.loadingPlaylist") : t("quickAdd.loadPlaylist")}
                          </span>
                        </button>
                      </div>

                      {playlistErr && (
                        <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-[11px] text-rose-200 break-words">
                          {playlistErr}
                        </div>
                      )}

                      {playlistInfo && (
                        <div className="rounded-xl border border-white/[0.1] bg-[#0b0e16] overflow-hidden">
                          <div className="p-3 border-b border-white/[0.07] space-y-2">
                            <div className="flex items-center justify-between gap-2">
                              <div className="min-w-0">
                                <div dir="auto" className="text-xs font-semibold text-white truncate">
                                  {playlistInfo.title}
                                </div>
                                <div className="text-[10.5px] text-slate-400 tabular-nums">
                                  {t("quickAdd.detectedLinks", {
                                    selected: selectedPlaylistEntries.length,
                                    total: playlistInfo.entries.length,
                                  })}
                                  {playlistInfo.uploader ? ` · ${playlistInfo.uploader}` : ""}
                                </div>
                              </div>
                              <button
                                type="button"
                                onClick={toggleAllPlaylistEntries}
                                className="text-[11px] font-medium text-[#E78A4E] hover:text-[#F09B63] cursor-pointer shrink-0"
                              >
                                {visiblePlaylistEntries.every((e) => !uncheckedPlaylistIds.has(e.id))
                                  ? t("common.deselectAll")
                                  : t("common.selectAll")}
                              </button>
                            </div>

                            {/* Shared quality picker for all checked playlist entries */}
                            <div className="grid grid-cols-3 gap-1">
                              {batchQualityOptions.map((q) => {
                                const active = playlistQualityKey === q.key;
                                return (
                                  <button
                                    key={q.key}
                                    type="button"
                                    onClick={() => setPlaylistQualityKey(q.key)}
                                    className={`rounded-md border px-2 py-1 text-[10.5px] font-medium transition-colors cursor-pointer ${
                                      active
                                        ? "border-[#E78A4E] bg-[#E78A4E]/18 text-[#EAE0CC]"
                                        : "border-white/[0.08] bg-white/[0.03] text-slate-300 hover:bg-white/[0.07]"
                                    }`}
                                  >
                                    {q.label}
                                  </button>
                                );
                              })}
                            </div>

                            {playlistInfo.entries.length > 6 && (
                              <div className="relative">
                                <Search className="h-3 w-3 text-slate-500 absolute start-2.5 top-1/2 -translate-y-1/2" />
                                <input
                                  type="text"
                                  value={playlistFilter}
                                  onChange={(e) => setPlaylistFilter(e.target.value)}
                                  placeholder={t("quickAdd.filterPlaylist")}
                                  className="w-full rounded-lg border border-white/[0.08] bg-[#111622] ps-7 pe-2.5 py-1 text-[11px] text-slate-200 placeholder:text-slate-500 focus:border-[#E78A4E] focus:outline-none"
                                />
                              </div>
                            )}
                          </div>

                          <div className="max-h-44 overflow-y-auto divide-y divide-white/[0.04]">
                            {visiblePlaylistEntries.map((entry, idx) => {
                              const checked = !uncheckedPlaylistIds.has(entry.id);
                              return (
                                <button
                                  key={`${entry.id}:${idx}`}
                                  type="button"
                                  onClick={() => togglePlaylistEntry(entry.id)}
                                  className={`w-full flex items-center gap-2 px-3 py-1.5 text-start text-[11px] transition-colors cursor-pointer ${
                                    checked
                                      ? "text-slate-200 hover:bg-white/[0.04]"
                                      : "text-slate-500 line-through hover:bg-white/[0.03]"
                                  }`}
                                >
                                  {checked ? (
                                    <CheckSquare className="h-3.5 w-3.5 text-[#E78A4E] shrink-0" />
                                  ) : (
                                    <Square className="h-3.5 w-3.5 text-slate-600 shrink-0" />
                                  )}
                                  <span dir="auto" className="flex-1 truncate" title={entry.title}>
                                    {entry.title}
                                  </span>
                                  {entry.duration_seconds ? (
                                    <span dir="ltr" className="text-[10px] text-slate-500 shrink-0 tabular-nums">
                                      {formatDurationClock(entry.duration_seconds)}
                                    </span>
                                  ) : null}
                                </button>
                              );
                            })}
                          </div>

                          <div className="px-3 py-2 border-t border-white/[0.06] bg-white/[0.02]">
                            <label className="inline-flex items-center gap-2 text-[11px] text-slate-300 cursor-pointer select-none">
                              <input
                                type="checkbox"
                                checked={playlistSubfolder}
                                onChange={(e) => setPlaylistSubfolder(e.target.checked)}
                                className="accent-[#E78A4E]"
                              />
                              <span>{t("quickAdd.playlistSubfolder")}</span>
                            </label>
                          </div>
                        </div>
                      )}
                    </>
                  ) : (
                    <>
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[11px] text-slate-400">
                          {t("quickAdd.videoEngineReady")}
                        </span>
                        <button
                          type="button"
                          disabled={
                            probingVideo ||
                            (!singleLineUrl.startsWith("http://") &&
                              !singleLineUrl.startsWith("https://"))
                          }
                          onClick={() => void handleProbeVideo()}
                          className="db-press inline-flex items-center gap-1.5 rounded-lg border border-[#E78A4E]/40 bg-[#E78A4E]/15 hover:bg-[#E78A4E]/25 px-3 py-1 text-[11px] font-semibold text-[#EAE0CC] disabled:opacity-40 cursor-pointer"
                        >
                          {probingVideo && <Loader2 className="h-3 w-3 animate-spin" />}
                          <span>{probingVideo ? t("quickAdd.fetchingQualities") : t("quickAdd.fetchQualities")}</span>
                        </button>
                      </div>

                      {videoProbeErr && (
                        <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-[11px] text-rose-200 break-words">
                          {videoProbeErr}
                        </div>
                      )}

                      {videoInfo && (
                        <div className="rounded-xl border border-white/[0.1] bg-[#0b0e16] p-3 space-y-2.5">
                          <div className="flex items-center gap-3 min-w-0">
                            {videoInfo.thumbnail && (
                              <img
                                src={videoInfo.thumbnail}
                                alt=""
                                className="h-14 w-24 rounded-lg object-cover shrink-0 bg-black/40"
                              />
                            )}
                            <div className="min-w-0 flex-1">
                              <div dir="auto" className="text-xs font-semibold text-white line-clamp-2">
                                {videoInfo.title}
                              </div>
                              <div className="mt-1 flex flex-wrap items-center gap-2 text-[10.5px] text-slate-400">
                                {videoInfo.uploader && <span>{videoInfo.uploader}</span>}
                                {videoInfo.duration_seconds && (
                                  <span dir="ltr">· {formatDurationClock(videoInfo.duration_seconds)}</span>
                                )}
                                {videoInfo.extractor && <span>· {videoInfo.extractor}</span>}
                              </div>
                            </div>
                          </div>

                          <div className="grid grid-cols-2 gap-1.5">
                            {videoInfo.presets.map((preset) => {
                              const active = selectedPresetKey === preset.key;
                              return (
                                <button
                                  key={preset.key}
                                  type="button"
                                  onClick={() => setSelectedPresetKey(preset.key)}
                                  className={`flex items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 text-[11px] font-medium transition-colors cursor-pointer ${
                                    active
                                      ? "border-[#E78A4E] bg-[#E78A4E]/18 text-[#EAE0CC]"
                                      : "border-white/[0.08] bg-white/[0.03] text-slate-300 hover:bg-white/[0.07]"
                                  }`}
                                >
                                  <span className="truncate">{preset.label}</span>
                                  {preset.approx_bytes ? (
                                    <span dir="ltr" className="text-[10px] text-slate-400 shrink-0 tabular-nums">
                                      ~{formatBytes(preset.approx_bytes)}
                                    </span>
                                  ) : null}
                                </button>
                              );
                            })}
                          </div>
                        </div>
                      )}
                    </>
                  )}
                </div>
              )}

              {isMultiLink && (
                <div className="mt-2.5 rounded-xl border border-[#E78A4E]/25 bg-[#0b0e16] overflow-hidden">
                  <div className="flex items-center justify-between gap-2 px-3 py-1.5 border-b border-white/[0.06] bg-white/[0.02] text-[11px]">
                    <span className="font-medium text-[#EAE0CC] tabular-nums">
                      {t("quickAdd.detectedLinks", {
                        selected: selectedLinks.length,
                        total: parsedLinks.length,
                      })}
                    </span>
                    <button
                      type="button"
                      onClick={toggleAllLinks}
                      className="text-[11px] font-medium text-[#E78A4E] hover:text-[#F09B63] cursor-pointer"
                    >
                      {selectedLinks.length === parsedLinks.length
                        ? t("common.deselectAll")
                        : t("common.selectAll")}
                    </button>
                  </div>
                  <div className="max-h-36 overflow-y-auto divide-y divide-white/[0.04]">
                    {parsedLinks.map((lnk, idx) => {
                      const checked = !uncheckedLinks.has(idx);
                      return (
                        <button
                          key={`${idx}:${lnk}`}
                          type="button"
                          onClick={() => toggleLinkIdx(idx)}
                          className={`w-full flex items-center gap-2 px-3 py-1.5 text-start text-[11px] transition-colors cursor-pointer ${
                            checked
                              ? "text-slate-200 hover:bg-white/[0.04]"
                              : "text-slate-500 line-through hover:bg-white/[0.03]"
                          }`}
                        >
                          {checked ? (
                            <CheckSquare className="h-3.5 w-3.5 text-[#E78A4E] shrink-0" />
                          ) : (
                            <Square className="h-3.5 w-3.5 text-slate-600 shrink-0" />
                          )}
                          <span dir="ltr" className="truncate font-mono" title={lnk}>
                            {linkShortLabel(lnk)}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
          )}

          {(mode === "magnet" || mode === "direct" || (mode === "video" && videoScope !== "playlist")) && !isMultiLink && (
            <div>
              <label className="block text-xs font-medium text-slate-400 mb-1">
                {t("quickAdd.customName")}
              </label>
              <input
                type="text"
                value={customName}
                onChange={(e) => setCustomName(e.target.value)}
                placeholder={t("quickAdd.customNamePlaceholder")}
                className="w-full rounded-lg border border-white/[0.08] bg-[#0b0e16] px-3 py-2 text-xs text-slate-100 placeholder:text-slate-500 focus:border-indigo-500 focus:outline-none"
              />
            </div>
          )}

          <div className="flex flex-wrap items-center gap-4 text-xs text-slate-300">
            {(mode === "magnet" || mode === "hoster") && (
              <label className="inline-flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={autoDownload}
                  onChange={(e) => setAutoDownload(e.target.checked)}
                  className="rounded border-white/20 bg-slate-800 accent-indigo-500"
                />
                <span>{t("quickAdd.autoDownload")}</span>
              </label>
            )}
            {(mode === "magnet" || mode === "torrent_file") && (
              <label className="inline-flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={onlyIfCached}
                  onChange={(e) => setOnlyIfCached(e.target.checked)}
                  className="rounded border-white/20 bg-slate-800 accent-emerald-500"
                />
                <span>{t("quickAdd.onlyIfCached")}</span>
              </label>
            )}
          </div>

          <div className="flex items-center justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg border border-white/[0.08] px-4 py-2 text-xs font-medium text-slate-300 hover:bg-white/[0.05] cursor-pointer"
            >
              {t("common.cancel")}
            </button>
            <button
              type="submit"
              disabled={
                busy ||
                (isMultiLink && selectedLinks.length === 0) ||
                (mode === "video" && !trimmedSingleUrl) ||
                (mode === "video" &&
                  !isMultiLink &&
                  videoScope === "playlist" &&
                  (!playlistInfo || selectedPlaylistEntries.length === 0))
              }
              className="db-press inline-flex items-center gap-2 rounded-lg bg-indigo-600 hover:bg-indigo-500 px-4 py-2 text-xs font-semibold text-white disabled:opacity-50 cursor-pointer"
            >
              {busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              <span>
                {isMultiLink
                  ? mode === "direct" || mode === "video" || autoDownload
                    ? t("quickAdd.startSelected", { count: selectedLinks.length })
                    : t("quickAdd.sendSelected", { count: selectedLinks.length })
                  : mode === "video" && videoScope === "playlist" && playlistInfo
                  ? t("quickAdd.startSelected", { count: selectedPlaylistEntries.length })
                  : mode === "direct" || mode === "video"
                  ? t("quickAdd.startDownload")
                  : t("quickAdd.sendToDebrid")}
              </span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
