// DebridRelay MAIN-World Per-Video Stream Binder (v2.0.0)
// Runs at document_start in the page's MAIN world (read-only, zero mutation of media bytes).
// Links each <video> element directly to its exact network stream URL / media ID via:
//   1. MediaSource + SourceBuffer.appendBuffer + fetch/XHR ArrayBuffer tracking (works across all MSE sites)
//   2. Shallow React fiber / player props lookup on demand (works on X/Twitter, Instagram, TikTok, etc. even before Play)

(() => {
  if (globalThis.__debridRelayMediaHookInstalled) return;
  globalThis.__debridRelayMediaHookInstalled = true;

  // Respect Chromium extension store rules on YouTube pages
  const hostLower = (location.hostname || "").toLowerCase();
  if (
    typeof chrome !== "undefined" &&
    typeof browser === "undefined" &&
    (hostLower === "youtube.com" || hostLower.endsWith(".youtube.com") || hostLower === "youtu.be")
  ) {
    return;
  }

  const blobToMs = new Map(); // blobUrl -> MediaSource
  const msToBlob = new WeakMap(); // MediaSource -> blobUrl
  const sbToMs = new WeakMap(); // SourceBuffer -> MediaSource
  const msToStreamUrl = new WeakMap(); // MediaSource -> streamUrl
  const blobToStreamUrl = new Map(); // blobUrl -> streamUrl
  const bufToUrl = new WeakMap(); // ArrayBuffer -> fetch/XHR URL
  const sigToUrl = new Map(); // first-24-byte hex sig -> fetch/XHR URL

  const MEDIA_URL_HINT_RE =
    /\.(m4s|m4a|m4v|mp4|ts|webm|mkv|m3u8|m3u|mpd|cmfv|cmfa)(?:[?#]|$)|video\.twimg\.com|\/amplify_video\/|\/ext_tw_video\/|\/tweet_video\/|v\.redd\.it|fbcdn\.net.*video|cdninstagram|tiktokcdn|vimeocdn|jwpcdn|cloudfront|akamaized/i;

  function extractMediaId(rawUrl) {
    if (!rawUrl || typeof rawUrl !== "string") return "";
    const tw = rawUrl.match(
      /\/(?:amplify_video|ext_tw_video|tweet_video|amplify_video_thumb|ext_tw_video_thumb|tweet_video_thumb)\/(\d{8,24})(?:\/|$)/i
    );
    if (tw) return tw[1];
    const num = rawUrl.match(/\/(\d{9,24})(?:\/|\.)/);
    return num ? num[1] : "";
  }

  function isAudioOnlyUrl(rawUrl) {
    const lower = String(rawUrl || "").toLowerCase();
    const pathOnly = lower.split("?")[0].split("#")[0];
    return /(?:^|[\/_\-.])(mp4a|aac|opus|aud|audio|audioonly|audio_only)(?:[\/_\-.0-9]|$)/.test(
      pathOnly
    );
  }

  function bufferSig(raw) {
    try {
      let bytes = null;
      if (raw instanceof ArrayBuffer) {
        if (raw.byteLength < 24) return "";
        bytes = new Uint8Array(raw, 0, 24);
      } else if (ArrayBuffer.isView(raw) && raw.byteLength >= 24) {
        bytes = new Uint8Array(raw.buffer, raw.byteOffset, 24);
      }
      if (!bytes) return "";
      let hex = "";
      for (let i = 0; i < 24; i++) {
        hex += bytes[i].toString(16).padStart(2, "0");
      }
      return hex;
    } catch {
      return "";
    }
  }

  function recordMediaBuffer(raw, url) {
    if (!url || !MEDIA_URL_HINT_RE.test(url)) return;
    try {
      const ab = raw instanceof ArrayBuffer ? raw : ArrayBuffer.isView(raw) ? raw.buffer : null;
      if (ab) bufToUrl.set(ab, url);
      const sig = bufferSig(raw);
      if (sig) {
        sigToUrl.set(sig, url);
        if (sigToUrl.size > 96) {
          const oldest = sigToUrl.keys().next().value;
          if (oldest) sigToUrl.delete(oldest);
        }
      }
    } catch {}
  }

  function isMasterOrFullMediaUrl(rawUrl) {
    const lower = String(rawUrl || "").toLowerCase().split("?")[0].split("#")[0];
    return /\.(m3u8|m3u|mpd|mp4|webm|mkv|mov)$/.test(lower) && !isAudioOnlyUrl(rawUrl);
  }

  function stampMatchingVideo(blobUrl, streamUrl) {
    if (!blobUrl || !streamUrl) return;
    const mediaId = extractMediaId(streamUrl);
    try {
      const vids = document.querySelectorAll("video");
      for (const v of vids) {
        if (v.currentSrc === blobUrl || v.src === blobUrl) {
          if (mediaId) v.dataset.drMediaId = mediaId;
          const prev = v.dataset.drStreamUrl || "";
          if (isMasterOrFullMediaUrl(streamUrl) || (!prev && !isAudioOnlyUrl(streamUrl))) {
            v.dataset.drStreamUrl = streamUrl;
          }
        }
      }
    } catch {}
  }

  // 1. Hook URL.createObjectURL(MediaSource)
  if (typeof URL !== "undefined" && typeof URL.createObjectURL === "function") {
    const origCreate = URL.createObjectURL;
    URL.createObjectURL = function (obj) {
      const out = origCreate.apply(this, arguments);
      try {
        if (typeof MediaSource !== "undefined" && obj instanceof MediaSource && typeof out === "string") {
          blobToMs.set(out, obj);
          msToBlob.set(obj, out);
          if (blobToMs.size > 80) {
            const oldest = blobToMs.keys().next().value;
            if (oldest) blobToMs.delete(oldest);
          }
        }
      } catch {}
      return out;
    };
  }

  // 2. Hook MediaSource.prototype.addSourceBuffer
  if (typeof MediaSource !== "undefined" && MediaSource.prototype?.addSourceBuffer) {
    const origAddSB = MediaSource.prototype.addSourceBuffer;
    MediaSource.prototype.addSourceBuffer = function () {
      const sb = origAddSB.apply(this, arguments);
      try {
        if (sb) sbToMs.set(sb, this);
      } catch {}
      return sb;
    };
  }

  // 3. Hook SourceBuffer.prototype.appendBuffer (read-only lookup of source URL)
  if (typeof SourceBuffer !== "undefined" && SourceBuffer.prototype?.appendBuffer) {
    const origAppend = SourceBuffer.prototype.appendBuffer;
    SourceBuffer.prototype.appendBuffer = function (data) {
      try {
        const ms = sbToMs.get(this);
        if (ms) {
          const ab = data instanceof ArrayBuffer ? data : ArrayBuffer.isView(data) ? data.buffer : null;
          let url = (ab && bufToUrl.get(ab)) || "";
          if (!url) {
            const sig = bufferSig(data);
            if (sig) url = sigToUrl.get(sig) || "";
          }
          if (url) {
            const prev = msToStreamUrl.get(ms);
            if (!prev || (isAudioOnlyUrl(prev) && !isAudioOnlyUrl(url))) {
              msToStreamUrl.set(ms, url);
              const blobUrl = msToBlob.get(ms);
              if (blobUrl) {
                blobToStreamUrl.set(blobUrl, url);
                if (blobToStreamUrl.size > 80) {
                  const oldest = blobToStreamUrl.keys().next().value;
                  if (oldest) blobToStreamUrl.delete(oldest);
                }
                stampMatchingVideo(blobUrl, url);
              }
            }
          }
        }
      } catch {}
      return origAppend.apply(this, arguments);
    };
  }

  // 4. Hook Response.prototype.arrayBuffer (read-only stamp on resolved ArrayBuffer)
  if (typeof Response !== "undefined" && Response.prototype?.arrayBuffer) {
    const origAb = Response.prototype.arrayBuffer;
    Response.prototype.arrayBuffer = function () {
      const respUrl = this.url || "";
      const p = origAb.apply(this, arguments);
      if (respUrl && MEDIA_URL_HINT_RE.test(respUrl) && p && typeof p.then === "function") {
        p.then((buf) => recordMediaBuffer(buf, respUrl)).catch(() => {});
      }
      return p;
    };
  }

  // 5. Hook XMLHttpRequest (read-only stamp on ArrayBuffer responses)
  if (typeof XMLHttpRequest !== "undefined" && XMLHttpRequest.prototype) {
    const origOpen = XMLHttpRequest.prototype.open;
    const origSend = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open = function (_method, url) {
      try {
        this.__drUrl = typeof url === "string" ? url : String(url || "");
      } catch {}
      return origOpen.apply(this, arguments);
    };
    XMLHttpRequest.prototype.send = function () {
      try {
        const u = this.__drUrl || "";
        if (u && MEDIA_URL_HINT_RE.test(u)) {
          this.addEventListener(
            "load",
            function () {
              try {
                const finalUrl = this.responseURL || u;
                if (this.response instanceof ArrayBuffer) {
                  recordMediaBuffer(this.response, finalUrl);
                }
              } catch {}
            },
            { once: true }
          );
        }
      } catch {}
      return origSend.apply(this, arguments);
    };
  }

  // 6. On-demand React fiber / player props probe for a specific <video> element
  // Works on X/Twitter, Instagram, TikTok, etc. even BEFORE the video plays!
  function probeFiberForVideo(videoEl) {
    const found = { mediaId: "", streamUrl: "" };
    if (!videoEl) return found;

    // First check MSE blob mapping directly
    const curSrc = videoEl.currentSrc || videoEl.src || "";
    if (curSrc.startsWith("blob:")) {
      const mapped = blobToStreamUrl.get(curSrc);
      if (mapped) {
        found.streamUrl = mapped;
        found.mediaId = extractMediaId(mapped);
        if (found.mediaId) return found;
      }
    }

    // Walk up a few DOM parents to find the nearest React fiber node
    let fiber = null;
    let node = videoEl;
    for (let i = 0; i < 6 && node; i++) {
      const keys = Object.keys(node);
      const fk = keys.find((k) => k.startsWith("__reactFiber$") || k.startsWith("__reactInternalInstance$"));
      if (fk) {
        fiber = node[fk];
        break;
      }
      node = node.parentElement;
    }
    if (!fiber) return found;

    let budget = 140;
    const visited = new WeakSet();
    const scanVal = (val, depth) => {
      if (!val || depth > 5 || budget <= 0) return;
      if (typeof val === "string") {
        if (val.startsWith("http://") || val.startsWith("https://")) {
          const id = extractMediaId(val);
          if (id && !found.mediaId) found.mediaId = id;
          if (
            /\.m3u8(?:[?#]|$)/i.test(val) &&
            !isAudioOnlyUrl(val) &&
            !/\/avc1\/|\d{3,4}x\d{3,4}/i.test(val)
          ) {
            found.streamUrl = val;
            if (id) found.mediaId = id;
          } else if (!found.streamUrl && /video\.twimg\.com\/.*\.mp4/i.test(val)) {
            found.streamUrl = val;
            if (id) found.mediaId = id;
          }
        }
        return;
      }
      if (typeof val !== "object" || val instanceof Node || val instanceof Window) return;
      if (visited.has(val)) return;
      visited.add(val);

      if (Array.isArray(val)) {
        const lim = Math.min(val.length, 10);
        for (let i = 0; i < lim && budget > 0; i++) {
          budget--;
          scanVal(val[i], depth + 1);
        }
        return;
      }

      const keys = Object.keys(val);
      const lim = Math.min(keys.length, 24);
      for (let i = 0; i < lim && budget > 0; i++) {
        const k = keys[i];
        if (k === "children" || k === "_owner" || k === "stateNode" || k === "return" || k === "sibling") {
          continue;
        }
        budget--;
        const v = val[k];
        if (
          (k === "mediaId" || k === "media_id" || k === "media_id_str") &&
          typeof v === "string" &&
          /^\d{9,24}$/.test(v) &&
          !found.mediaId
        ) {
          found.mediaId = v;
        } else {
          scanVal(v, depth + 1);
        }
      }
    };

    let cur = fiber;
    for (let hop = 0; hop < 26 && cur && budget > 0; hop++) {
      if (cur.memoizedProps) scanVal(cur.memoizedProps, 0);
      if (found.mediaId && found.streamUrl) break;
      if (cur.memoizedState && typeof cur.memoizedState === "object") {
        scanVal(cur.memoizedState.memoizedState, 0);
      }
      if (found.mediaId && found.streamUrl) break;
      cur = cur.return;
    }

    return found;
  }

  // Respond synchronously to content.js probe requests
  document.addEventListener("__debridrelay_probe_video", () => {
    try {
      const target = document.querySelector('video[data-dr-probe="1"]');
      if (!target) return;
      target.removeAttribute("data-dr-probe");
      const res = probeFiberForVideo(target);
      if (res.mediaId) target.dataset.drMediaId = res.mediaId;
      if (res.streamUrl) target.dataset.drStreamUrl = res.streamUrl;
    } catch {}
  });
})();
