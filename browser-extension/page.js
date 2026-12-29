// DebridRelay Link Interaction Handler (document_start)
// 1. Alt + Click on any HTTP(S) link: bypasses DebridRelay interception for that click
//    and follows the link cleanly (avoiding Chromium's default Alt+Click HTML-save behavior).
// 2. Optional 1-click magnet:? interception directly into DebridRelay Cloud.

(() => {
  const prev = globalThis.__debridRelayPageHook;
  if (prev && typeof prev.alive === "function" && prev.alive()) return;
  if (prev && typeof prev.stop === "function") prev.stop();

  const ext = globalThis.browser ?? globalThis.chrome;
  if (!ext || !ext.runtime) return;

  let catchMagnets = false;

  const sendSafe = (msg) => {
    try {
      const p = ext.runtime.sendMessage(msg);
      if (p && typeof p.catch === "function") return p.catch(() => null);
      return Promise.resolve(p);
    } catch {
      return Promise.resolve(null);
    }
  };

  const applySettings = (settings) => {
    catchMagnets = Boolean(settings && settings.enabled !== false && settings.catchMagnets);
  };

  try {
    ext.storage.local
      .get(["settings"])
      .then((res) => applySettings(res?.settings))
      .catch(() => {});
  } catch {
    // Ignore storage read failures
  }

  const onStorageChanged = (changes, area) => {
    if (area === "local" && changes.settings) {
      applySettings(changes.settings.newValue);
    }
  };
  try {
    ext.storage.onChanged.addListener(onStorageChanged);
  } catch {
    // Ignore listener errors
  }

  const findHttpAnchor = (evt) => {
    if (!evt.isTrusted || !(evt.target instanceof Element)) return null;
    const anchor = evt.target.closest("a[href]");
    return anchor && /^https?:/i.test(anchor.href) ? anchor : null;
  };

  const findMagnetAnchor = (evt) => {
    if (!evt.isTrusted || !(evt.target instanceof Element)) return null;
    const anchor = evt.target.closest("a[href]");
    return anchor && /^magnet:\?/i.test(anchor.href) ? anchor : null;
  };

  // Notify background early on pointerdown so Alt+Click bypass is active before any download fires
  const onPointerDown = (evt) => {
    if (!evt.altKey || evt.button > 1) return;
    const anchor = findHttpAnchor(evt);
    if (anchor) {
      sendSafe({ type: "bypassLink", url: anchor.href });
    }
  };

  // Capture-phase backup in case keyboard/pointer events differ
  const onCaptureClick = (evt) => {
    if (!evt.altKey) return;
    const anchor = findHttpAnchor(evt);
    if (anchor) {
      sendSafe({ type: "bypassLink", url: anchor.href });
    }
  };

  // Bubble-phase handler: follow Alt+Click normally without Chrome saving a stub HTML file,
  // and optionally hand plain magnet:? clicks straight to DebridRelay Cloud.
  const onBubbleClick = (evt) => {
    if (evt.button !== 0 || evt.defaultPrevented) return;
    if (evt.altKey) {
      if (evt.ctrlKey || evt.metaKey || evt.shiftKey) return;
      const anchor = findHttpAnchor(evt);
      if (!anchor) return;
      evt.preventDefault();
      sendSafe({ type: "bypassLink", url: anchor.href }).then(() => {
        anchor.click();
      });
      return;
    }

    if (!catchMagnets || evt.ctrlKey || evt.metaKey || evt.shiftKey) return;
    const magnetAnchor = findMagnetAnchor(evt);
    if (!magnetAnchor) return;
    evt.preventDefault();
    sendSafe({ type: "handleMagnetClick", url: magnetAnchor.href }).then((reply) => {
      if (reply && reply.sent) return;
      try {
        magnetAnchor.dispatchEvent(
          new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 })
        );
      } catch {
        magnetAnchor.click();
      }
    });
  };

  addEventListener("pointerdown", onPointerDown, true);
  addEventListener("click", onCaptureClick, true);
  addEventListener("auxclick", onCaptureClick, true);
  addEventListener("click", onBubbleClick, false);

  globalThis.__debridRelayPageHook = {
    alive: () => Boolean(ext.runtime?.id),
    stop: () => {
      removeEventListener("pointerdown", onPointerDown, true);
      removeEventListener("click", onCaptureClick, true);
      removeEventListener("auxclick", onCaptureClick, true);
      removeEventListener("click", onBubbleClick, false);
      try {
        ext.storage.onChanged.removeListener(onStorageChanged);
      } catch {
        // Ignore cleanup errors
      }
    },
  };
})();
