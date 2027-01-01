import { memo, useMemo, useState } from "react";
import {
  ArrowRight,
  Bookmark,
  CheckCircle2,
  Clock,
  Cloud,
  Download,
  ExternalLink,
  Film,
  FolderOpen,
  KeyRound,
  Magnet,
  Pause,
  Play,
  Plus,
  Puzzle,
  Search,
  Subtitles,
  Trash2,
  X,
} from "lucide-react";
import type {
  AccountView,
  CloudItem,
  DownloadStatus,
  DownloadTask,
  DownloadsSnapshot,
  NavTab,
  SearchCategory,
  SpeedUnit,
  UserAccountInfo,
} from "../types";
import { api } from "../lib/api";
import {
  formatBytes,
  formatEta,
  formatRelativeDate,
  formatSpeed,
  formatSubscriptionDays,
} from "../lib/format";
import { DeleteFileModal } from "../components/DeleteFileModal";
import { BrandMark } from "../components/BrandMark";
import { PauseNoResumeModal } from "../components/PauseNoResumeModal";
import { COUNT_DOWNLOADS, COUNT_FILES, formatPlural, useI18n } from "../lib/i18n";
import { classifySmartInput, type SmartLinkMatch } from "../lib/smartLink";

interface HomeViewProps {
  activeAccount: AccountView | null;
  activeUserInfo?: UserAccountInfo | null;
  watchNewCount?: number;
  downloads: DownloadsSnapshot;
  unopenedDownloadIds?: Set<string>;
  onMarkDownloadOpened?: (id: string) => void;
  cloudItems: CloudItem[];
  speedUnit: SpeedUnit;
  isAndroid?: boolean;
  extensionConnected?: boolean;
  recentSearches: string[];
  onRemoveRecentSearch: (query: string) => void;
  onClearRecentSearches: () => void;
  onQuickSearch: (query: string, category: SearchCategory) => void;
  onSmartLinkDetected: (match: SmartLinkMatch) => void;
  onNavigate: (tab: NavTab) => void;
  onOpenQuickAdd: () => void;
  onOpenSubtitles: (target: { videoPath: string; taskId: string | null; title: string }) => void;
  onOpenCloudFiles: (item: CloudItem) => void;
  onNotify: (type: "success" | "error" | "info", title: string, detail?: string) => void;
}

const ACTIVE_MAX_HOME = 3;

const isVideoName = (name: string) =>
  /\.(mkv|mp4|avi|mov|m4v|webm|ts|m2ts|wmv|flv)$/i.test(name);

function activeStatusRank(status: DownloadStatus): number {
  switch (status) {
    case "downloading":
      return 0;
    case "starting":
      return 1;
    case "paused":
      return 2;
    case "queued":
      return 3;
    default:
      return 4;
  }
}

export const HomeView = memo(function HomeView({
  activeAccount,
  activeUserInfo = null,
  watchNewCount = 0,
  downloads,
  unopenedDownloadIds,
  onMarkDownloadOpened,
  cloudItems,
  speedUnit,
  isAndroid = false,
  extensionConnected = false,
  recentSearches,
  onRemoveRecentSearch,
  onClearRecentSearches,
  onQuickSearch,
  onSmartLinkDetected,
  onNavigate,
  onOpenQuickAdd,
  onOpenSubtitles,
  onOpenCloudFiles,
  onNotify,
}: HomeViewProps) {
  const { lang, t } = useI18n();
  const [query, setQuery] = useState("");
  const [historyOpen, setHistoryOpen] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<DownloadTask | null>(null);
  const [pauseWarnTarget, setPauseWarnTarget] = useState<DownloadTask | null>(null);
  const [apiTipDismissed, setApiTipDismissed] = useState<boolean>(() => {
    try {
      return sessionStorage.getItem("debridrelay_api_tip_dismissed") === "1";
    } catch {
      return false;
    }
  });
  const [extBannerDismissed, setExtBannerDismissed] = useState<boolean>(() => {
    try {
      return localStorage.getItem("debridrelay_ext_banner_dismissed") === "1";
    } catch {
      return false;
    }
  });

  const filteredHistory = useMemo(() => {
    const q = query.trim().toLowerCase();
    return recentSearches.filter((h) => !q || h.toLowerCase().includes(q));
  }, [recentSearches, query]);

  // Actively downloading items always sit at the TOP, capped to 3 so Home never stretches!
  const activeDownloads = useMemo(() => {
    return downloads.tasks
      .filter((t) => ["downloading", "starting", "queued", "paused"].includes(t.status))
      .sort((a, b) => {
        const ra = activeStatusRank(a.status);
        const rb = activeStatusRank(b.status);
        if (ra !== rb) return ra - rb;
        if (a.status === "queued") return a.created_at.localeCompare(b.created_at);
        return b.created_at.localeCompare(a.created_at);
      });
  }, [downloads.tasks]);

  const visibleActive = activeDownloads.slice(0, ACTIVE_MAX_HOME);
  const hiddenActiveCount = Math.max(0, activeDownloads.length - visibleActive.length);
  const runningOrQueuedCount = activeDownloads.filter((t) =>
    ["downloading", "starting", "queued"].includes(t.status)
  ).length;
  const resumableCount = downloads.tasks.filter((t) =>
    ["paused", "failed", "cancelled"].includes(t.status)
  ).length;

  const latestCompleted = downloads.tasks
    .filter((t) => t.status === "completed")
    .slice(0, 3);
  const readyCloud = cloudItems.filter((i) => i.download_ready).slice(0, 3);

  const detectedLink = useMemo(() => classifySmartInput(query), [query]);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = query.trim();
    if (!trimmed) return;
    setHistoryOpen(false);
    const smart = classifySmartInput(trimmed);
    if (smart) {
      setQuery("");
      onSmartLinkDetected(smart);
      return;
    }
    onQuickSearch(trimmed, "all");
  };

  const handleSearchPaste = (e: React.ClipboardEvent<HTMLInputElement>) => {
    const pasted = e.clipboardData?.getData("text") ?? "";
    if (!pasted.trim()) return;
    const el = e.currentTarget;
    const replacesAll =
      !query.trim() ||
      (el.selectionStart === 0 && el.selectionEnd === query.length);
    if (!replacesAll) return;
    const smart = classifySmartInput(pasted);
    if (smart) {
      e.preventDefault();
      setHistoryOpen(false);
      setQuery("");
      onSmartLinkDetected(smart);
    }
  };

  return (
    <div className="h-full overflow-y-auto p-3.5 md:p-6 xl:p-8">
      <div className="w-full max-w-[1680px] mx-auto space-y-4 md:space-y-5 pb-6">
        {/* Minimal Mobile Top Row (logo + account status + Watch List + Add) */}
        <div className="flex md:hidden items-center justify-between gap-2 px-0.5">
          <div className="flex items-center gap-2.5 min-w-0">
            <BrandMark size={26} />
            <div className="min-w-0">
              <h1
                dir="ltr"
                className="text-base font-semibold text-[#EAE0CC] tracking-tight truncate leading-tight text-start"
              >
                DebridRelay
              </h1>
              {activeAccount && (
                <div className="text-[11px] text-[#99896E] truncate tabular-nums">
                  {activeAccount.provider_name} · {formatSubscriptionDays(activeUserInfo)}
                </div>
              )}
            </div>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={() => onNavigate("watchlist")}
              aria-label={t("home.openWatchList")}
              className="db-press relative min-h-[38px] inline-flex items-center gap-1.5 rounded-xl border border-[#D4BE98]/18 bg-[#222226] px-2.5 text-xs font-medium text-[#D4BE98]"
            >
              <Bookmark className="h-3.5 w-3.5" />
              <span>{t("nav.watchShort")}</span>
              {watchNewCount > 0 && (
                <span className="inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-[#E78A4E] px-1 text-[10px] font-bold text-[#1B1B1E] tabular-nums">
                  {watchNewCount}
                </span>
              )}
            </button>
            <button
              type="button"
              onClick={onOpenQuickAdd}
              className="db-press min-h-[38px] inline-flex items-center gap-1 rounded-xl bg-[#E78A4E] px-3 text-xs font-semibold text-[#1B1B1E]"
            >
              <Plus className="h-4 w-4 stroke-[2.25]" />
              <span>{t("common.add")}</span>
            </button>
          </div>
        </div>

        {/* Smart Browser Extension Suggestion (desktop only; auto-hides permanently once extension connects!) */}
        {!isAndroid && !extensionConnected && !extBannerDismissed && (
          <div
            role="status"
            className="db-banner-enter flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[#E78A4E]/30 bg-[#222226] px-3.5 py-2.5 text-xs"
          >
            <div className="flex items-center gap-2.5 min-w-0">
              <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-[#E78A4E]/30 bg-[#E78A4E]/12 text-[#E78A4E]">
                <Puzzle className="h-3.5 w-3.5" />
              </div>
              <div className="min-w-0">
                <div className="font-semibold text-[#EAE0CC] leading-tight">
                  {t("home.extSuggestTitle")}
                </div>
                <div className="text-[11px] text-[#99896E] mt-0.5 leading-snug">
                  {t("home.extSuggestDesc")}
                </div>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-1.5 shrink-0">
              <button
                type="button"
                onClick={() =>
                  api.openExternalUrl(
                    "https://chromewebstore.google.com/detail/ppggmdhkdcnbcjfnggjhogpaaefllhja"
                  )
                }
                className="db-press inline-flex items-center gap-1.5 rounded-lg bg-[#E78A4E] hover:bg-[#EE9A63] px-3 py-1.5 text-[11px] font-semibold text-[#1B1B1E] cursor-pointer"
              >
                <span>{t("home.extChromeBtn")}</span>
                <ExternalLink className="h-3 w-3 opacity-80" />
              </button>
              <button
                type="button"
                onClick={() =>
                  api.openExternalUrl(
                    "https://addons.mozilla.org/en-US/firefox/addon/debridrelay-download-manager/"
                  )
                }
                className="db-press inline-flex items-center gap-1.5 rounded-lg border border-[#D4BE98]/22 bg-[#1B1B1E] hover:bg-[#2A2A2F] px-3 py-1.5 text-[11px] font-semibold text-[#EAE0CC] cursor-pointer"
              >
                <span>{t("home.extFirefoxBtn")}</span>
                <ExternalLink className="h-3 w-3 opacity-75" />
              </button>
              <button
                type="button"
                aria-label={t("home.dismissTip")}
                onClick={() => {
                  setExtBannerDismissed(true);
                  try {
                    localStorage.setItem("debridrelay_ext_banner_dismissed", "1");
                  } catch {
                    // ignore
                  }
                }}
                className="rounded-lg p-1 text-[#99896E] hover:text-[#EAE0CC] hover:bg-[#D4BE98]/10 cursor-pointer"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
        )}

        {/* Calm Non-Blocking Welcome / Optional Debrid Tip (direct & video downloads work immediately!) */}
        {!activeAccount && !apiTipDismissed && (
          <div
            role="status"
            className="db-banner-enter flex flex-wrap items-center justify-between gap-2.5 rounded-xl border border-[#D4BE98]/18 bg-[#222226] px-3.5 py-2.5 text-xs"
          >
            <div className="flex items-center gap-2.5 min-w-0 text-[#D4BE98]">
              <KeyRound className="h-4 w-4 text-[#E78A4E] shrink-0" />
              <span className="leading-relaxed">
                <span className="text-[#EAE0CC] font-medium">{t("home.readyNoAccount")}</span>{" "}
                <span className="text-[#99896E]">{t("home.optionalDebridHint")}</span>
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-1.5 shrink-0">
              <button
                type="button"
                onClick={() => onNavigate("settings")}
                className="db-press rounded-lg border border-[#D4BE98]/20 bg-[#1B1B1E] hover:bg-[#2A2A2F] px-3 py-1.5 text-[11px] font-semibold text-[#EAE0CC] cursor-pointer"
              >
                {t("home.addKey")}
              </button>
              <button
                type="button"
                aria-label={t("home.dismissTip")}
                onClick={() => {
                  setApiTipDismissed(true);
                  try {
                    sessionStorage.setItem("debridrelay_api_tip_dismissed", "1");
                  } catch {
                    // ignore
                  }
                }}
                className="rounded-lg p-1 text-[#99896E] hover:text-[#EAE0CC] hover:bg-[#D4BE98]/10 cursor-pointer"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
        )}

        {/* Hero Search Card */}
        <section className="rounded-2xl border border-white/[0.08] bg-[#111622] p-4 md:p-6 space-y-3.5 md:space-y-4">
          <div className="hidden md:flex items-center justify-between gap-3">
            <h1 className="text-base font-semibold text-white tracking-tight">
              {t("home.searchHeading")}
            </h1>
            <button
              onClick={onOpenQuickAdd}
              className="db-press inline-flex items-center gap-1.5 rounded-xl border border-white/[0.1] bg-white/[0.04] hover:bg-white/[0.09] px-3 py-1.5 text-xs font-medium text-slate-200 cursor-pointer"
            >
              <Plus className="h-3.5 w-3.5 text-indigo-400" />
              <span>{t("home.pasteMagnetUrl")}</span>
            </button>
          </div>

          <form onSubmit={handleSubmit} className="flex items-center gap-2">
            <div className="relative flex-1 min-w-0">
              {detectedLink?.mode === "video" ? (
                <Film className="pointer-events-none absolute start-3 md:start-3.5 top-1/2 -translate-y-1/2 h-4 w-4 text-[#E78A4E]" />
              ) : detectedLink?.mode === "magnet" ? (
                <Magnet className="pointer-events-none absolute start-3 md:start-3.5 top-1/2 -translate-y-1/2 h-4 w-4 text-[#E78A4E]" />
              ) : detectedLink ? (
                <Download className="pointer-events-none absolute start-3 md:start-3.5 top-1/2 -translate-y-1/2 h-4 w-4 text-[#E78A4E]" />
              ) : (
                <Search className="pointer-events-none absolute start-3 md:start-3.5 top-1/2 -translate-y-1/2 h-4 w-4 text-slate-400" />
              )}
              <input
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onPaste={handleSearchPaste}
                onFocus={() => setHistoryOpen(true)}
                onBlur={() => setTimeout(() => setHistoryOpen(false), 160)}
                placeholder={
                  isAndroid ? t("home.searchPlaceholderMobile") : t("home.searchPlaceholder")
                }
                className="w-full min-h-[44px] rounded-xl border border-white/[0.1] bg-[#0b0e14] ps-9 md:ps-10 pe-3 md:pe-4 py-2.5 md:py-3 text-sm text-white placeholder:text-slate-500 focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/20"
              />
              {historyOpen && filteredHistory.length > 0 && (
                <div className="db-dropdown-enter absolute inset-x-0 top-full mt-1.5 z-30 rounded-xl border border-white/[0.12] bg-[#111622] shadow-2xl overflow-hidden">
                  <div className="flex items-center justify-between px-3 py-1.5 border-b border-white/[0.06] text-[10px] uppercase tracking-wider text-slate-500">
                    <span className="inline-flex items-center gap-1 font-semibold">
                      <Clock className="h-3 w-3" />
                      {t("home.recentSearches")}
                    </span>
                    <button
                      type="button"
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => onClearRecentSearches()}
                      className="text-slate-500 hover:text-rose-300 cursor-pointer"
                    >
                      {t("common.clear")}
                    </button>
                  </div>
                  <div className="max-h-52 overflow-y-auto py-1">
                    {filteredHistory.map((item) => (
                      <div
                        key={item}
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => {
                          setHistoryOpen(false);
                          onQuickSearch(item, "all");
                        }}
                        className="group flex items-center justify-between gap-2 px-3 py-1.5 text-xs text-slate-200 hover:bg-white/[0.06] cursor-pointer"
                      >
                        <span className="flex items-center gap-2 min-w-0 truncate">
                          <Search className="h-3 w-3 text-slate-500 shrink-0" />
                          <span className="truncate">{item}</span>
                        </span>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            onRemoveRecentSearch(item);
                          }}
                          className="opacity-0 group-hover:opacity-100 rounded p-0.5 text-slate-500 hover:text-rose-400 cursor-pointer"
                        >
                          <X className="h-3 w-3" />
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
            <button
              type="submit"
              disabled={!query.trim()}
              className="db-press min-h-[44px] inline-flex items-center justify-center gap-2 rounded-xl bg-[#E78A4E] hover:bg-[#F09B63] px-3.5 md:px-5 py-2.5 md:py-3 text-xs font-semibold text-[#1B1B1E] disabled:opacity-45 cursor-pointer shrink-0"
            >
              {detectedLink ? (
                <Download className="h-4 w-4 stroke-[2.25]" />
              ) : (
                <Search className="h-4 w-4 stroke-[2.25]" />
              )}
              <span className="hidden sm:inline">
                {detectedLink ? t("common.download") : t("common.search")}
              </span>
            </button>
          </form>
        </section>

        {/* Current / Active Downloads (Top 3 Max — Downloading Always on Top!) */}
        <section className="rounded-2xl border border-white/[0.08] bg-[#111622] p-4 md:p-5 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Download
                className={`h-4 w-4 transition-colors ${
                  runningOrQueuedCount > 0 ? "text-emerald-400" : "text-cyan-400"
                }`}
              />
              <h2 className="text-sm font-semibold text-white">
                {t("home.currentDownloads", { count: activeDownloads.length })}
              </h2>
            </div>
            <div className="flex items-center gap-2">
              {resumableCount > 0 && (
                <button
                  onClick={async () => {
                    try {
                      const n = await api.resumeAllDownloads();
                      if (n > 0) {
                        const label = formatPlural(lang, n, COUNT_DOWNLOADS);
                        onNotify("success", t("toast.startedItems", { items: label }));
                      }
                    } catch (e) {
                      onNotify("error", t("toast.startAllFailed"), String(e));
                    }
                  }}
                  title={t("home.startAllTitle")}
                  className="inline-flex items-center gap-1 rounded-lg border border-emerald-500/35 bg-emerald-500/15 hover:bg-emerald-500/25 px-2.5 py-1 text-[11px] font-semibold text-emerald-200 cursor-pointer"
                >
                  <Play className="h-3 w-3" />
                  <span>{t("home.startAll")}</span>
                </button>
              )}
              {runningOrQueuedCount > 0 && (
                <button
                  onClick={async () => {
                    try {
                      const n = await api.pauseAllDownloads();
                      if (n > 0) {
                        const label = formatPlural(lang, n, COUNT_DOWNLOADS);
                        onNotify("info", t("toast.stoppedItemsSaved", { items: label }));
                      }
                    } catch (e) {
                      onNotify("error", t("toast.stopAllFailed"), String(e));
                    }
                  }}
                  title={t("home.stopAllTitle")}
                  className="inline-flex items-center gap-1 rounded-lg border border-amber-500/35 bg-amber-500/15 hover:bg-amber-500/25 px-2.5 py-1 text-[11px] font-semibold text-amber-200 cursor-pointer"
                >
                  <Pause className="h-3 w-3" />
                  <span>{t("home.stopAll")}</span>
                </button>
              )}
              <button
                onClick={() => onNavigate("downloads")}
                className="group inline-flex items-center gap-1 text-xs text-indigo-300 hover:text-indigo-200 transition-colors cursor-pointer"
              >
                <span>{t("home.viewAll")}</span>
                <ArrowRight className="h-3.5 w-3.5 rtl:rotate-180 transition-transform duration-150 ltr:group-hover:translate-x-0.5 rtl:group-hover:-translate-x-0.5" />
              </button>
            </div>
          </div>

          {visibleActive.length === 0 ? (
            <div className="rounded-xl border border-dashed border-white/[0.08] py-6 px-3 text-center text-xs text-slate-500">
              {t("home.noActiveDownloads")}
            </div>
          ) : (
            <div className="space-y-2.5">
              {visibleActive.map((tItem) => {
                const pct =
                  tItem.total_bytes > 0
                    ? Math.min(100, (tItem.downloaded_bytes / tItem.total_bytes) * 100)
                    : 0;
                const running = ["downloading", "starting", "queued"].includes(tItem.status);
                return (
                  <div
                    key={tItem.id}
                    className="rounded-xl border border-white/[0.07] bg-[#0b0e16] px-4 py-3 space-y-2"
                  >
                    <div className="flex items-center justify-between gap-3">
                      <div className="min-w-0 flex-1">
                        <div dir="auto" className="text-xs font-medium text-white truncate">
                          {tItem.name}
                        </div>
                        <div className="mt-1 flex flex-wrap items-center gap-2.5 text-[11px] text-slate-400 tabular-nums">
                          <span dir="ltr">
                            {formatBytes(tItem.downloaded_bytes)}
                            {tItem.total_bytes > 0 && ` / ${formatBytes(tItem.total_bytes)}`}
                          </span>
                          {tItem.status === "downloading" && (
                            <>
                              <span dir="ltr" className="text-emerald-300 font-semibold">
                                {formatSpeed(tItem.speed_bytes_per_sec, speedUnit)}
                              </span>
                              <span>{t("common.eta", { time: formatEta(tItem.eta_seconds) })}</span>
                            </>
                          )}
                          {tItem.status === "starting" && (
                            <span className="text-indigo-300 font-medium">
                              {t("downloads.status.starting")}
                            </span>
                          )}
                          {tItem.status === "queued" && (
                            <span className="text-slate-400 font-medium">
                              {t("downloads.status.queued")}
                            </span>
                          )}
                          {tItem.status === "paused" && (
                            <span className="text-amber-300 font-medium">
                              {t("downloads.status.paused")}
                            </span>
                          )}
                          {!tItem.supports_range &&
                            (tItem.status === "downloading" || tItem.status === "paused") &&
                            (tItem.total_bytes > 0 || tItem.downloaded_bytes > 0) && (
                              <span
                                title={t("downloads.noResumeBadgeTitle")}
                                className="rounded border border-[#E78A4E]/35 bg-[#E78A4E]/12 px-1.5 py-0.5 text-[10px] font-medium text-[#E78A4E]"
                              >
                                {t("downloads.noResumeBadge")}
                              </span>
                            )}
                        </div>
                      </div>
                      <button
                        title={
                          running
                            ? !tItem.supports_range &&
                              tItem.status === "downloading" &&
                              tItem.downloaded_bytes > 0
                              ? t("downloads.pauseNoResumeTitle")
                              : t("downloads.pauseTitle")
                            : tItem.supports_range
                            ? t("downloads.resumeTitle")
                            : t("downloads.restartFromZeroTitle")
                        }
                        onClick={async () => {
                          if (
                            running &&
                            !tItem.supports_range &&
                            tItem.status === "downloading" &&
                            tItem.downloaded_bytes > 0
                          ) {
                            setPauseWarnTarget(tItem);
                            return;
                          }
                          try {
                            if (running) await api.pauseDownload(tItem.id);
                            else await api.resumeDownload(tItem.id);
                          } catch (e) {
                            onNotify("error", t("toast.actionFailed"), String(e));
                          }
                        }}
                        className="rounded-lg border border-white/[0.1] bg-white/[0.04] hover:bg-white/[0.1] p-1.5 text-slate-200 cursor-pointer"
                      >
                        {running ? (
                          <Pause className="h-3.5 w-3.5" />
                        ) : (
                          <Play className="h-3.5 w-3.5 text-emerald-300" />
                        )}
                      </button>
                    </div>
                    <div className="flex items-center gap-2.5">
                      <div className="flex-1 h-1.5 rounded-full bg-white/[0.08] overflow-hidden">
                        {tItem.status === "starting" && pct < 1 ? (
                          <div className="h-full w-full rounded-full bg-[#E78A4E] db-bar-indeterminate" />
                        ) : (
                          <div
                            className={`h-full w-full ltr:origin-left rtl:origin-right rounded-full transition-transform duration-200 ${
                              tItem.status === "downloading" ? "will-change-transform " : ""
                            }${
                              tItem.status === "paused"
                                ? "bg-[#D4BE98]/60"
                                : "bg-[#E78A4E]"
                            }`}
                            style={{ transform: `scaleX(${Math.max(0, Math.min(1, pct / 100))})` }}
                          />
                        )}
                      </div>
                      <span className="text-[11px] font-semibold text-slate-300 tabular-nums w-11 text-end">
                        <span dir="ltr">{pct.toFixed(1)}%</span>
                      </span>
                    </div>
                  </div>
                );
              })}

              {hiddenActiveCount > 0 && (
                <button
                  onClick={() => onNavigate("downloads")}
                  className="group w-full flex items-center justify-center gap-1.5 rounded-xl border border-white/[0.07] bg-white/[0.02] hover:bg-white/[0.05] py-2 text-xs font-medium text-indigo-300 transition-colors cursor-pointer"
                >
                  <span>{t("home.moreInQueue", { count: hiddenActiveCount })}</span>
                  <ArrowRight className="h-3.5 w-3.5 rtl:rotate-180 transition-transform duration-150 ltr:group-hover:translate-x-0.5 rtl:group-hover:-translate-x-0.5" />
                </button>
              )}
            </div>
          )}
        </section>

        {/* Bottom 2-Column Grid: Top 3 Latest Completed Downloads + Top 3 Ready in Debrid Cloud */}
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
          {/* Latest Downloads (Top 3) */}
          <section className="rounded-2xl border border-white/[0.08] bg-[#111622] p-5 space-y-3">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <CheckCircle2 className="h-4 w-4 text-cyan-400" />
                <h2 className="text-sm font-semibold text-white">{t("home.latestDownloads")}</h2>
              </div>
              <button
                onClick={() => onNavigate("downloads")}
                className="text-xs text-slate-400 hover:text-white cursor-pointer"
              >
                {t("common.all")}
              </button>
            </div>

            {latestCompleted.length === 0 ? (
              <div className="py-6 text-center text-xs text-slate-500">
                {t("home.noCompleted")}
              </div>
            ) : (
              <div className="space-y-2">
                {latestCompleted.map((tItem) => {
                  const isUnopened = Boolean(unopenedDownloadIds?.has(tItem.id));
                  return (
                  <div
                    key={tItem.id}
                    className={`flex items-center justify-between gap-2 rounded-xl border transition-colors px-3.5 py-2.5 ${
                      isUnopened
                        ? "border-[#E78A4E]/45 bg-[#E78A4E]/[0.08] hover:border-[#E78A4E]/65"
                        : "border-white/[0.06] bg-[#0b0e16] hover:border-[#D4BE98]/20"
                    }`}
                  >
                    <div className="min-w-0 flex-1">
                      <button
                        type="button"
                        dir="auto"
                        onClick={() => {
                          onMarkDownloadOpened?.(tItem.id);
                          api.openFilePath(tItem.file_path).catch(() => {});
                        }}
                        title={t("home.openFile")}
                        className="inline-flex items-center gap-1.5 max-w-full text-start text-xs font-medium text-slate-100 hover:text-[#E78A4E] hover:underline underline-offset-2 cursor-pointer"
                      >
                        {isUnopened && (
                          <span
                            aria-hidden="true"
                            className="h-1.5 w-1.5 rounded-full bg-[#E78A4E] shrink-0"
                          />
                        )}
                        <span className="truncate">{tItem.name}</span>
                      </button>
                      <div className="flex flex-wrap items-center gap-2 mt-0.5 text-[11px] text-slate-500 tabular-nums">
                        <span dir="ltr">{formatBytes(tItem.total_bytes || tItem.downloaded_bytes)}</span>
                        {tItem.completed_at && <span>· {formatRelativeDate(tItem.completed_at)}</span>}
                        {tItem.subtitle_summary && (
                          <span className="text-amber-300">· {tItem.subtitle_summary}</span>
                        )}
                      </div>
                    </div>
                    <div className="flex items-center gap-1 shrink-0">
                      {isVideoName(tItem.name) && (
                        <button
                          onClick={() =>
                            onOpenSubtitles({
                              videoPath: tItem.file_path,
                              taskId: tItem.id,
                              title: tItem.name,
                            })
                          }
                          title={t("home.subtitlesTitle")}
                          className="rounded-md p-1.5 text-slate-400 hover:text-white hover:bg-white/[0.08] cursor-pointer"
                        >
                          <Subtitles className="h-3.5 w-3.5" />
                        </button>
                      )}
                      <button
                        onClick={() => api.revealInFolder(tItem.file_path).catch(() => {})}
                        title={t("home.openFolder")}
                        className="rounded-md p-1.5 text-slate-400 hover:text-white hover:bg-white/[0.08] cursor-pointer"
                      >
                        <FolderOpen className="h-3.5 w-3.5" />
                      </button>
                      <button
                        onClick={() => setDeleteTarget(tItem)}
                        title={t("home.deleteFromDevice")}
                        className="rounded-md p-1.5 text-slate-500 hover:text-rose-400 hover:bg-rose-500/10 cursor-pointer"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                  );
                })}
              </div>
            )}
          </section>

          {/* Ready in Debrid Cloud (Top 3) */}
          <section className="rounded-2xl border border-white/[0.08] bg-[#111622] p-5 space-y-3">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Cloud className="h-4 w-4 text-cyan-400" />
                <h2 className="text-sm font-semibold text-white">{t("home.readyInCloud")}</h2>
              </div>
              <button
                onClick={() => onNavigate("cloud")}
                className="text-xs text-slate-400 hover:text-white cursor-pointer"
              >
                {t("home.openCloud")}
              </button>
            </div>

            {readyCloud.length === 0 ? (
              <div className="py-6 text-center text-xs text-slate-500">
                {activeAccount ? t("home.noReadyCloud") : t("home.connectCloudHint")}
              </div>
            ) : (
              <div className="space-y-2">
                {readyCloud.map((item) => (
                  <div
                    key={`${item.kind}:${item.id}`}
                    className="flex items-center justify-between gap-2 rounded-xl border border-white/[0.06] bg-[#0b0e16] hover:border-[#D4BE98]/20 transition-colors px-3.5 py-2.5"
                  >
                    <div className="min-w-0 flex-1">
                      <div dir="auto" className="text-xs font-medium text-slate-100 truncate" title={item.name}>
                        {item.name}
                      </div>
                      <div className="text-[11px] text-slate-500 mt-0.5 tabular-nums flex items-center gap-1.5">
                        <span dir="ltr">{formatBytes(item.size)}</span>
                        {item.files.length > 0 && (
                          <span>· {formatPlural(lang, item.files.length, COUNT_FILES)}</span>
                        )}
                      </div>
                    </div>
                    <button
                      onClick={() => onOpenCloudFiles(item)}
                      className="rounded-lg border border-white/[0.1] bg-white/[0.04] hover:bg-indigo-500/20 hover:text-indigo-200 px-2.5 py-1 text-[11px] font-medium text-slate-200 cursor-pointer shrink-0"
                    >
                      {t("common.files")}
                    </button>
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>
      </div>

      <DeleteFileModal
        task={deleteTarget}
        onClose={() => setDeleteTarget(null)}
        onDeleteFromDevice={async (tItem) => {
          try {
            await api.removeDownload(tItem.id, true);
            onNotify("success", t("toast.deletedFromDevice"), tItem.name);
          } catch (e) {
            onNotify("error", t("toast.deleteFileFailed"), String(e));
            throw e;
          }
        }}
        onRemoveFromListOnly={async (tItem) => {
          try {
            await api.removeDownload(tItem.id, false);
            onNotify("info", t("toast.removedFromList"), tItem.name);
          } catch (e) {
            onNotify("error", t("toast.removeFailed"), String(e));
            throw e;
          }
        }}
      />

      <PauseNoResumeModal
        task={pauseWarnTarget}
        onKeepDownloading={() => setPauseWarnTarget(null)}
        onConfirmPause={async (tItem) => {
          setPauseWarnTarget(null);
          try {
            await api.pauseDownload(tItem.id);
          } catch (e) {
            onNotify("error", t("toast.actionFailed"), String(e));
          }
        }}
      />
    </div>
  );
});
