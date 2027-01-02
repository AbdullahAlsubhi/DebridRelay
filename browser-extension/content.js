// DebridRelay Floating Video Downloader Overlay (v2.0.2)
// - Runs inside a closed Shadow DOM so page CSS never interferes.
// - Click "Download video" -> instant download of the best default stream.
// - Click arrow (▾) -> open dropdown with all detected streams / qualities + "Always hide".
// - Click minimize (–) -> collapses into a tiny draggable DebridRelay logo; click logo to expand.
// - Drag anywhere on the grip/pill (or minimized logo) to reposition cleanly on screen.

(() => {
  if (globalThis.__debridRelayVideoInjected) return;
  globalThis.__debridRelayVideoInjected = true;

  const ext = globalThis.browser ?? globalThis.chrome;
  if (!ext || !ext.runtime) return;

  const IS_TOP = window === window.top;
  let showVideoPopup = true;
  let siteDisabled = false;
  let dismissedForPage = false;
  let minimized = false;
  let detectedVideos = [];
  let menuOpen = false;
  let qualitiesExpanded = false;
  let qualitiesLoading = false;
  let qualitiesCache = new Map(); // streamUrl -> Array<{height, label, sub}>

  let hostEl = null;
  let shadow = null;
  let rootWrap = null;
  let pillEl = null;
  let miniBtn = null;
  let mainBtn = null;
  let labelEl = null;
  let menuToggleBtn = null;
  let resetBtn = null;
  let resetSep = null;
  let dropdownEl = null;
  let activeVideoEl = null;
  let hoveredVideoEl = null;
  let lastReportedUrls = "";
  let lastPageUrl = location.href.split("#")[0];
  let repositionRaf = null;
  let hoverCheckAt = 0;

  function checkSpaNavigation() {
    if (!IS_TOP) return false;
    const cur = location.href.split("#")[0];
    if (cur === lastPageUrl) return false;
    lastPageUrl = cur;
    detectedVideos = [];
    lastReportedUrls = "";
    activeVideoEl = null;
    hoveredVideoEl = null;
    menuOpen = false;
    qualitiesExpanded = false;
    dismissedForPage = false;
    renderOverlay();
    ext.runtime.sendMessage({ type: "pageNavigated", url: location.href }).catch(() => {});
    return true;
  }

  // Custom user-dragged position (persists while on this page)
  let customPos = null; // { left, top } in viewport px
  let dragging = false;
  let dragMoved = false;
  let dragStartX = 0;
  let dragStartY = 0;
  let dragOrigLeft = 0;
  let dragOrigTop = 0;
  let suppressClickUntil = 0;

  function formatBytes(bytes) {
    if (!bytes || bytes <= 0) return "";
    if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
    if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
    if (bytes >= 1024) return `${(bytes / 1024).toFixed(0)} KB`;
    return `${bytes} B`;
  }

  function visibleRectArea(rect) {
    const x0 = Math.max(0, rect.left);
    const y0 = Math.max(0, rect.top);
    const x1 = Math.min(window.innerWidth, rect.right);
    const y1 = Math.min(window.innerHeight, rect.bottom);
    if (x1 <= x0 || y1 <= y0) return 0;
    return (x1 - x0) * (y1 - y0);
  }

  function findBestVisibleVideo() {
    const vids = Array.from(document.querySelectorAll("video"));
    const vpCenterY = window.innerHeight * 0.48;
    let best = null;
    let bestScore = -Infinity;

    for (const v of vids) {
      const rect = v.getBoundingClientRect();
      if (rect.width < 180 || rect.height < 100) continue;
      const totalArea = rect.width * rect.height;
      const visArea = visibleRectArea(rect);
      const visRatio = totalArea > 0 ? visArea / totalArea : 0;
      if (visRatio < 0.22) continue;

      const isPlaying = !v.paused && !v.ended && v.readyState >= 2 && visRatio >= 0.35;
      const isHovered = v === hoveredVideoEl && visRatio >= 0.25;
      const centerDist = Math.abs((rect.top + rect.bottom) / 2 - vpCenterY);
      const centerBonus = Math.max(0, 1 - centerDist / Math.max(1, window.innerHeight));

      // Hovered or actively playing visible video wins cleanly; when scrolling past,
      // the newly centered video immediately takes over (no stale lock on earlier videos).
      const score =
        (isHovered ? 12_000_000 : 0) +
        (isPlaying ? 8_000_000 : 0) +
        centerBonus * 1_000_000 +
        visRatio * 400_000;

      if (score > bestScore) {
        bestScore = score;
        best = v;
      }
    }
    return best;
  }

  function isInitOrFragmentUrl(rawUrl) {
    const lower = String(rawUrl || "").toLowerCase();
    const pathOnly = lower.split("?")[0].split("#")[0];
    if (/\/vid\/(?:avc1|av01|vp9|hevc|hvc1|mp4a)\/\d+\/\d+\//i.test(pathOnly)) return true;
    if (/\.(ts|m4s|cmfv|cmfa)$/i.test(pathOnly)) return true;
    if (/(?:^|[\/_\-.])(init|initseg|seg|segment|chunk|frag|fragment)[-_]?\d*\.(mp4|m4v|m4a|webm)$/i.test(pathOnly)) {
      return true;
    }
    if (/[?&](bytestart|byteend|range)=/i.test(lower)) return true;
    return false;
  }

  function probeVideoInMainWorld(videoEl) {
    if (!videoEl) return;
    const existingUrl = (videoEl.dataset.drStreamUrl || "").trim();
    if (videoEl.dataset.drMediaId && existingUrl && !isInitOrFragmentUrl(existingUrl)) return;
    try {
      videoEl.setAttribute("data-dr-probe", "1");
      document.dispatchEvent(new CustomEvent("__debridrelay_probe_video"));
    } catch {}
  }

  function extractIdsFromText(raw) {
    const ids = new Set();
    if (!raw || typeof raw !== "string") return ids;
    const matches = raw.match(/\d{9,24}/g);
    if (matches) {
      for (const m of matches) ids.add(m);
    }
    return ids;
  }

  function isAvatarOrUiImage(src) {
    return /profile_images|profile_banners|emoji|twemoji|avatar|icon|badge|logo/i.test(String(src || ""));
  }

  function extractTitleForVideo(videoEl, fallbackName = "Video.mp4") {
    let raw = "";
    try {
      if (videoEl) {
        const card = videoEl.closest("article, [data-testid='tweet'], figure, .post");
        if (card) {
          const tweetText = card.querySelector('[data-testid="tweetText"]');
          if (tweetText && tweetText.textContent) {
            raw = tweetText.textContent.trim();
          }
          if (!raw) {
            const heading = card.querySelector("h1, h2, h3, figcaption");
            if (heading && heading.textContent) {
              raw = heading.textContent.trim();
            }
          }
        }
      }
    } catch {}

    if (raw) {
      raw = raw
        .replace(/https?:\/\/\S+/gi, "")
        .replace(/[<>:"/\\|?*\x00-\x1f\r\n]+/g, " ")
        .replace(/\s+/g, " ")
        .trim();
      if (raw.length > 75) raw = raw.slice(0, 75).trim();
      if (raw.length >= 3) {
        return raw.endsWith(".mp4") ? raw : `${raw}.mp4`;
      }
    }
    return fallbackName || "Video.mp4";
  }

  function getActiveVideoHints(videoEl) {
    const urls = new Set();
    const ids = new Set();
    let directMasterUrl = "";
    if (!videoEl) return { urls, ids, directMasterUrl };

    probeVideoInMainWorld(videoEl);

    const drId = (videoEl.dataset.drMediaId || "").trim();
    const drUrl = (videoEl.dataset.drStreamUrl || "").trim();
    if (drId) ids.add(drId);
    if (drUrl && !isInitOrFragmentUrl(drUrl)) {
      urls.add(drUrl);
      for (const id of extractIdsFromText(drUrl)) ids.add(id);
      if (
        /^https?:\/\//i.test(drUrl) &&
        /\.(m3u8|m3u|mpd|mp4|webm|mkv)(?:[?#]|$)/i.test(drUrl) &&
        !/\.(m4s|ts)(?:[?#]|$)/i.test(drUrl)
      ) {
        directMasterUrl = drUrl;
      }
    } else if (drUrl) {
      for (const id of extractIdsFromText(drUrl)) ids.add(id);
    }

    const addUrl = (u) => {
      if (!u || typeof u !== "string") return;
      const trimmed = u.trim();
      if (!trimmed || isAvatarOrUiImage(trimmed)) return;
      if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) {
        urls.add(trimmed);
      }
      for (const id of extractIdsFromText(trimmed)) ids.add(id);
    };

    addUrl(videoEl.currentSrc);
    addUrl(videoEl.src);
    addUrl(videoEl.poster);
    for (const s of videoEl.querySelectorAll("source")) {
      addUrl(s.src);
    }

    // Check immediate player container ONLY (avoid crossing into tweet header / user avatar!)
    const playerBox =
      videoEl.closest('[data-testid="videoPlayer"], [data-testid="videoComponent"]') ||
      videoEl.parentElement;
    if (playerBox && playerBox !== document.body) {
      for (const img of playerBox.querySelectorAll("img[src]")) {
        if (img.src && !isAvatarOrUiImage(img.src) && /thumb|poster|video|media|twimg/i.test(img.src)) {
          for (const id of extractIdsFromText(img.src)) ids.add(id);
        }
      }
      for (const bgEl of playerBox.querySelectorAll('[style*="background-image"]')) {
        const bg = bgEl.style?.backgroundImage || bgEl.getAttribute("style") || "";
        if (bg && !isAvatarOrUiImage(bg) && /thumb|poster|video|media|twimg/i.test(bg)) {
          for (const id of extractIdsFromText(bg)) ids.add(id);
        }
      }
    }

    return { urls, ids, directMasterUrl };
  }

  function resolveActiveVideoMedia() {
    const vid = activeVideoEl || findBestVisibleVideo();
    const { urls, ids, directMasterUrl } = getActiveVideoHints(vid);

    let matched = null;
    if (detectedVideos.length > 0) {
      if (urls.size > 0 || ids.size > 0) {
        let bestRank = 0;
        for (const m of detectedVideos) {
          let rank = 0;
          if (m.url && urls.has(m.url)) {
            rank = 4;
          } else if (m.mediaId && ids.has(m.mediaId)) {
            rank = 3;
          } else if (m.url && ids.size > 0) {
            for (const id of ids) {
              if (m.url.includes(id)) {
                rank = 3;
                break;
              }
            }
          }
          if (rank > bestRank) {
            bestRank = rank;
            matched = m;
          }
        }
      }
    }

    // Fallback: if MAIN-world React/MSE hook already extracted a direct master .m3u8/.mp4 URL
    // for this specific <video> (e.g. cached stream not re-seen by webRequest), use it directly!
    if (!matched && directMasterUrl) {
      const isHls = /\.m3u8?(?:[?#]|$)/i.test(directMasterUrl);
      matched = {
        url: directMasterUrl,
        name: extractTitleForVideo(vid, "Video.mp4"),
        format: isHls ? "HLS" : "MP4",
        ext: "mp4",
        mime: isHls ? "application/vnd.apple.mpegurl" : "video/mp4",
        size: 0,
        quality: "",
        referrer: location.href,
        mediaId: (vid && vid.dataset.drMediaId) || "",
      };
    }

    if (!matched && detectedVideos.length > 0) {
      matched = detectedVideos[0];
    }
    if (!matched) return null;

    // Attach clean per-video title (e.g. exact tweet text instead of generic profile title)
    const betterName = extractTitleForVideo(vid, matched.name);
    return { ...matched, name: betterName };
  }

  function hasAnyVideoReady() {
    if (detectedVideos.length > 0) return true;
    const vid = activeVideoEl || findBestVisibleVideo();
    if (!vid) return false;
    const { directMasterUrl } = getActiveVideoHints(vid);
    return Boolean(directMasterUrl);
  }

  function scanDomVideos() {
    const found = [];
    const seen = new Set();
    const vids = Array.from(document.querySelectorAll("video"));
    for (const v of vids) {
      const candidates = [v.currentSrc, v.src];
      for (const srcEl of v.querySelectorAll("source")) {
        if (srcEl.src) candidates.push(srcEl.src);
      }
      for (const raw of candidates) {
        if (!raw || typeof raw !== "string") continue;
        const trimmed = raw.trim();
        if (!trimmed.startsWith("http://") && !trimmed.startsWith("https://")) continue;
        if (seen.has(trimmed)) continue;
        seen.add(trimmed);
        found.push({
          url: trimmed,
          width: v.videoWidth || 0,
          height: v.videoHeight || 0,
          pageUrl: location.href,
        });
      }
    }

    const sig = found.map((f) => `${f.url}@${f.height}`).join("|");
    if (found.length > 0 && sig !== lastReportedUrls) {
      lastReportedUrls = sig;
      ext.runtime
        .sendMessage({ type: "reportDomVideos", videos: found })
        .then((res) => {
          if (res?.ok) {
            showVideoPopup = res.showVideoPopup !== false;
            if (typeof res.siteDisabled === "boolean") siteDisabled = res.siteDisabled;
            if (typeof res.videoPopupMinimized === "boolean") minimized = res.videoPopupMinimized;
            detectedVideos = Array.isArray(res.videos) ? res.videos : [];
            renderOverlay();
          }
        })
        .catch(() => {});
    } else if (detectedVideos.length > 0) {
      scheduleReposition();
    }
  }

  function clampCustomPos(left, top) {
    const rect = rootWrap ? rootWrap.getBoundingClientRect() : { width: 200, height: 32 };
    const w = Math.max(34, rect.width || (minimized ? 34 : 210));
    const h = Math.max(30, rect.height || 32);
    const maxL = Math.max(8, window.innerWidth - w - 8);
    const maxT = Math.max(8, window.innerHeight - h - 8);
    return {
      left: Math.round(Math.max(8, Math.min(maxL, left))),
      top: Math.round(Math.max(8, Math.min(maxT, top))),
    };
  }

  function startDrag(e) {
    if (e.button !== 0 || !rootWrap) return;
    const rect = rootWrap.getBoundingClientRect();
    dragging = true;
    dragMoved = false;
    dragStartX = e.clientX;
    dragStartY = e.clientY;
    dragOrigLeft = rect.left;
    dragOrigTop = rect.top;
    rootWrap.classList.add("dragging");
  }

  function updateResetUi() {
    const moved = Boolean(customPos);
    if (resetBtn) resetBtn.classList.toggle("hidden", !moved);
    if (resetSep) resetSep.classList.toggle("hidden", !moved);
    if (miniBtn) {
      miniBtn.title = moved
        ? "Expand DebridRelay video button (drag to move, right-click to reset position)"
        : "Expand DebridRelay video button (drag to move)";
    }
  }

  function resetCustomPosition() {
    customPos = null;
    updateResetUi();
    positionOverlay();
    if (menuOpen) renderDropdown();
  }

  function onWindowPointerMove(e) {
    if (!dragging || !rootWrap) return;
    const dx = e.clientX - dragStartX;
    const dy = e.clientY - dragStartY;
    if (!dragMoved && Math.hypot(dx, dy) < 5) return;
    dragMoved = true;
    menuOpen = false;
    renderDropdown();
    customPos = clampCustomPos(dragOrigLeft + dx, dragOrigTop + dy);
    updateResetUi();
    rootWrap.style.left = `${customPos.left}px`;
    rootWrap.style.top = `${customPos.top}px`;
    rootWrap.style.right = "auto";
    rootWrap.style.bottom = "auto";
  }

  function onWindowPointerUp() {
    if (!dragging) return;
    dragging = false;
    if (rootWrap) rootWrap.classList.remove("dragging");
    if (dragMoved) {
      suppressClickUntil = Date.now() + 220;
    }
  }

  function ensureHost() {
    if (hostEl && document.documentElement.contains(hostEl)) return;
    hostEl = document.createElement("div");
    hostEl.setAttribute("data-debridrelay-overlay", "1");
    hostEl.style.cssText =
      "position:fixed !important;z-index:2147483646 !important;top:0;left:0;width:0;height:0;pointer-events:none !important;";
    shadow = hostEl.attachShadow({ mode: "closed" });

    const logoUrl = ext.runtime.getURL("icons/icon32.png");

    const style = document.createElement("style");
    style.textContent = `
      * { box-sizing: border-box; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
      button { outline: none; }
      button:focus-visible { box-shadow: inset 0 0 0 1.5px rgba(231, 138, 78, 0.8); }
      .wrap {
        position: fixed;
        pointer-events: auto;
        display: flex;
        flex-direction: column;
        align-items: flex-end;
        gap: 6px;
        opacity: 0.94;
        transition: opacity 0.16s ease;
        user-select: none;
      }
      .wrap:hover, .wrap.dragging { opacity: 1; }
      .wrap.dragging .pill, .wrap.dragging .mini-btn {
        cursor: grabbing !important;
        border-color: rgba(231, 138, 78, 0.85);
      }
      .pill {
        display: inline-flex;
        align-items: center;
        background: rgba(21, 21, 24, 0.95);
        border: 1px solid rgba(231, 138, 78, 0.45);
        border-radius: 10px;
        box-shadow: 0 8px 24px rgba(0, 0, 0, 0.52);
        backdrop-filter: blur(8px);
        overflow: hidden;
        color: #eae0cc;
        font-size: 12px;
        line-height: 1;
      }
      .grip {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 18px;
        height: 28px;
        color: #766a56;
        cursor: grab;
        font-size: 11px;
        letter-spacing: -1px;
        padding-left: 3px;
      }
      .grip:hover { color: #d4be98; }
      .btn-main {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        padding: 7px 9px 7px 5px;
        background: transparent;
        border: none;
        color: #eae0cc;
        font-size: 12px;
        font-weight: 600;
        cursor: pointer;
        white-space: nowrap;
      }
      .btn-main:hover { background: rgba(231, 138, 78, 0.16); }
      .btn-main.sent { color: #34d399; }
      .icon {
        width: 14px;
        height: 14px;
        color: #e78a4e;
        flex-shrink: 0;
      }
      .btn-main.sent .icon { color: #34d399; }
      .meta-badge {
        font-size: 10.5px;
        font-weight: 700;
        color: #1b1b1e;
        background: #e78a4e;
        border-radius: 5px;
        padding: 2px 5px;
      }
      .sep {
        width: 1px;
        height: 18px;
        background: rgba(212, 190, 152, 0.16);
      }
      .icon-btn {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 25px;
        height: 28px;
        background: transparent;
        border: none;
        color: #99896e;
        cursor: pointer;
        font-size: 13px;
      }
      .icon-btn:hover { color: #eae0cc; background: rgba(255, 255, 255, 0.08); }
      .mini-btn {
        position: relative;
        width: 34px;
        height: 34px;
        border-radius: 10px;
        border: 1px solid rgba(231, 138, 78, 0.55);
        background: rgba(21, 21, 24, 0.95);
        box-shadow: 0 6px 20px rgba(0, 0, 0, 0.55);
        backdrop-filter: blur(8px);
        display: inline-flex;
        align-items: center;
        justify-content: center;
        cursor: pointer;
        padding: 0;
        transition: transform 0.14s ease, border-color 0.14s ease;
      }
      .mini-btn:hover {
        transform: scale(1.06);
        border-color: #e78a4e;
      }
      .mini-btn img {
        width: 20px;
        height: 20px;
        border-radius: 4px;
        pointer-events: none;
      }
      .mini-count {
        position: absolute;
        top: -5px;
        right: -5px;
        min-width: 15px;
        height: 15px;
        padding: 0 4px;
        border-radius: 999px;
        background: #e78a4e;
        color: #1b1b1e;
        font-size: 9.5px;
        font-weight: 800;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        box-shadow: 0 2px 6px rgba(0, 0, 0, 0.5);
      }
      .dropdown {
        width: 310px;
        max-width: calc(100vw - 24px);
        background: rgba(21, 21, 24, 0.97);
        border: 1px solid rgba(212, 190, 152, 0.18);
        border-radius: 11px;
        box-shadow: 0 14px 36px rgba(0, 0, 0, 0.65);
        backdrop-filter: blur(10px);
        overflow: hidden;
        color: #eae0cc;
      }
      .dd-head {
        padding: 8px 11px;
        font-size: 10.5px;
        font-weight: 700;
        letter-spacing: 0.05em;
        text-transform: uppercase;
        color: #99896e;
        border-bottom: 1px solid rgba(212, 190, 152, 0.1);
        display: flex;
        justify-content: space-between;
        align-items: center;
      }
      .dd-list {
        max-height: 220px;
        overflow-y: auto;
        padding: 5px;
        display: flex;
        flex-direction: column;
        gap: 4px;
      }
      .dd-item {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        padding: 8px 10px;
        border-radius: 8px;
        background: rgba(34, 34, 38, 0.92);
        border: 1px solid rgba(212, 190, 152, 0.09);
        color: #eae0cc;
        cursor: pointer;
        text-align: left;
        width: 100%;
        transition: border-color 0.12s ease, background 0.12s ease;
      }
      .dd-item:hover {
        border-color: rgba(231, 138, 78, 0.5);
        background: rgba(231, 138, 78, 0.14);
      }
      .dd-info { min-width: 0; flex: 1; }
      .dd-name {
        font-size: 12px;
        font-weight: 600;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .dd-sub {
        font-size: 10.5px;
        color: #99896e;
        margin-top: 2px;
      }
      .dd-badge {
        font-size: 10px;
        font-weight: 700;
        border-radius: 5px;
        padding: 3px 7px;
        flex-shrink: 0;
        letter-spacing: 0.02em;
      }
      .dd-badge-mp4 {
        color: #1b1b1e;
        background: #e78a4e;
      }
      .dd-badge-mp3 {
        color: #d4be98;
        background: rgba(212, 190, 152, 0.12);
        border: 1px solid rgba(212, 190, 152, 0.25);
      }
      .dd-more-toggle {
        display: flex;
        align-items: center;
        justify-content: space-between;
        width: 100%;
        padding: 6px 10px;
        border-radius: 8px;
        background: transparent;
        border: 1px solid rgba(212, 190, 152, 0.12);
        color: #d4be98;
        font-size: 11px;
        font-weight: 600;
        cursor: pointer;
      }
      .dd-more-toggle:hover {
        border-color: rgba(231, 138, 78, 0.45);
        color: #eae0cc;
        background: rgba(255, 255, 255, 0.04);
      }
      .dd-qual-list {
        display: flex;
        flex-direction: column;
        gap: 4px;
        padding-top: 2px;
      }
      .dd-qual-item {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        padding: 6px 10px;
        border-radius: 7px;
        background: rgba(26, 26, 30, 0.95);
        border: 1px solid rgba(212, 190, 152, 0.08);
        color: #eae0cc;
        cursor: pointer;
        text-align: left;
        width: 100%;
      }
      .dd-qual-item:hover {
        border-color: rgba(231, 138, 78, 0.5);
        background: rgba(231, 138, 78, 0.14);
      }
      .dd-qual-empty {
        padding: 6px 10px;
        font-size: 10.5px;
        color: #99896e;
      }
      .dd-title-sub {
        max-width: 100%;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        text-transform: none;
        letter-spacing: 0;
        font-weight: 600;
        color: #d4be98;
      }
      .dd-foot {
        border-top: 1px solid rgba(212, 190, 152, 0.1);
        padding: 6px 8px;
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 6px;
      }
      .foot-btn {
        background: transparent;
        border: 1px solid rgba(212, 190, 152, 0.14);
        border-radius: 7px;
        color: #99896e;
        font-size: 10.5px;
        font-weight: 500;
        padding: 4px 8px;
        cursor: pointer;
      }
      .foot-btn:hover {
        color: #eae0cc;
        border-color: rgba(231, 138, 78, 0.45);
      }
      .foot-btn-reset {
        color: #e78a4e;
        border-color: rgba(231, 138, 78, 0.32);
      }
      .foot-btn-reset:hover {
        color: #1b1b1e;
        background: #e78a4e;
        border-color: #e78a4e;
      }
      .icon-btn-reset {
        color: #e78a4e;
      }
      .icon-btn-reset:hover {
        color: #eae0cc;
        background: rgba(231, 138, 78, 0.2);
      }
      .hidden { display: none !important; }
    `;

    rootWrap = document.createElement("div");
    rootWrap.className = "wrap hidden";

    // Full pill
    pillEl = document.createElement("div");
    pillEl.className = "pill";

    const grip = document.createElement("span");
    grip.className = "grip";
    grip.title = "Drag to move (double-click to reset position)";
    grip.textContent = "⋮⋮";
    grip.addEventListener("pointerdown", (e) => {
      e.stopPropagation();
      startDrag(e);
    });
    grip.addEventListener("dblclick", (e) => {
      e.stopPropagation();
      if (customPos) resetCustomPosition();
    });

    mainBtn = document.createElement("button");
    mainBtn.type = "button";
    mainBtn.className = "btn-main";
    mainBtn.title = "Download video immediately (drag to move)";
    mainBtn.innerHTML = `<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>`;
    labelEl = document.createElement("span");
    labelEl.textContent = "Download video";
    mainBtn.appendChild(labelEl);
    mainBtn.addEventListener("pointerdown", (e) => {
      e.stopPropagation();
      startDrag(e);
    });

    const sep1 = document.createElement("div");
    sep1.className = "sep";

    menuToggleBtn = document.createElement("button");
    menuToggleBtn.type = "button";
    menuToggleBtn.className = "icon-btn";
    menuToggleBtn.title = "Choose quality / stream";
    menuToggleBtn.textContent = "▾";

    resetSep = document.createElement("div");
    resetSep.className = "sep hidden";

    resetBtn = document.createElement("button");
    resetBtn.type = "button";
    resetBtn.className = "icon-btn icon-btn-reset hidden";
    resetBtn.title = "Restore default position";
    resetBtn.innerHTML = `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/></svg>`;
    resetBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      resetCustomPosition();
    });

    const sep2 = document.createElement("div");
    sep2.className = "sep";

    const minBtn = document.createElement("button");
    minBtn.type = "button";
    minBtn.className = "icon-btn";
    minBtn.title = "Minimize to logo";
    minBtn.textContent = "–";

    const sep3 = document.createElement("div");
    sep3.className = "sep";

    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "icon-btn";
    closeBtn.title = "Hide on this page";
    closeBtn.textContent = "×";

    pillEl.append(grip, mainBtn, sep1, menuToggleBtn, resetSep, resetBtn, sep2, minBtn, sep3, closeBtn);

    // Minimized tiny DebridRelay logo button
    miniBtn = document.createElement("button");
    miniBtn.type = "button";
    miniBtn.className = "mini-btn hidden";
    miniBtn.title = "Expand DebridRelay video button (drag to move)";
    const logoImg = document.createElement("img");
    logoImg.src = logoUrl;
    logoImg.alt = "DebridRelay";
    miniBtn.append(logoImg);
    miniBtn.addEventListener("pointerdown", (e) => {
      e.stopPropagation();
      startDrag(e);
    });
    miniBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      if (Date.now() < suppressClickUntil) return;
      minimized = false;
      ext.runtime.sendMessage({ type: "setVideoPopupMinimized", minimized: false }).catch(() => {});
      renderOverlay();
    });
    miniBtn.addEventListener("contextmenu", (e) => {
      if (!customPos) return;
      e.preventDefault();
      e.stopPropagation();
      resetCustomPosition();
    });

    dropdownEl = document.createElement("div");
    dropdownEl.className = "dropdown hidden";

    rootWrap.append(pillEl, miniBtn, dropdownEl);
    shadow.append(style, rootWrap);
    document.documentElement.appendChild(hostEl);

    // Instant download of THIS active video (HD video + audio MP4)
    mainBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      if (Date.now() < suppressClickUntil) return;
      const target = resolveActiveVideoMedia();
      if (target) {
        triggerDownload(target, false);
      }
    });

    // Click arrow (▾) to pick format / qualities
    menuToggleBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      menuOpen = !menuOpen;
      if (!menuOpen) qualitiesExpanded = false;
      renderDropdown();
    });

    // Click minimize (–) to shrink into tiny DebridRelay app logo (remembered across pages!)
    minBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      minimized = true;
      menuOpen = false;
      qualitiesExpanded = false;
      ext.runtime.sendMessage({ type: "setVideoPopupMinimized", minimized: true }).catch(() => {});
      renderOverlay();
    });

    closeBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      dismissedForPage = true;
      menuOpen = false;
      renderOverlay();
    });

    document.addEventListener("click", () => {
      if (menuOpen) {
        menuOpen = false;
        renderDropdown();
      }
    });
    window.addEventListener("pointermove", onWindowPointerMove, { passive: true });
    window.addEventListener("pointerup", onWindowPointerUp, { passive: true });
  }

  async function triggerDownload(media, audioOnly = false, preferredHeight = 0) {
    if (!media) return;
    menuOpen = false;
    qualitiesExpanded = false;
    renderDropdown();
    const prevLabel = labelEl.textContent;
    labelEl.textContent = audioOnly ? "Sending audio…" : "Sending…";
    try {
      const res = await ext.runtime.sendMessage({
        type: "downloadMedia",
        media,
        audioOnly,
        preferredHeight: preferredHeight || undefined,
      });
      if (res?.ok) {
        mainBtn.classList.add("sent");
        labelEl.textContent = audioOnly ? "Audio sent ✓" : "Sent ✓";
        setTimeout(() => {
          mainBtn.classList.remove("sent");
          labelEl.textContent = prevLabel;
        }, 2200);
      } else {
        labelEl.textContent = "Open DebridRelay";
        setTimeout(() => {
          labelEl.textContent = prevLabel;
        }, 2200);
      }
    } catch {
      labelEl.textContent = prevLabel;
    }
  }

  function renderDropdown() {
    if (!dropdownEl) return;
    const target = resolveActiveVideoMedia();
    if (!menuOpen || minimized || !target) {
      dropdownEl.classList.add("hidden");
      return;
    }
    dropdownEl.classList.remove("hidden");
    dropdownEl.textContent = "";

    const head = document.createElement("div");
    head.className = "dd-head";
    const headTitle = document.createElement("span");
    headTitle.className = "dd-title-sub";
    headTitle.dir = "auto";
    headTitle.textContent = (target.name || "Video").replace(/\.(mp4|mkv|webm|mov|mp3|m4a)$/i, "");
    headTitle.title = target.name || "";
    head.appendChild(headTitle);

    const list = document.createElement("div");
    list.className = "dd-list";

    // Option 1: Full HD Video + Audio (entire row clickable!)
    const videoRow = document.createElement("button");
    videoRow.type = "button";
    videoRow.className = "dd-item";
    videoRow.addEventListener("click", (e) => {
      e.stopPropagation();
      triggerDownload(target, false);
    });
    const vInfo = document.createElement("div");
    vInfo.className = "dd-info";
    const vName = document.createElement("div");
    vName.className = "dd-name";
    vName.textContent = "Download Video";
    const vSub = document.createElement("div");
    vSub.className = "dd-sub";
    const vMeta = ["Best quality • Video + audio"];
    if (target.size > 0) vMeta.push(formatBytes(target.size));
    vSub.textContent = vMeta.join(" • ");
    vInfo.append(vName, vSub);
    const vBadge = document.createElement("span");
    vBadge.className = "dd-badge dd-badge-mp4";
    vBadge.textContent = "MP4";
    videoRow.append(vInfo, vBadge);
    list.appendChild(videoRow);

    // Option 2: Audio Only MP3 (entire row clickable!)
    const audioRow = document.createElement("button");
    audioRow.type = "button";
    audioRow.className = "dd-item";
    audioRow.addEventListener("click", (e) => {
      e.stopPropagation();
      triggerDownload(target, true);
    });
    const aInfo = document.createElement("div");
    aInfo.className = "dd-info";
    const aName = document.createElement("div");
    aName.className = "dd-name";
    aName.textContent = "Download Audio Only";
    const aSub = document.createElement("div");
    aSub.className = "dd-sub";
    aSub.textContent = "Audio track only";
    aInfo.append(aName, aSub);
    const aBadge = document.createElement("span");
    aBadge.className = "dd-badge dd-badge-mp3";
    aBadge.textContent = "MP3";
    audioRow.append(aInfo, aBadge);
    list.appendChild(audioRow);

    // Option 3: More Qualities (lazy-loads all HLS resolutions on demand)
    const isHlsTarget =
      target.format === "HLS" || /\.m3u8?(?:[?#]|$)/i.test(String(target.url || ""));
    if (isHlsTarget && target.url) {
      const moreBtn = document.createElement("button");
      moreBtn.type = "button";
      moreBtn.className = "dd-more-toggle";
      const moreLabel = document.createElement("span");
      moreLabel.textContent = "More qualities";
      const moreArrow = document.createElement("span");
      moreArrow.textContent = qualitiesExpanded ? "▾" : "▸";
      moreBtn.append(moreLabel, moreArrow);
      moreBtn.addEventListener("click", async (e) => {
        e.stopPropagation();
        qualitiesExpanded = !qualitiesExpanded;
        if (qualitiesExpanded && !qualitiesCache.has(target.url)) {
          qualitiesLoading = true;
          renderDropdown();
          try {
            const res = await ext.runtime.sendMessage({
              type: "getMediaQualities",
              url: target.url,
              referrer: target.referrer || location.href,
            });
            qualitiesCache.set(target.url, Array.isArray(res?.qualities) ? res.qualities : []);
          } catch {
            qualitiesCache.set(target.url, []);
          } finally {
            qualitiesLoading = false;
          }
        }
        renderDropdown();
      });
      list.appendChild(moreBtn);

      if (qualitiesExpanded) {
        const qWrap = document.createElement("div");
        qWrap.className = "dd-qual-list";
        if (qualitiesLoading) {
          const loading = document.createElement("div");
          loading.className = "dd-qual-empty";
          loading.textContent = "Loading available qualities…";
          qWrap.appendChild(loading);
        } else {
          const qList = qualitiesCache.get(target.url) || [];
          if (qList.length === 0) {
            const none = document.createElement("div");
            none.className = "dd-qual-empty";
            none.textContent = "Only one quality available";
            qWrap.appendChild(none);
          } else {
            for (const q of qList) {
              const qRow = document.createElement("button");
              qRow.type = "button";
              qRow.className = "dd-qual-item";
              qRow.addEventListener("click", (ev) => {
                ev.stopPropagation();
                triggerDownload(target, false, q.height);
              });
              const qInfo = document.createElement("div");
              qInfo.className = "dd-info";
              const qName = document.createElement("div");
              qName.className = "dd-name";
              qName.textContent = q.label;
              const qSub = document.createElement("div");
              qSub.className = "dd-sub";
              qSub.textContent = q.sub || "Video + audio";
              qInfo.append(qName, qSub);
              const qBadge = document.createElement("span");
              qBadge.className = "dd-badge dd-badge-mp4";
              qBadge.textContent = "MP4";
              qRow.append(qInfo, qBadge);
              qWrap.appendChild(qRow);
            }
          }
        }
        list.appendChild(qWrap);
      }
    }

    const foot = document.createElement("div");
    foot.className = "dd-foot";

    const hideAlwaysBtn = document.createElement("button");
    hideAlwaysBtn.type = "button";
    hideAlwaysBtn.className = "foot-btn";
    hideAlwaysBtn.textContent = "Always hide floating button";
    hideAlwaysBtn.addEventListener("click", async (e) => {
      e.stopPropagation();
      showVideoPopup = false;
      menuOpen = false;
      renderOverlay();
      try {
        await ext.runtime.sendMessage({ type: "hideVideoPopupAlways" });
      } catch {}
    });

    foot.appendChild(hideAlwaysBtn);

    if (customPos) {
      const resetPosBtn = document.createElement("button");
      resetPosBtn.type = "button";
      resetPosBtn.className = "foot-btn foot-btn-reset";
      resetPosBtn.textContent = "Reset position";
      resetPosBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        resetCustomPosition();
      });
      foot.appendChild(resetPosBtn);
    }

    dropdownEl.append(head, list, foot);
  }

  function positionOverlay() {
    if (!rootWrap || rootWrap.classList.contains("hidden")) return;
    const prevVideo = activeVideoEl;
    activeVideoEl = findBestVisibleVideo();
    if (menuOpen && activeVideoEl !== prevVideo) {
      renderDropdown();
    }
    if (customPos) {
      customPos = clampCustomPos(customPos.left, customPos.top);
      rootWrap.style.left = `${customPos.left}px`;
      rootWrap.style.top = `${customPos.top}px`;
      rootWrap.style.right = "auto";
      rootWrap.style.bottom = "auto";
      return;
    }
    if (activeVideoEl) {
      const rect = activeVideoEl.getBoundingClientRect();
      const top = Math.max(8, Math.min(window.innerHeight - 48, rect.top + 10));
      const right = Math.max(8, Math.min(window.innerWidth - 220, window.innerWidth - rect.right + 10));
      rootWrap.style.left = "auto";
      rootWrap.style.top = `${Math.round(top)}px`;
      rootWrap.style.right = `${Math.round(right)}px`;
      rootWrap.style.bottom = "auto";
    } else if (IS_TOP) {
      rootWrap.style.left = "auto";
      rootWrap.style.top = "auto";
      rootWrap.style.bottom = "18px";
      rootWrap.style.right = "18px";
    }
  }

  function scheduleReposition() {
    if (repositionRaf) return;
    repositionRaf = requestAnimationFrame(() => {
      repositionRaf = null;
      positionOverlay();
    });
  }

  function renderOverlay() {
    const isFullscreen = Boolean(document.fullscreenElement);
    activeVideoEl = findBestVisibleVideo();
    if (activeVideoEl) probeVideoInMainWorld(activeVideoEl);

    const canShowInThisFrame = Boolean(activeVideoEl) || IS_TOP;
    const shouldShow =
      showVideoPopup &&
      !siteDisabled &&
      !dismissedForPage &&
      !isFullscreen &&
      canShowInThisFrame &&
      hasAnyVideoReady();

    if (!shouldShow) {
      if (rootWrap) rootWrap.classList.add("hidden");
      return;
    }

    ensureHost();
    rootWrap.classList.remove("hidden");

    pillEl.classList.toggle("hidden", minimized);
    miniBtn.classList.toggle("hidden", !minimized);
    labelEl.textContent = "Download video";
    updateResetUi();

    renderDropdown();
    positionOverlay();
  }

  const DOWNLOADABLE_EXT_RE =
    /\.(zip|rar|7z|tar|gz|tgz|bz2|xz|zst|iso|img|exe|msi|dmg|pkg|deb|rpm|appimage|apk|pdf|epub|doc|docx|xls|xlsx|ppt|pptx|mp4|mkv|webm|mov|m4v|avi|mp3|m4a|flac|ogg|wav|torrent|bin|cab|nsp|xci|rom|pak)$/i;

  const DEBRID_HOSTER_DOMAINS = [
    "rapidgator.net",
    "rg.to",
    "1fichier.com",
    "mega.nz",
    "mega.co.nz",
    "mediafire.com",
    "nitroflare.com",
    "turbobit.net",
    "katfile.com",
    "katfile.cloud",
    "ddownload.com",
    "ddownload.net",
    "uploaded.net",
    "ul.to",
    "uploadgig.com",
    "alfafile.net",
    "filefactory.com",
    "hitfile.net",
    "keep2share.cc",
    "k2s.cc",
    "tezfiles.com",
    "fileboom.me",
    "fboom.me",
    "fikper.com",
    "mexa.sh",
    "send.cm",
    "send.now",
    "pixeldrain.com",
    "gofile.io",
    "krakenfiles.com",
    "buzzheavier.com",
    "fuckingfast.co",
    "datanodes.to",
    "qiwi.gg",
    "vikingfile.com",
    "hexload.com",
    "drop.download",
    "uptobox.com",
    "dailyuploads.net",
    "usersdrive.com",
    "filer.net",
    "filejoker.net",
    "takefile.link",
    "uploady.io",
    "workupload.com",
    "megaup.net",
    "rapidrar.com",
  ];

  function isDebridHosterHref(rawUrl) {
    try {
      const u = new URL(rawUrl, location.href);
      const host = u.hostname.toLowerCase().replace(/^www\./, "");
      if ((!u.pathname || u.pathname === "/") && !u.search) return false;
      return DEBRID_HOSTER_DOMAINS.some((d) => host === d || host.endsWith(`.${d}`));
    } catch {
      return false;
    }
  }

  function filenameFromHref(rawUrl, fallbackText = "") {
    try {
      const u = new URL(rawUrl, location.href);
      const last = decodeURIComponent(u.pathname.split("/").filter(Boolean).pop() || "");
      if (last) return last;
    } catch {}
    return String(fallbackText || "").trim().slice(0, 120) || rawUrl;
  }

  function scanPageLinks(selectionOnly = false) {
    const out = [];
    const seen = new Set();
    let anchors = [];
    if (selectionOnly) {
      const sel = window.getSelection();
      if (sel && sel.rangeCount > 0 && !sel.isCollapsed) {
        const range = sel.getRangeAt(0);
        const container =
          range.commonAncestorContainer.nodeType === 1
            ? range.commonAncestorContainer
            : range.commonAncestorContainer.parentElement;
        if (container) {
          anchors = Array.from(container.querySelectorAll("a[href]")).filter((a) => {
            try {
              return sel.containsNode(a, true);
            } catch {
              return false;
            }
          });
        }
      }
    } else {
      anchors = Array.from(document.querySelectorAll("a[href]"));
    }

    for (const a of anchors) {
      const href = a.href;
      if (!href || (!href.startsWith("http://") && !href.startsWith("https://"))) continue;
      if (seen.has(href)) continue;
      const dlAttr = (a.getAttribute("download") || "").trim();
      let pathOnly = "";
      try {
        pathOnly = new URL(href).pathname;
      } catch {}
      const isFile =
        Boolean(dlAttr) || DOWNLOADABLE_EXT_RE.test(pathOnly) || isDebridHosterHref(href);
      if (!selectionOnly && !isFile) continue;
      seen.add(href);
      const name = dlAttr || filenameFromHref(href, a.textContent);
      const extMatch = (dlAttr || pathOnly).match(/\.([a-z0-9]{1,8})$/i);
      out.push({
        url: href,
        name,
        ext: extMatch ? extMatch[1].toUpperCase() : "LINK",
        referrer: location.href,
      });
      if (out.length >= 150) break;
    }
    return out;
  }

  ext.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.type === "videosUpdated") {
      if (typeof msg.showVideoPopup === "boolean") {
        showVideoPopup = msg.showVideoPopup;
      }
      if (typeof msg.siteDisabled === "boolean") {
        siteDisabled = msg.siteDisabled;
      }
      if (typeof msg.videoPopupMinimized === "boolean") {
        minimized = msg.videoPopupMinimized;
        if (minimized) {
          menuOpen = false;
          qualitiesExpanded = false;
        }
      }
      if (Array.isArray(msg.videos)) {
        detectedVideos = msg.videos;
      }
      renderOverlay();
      return;
    }
    if (msg?.type === "scanPageAssets" && IS_TOP) {
      const mode = msg.mode || "links";
      sendResponse({ ok: true, items: scanPageLinks(mode === "selection") });
      return true;
    }
  });

  ext.runtime
    .sendMessage({ type: "getTabVideos" })
    .then((res) => {
      if (res?.ok) {
        showVideoPopup = res.showVideoPopup !== false;
        siteDisabled = Boolean(res.siteDisabled);
        minimized = Boolean(res.videoPopupMinimized);
        detectedVideos = Array.isArray(res.videos) ? res.videos : [];
        renderOverlay();
      }
    })
    .catch(() => {});

  scanDomVideos();
  let scanTimer = null;
  const scheduleScan = () => {
    checkSpaNavigation();
    if (scanTimer) return;
    scanTimer = setTimeout(() => {
      scanTimer = null;
      checkSpaNavigation();
      scanDomVideos();
    }, 500);
  };

  const onVideoPlayEvent = (e) => {
    if (e.target && e.target.tagName === "VIDEO") {
      activeVideoEl = e.target;
      probeVideoInMainWorld(e.target);
      renderOverlay();
    }
    scheduleScan();
  };

  // Hovering a specific <video> moves the floating button directly onto it
  const onPointerMoveHover = (e) => {
    if (dragging) return;
    const now = Date.now();
    if (now - hoverCheckAt < 120) return;
    hoverCheckAt = now;
    const el = e.target instanceof Element ? e.target : null;
    if (!el) return;
    if (hostEl && el === hostEl) return;
    let vid = null;
    if (el.tagName === "VIDEO") {
      vid = el;
    } else {
      const box = el.closest('[data-testid="videoPlayer"], [data-testid="videoComponent"]');
      if (box) vid = box.querySelector("video");
    }
    if (vid && vid !== hoveredVideoEl) {
      hoveredVideoEl = vid;
      probeVideoInMainWorld(vid);
      if (hasAnyVideoReady()) {
        renderOverlay();
      }
    }
  };

  document.addEventListener("loadedmetadata", scheduleScan, true);
  document.addEventListener("play", onVideoPlayEvent, true);
  document.addEventListener("playing", onVideoPlayEvent, true);
  document.addEventListener("pointermove", onPointerMoveHover, { passive: true, capture: true });
  document.addEventListener("fullscreenchange", renderOverlay);
  window.addEventListener("popstate", scheduleScan);
  window.addEventListener("scroll", () => {
    hoveredVideoEl = null;
    scheduleReposition();
  }, { passive: true });
  window.addEventListener("resize", scheduleReposition, { passive: true });

  const mo = new MutationObserver(scheduleScan);
  if (document.body) {
    mo.observe(document.body, { childList: true, subtree: true });
  }
})();
