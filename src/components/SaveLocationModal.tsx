import { useEffect, useState } from "react";
import {
  AlertTriangle,
  Check,
  Clock,
  Download,
  ExternalLink,
  FolderOpen,
  HardDrive,
  Subtitles,
  X,
} from "lucide-react";
import { api } from "../lib/api";
import { useI18n } from "../lib/i18n";
import { formatBytes, suggestCategoryDir } from "../lib/format";
import type { DiskSpaceInfo, DownloadTask } from "../types";

export function looksLikeVideoItem(name: string): boolean {
  const n = name.trim();
  if (!n) return false;
  if (/\.(mkv|mp4|avi|mov|m4v|webm|ts|m2ts|wmv|flv)$/i.test(n)) return true;
  if (/\.(zip|7z|rar|iso|exe|msi|apk|deb|appimage|pdf|epub|flac|mp3)$/i.test(n)) return false;
  return /\b(2160p|1080p|720p|480p|4k|uhd|bluray|blu-ray|bdrip|brrip|web-dl|webdl|webrip|hdtv|remux|x264|x265|hevc|av1|s\d{1,2}e\d{1,2}|season\s*\d+|dual[\s.]audio|subbed|dubbed|dvdrip)\b/i.test(
    n
  );
}

const QUICK_SUB_LANGS = [
  { code: "ar", label: "AR" },
  { code: "en", label: "EN" },
  { code: "fr", label: "FR" },
  { code: "es", label: "ES" },
  { code: "de", label: "DE" },
  { code: "tr", label: "TR" },
  { code: "ja", label: "JA" },
];

export interface SaveLocationResult {
  dir: string;
  dontAskFolderAgain: boolean;
  /** True when the confirmed `dir` is an auto-categorized subfolder of `defaultDir` (so "Don't ask again" keeps root `defaultDir`!). */
  isAutoCategorizedSubdir?: boolean;
  fetchSubtitles?: boolean;
  rememberSubtitles?: boolean;
  subtitleLanguages?: string[];
}

interface SaveLocationModalProps {
  open: boolean;
  itemName: string;
  sizeHint?: number;
  duplicateTask?: DownloadTask | null;
  autoCategorize?: boolean;
  isMultiFile?: boolean;
  defaultDir: string;
  recentDirs: string[];
  isAndroid?: boolean;
  askSaveLocation?: boolean;
  askSubtitlesOnVideo: boolean;
  defaultAutoSubtitles: boolean;
  defaultSubtitleLanguages: string[];
  onConfirm: (result: SaveLocationResult) => void;
  onOpenExisting?: (task: DownloadTask) => void;
  onRemoveRecent: (dir: string) => void;
  onCancel: () => void;
}

export function SaveLocationModal({
  open,
  itemName,
  sizeHint = 0,
  duplicateTask = null,
  autoCategorize = false,
  isMultiFile = false,
  defaultDir,
  recentDirs,
  isAndroid = false,
  askSaveLocation = true,
  askSubtitlesOnVideo,
  defaultAutoSubtitles,
  defaultSubtitleLanguages,
  onConfirm,
  onOpenExisting,
  onRemoveRecent,
  onCancel,
}: SaveLocationModalProps) {
  const { t } = useI18n();
  const autoCatSuggestion =
    autoCategorize && !isMultiFile ? suggestCategoryDir(defaultDir, itemName) : null;
  const uniquePaths = Array.from(
    new Set(
      [autoCatSuggestion?.dir ?? "", defaultDir, ...recentDirs].filter(
        (p) => p && p.trim().length > 0
      )
    )
  );

  const [selectedDir, setSelectedDir] = useState(
    autoCatSuggestion?.dir || uniquePaths[0] || defaultDir
  );
  const [dontAskAgain, setDontAskAgain] = useState(false);
  const [diskInfo, setDiskInfo] = useState<DiskSpaceInfo | null>(null);

  const isVideo = looksLikeVideoItem(itemName);
  const showSubtitlePrompt = open && isVideo && askSubtitlesOnVideo;
  const subtitlesOnlyMobile = isAndroid && !askSaveLocation && showSubtitlePrompt;
  const [wantSubs, setWantSubs] = useState(defaultAutoSubtitles);
  const [rememberSubs, setRememberSubs] = useState(true);
  const [subLangs, setSubLangs] = useState<string[]>(
    defaultSubtitleLanguages.length > 0 ? defaultSubtitleLanguages : ["ar", "en"]
  );

  useEffect(() => {
    if (open) {
      const cat =
        autoCategorize && !isMultiFile ? suggestCategoryDir(defaultDir, itemName) : null;
      const initial = cat?.dir || recentDirs[0] || defaultDir;
      setSelectedDir(initial);
      setDontAskAgain(false);
      setWantSubs(defaultAutoSubtitles);
      setRememberSubs(true);
      setSubLangs(defaultSubtitleLanguages.length > 0 ? defaultSubtitleLanguages : ["ar", "en"]);
    }
  }, [
    open,
    autoCategorize,
    isMultiFile,
    itemName,
    recentDirs,
    defaultDir,
    defaultAutoSubtitles,
    defaultSubtitleLanguages,
  ]);

  useEffect(() => {
    if (!open || !selectedDir.trim()) {
      setDiskInfo(null);
      return;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      api
        .checkDiskSpace(selectedDir.trim(), sizeHint)
        .then((info) => {
          if (!cancelled) setDiskInfo(info);
        })
        .catch(() => {
          if (!cancelled) setDiskInfo(null);
        });
    }, 180);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [open, selectedDir, sizeHint]);

  if (!open) return null;

  const handleBrowse = async () => {
    const picked = await api.pickFolder(selectedDir || defaultDir);
    if (picked) {
      setSelectedDir(picked);
    }
  };

  const toggleLang = (code: string) => {
    setSubLangs((prev) => {
      if (prev.includes(code)) {
        return prev.length > 1 ? prev.filter((c) => c !== code) : prev;
      }
      return [...prev, code];
    });
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const target = selectedDir.trim() || defaultDir;
    if (!target) return;
    const isAutoSub = Boolean(
      autoCatSuggestion &&
        target.toLowerCase() === autoCatSuggestion.dir.trim().toLowerCase()
    );
    onConfirm({
      dir: target,
      dontAskFolderAgain: dontAskAgain,
      isAutoCategorizedSubdir: isAutoSub,
      fetchSubtitles: showSubtitlePrompt ? wantSubs : undefined,
      rememberSubtitles: showSubtitlePrompt ? rememberSubs : undefined,
      subtitleLanguages: showSubtitlePrompt && wantSubs ? subLangs : undefined,
    });
  };

  return (
    <div
      className="db-backdrop-enter fixed inset-0 z-[60] flex items-end sm:items-center justify-center bg-black/80 md:backdrop-blur-sm p-2 sm:p-4"
      onClick={onCancel}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={subtitlesOnlyMobile ? t("saveLoc.titleSubsOnly") : t("saveLoc.title")}
        onClick={(e) => e.stopPropagation()}
        className="db-modal-enter w-full max-w-lg rounded-2xl border border-white/[0.12] bg-[#111622] shadow-2xl overflow-hidden"
      >
        <div className="flex items-start justify-between gap-3 px-5 py-4 border-b border-white/[0.08]">
          <div className="min-w-0">
            <h2 className="text-sm font-semibold text-white">
              {subtitlesOnlyMobile ? t("saveLoc.titleSubsOnly") : t("saveLoc.title")}
            </h2>
            <p className="text-xs text-slate-400 truncate mt-0.5" title={itemName}>
              <span dir="auto">{itemName}</span>
              {sizeHint > 0 ? (
                <>
                  {" • "}
                  <span dir="ltr">{formatBytes(sizeHint)}</span>
                </>
              ) : (
                ""
              )}
            </p>
          </div>
          <button
            type="button"
            onClick={onCancel}
            aria-label={t("common.cancel")}
            className="rounded-lg p-1.5 text-slate-400 hover:text-white hover:bg-white/[0.06] cursor-pointer"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="p-5 space-y-4">
          {duplicateTask && (
            <div className="rounded-xl border border-[#E78A4E]/45 bg-[#E78A4E]/[0.11] p-3.5 space-y-2.5">
              <div className="flex items-start gap-2.5">
                <AlertTriangle className="h-4 w-4 text-[#E78A4E] shrink-0 mt-0.5" />
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="text-xs font-semibold text-[#EAE0CC]">
                    {duplicateTask.status === "completed"
                      ? "You already downloaded this file"
                      : "This file is already in your downloads"}
                  </div>
                  <div dir="auto" className="text-[11px] text-[#D4BE98] truncate" title={duplicateTask.name}>
                    {duplicateTask.name}
                    {(duplicateTask.total_bytes || duplicateTask.downloaded_bytes) > 0 && (
                      <span dir="ltr" className="text-slate-400">
                        {" · "}
                        {formatBytes(duplicateTask.total_bytes || duplicateTask.downloaded_bytes)}
                      </span>
                    )}
                  </div>
                  {duplicateTask.save_dir && (
                    <div
                      dir="ltr"
                      className="text-[10.5px] font-mono text-slate-400 truncate"
                      title={duplicateTask.file_path || duplicateTask.save_dir}
                    >
                      {duplicateTask.save_dir}
                    </div>
                  )}
                </div>
              </div>
              {duplicateTask.status === "completed" && onOpenExisting && (
                <div className="flex items-center justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => onOpenExisting(duplicateTask)}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-[#E78A4E]/45 bg-[#E78A4E]/20 hover:bg-[#E78A4E]/30 px-3 py-1.5 text-[11px] font-semibold text-[#EAE0CC] cursor-pointer"
                  >
                    <ExternalLink className="h-3 w-3" />
                    <span>Open Existing File</span>
                  </button>
                </div>
              )}
            </div>
          )}

          {/* Editable Path + Browse + Live Free Space (compact read-only on Android when folder prompt is off) */}
          {subtitlesOnlyMobile ? (
            <div className="rounded-xl border border-white/[0.07] bg-[#0b0e16] px-3 py-2 text-[11px] text-slate-400 space-y-1">
              <div className="flex items-center justify-between gap-2">
                <span dir="ltr" className="truncate font-mono text-slate-300 text-start">
                  {selectedDir}
                </span>
                {diskInfo && (
                  <span className="shrink-0 tabular-nums text-cyan-300">
                    {t("saveLoc.free", { size: formatBytes(diskInfo.free_bytes) })}
                  </span>
                )}
              </div>
              {diskInfo?.warning && (
                <div className="flex items-start gap-1.5 text-rose-300">
                  <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-0.5" />
                  <span>{diskInfo.warning}</span>
                </div>
              )}
            </div>
          ) : (
            <div>
              <div className="flex items-center justify-between gap-2 mb-1.5">
                <div className="flex items-center gap-2 min-w-0">
                  <label
                    htmlFor="save-location-input"
                    className="text-xs font-medium text-slate-300"
                  >
                    {t("saveLoc.saveToFolder")}
                  </label>
                  {autoCatSuggestion &&
                    selectedDir.trim().toLowerCase() ===
                      autoCatSuggestion.dir.trim().toLowerCase() && (
                      <span className="rounded-md border border-[#E78A4E]/35 bg-[#E78A4E]/15 px-1.5 py-0.5 text-[10px] font-semibold text-[#E78A4E] shrink-0">
                        {t("saveLoc.autoSorted", { category: autoCatSuggestion.category })}
                      </span>
                    )}
                </div>
                {diskInfo && (
                  <span className="inline-flex items-center gap-1 text-[11px] text-slate-400 tabular-nums">
                    <HardDrive className="h-3 w-3 text-cyan-400" />
                    {t("saveLoc.free", { size: formatBytes(diskInfo.free_bytes) })}
                    {diskInfo.file_system ? ` (${diskInfo.file_system})` : ""}
                  </span>
                )}
              </div>
              <div className="flex gap-2">
                <input
                  id="save-location-input"
                  dir="ltr"
                  type="text"
                  value={selectedDir}
                  onChange={(e) => setSelectedDir(e.target.value)}
                  autoFocus={!isAndroid}
                  className="flex-1 min-w-0 rounded-lg border border-white/[0.1] bg-[#0b0e16] px-3 py-2 text-xs font-mono text-white focus:border-indigo-500 focus:outline-none"
                />
                {!isAndroid && (
                  <button
                    type="button"
                    onClick={handleBrowse}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-white/[0.12] bg-white/[0.05] hover:bg-white/[0.1] px-3 py-2 text-xs font-medium text-slate-100 cursor-pointer shrink-0"
                  >
                    <FolderOpen className="h-3.5 w-3.5 text-cyan-400" />
                    <span>{t("common.browse")}</span>
                  </button>
                )}
              </div>
              {diskInfo?.warning && (
                <div className="mt-2 flex items-start gap-2 rounded-lg border border-rose-500/40 bg-rose-500/15 px-3 py-2 text-[11px] text-rose-200">
                  <AlertTriangle className="h-3.5 w-3.5 text-rose-400 shrink-0 mt-0.5" />
                  <span>{diskInfo.warning}</span>
                </div>
              )}
            </div>
          )}

          {/* Previous / Recent Saved Folders */}
          {!subtitlesOnlyMobile && uniquePaths.length > 0 && (
            <div className="space-y-1.5">
              <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                <Clock className="h-3 w-3" />
                <span>{t("saveLoc.recent")}</span>
              </div>
              <div className="max-h-40 overflow-y-auto space-y-1 pe-0.5">
                {uniquePaths.map((path) => {
                  const active =
                    selectedDir.trim().toLowerCase() === path.trim().toLowerCase();
                  const isDefault =
                    path.trim().toLowerCase() === defaultDir.trim().toLowerCase();
                  return (
                    <div
                      key={path}
                      onClick={() => setSelectedDir(path)}
                      className={`group flex items-center justify-between gap-2 rounded-lg border px-3 py-2 text-xs transition-colors cursor-pointer ${
                        active
                          ? "border-indigo-500/50 bg-indigo-500/15 text-white"
                          : "border-white/[0.07] bg-[#0b0e16] text-slate-300 hover:bg-white/[0.05]"
                      }`}
                    >
                      <div className="flex items-center gap-2 min-w-0">
                        <div
                          className={`flex h-4 w-4 shrink-0 items-center justify-center rounded-full border ${
                            active
                              ? "border-indigo-400 bg-indigo-500 text-white"
                              : "border-white/20"
                          }`}
                        >
                          {active && <Check className="h-2.5 w-2.5" />}
                        </div>
                        <span dir="ltr" className="font-mono truncate text-start" title={path}>
                          {path}
                        </span>
                        {isDefault && (
                          <span className="rounded bg-white/[0.07] px-1.5 py-0.5 text-[10px] text-slate-400 shrink-0">
                            {t("common.default")}
                          </span>
                        )}
                      </div>
                      {!isDefault && (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            onRemoveRecent(path);
                          }}
                          title={t("saveLoc.removeRecent")}
                          className="opacity-0 group-hover:opacity-100 rounded p-1 text-slate-500 hover:text-rose-400 cursor-pointer"
                        >
                          <X className="h-3 w-3" />
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* Just-in-time Subtitle Preference for Video Downloads */}
          {showSubtitlePrompt && (
            <div className="rounded-xl border border-amber-500/30 bg-amber-500/[0.07] p-3.5 space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-xs font-semibold text-white">
                  <Subtitles className="h-4 w-4 text-amber-400 shrink-0" />
                  <span>{t("saveLoc.subQuestion")}</span>
                </div>
                <div className="inline-flex rounded-lg border border-white/[0.1] bg-[#0b0e16] p-0.5 text-[11px]">
                  <button
                    type="button"
                    onClick={() => setWantSubs(true)}
                    className={`rounded-md px-2.5 py-1 font-semibold cursor-pointer transition-colors ${
                      wantSubs
                        ? "bg-amber-500 text-slate-950"
                        : "text-slate-400 hover:text-white"
                    }`}
                  >
                    {t("common.yes")}
                  </button>
                  <button
                    type="button"
                    onClick={() => setWantSubs(false)}
                    className={`rounded-md px-2.5 py-1 font-semibold cursor-pointer transition-colors ${
                      !wantSubs
                        ? "bg-white/[0.14] text-white"
                        : "text-slate-400 hover:text-white"
                    }`}
                  >
                    {t("common.no")}
                  </button>
                </div>
              </div>

              {wantSubs && (
                <div className="flex flex-wrap items-center gap-1.5">
                  {QUICK_SUB_LANGS.map((l) => {
                    const active = subLangs.includes(l.code);
                    return (
                      <button
                        key={l.code}
                        type="button"
                        onClick={() => toggleLang(l.code)}
                        className={`rounded-md border px-2 py-0.5 text-[11px] font-semibold cursor-pointer transition-colors ${
                          active
                            ? "border-amber-400/60 bg-amber-500/25 text-amber-100"
                            : "border-white/[0.08] bg-[#0b0e16] text-slate-400 hover:text-slate-200"
                        }`}
                      >
                        {l.label}
                      </button>
                    );
                  })}
                </div>
              )}

              <label className="flex items-center gap-2 text-[11px] text-slate-300 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={rememberSubs}
                  onChange={(e) => setRememberSubs(e.target.checked)}
                  className="accent-amber-500"
                />
                <span>{t("saveLoc.rememberSubs")}</span>
              </label>
            </div>
          )}

          {!subtitlesOnlyMobile && askSaveLocation && (
            <label className="flex items-center gap-2 text-xs text-slate-400 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={dontAskAgain}
                onChange={(e) => setDontAskAgain(e.target.checked)}
                className="accent-indigo-500"
              />
              <span>{t("saveLoc.dontAskAgain")}</span>
            </label>
          )}

          <div className="flex items-center justify-end gap-2 pt-1">
            <button
              type="button"
              onClick={onCancel}
              className="min-h-[40px] md:min-h-0 rounded-lg border border-white/[0.08] px-4 py-2 text-xs font-medium text-slate-300 hover:bg-white/[0.05] cursor-pointer"
            >
              {t("common.cancel")}
            </button>
            <button
              type="submit"
              disabled={Boolean(diskInfo?.warning)}
              className={`min-h-[40px] md:min-h-0 inline-flex items-center gap-1.5 rounded-lg disabled:opacity-45 disabled:cursor-not-allowed px-4 py-2 text-xs font-semibold cursor-pointer ${
                duplicateTask
                  ? "bg-[#E78A4E] hover:bg-[#F09B63] text-[#1B1B1E]"
                  : "bg-emerald-600 hover:bg-emerald-500 text-white"
              }`}
            >
              <Download className="h-3.5 w-3.5" />
              <span>
                {duplicateTask
                  ? "Download Again"
                  : subtitlesOnlyMobile
                  ? t("quickAdd.startDownload")
                  : t("saveLoc.downloadHere")}
              </span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
