// DebridRelay v2.0.0 — Clean, Minimal Single-Screen Popup
const ext = globalThis.browser ?? globalThis.chrome;
const $ = (id) => document.getElementById(id);

const statusPill = $("status-pill");
const statusText = $("status-text");
const versionLabel = $("version-label");
const btnOpenApp = $("btn-open-app");

const pairBanner = $("pair-banner");
const pairText = $("pair-text");
const btnPair = $("btn-pair");
const permBanner = $("perm-banner");
const btnGrantPerms = $("btn-grant-perms");
const closedBanner = $("closed-banner");
const btnLaunchApp = $("btn-launch-app");

const videosCard = $("videos-card");
const videosLabel = $("videos-label");
const videosList = $("videos-list");

const downloadsCard = $("downloads-card");
const downloadsLabel = $("downloads-label");
const speedBadge = $("speed-badge");
const dlList = $("dl-list");

const toggleEnabled = $("toggle-enabled");
const toggleVideoPopup = $("toggle-video-popup");
const toggleMagnets = $("toggle-magnets");
const toggleWake = $("toggle-wake");
const minSizeSelect = $("min-size-select");

const siteDivider = $("site-divider");
const siteRow = $("site-row");
const siteHostEl = $("site-host");
const btnPauseSite = $("btn-pause-site");
const btnSkipSite = $("btn-skip-site");

let state = null;
let pollTimer = null;

function sendMsg(payload) {
  return ext.runtime.sendMessage(payload);
}

function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return "";
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${bytes} B`;
}

function formatSpeed(bps) {
  if (!bps || bps <= 0) return "";
  if (bps >= 1024 * 1024) return `${(bps / (1024 * 1024)).toFixed(1)} MB/s`;
  return `${(bps / 1024).toFixed(0)} KB/s`;
}

function renderStatus(status, enabled) {
  statusPill.classList.remove("online", "paused", "offline");
  pairBanner.classList.add("hidden");
  closedBanner.classList.add("hidden");

  if (!enabled) {
    statusPill.classList.add("paused");
    statusText.textContent = "Paused";
    versionLabel.textContent = "Downloads go to browser";
  } else if (status?.connected && status?.enabledInApp) {
    statusPill.classList.add("online");
    statusText.textContent = "Connected";
    versionLabel.textContent = status.version ? `v${status.version}` : "Ready";
  } else if (status?.connected && !status?.enabledInApp) {
    statusPill.classList.add("paused");
    statusText.textContent = "Off in App";
    versionLabel.textContent = "Enable in DebridRelay Settings";
  } else if (status?.needsPair && status?.appRunning) {
    statusPill.classList.add("paused");
    statusText.textContent = "Pair Required";
    pairBanner.classList.remove("hidden");
    pairText.textContent = "Click Connect to link DebridRelay";
    btnPair.disabled = false;
    btnPair.textContent = "Connect";
  } else {
    statusPill.classList.add("offline");
    statusText.textContent = "App Closed";
    versionLabel.textContent = status?.nativeHostAvailable ? "Auto-launches on download" : "Offline";
    if (status?.nativeHostAvailable) {
      closedBanner.classList.remove("hidden");
      btnLaunchApp.disabled = false;
      btnLaunchApp.textContent = "Launch";
    }
  }
}

function renderVideos(videos) {
  const list = Array.isArray(videos) ? videos : [];
  videosList.textContent = "";
  if (list.length === 0) {
    videosCard.classList.add("hidden");
    return;
  }

  videosCard.classList.remove("hidden");
  videosLabel.textContent = `Videos on this page (${list.length})`;

  for (const video of list.slice(0, 8)) {
    const row = document.createElement("div");
    row.className = "item-row";

    const info = document.createElement("div");
    info.className = "item-info";

    const name = document.createElement("div");
    name.className = "item-name";
    name.dir = "auto";
    name.textContent = video.name || "Video";
    name.title = video.name || "";

    const parts = [video.format || "MP4"];
    if (video.quality) parts.push(video.quality);
    const sz = formatBytes(video.size);
    if (sz) parts.push(sz);

    const sub = document.createElement("div");
    sub.className = "item-sub";
    sub.textContent = parts.join(" • ");

    const dlBtn = document.createElement("button");
    dlBtn.type = "button";
    dlBtn.className = "btn-primary";
    dlBtn.textContent = "Download";
    dlBtn.addEventListener("click", async () => {
      dlBtn.disabled = true;
      dlBtn.textContent = "…";
      const res = await sendMsg({ type: "downloadMedia", media: video });
      if (res?.ok) {
        dlBtn.textContent = "Sent ✓";
        setTimeout(pollDownloads, 500);
      } else {
        dlBtn.disabled = false;
        dlBtn.textContent = "Retry";
      }
    });

    info.append(name, sub);
    row.append(info, dlBtn);
    videosList.appendChild(row);
  }
}

function renderDownloads(data) {
  const captured = Array.isArray(state?.recentCaptures) ? state.recentCaptures : [];
  const capturedIds = new Set(captured.map((c) => c.id).filter(Boolean));
  const liveTasks = data?.ok && Array.isArray(data.tasks) ? data.tasks : [];

  // Only show web/browser downloads (exclude Debrid cloud downloads like TorBox / Real-Debrid)
  let browserTasks = liveTasks.filter((t) => capturedIds.has(t.id) || !t.source_provider);

  // Fallback to stored recentCaptures entries if app is closed or task was cleared from app list
  if (browserTasks.length === 0 && captured.length > 0 && !data?.ok) {
    browserTasks = captured.slice(0, 3).map((c) => ({
      id: c.id,
      name: c.name,
      status: "completed",
      total_bytes: Number(c.size || 0),
      downloaded_bytes: Number(c.size || 0),
      speed_bytes_per_sec: 0,
      fromCacheOnly: true,
    }));
  }

  if (browserTasks.length === 0) {
    downloadsCard.classList.add("hidden");
    return;
  }

  const active = browserTasks.filter((t) =>
    ["downloading", "starting", "queued", "paused"].includes(t.status)
  );
  const shown = active.length > 0 ? active.slice(0, 2) : browserTasks.slice(0, 2);

  downloadsCard.classList.remove("hidden");
  downloadsLabel.textContent = active.length > 0 ? "Downloading" : "Recently Downloaded";
  const activeSpeed = active.reduce((acc, t) => acc + Number(t.speed_bytes_per_sec || 0), 0);
  const sp = formatSpeed(activeSpeed);
  speedBadge.textContent = sp;
  speedBadge.classList.toggle("hidden", !sp);

  dlList.textContent = "";
  for (const task of shown) {
    const row = document.createElement("div");
    row.className = "dl-row";

    const top = document.createElement("div");
    top.className = "dl-top";

    const name = document.createElement("div");
    name.className = "dl-name";
    name.dir = "auto";
    name.textContent = task.name || "Download";
    name.title = task.name || "";
    name.addEventListener("click", () => {
      if (task.status === "completed" && !task.fromCacheOnly) {
        sendMsg({ type: "downloadAction", action: "open", id: task.id });
      } else {
        sendMsg({ type: "openApp", tab: "downloads" });
      }
    });

    const actions = document.createElement("div");
    actions.className = "dl-actions";

    const makeBtn = (label, title, actionName) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "act-btn";
      b.textContent = label;
      b.title = title;
      b.addEventListener("click", async () => {
        b.disabled = true;
        await sendMsg({ type: "downloadAction", action: actionName, id: task.id });
        setTimeout(pollDownloads, 250);
      });
      return b;
    };

    if (!task.fromCacheOnly) {
      if (["downloading", "starting", "queued"].includes(task.status)) {
        actions.appendChild(makeBtn("❚❚", "Pause", "pause"));
      } else if (task.status === "paused" || task.status === "failed") {
        actions.appendChild(makeBtn("▶", "Resume", "resume"));
      } else if (task.status === "completed") {
        actions.appendChild(makeBtn("↗", "Open file", "open"));
        actions.appendChild(makeBtn("📁", "Show in folder", "reveal"));
      }
    }

    top.append(name, actions);
    row.appendChild(top);

    const total = Number(task.total_bytes || 0);
    const done = Number(task.downloaded_bytes || 0);
    const pct = total > 0 ? Math.min(100, (done / total) * 100) : 0;

    if (task.status !== "completed") {
      const barWrap = document.createElement("div");
      barWrap.className = "dl-bar-wrap";
      const bar = document.createElement("div");
      bar.className = "dl-bar";
      bar.style.width = `${Math.max(pct, task.status === "downloading" ? 2 : 0)}%`;
      barWrap.appendChild(bar);
      row.appendChild(barWrap);
    }

    const meta = document.createElement("div");
    meta.className = "dl-meta";

    const left = document.createElement("span");
    if (task.status === "downloading") {
      left.className = "dl-status-active";
      const taskSp = formatSpeed(Number(task.speed_bytes_per_sec || 0));
      left.textContent = [taskSp || "Downloading", `${pct.toFixed(0)}%`].filter(Boolean).join(" • ");
    } else if (task.status === "completed") {
      left.textContent = "Completed";
    } else if (task.status === "paused") {
      left.textContent = pct > 0 ? `Paused • ${pct.toFixed(0)}%` : "Paused";
    } else if (task.status === "failed") {
      left.textContent = "Failed";
    } else {
      left.textContent = "Queued";
    }

    const right = document.createElement("span");
    right.textContent = formatBytes(total || done);

    meta.append(left, right);
    row.appendChild(meta);
    dlList.appendChild(row);
  }
}

function renderSiteRow(host, excludedDomains, sitePaused) {
  if (!host || host === "localhost" || host === "127.0.0.1") {
    siteDivider.classList.add("hidden");
    siteRow.classList.add("hidden");
    return;
  }
  siteDivider.classList.remove("hidden");
  siteRow.classList.remove("hidden");
  siteHostEl.textContent = host;

  btnPauseSite.textContent = sitePaused ? "Paused ✓" : "Pause";
  btnPauseSite.title = "Pause DebridRelay (downloads & video button) on this site until browser closes";
  btnPauseSite.classList.toggle("active", Boolean(sitePaused));

  const skipped = (excludedDomains || []).some((d) => d.toLowerCase() === host.toLowerCase());
  btnSkipSite.textContent = skipped ? "Skipped ✓" : "Skip";
  btnSkipSite.title = "Always disable DebridRelay (downloads & video button) on this site";
  btnSkipSite.classList.toggle("active", skipped);
}

async function pollDownloads() {
  try {
    const res = await sendMsg({ type: "getDownloads" });
    if (res && Array.isArray(res.recentCaptures) && state) {
      state.recentCaptures = res.recentCaptures;
    }
    renderDownloads(res);
  } catch {
    downloadsCard.classList.add("hidden");
  }
}

async function patchSettings(patch) {
  const res = await sendMsg({ type: "updateSettings", patch });
  if (res?.ok && state) {
    state.settings = res.settings;
    state.status = res.status;
    renderStatus(res.status, res.settings.enabled);
  }
}

toggleEnabled.addEventListener("change", () => patchSettings({ enabled: toggleEnabled.checked }));
toggleVideoPopup.addEventListener("change", () =>
  patchSettings({ showVideoPopup: toggleVideoPopup.checked })
);
toggleMagnets.addEventListener("change", () => patchSettings({ catchMagnets: toggleMagnets.checked }));
toggleWake.addEventListener("change", () => patchSettings({ autoWakeApp: toggleWake.checked }));
minSizeSelect.addEventListener("change", () =>
  patchSettings({ minSizeKb: Number(minSizeSelect.value || 0) })
);

btnOpenApp.addEventListener("click", () => sendMsg({ type: "openApp" }));

btnLaunchApp.addEventListener("click", async () => {
  btnLaunchApp.disabled = true;
  btnLaunchApp.textContent = "Launching…";
  const res = await sendMsg({ type: "openApp" });
  if (res?.ok) {
    await refresh();
  } else {
    btnLaunchApp.disabled = false;
    btnLaunchApp.textContent = "Launch";
  }
});

btnPauseSite.addEventListener("click", async () => {
  if (!state?.activeTabHost) return;
  const res = await sendMsg({ type: "togglePauseSite", host: state.activeTabHost });
  if (res?.ok) {
    state.sitePaused = res.sitePaused;
    renderSiteRow(state.activeTabHost, state.settings.excludedDomains, state.sitePaused);
    await refresh();
  }
});

btnSkipSite.addEventListener("click", async () => {
  if (!state?.activeTabHost) return;
  const host = state.activeTabHost.toLowerCase();
  const prev = state.settings.excludedDomains || [];
  const exists = prev.some((d) => d.toLowerCase() === host);
  const nextList = exists ? prev.filter((d) => d.toLowerCase() !== host) : [...prev, host];
  const res = await sendMsg({ type: "updateSettings", patch: { excludedDomains: nextList } });
  if (res?.ok) {
    state.settings = res.settings;
    renderSiteRow(state.activeTabHost, state.settings.excludedDomains, state.sitePaused);
    await refresh();
  }
});

btnPair.addEventListener("click", async () => {
  btnPair.disabled = true;
  btnPair.textContent = "Pairing…";
  const res = await sendMsg({ type: "startPairing" });
  if (res?.ok) {
    await refresh();
  } else {
    btnPair.disabled = false;
    btnPair.textContent = "Retry";
    pairText.textContent = res?.error || "Open DebridRelay and retry";
  }
});

async function checkHostPermissions() {
  if (!ext.permissions || typeof ext.permissions.contains !== "function") {
    permBanner.classList.add("hidden");
    return;
  }
  try {
    const granted = await ext.permissions.contains({ origins: ["<all_urls>"] });
    permBanner.classList.toggle("hidden", Boolean(granted));
  } catch {
    permBanner.classList.add("hidden");
  }
}

btnGrantPerms.addEventListener("click", async () => {
  try {
    const granted = await ext.permissions.request({
      origins: ["<all_urls>", "http://127.0.0.1/*"],
    });
    if (granted) {
      permBanner.classList.add("hidden");
      await refresh();
    }
  } catch {}
});

async function refresh() {
  await checkHostPermissions();
  const res = await sendMsg({ type: "getState" });
  if (!res?.ok) return;
  state = res;

  toggleEnabled.checked = Boolean(res.settings.enabled);
  toggleVideoPopup.checked = res.settings.showVideoPopup !== false;
  toggleMagnets.checked = res.settings.catchMagnets !== false;
  toggleWake.checked = res.settings.autoWakeApp !== false;
  minSizeSelect.value = String(res.settings.minSizeKb ?? 0);

  renderStatus(res.status, res.settings.enabled);
  renderVideos(res.tabVideos || []);
  renderSiteRow(res.activeTabHost, res.settings.excludedDomains, res.sitePaused);
  await pollDownloads();
}

refresh();
pollTimer = setInterval(pollDownloads, 1500);
window.addEventListener("unload", () => {
  if (pollTimer) clearInterval(pollTimer);
});
