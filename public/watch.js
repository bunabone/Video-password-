// If the browser shows an older saved copy of this page together with this newer script,
// the page and the script don't match (buttons missing, errors). Reload once to get the current page.
(() => {
  const BUILD = "__BUILD__";
  const m = document.querySelector('meta[name="build"]');
  if (m && m.content === BUILD) return;
  let tried = false;
  try { tried = sessionStorage.getItem("reloadedFor") === BUILD; sessionStorage.setItem("reloadedFor", BUILD); } catch {}
  if (tried) return; // already reloaded once for this version: carry on rather than loop
  const u = new URL(location.href);
  u.searchParams.set("r", Date.now().toString(36));
  location.replace(u.toString());
  throw new Error("reloading to get the current version of the page");
})();

(async function () {
  const $ = (id) => document.getElementById(id);
  const video = $("video");
  const stage = $("stage");
  const wm = $("wm");
  const wm2 = $("wm2");
  const err = $("err");

  // Admin preview (/watch?preview=<video>): no viewer code, nothing is logged, no watermark.
  const previewVideo = new URLSearchParams(location.search).get("preview");
  let me;
  if (previewVideo) {
    const isAdmin = await fetch("/api/admin/whoami").then((r) => r.ok);
    if (!isAdmin) return location.replace("/admin");
    me = { name: "מנהל", video: previewVideo, code: "" };
    try {
      const v = ((await fetch("/api/admin/videos").then((r) => r.json())).videos || []).find((x) => x.name === previewVideo);
      if (v) Object.assign(me, { title: v.title, description: v.description, poster: v.poster });
    } catch {}
    $("hello").textContent = "תצוגה מקדימה: " + previewVideo;
    $("exp").textContent = "צפייה כמנהל. לא נספרת בסטטיסטיקה ולא משתמשת בקוד.";
    wm.style.display = "none";
    wm2.style.display = "none";
    $("logout").textContent = "חזרה לניהול";
  } else {
    me = await fetch("/api/me").then((r) => (r.ok ? r.json() : null));
    if (!me) return location.replace("/");
    $("hello").textContent = "שלום " + me.name;
    const until = new Date(me.expires), p2 = (n) => String(n).padStart(2, "0");
    const untilText = `${p2(until.getDate())}/${p2(until.getMonth() + 1)}/${until.getFullYear()}` +
      ` בשעה ${p2(until.getHours())}:${p2(until.getMinutes())}`;
    const mins = me.duration ? Math.round(me.duration / 60) : 0;
    const len = !mins ? "" : mins < 60 ? `${mins} דקות` : `${Math.floor(mins / 60)}:${p2(mins % 60)} שעות`;
    $("filmTitle").textContent = me.title || "";
    $("exp").textContent = [len && "אורך: " + len, "זמין לצפייה עד " + untilText].filter(Boolean).join(" · ");
    document.title = (me.title ? me.title + " · " : "") + "Frames Productions";
  }

  // ----- film details: poster (shown on the player before Play) + synopsis under the player
  if (me.poster) video.poster = me.poster;
  if (me.description) {
    $("filmInfoTitle").textContent = me.title || "";
    $("filmDesc").textContent = me.description || "";
    $("filmInfo").classList.remove("hidden");
  }

  // ----- watermark: viewer name + code
  const label = me.name + " · " + me.code;
  wm.textContent = label;
  wm2.textContent = label;
  // tiny and faint, fixed at the very bottom-left edge of the picture (see .watermark in style.css)
  function moveWatermark() {}
  wm2.style.display = "none"; // a single tiny mark is enough

  // ----- video source
  const src = "/v/" + encodeURIComponent(me.video) + "/index.m3u8";
  // iPhone/iPad: Apple's own HLS player (most reliable there, and it allows true full screen)
  const isIOS = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  if (isIOS && video.canPlayType("application/vnd.apple.mpegurl")) {
    video.src = src;
  } else if (window.Hls && Hls.isSupported()) {
    const hls = new Hls({ xhrSetup: (xhr) => (xhr.withCredentials = true) });
    hls.on(Hls.Events.ERROR, (_e, data) => {
      if (data.response && (data.response.code === 401 || data.response.code === 403)) {
        hls.destroy();
        showError("הגישה לסרטון הסתיימה או בוטלה.");
        return;
      }
      if (data.fatal) {
        if (data.type === Hls.ErrorTypes.NETWORK_ERROR) hls.startLoad();
        else if (data.type === Hls.ErrorTypes.MEDIA_ERROR) hls.recoverMediaError();
        else showError("שגיאה בניגון הסרטון.");
      }
    });
    hls.loadSource(src);
    hls.attachMedia(video);
  } else if (video.canPlayType("application/vnd.apple.mpegurl")) {
    video.src = src; // Safari / iPhone native HLS
  } else {
    showError("הדפדפן לא תומך בניגון. נסה Chrome, Edge, Firefox או Safari מעודכן.");
  }

  // ================================================================ player controls (YouTube-style)
  const ICON = {
    play: "M8 5v14l11-7z",
    pause: "M6 5h4v14H6zm8 0h4v14h-4z",
    vol: "M3 9v6h4l5 5V4L7 9H3zm13.5 3A4.5 4.5 0 0 0 14 7.97v8.05A4.5 4.5 0 0 0 16.5 12zM14 3.23v2.06a7 7 0 0 1 0 13.42v2.06A9 9 0 0 0 14 3.23z",
    volLow: "M3 9v6h4l5 5V4L7 9H3zm13.5 3A4.5 4.5 0 0 0 14 7.97v8.05A4.5 4.5 0 0 0 16.5 12z",
    mute: "M3 9v6h4l5 5V4L7 9H3zm13.59 3-2.3-2.29 1.42-1.42L18 10.59l2.29-2.3 1.42 1.42L19.41 12l2.3 2.29-1.42 1.42L18 13.41l-2.29 2.3-1.42-1.42z",
    fs: "M5 5h5v2H7v3H5V5zm9 0h5v5h-2V7h-3V5zM5 14h2v3h3v2H5v-5zm12 3v-3h2v5h-5v-2h3z",
    fsExit: "M8 5h2v5H5V8h3V5zm6 0h2v3h3v2h-5V5zM5 14h5v5H8v-3H5v-2zm9 0h5v2h-3v3h-2v-5z",
  };

  const fmt = (s) => {
    s = Math.max(0, Math.floor(s || 0));
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = String(s % 60).padStart(2, "0");
    return h ? `${h}:${String(m).padStart(2, "0")}:${sec}` : `${m}:${sec}`;
  };

  // --- play / pause
  function togglePlay() {
    if (video.paused || video.ended) video.play().catch(() => {});
    else video.pause();
  }
  function syncPlay() {
    $("playIcon").setAttribute("d", video.paused ? ICON.play : ICON.pause);
    stage.classList.toggle("paused", video.paused);
  }
  video.addEventListener("play", syncPlay);
  video.addEventListener("pause", syncPlay);
  video.addEventListener("ended", syncPlay);
  $("playBtn").addEventListener("click", togglePlay);
  $("bigPlay").addEventListener("click", togglePlay);
  syncPlay();

  // Click on the picture: mouse toggles play; touch first reveals the controls.
  let lastPointer = "mouse";
  video.addEventListener("pointerdown", (e) => (lastPointer = e.pointerType));
  video.addEventListener("click", () => {
    if (lastPointer === "touch" && stage.classList.contains("idle")) return wake();
    togglePlay();
  });
  video.addEventListener("dblclick", (e) => {
    e.preventDefault();
    toggleFullscreen();
  });

  // --- progress / seeking
  function syncTime() {
    const d = video.duration || 0;
    const pct = d ? (video.currentTime / d) * 100 : 0;
    $("played").style.width = pct + "%";
    $("knob").style.left = pct + "%";
    $("time").textContent = fmt(video.currentTime) + " / " + fmt(d);
    let bufEnd = 0;
    for (let i = 0; i < video.buffered.length; i++) {
      if (video.buffered.start(i) <= video.currentTime + 0.5) bufEnd = Math.max(bufEnd, video.buffered.end(i));
    }
    $("buf").style.width = d ? (bufEnd / d) * 100 + "%" : "0";
  }
  ["timeupdate", "durationchange", "progress", "loadedmetadata"].forEach((ev) => video.addEventListener(ev, syncTime));

  const seek = $("seek");
  let dragging = false;
  function seekTo(e) {
    const r = seek.getBoundingClientRect();
    const f = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width));
    if (video.duration) video.currentTime = f * video.duration;
    syncTime();
  }
  seek.addEventListener("pointerdown", (e) => {
    dragging = true;
    seek.setPointerCapture(e.pointerId);
    seekTo(e);
  });
  seek.addEventListener("pointermove", (e) => dragging && seekTo(e));
  seek.addEventListener("pointerup", () => (dragging = false));
  seek.addEventListener("pointercancel", () => (dragging = false));

  // --- volume (remembered on this device)
  const vol = $("vol");
  try {
    const v = parseFloat(localStorage.getItem("vv_vol"));
    if (v >= 0 && v <= 1) video.volume = v;
  } catch {}
  function syncVol() {
    const v = video.muted ? 0 : video.volume;
    vol.value = v;
    vol.style.setProperty("--v", v * 100 + "%");
    $("volIcon").setAttribute("d", v === 0 ? ICON.mute : v < 0.5 ? ICON.volLow : ICON.vol);
  }
  vol.addEventListener("input", () => {
    video.volume = parseFloat(vol.value);
    video.muted = video.volume === 0;
    try { localStorage.setItem("vv_vol", String(video.volume)); } catch {}
  });
  $("muteBtn").addEventListener("click", () => {
    video.muted = !video.muted;
    if (!video.muted && video.volume === 0) video.volume = 0.5;
  });
  video.addEventListener("volumechange", syncVol);
  syncVol();

  // --- fullscreen on the wrapper (so the watermark stays visible)
  const isFs = () => !!(document.fullscreenElement || document.webkitFullscreenElement) || stage.classList.contains("pseudo-fs");
  async function toggleFullscreen() {
    if (isFs()) {
      if (document.fullscreenElement) await document.exitFullscreen().catch(() => {});
      else if (document.webkitFullscreenElement) document.webkitExitFullscreen();
      stage.classList.remove("pseudo-fs");
    } else if (!(document.fullscreenEnabled || document.webkitFullscreenEnabled) && video.webkitEnterFullscreen) {
      // iPhone: web pages can't make an element full screen, so use the phone's own
      // full-screen video player (hides the address bar and turns with the phone)
      video.webkitEnterFullscreen();
      return;
    } else if (stage.requestFullscreen) {
      try {
        await stage.requestFullscreen({ navigationUI: "hide" });
        screen.orientation?.lock?.("landscape").catch(() => {});
      } catch {
        stage.classList.add("pseudo-fs");
      }
    } else if (stage.webkitRequestFullscreen) {
      stage.webkitRequestFullscreen();
    } else {
      stage.classList.add("pseudo-fs"); // iPhone: no Fullscreen API for elements
    }
    syncFs();
  }
  function syncFs() {
    $("fsIcon").setAttribute("d", isFs() ? ICON.fsExit : ICON.fs);
    setTimeout(moveWatermark, 300);
  }
  $("fsBtn").addEventListener("click", toggleFullscreen);
  document.addEventListener("fullscreenchange", syncFs);
  document.addEventListener("webkitfullscreenchange", syncFs);
  syncFs();

  // --- buffering spinner
  video.addEventListener("waiting", () => $("spin").classList.remove("hidden"));
  ["playing", "canplay", "pause"].forEach((ev) => video.addEventListener(ev, () => $("spin").classList.add("hidden")));

  // --- auto-hide controls and cursor while playing
  let idleTimer = null;
  function wake() {
    stage.classList.remove("idle");
    clearTimeout(idleTimer);
    if (!video.paused) idleTimer = setTimeout(() => (dragging ? wake() : stage.classList.add("idle")), 2500);
  }
  stage.addEventListener("mousemove", wake);
  stage.addEventListener("pointerdown", wake);
  stage.addEventListener("mouseleave", () => {
    if (!video.paused && !isFs()) {
      clearTimeout(idleTimer);
      stage.classList.add("idle");
    }
  });
  video.addEventListener("play", wake);
  video.addEventListener("pause", () => { clearTimeout(idleTimer); stage.classList.remove("idle"); });

  // --- keyboard shortcuts
  document.addEventListener("keydown", (e) => {
    if (e.target.closest && e.target.closest("input:not([type=range]), textarea")) return;
    const k = e.key.toLowerCase();
    let handled = true;
    if (k === " " || k === "k") togglePlay();
    else if (k === "f") toggleFullscreen();
    else if (k === "m") $("muteBtn").click();
    else if (k === "arrowright") video.currentTime = Math.min(video.duration || 0, video.currentTime + 5);
    else if (k === "arrowleft") video.currentTime = Math.max(0, video.currentTime - 5);
    else if (k === "arrowup") { video.muted = false; video.volume = Math.min(1, video.volume + 0.1); }
    else if (k === "arrowdown") video.volume = Math.max(0, video.volume - 0.1);
    else handled = false;
    if (handled) { e.preventDefault(); wake(); }
  });

  // ================================================================ viewing log
  // Counts only real, continuous playback. A "run" is one uninterrupted stretch of
  // playing: the video position must move in step with the clock. Dragging the
  // progress bar (or any jump/stall) ends the run, and a run only counts pieces
  // of the film once it has lasted RUN_MIN seconds, so skimming the bar counts nothing.
  const RUN_MIN = 3;
  let viewId = null, starting = false, pending = 0, run = null;
  const pieces = new Set(); // 10-second pieces of the film actually played since the last ping
  const dur = () => (Number.isFinite(video.duration) ? video.duration : null);
  const startRun = () => {
    const t = video.currentTime;
    run = { t0: t, w0: performance.now(), last: t, buf: new Set(), ok: false };
  };
  video.addEventListener("playing", async () => {
    startRun();
    if (viewId || starting || previewVideo) return; // admin previews are never logged
    starting = true;
    try {
      const r = await fetch("/api/view/start", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ duration: dur() }),
      });
      if (r.ok) viewId = (await r.json()).id;
    } catch {}
  });
  video.addEventListener("timeupdate", () => {
    if (!run || video.paused || video.seeking) return;
    const t = video.currentTime, rate = video.playbackRate || 1;
    const played = t - run.t0; // film seconds moved since the run began
    const wall = ((performance.now() - run.w0) / 1000) * rate; // clock seconds since then
    // Position jumped (scrubbing) or stalled: the run is broken, start over.
    if (Math.abs(played - wall) > 1.5 || t < run.last) return startRun();
    pending += (t - run.last) / rate;
    run.last = t;
    const piece = Math.floor(t / 10);
    if (run.ok) pieces.add(piece);
    else {
      run.buf.add(piece);
      if (wall >= RUN_MIN) { // the run has lasted long enough: keep what it played
        run.ok = true;
        for (const p of run.buf) pieces.add(p);
        run.buf.clear();
      }
    }
  });
  video.addEventListener("seeking", () => (run = null));
  video.addEventListener("seeked", () => { if (!video.paused) startRun(); });
  function ping(beacon) {
    if (!viewId || (pending < 0.5 && !pieces.size && !beacon)) return;
    const body = JSON.stringify({ id: viewId, watched: Math.round(pending), position: Math.round(video.currentTime), duration: dur(), pieces: [...pieces] });
    pending -= Math.round(pending);
    pieces.clear();
    if (beacon && navigator.sendBeacon) navigator.sendBeacon("/api/view/ping", new Blob([body], { type: "application/json" }));
    else fetch("/api/view/ping", { method: "POST", headers: { "Content-Type": "application/json" }, body, keepalive: true }).catch(() => {});
  }
  setInterval(() => ping(false), 30000);
  video.addEventListener("pause", () => ping(false));
  video.addEventListener("ended", () => ping(false));
  document.addEventListener("visibilitychange", () => document.visibilityState === "hidden" && ping(true));
  window.addEventListener("pagehide", () => ping(true));

  // ================================================================ misc
  stage.addEventListener("contextmenu", (e) => e.preventDefault());

  // Re-check access every 5 minutes; stop playback if the code was revoked/expired.
  setInterval(async () => {
    const r = await fetch(previewVideo ? "/api/admin/whoami" : "/api/me");
    if (r.status === 401) {
      video.pause();
      video.removeAttribute("src");
      video.load();
      showError("הגישה לסרטון הסתיימה או בוטלה.");
    }
  }, 5 * 60 * 1000);

  $("logout").addEventListener("click", async () => {
    if (previewVideo) return location.assign("/admin");
    ping(false);
    await fetch("/api/logout", { method: "POST" });
    location.replace("/");
  });

  function showError(msg) {
    err.textContent = msg;
  }
})();
