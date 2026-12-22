// AirHarp UI wiring. Owns DOM chrome only — no camera/audio/strings logic.
// Integrator (js/main.js): const ui = createUI({ onStart, onPreset, ... });
// All callbacks optional; missing ones are no-ops. UI keeps optimistic
// selection/toggle state and reports changes; integrator may override any
// of it at any time via ui.setState({...}) / the named setters.
//
// Install hint: ui.setInstall() only *requests* the hint. It is shown solely
// while started && !denied && !moreOpen && !beauty && !recording && !framing
// && no countdown/preset-chips/clip-review up; otherwise it waits and is
// re-checked on every state change (paint()). hideInstall()/dismiss cancel
// the request (dismiss also persists).
//
// Clip review: ui.showClipReview({ label, onShare, onSave, onDiscard }) /
// ui.hideClipReview(). Share/Save/Discard callbacks fire synchronously in
// the tap (share keeps iOS user activation — no await before onShare).
// Share/Save do NOT auto-hide: integrator hides on success, so a cancelled
// share sheet leaves the bar up for retry. Discard auto-hides, then calls
// onDiscard. Showing again replaces label + callbacks.
export const BUILD_STAMP = 'AirHarp build 2026-12-22.4';
export const PRESETS = ['fan', 'cross', 'rain'];
export const SCALES_UI = ['majorPent', 'minorPent', 'hirajoshi'];
export const INSTRUMENTS = ['harp', 'koto', 'piano'];
export const THEMES = ['videoGreen', 'sunset', 'ice'];
export const SKELETON_MODES = ['auto', 'full', 'off'];

/**
 * Persistent first-play guidance (build .3): guidance stays up until the
 * first string exists — it never times out into a silent black stage.
 * Pure so the exact screenshot scenario is unit-testable.
 * Returns { text, retry } — retry=true shows the camera-retry button.
 */
export function guidanceFor({
  mode = 'idle', started = false, firstStringDone = false,
  landmarkerReady = false, handsPresent = 0, previewActive = false,
  cameraStuck = false, busy = false, busyLabel = '',
} = {}) {
  if (!started || mode !== 'camera') return { text: null, retry: false };
  if (cameraStuck) {
    return { text: 'Camera is on but no picture — tap Retry camera', retry: true };
  }
  if (!landmarkerReady) {
    return { text: busy && busyLabel ? busyLabel : 'Loading hands…', retry: false };
  }
  if (firstStringDone) return { text: null, retry: false };
  if (previewActive) return { text: 'Pull apart · let go', retry: false };
  if (handsPresent >= 2) {
    return { text: 'Pinch both hands · pull apart · let go', retry: false };
  }
  return { text: 'Show both hands to the camera', retry: false };
}

const $ = (id) => document.getElementById(id);
const fmtTime = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

export function createUI(callbacks = {}, options = {}) {
  const cb = (name, ...args) => { try { return callbacks[name]?.(...args); } catch (e) { console.error('[AirHarp ui]', name, e); } };
  const els = {
    stage: $('stage'), camera: $('camera'), canvas: $('stage-canvas'), frameGuide: $('frame-guide'),
    hint: $('hint'), guidance: $('guidance'), busyPill: $('busy-pill'),
    cameraRetry: $('camera-retry'), recPill: $('rec-pill'), recTime: $('rec-time'), recLabel: $('rec-label'),
    countdown: $('countdown'), countdownNum: $('countdown-num'),
    presetChips: $('preset-chips'), installHint: $('install-hint'), installText: $('install-text'),
    btnInstall: $('btn-install'), btnInstallDismiss: $('btn-install-dismiss'),
    clipReview: $('clip-review'), clipReviewLabel: $('clip-review-label'),
    btnClipShare: $('btn-clip-share'), btnClipSave: $('btn-clip-save'),
    btnClipDiscard: $('btn-clip-discard'),
    beautyExit: $('beauty-exit'), beautyToast: $('beauty-toast'),
    startOverlay: $('start-overlay'), btnStart: $('btn-start'), btnPresetNoCamera: $('btn-preset-nocamera'),
    preparingLine: $('preparing-line'),
    deniedPanel: $('denied-panel'), deniedMessage: $('denied-message'),
    btnRetryCamera: $('btn-retry-camera'), btnDeniedPreset: $('btn-denied-preset'), btnDeniedDemo: $('btn-denied-demo'),
    moreSheet: $('more-sheet'), segScale: $('seg-scale'), segInstrument: $('seg-instrument'),
    segTheme: $('seg-theme'), segSkeleton: $('seg-skeleton'),
    btnDrone: $('btn-drone'), btnTouch: $('btn-touch'), btnDemo: $('btn-demo'),
    btnFlip: $('btn-flip'), btnRecord: $('btn-record'), btnBeauty: $('btn-beauty'),
    controlBar: $('control-bar'), btnPreset: $('btn-preset'), btnClear: $('btn-clear'),
    btnUndo: $('btn-undo'), btnMute: $('btn-mute'), muteIcon: $('mute-icon'), muteLabel: $('mute-label'),
    btnExitBeauty: $('btn-exit-beauty'), btnMore: $('btn-more'),
  };

  const state = {
    started: false, busy: false, busyLabel: 'Starting…', muted: false,
    recording: false, recordSeconds: 0, framing: false, denied: false,
    beauty: false, moreOpen: false, preset: 'fan', scale: 'majorPent',
    instrument: 'harp', theme: 'videoGreen', skeleton: 'auto',
    drone: false, touchMode: false, mirrored: true, clipReview: false,
    installBlocked: true, // until first string: never compete with guidance
    ...options.initialState,
  };
  let guidanceText = null;
  let hintTimer = 0, chipsTimer = 0, beautyToastTimer = 0, peekTimer = 0, recTimer = 0, recStartedAt = 0;
  let deferredInstall = null;
  let installWanted = false, installOpts = {}; // requested vs actually shown (gated)
  let clipCallbacks = null;
  const store = { get(k){ try { return localStorage.getItem(k); } catch { return null; } },
                  set(k,v){ try { localStorage.setItem(k, v); } catch { /* private mode */ } } };
  const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
  const isIOS = /iphone|ipad|ipod/i.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

  // --- segmented helpers -------------------------------------------------
  const segMap = { scale: els.segScale, instrument: els.segInstrument, theme: els.segTheme, skeleton: els.segSkeleton };
  function paintSeg(key) {
    segMap[key]?.querySelectorAll('button[data-value]').forEach((b) =>
      b.setAttribute('aria-pressed', String(b.dataset.value === state[key])));
  }
  function wireSeg(key, callback) {
    segMap[key]?.addEventListener('click', (e) => {
      const b = e.target.closest('button[data-value]'); if (!b) return;
      state[key] = b.dataset.value; paintSeg(key);
      if (key === 'theme') document.documentElement.dataset.theme = state.theme;
      cb(callback, state[key]);
    });
  }
  wireSeg('scale', 'onScale'); wireSeg('instrument', 'onInstrument');
  wireSeg('theme', 'onTheme'); wireSeg('skeleton', 'onSkeleton');

  function paintToggle(el, on) { el.setAttribute('aria-pressed', String(!!on)); el.textContent = on ? 'On' : 'Off'; }
  function paint() {
    els.startOverlay.hidden = state.started || state.denied;
    els.deniedPanel.hidden = !state.denied;
    els.controlBar.hidden = !state.started;
    els.btnStart.disabled = state.busy;
    els.btnStart.textContent = state.busy ? state.busyLabel : 'Start';
    // Busy must stay visible after the Start overlay hides (build .2 bug:
    // "Loading hands…" only painted on the hidden Start button).
    if (els.busyPill) {
      els.busyPill.hidden = !(state.busy && state.started && !guidanceText);
      els.busyPill.textContent = state.busyLabel;
    }
    els.btnMute.setAttribute('aria-pressed', String(state.muted));
    els.muteIcon.textContent = state.muted ? '∅' : '♪';
    els.muteLabel.textContent = state.muted ? 'Unmute' : 'Mute';
    els.recPill.hidden = !state.recording;
    els.recTime.textContent = fmtTime(state.recordSeconds);
    els.frameGuide.hidden = !(state.framing && (state.recording || !els.countdown.hidden));
    els.btnRecord.setAttribute('aria-pressed', String(state.recording));
    els.btnRecord.textContent = state.recording ? '■ Stop' : '● Record';
    els.moreSheet.hidden = !state.moreOpen || state.beauty;
    els.btnMore.setAttribute('aria-expanded', String(state.moreOpen));
    els.btnBeauty.setAttribute('aria-pressed', String(state.beauty));
    els.beautyExit.hidden = !state.beauty;
    document.body.classList.toggle('beauty', state.beauty);
    if (!state.beauty) document.body.classList.remove('peek');
    els.btnExitBeauty.hidden = !(state.beauty && document.body.classList.contains('peek'));
    els.camera.classList.toggle('mirrored', state.mirrored);
    paintToggle(els.btnDrone, state.drone); paintToggle(els.btnTouch, state.touchMode);
    for (const k of Object.keys(segMap)) paintSeg(k);
    els.presetChips.querySelectorAll('.chip').forEach((c) =>
      c.setAttribute('aria-pressed', String(c.dataset.preset === state.preset)));
    document.documentElement.dataset.theme = state.theme;
    refreshInstall(); // install hint re-checked on every state change
  }

  // --- hint / toast ------------------------------------------------------
  function setHint(text, { timeout = 0, dim = false } = {}) {
    clearTimeout(hintTimer);
    if (!text) { els.hint.hidden = true; return; }
    els.hint.textContent = text; els.hint.hidden = false;
    els.hint.classList.toggle('dim', !!dim);
    if (timeout > 0) hintTimer = setTimeout(() => { els.hint.hidden = true; }, timeout);
  }

  // --- preset chips ------------------------------------------------------
  function showPresetChips(ms = 5000) {
    els.presetChips.hidden = false; clearTimeout(chipsTimer);
    refreshInstall(); // chips share the install hint's bottom line: yield to them
    if (ms > 0) chipsTimer = setTimeout(() => {
      els.presetChips.hidden = true; refreshInstall();
    }, ms);
  }
  els.btnPreset.addEventListener('click', () => { cb('onPreset', state.preset); showPresetChips(); });
  els.presetChips.addEventListener('click', (e) => {
    const c = e.target.closest('.chip'); if (!c) return;
    state.preset = c.dataset.preset; paint(); cb('onPreset', state.preset); showPresetChips();
  });

  // --- start / denied ----------------------------------------------------
  els.btnStart.addEventListener('click', () => cb('onStart'));
  els.btnPresetNoCamera.addEventListener('click', () => cb('onPresetNoCamera'));
  els.btnRetryCamera.addEventListener('click', () => cb('onRetryCamera'));
  els.btnDeniedPreset.addEventListener('click', () => cb('onPresetNoCamera'));
  els.btnDeniedDemo.addEventListener('click', () => cb('onDemo'));

  // --- bottom bar --------------------------------------------------------
  els.btnClear.addEventListener('click', () => cb('onClear'));
  els.btnUndo.addEventListener('click', () => cb('onUndo'));
  els.btnMute.addEventListener('click', () => {
    state.muted = !state.muted; paint();
    const r = cb('onMute', state.muted);
    if (typeof r === 'boolean') { state.muted = r; paint(); }
  });
  els.btnMore.addEventListener('click', () => { state.moreOpen = !state.moreOpen; paint(); });

  // --- more sheet --------------------------------------------------------
  els.btnDrone.addEventListener('click', () => { state.drone = !state.drone; paint(); cb('onDrone', state.drone); });
  els.btnTouch.addEventListener('click', () => { state.touchMode = !state.touchMode; paint(); cb('onTouchMode', state.touchMode); });
  els.btnDemo.addEventListener('click', () => { state.moreOpen = false; paint(); cb('onDemo'); });
  els.btnFlip.addEventListener('click', () => cb('onFlipCamera'));
  els.btnRecord.addEventListener('click', () => cb('onRecord', !state.recording));
  els.btnBeauty.addEventListener('click', () => setBeauty(true));

  // --- beauty ------------------------------------------------------------
  function setBeauty(on, { notify = true } = {}) {
    state.beauty = !!on; if (on) state.moreOpen = false;
    document.body.classList.remove('peek'); paint();
    clearTimeout(beautyToastTimer);
    if (on) {
      els.beautyToast.hidden = false; els.beautyToast.style.opacity = '1';
      beautyToastTimer = setTimeout(() => {
        els.beautyToast.style.opacity = '0';
        beautyToastTimer = setTimeout(() => { els.beautyToast.hidden = true; }, 650);
      }, 2200);
    } else els.beautyToast.hidden = true;
    if (notify) cb('onBeauty', state.beauty);
  }
  function peek() {
    document.body.classList.add('peek'); paint();
    els.btnExitBeauty.focus?.();
    clearTimeout(peekTimer);
    peekTimer = setTimeout(() => { document.body.classList.remove('peek'); paint(); }, 3000);
  }
  els.beautyExit.addEventListener('click', () => setBeauty(false));
  els.btnExitBeauty.addEventListener('click', () => setBeauty(false));
  // Edge tap peeks (consumed); non-edge taps play through untouched.
  document.addEventListener('pointerdown', (e) => {
    if (!state.beauty || document.body.classList.contains('peek')) return;
    const edge = e.clientX < 24 || e.clientY < 24 ||
      e.clientX > innerWidth - 24 || e.clientY > innerHeight - 24 ||
      (e.clientX > innerWidth - 64 && e.clientY < 64);
    if (edge) { e.stopPropagation(); peek(); }
  }, true);
  els.controlBar.addEventListener('pointerdown', () => {
    if (state.beauty && document.body.classList.contains('peek')) peek();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (state.beauty) setBeauty(false);
      else if (state.moreOpen) { state.moreOpen = false; paint(); }
    } else if ((e.key === 'b' || e.key === 'B') && state.started && !e.metaKey && !e.ctrlKey) {
      setBeauty(!state.beauty);
    }
  });

  // --- install hint (gated: never under Start/denied, More sheet, Beauty,
  // recording/framing/countdown, preset chips or clip review — QA F7) -----
  function installGateOpen() {
    return state.started && !state.installBlocked && !state.denied &&
      !state.moreOpen && !state.beauty &&
      !state.recording && !state.framing && !state.clipReview &&
      els.countdown.hidden && els.presetChips.hidden;
  }
  function refreshInstall() {
    if (!installWanted || standalone || !installGateOpen()) {
      els.installHint.hidden = true; return;
    }
    const p = installOpts.platform || (isIOS ? 'ios' : 'android');
    const promptable = installOpts.canPrompt ?? !!deferredInstall;
    els.installText.textContent = p === 'ios'
      ? 'Install: Share → Add to Home Screen'
      : promptable ? 'Install AirHarp' : 'Install: browser menu → Install app';
    els.btnInstall.hidden = !(p !== 'ios' && promptable);
    els.installHint.hidden = false;
  }
  function setInstall({ visible, platform, canPrompt } = {}) {
    if (visible === false || standalone) {
      installWanted = false; els.installHint.hidden = true; return;
    }
    // Request only: if the gate is shut (e.g. still on Start, sheet open),
    // refreshInstall() shows it later when paint() sees the gate open.
    installWanted = true;
    installOpts = { ...installOpts, platform, canPrompt };
    refreshInstall();
  }
  function hideInstall() { installWanted = false; els.installHint.hidden = true; }
  addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault(); deferredInstall = e;
    if (!store.get('airharp.installDismissed')) setInstall();
  });
  addEventListener('appinstalled', () => { deferredInstall = null; hideInstall(); });
  els.btnInstall.addEventListener('click', async () => {
    if (cb('onInstall') === true) return; // integrator handled it
    if (!deferredInstall) return;
    deferredInstall.prompt();
    try { await deferredInstall.userChoice; } catch { /* dismissed */ }
    deferredInstall = null; hideInstall();
  });
  els.btnInstallDismiss.addEventListener('click', () => {
    hideInstall();
    store.set('airharp.installDismissed', '1');
  });
  if (options.installHint !== false && !standalone &&
      !store.get('airharp.installDismissed')) {
    // Re-check dismissal at fire time: a prompt-shown hint may have been
    // dismissed before this timer runs. Gate in refreshInstall() delays
    // actual display until started with the sheet closed etc.
    setTimeout(() => {
      if (!store.get('airharp.installDismissed')) setInstall();
    }, options.installDelayMs ?? 4000);
  }

  // --- persistent guidance + camera retry (build .3) ---------------------
  function setGuidance(text) {
    if (text === guidanceText) return;
    guidanceText = text || null;
    if (!els.guidance) return;
    els.guidance.hidden = !guidanceText;
    if (guidanceText) els.guidance.textContent = guidanceText;
    paint(); // busy pill yields to guidance (no duplicated label)
  }
  // Background model preload (.3 startup): subtle line on the Start
  // screen only while the download is actually running. Never disables
  // Start — tapping joins the in-flight load.
  function setPreparing(on) {
    if (els.preparingLine) els.preparingLine.hidden = !on;
  }
  function setCameraRetryVisible(on) {
    if (els.cameraRetry) els.cameraRetry.hidden = !on;
  }
  els.cameraRetry?.addEventListener('click', () => cb('onCameraRetry'));

  // --- clip review -------------------------------------------------------
  function showClipReview({ label, onShare, onSave, onDiscard } = {}) {
    clipCallbacks = { onShare, onSave, onDiscard };
    state.clipReview = true;
    els.clipReviewLabel.textContent = label || 'Clip ready';
    els.clipReview.hidden = false;
    refreshInstall(); // install hint yields while the bar is up
    try { els.btnClipShare.focus({ preventScroll: true }); } catch { /* older engines */ }
  }
  function hideClipReview() {
    clipCallbacks = null;
    state.clipReview = false;
    els.clipReview.hidden = true;
    refreshInstall();
  }
  // No await / setTimeout before the callback: Share must run synchronously
  // inside the tap so iOS user activation survives into navigator.share.
  const clipTap = (name) => () => {
    const fn = clipCallbacks?.[name];
    if (name === 'onDiscard') hideClipReview(); // terminal; Share/Save stay for retry
    try { fn?.(); } catch (e) { console.error('[AirHarp ui] clip', name, e); }
  };
  els.btnClipShare.addEventListener('click', clipTap('onShare'));
  els.btnClipSave.addEventListener('click', clipTap('onSave'));
  els.btnClipDiscard.addEventListener('click', clipTap('onDiscard'));

  // --- recording clock ---------------------------------------------------
  function setRecording(on, seconds) {
    state.recording = !!on;
    clearInterval(recTimer);
    if (on) {
      recStartedAt = Date.now() - (seconds || 0) * 1000;
      state.recordSeconds = seconds || 0;
      recTimer = setInterval(() => {
        state.recordSeconds = (Date.now() - recStartedAt) / 1000;
        els.recTime.textContent = fmtTime(state.recordSeconds);
      }, 500);
    } else if (seconds != null) state.recordSeconds = seconds;
    paint();
  }

  paint();
  return {
    els, state, BUILD_STAMP,
    setState(partial = {}) {
      const wasRecording = state.recording;
      Object.assign(state, partial);
      if (partial.deniedMessage) els.deniedMessage.textContent = partial.deniedMessage;
      if ('recording' in partial && partial.recording !== wasRecording) setRecording(partial.recording, partial.recordSeconds);
      else paint();
      return state;
    },
    setStarted(started = true) { state.started = !!started; if (started) state.denied = false; paint(); },
    setBusy(busy, label) { state.busy = !!busy; if (label) state.busyLabel = label; paint(); },
    setMuted(muted) { state.muted = !!muted; paint(); },
    setRecording,
    setHint, clearHint: () => setHint(null), toast: setHint,
    setGuidance, setCameraRetryVisible, setPreparing,
    showDenied(message) {
      state.denied = true; state.started = false; state.busy = false;
      if (message) els.deniedMessage.textContent = message;
      paint();
    },
    hideDenied() { state.denied = false; paint(); },
    setInstall, hideInstall,
    showClipReview, hideClipReview,
    setBeauty: (on) => setBeauty(on, { notify: false }),
    setCountdown(n) {
      if (n == null || n <= 0) { els.countdown.hidden = true; }
      else { els.countdownNum.textContent = String(n); els.countdown.hidden = false; }
      paint();
    },
    pulsePreset() {
      els.btnPreset.classList.remove('pulse'); void els.btnPreset.offsetWidth;
      els.btnPreset.classList.add('pulse');
    },
    showPresetChips,
    setMoreOpen(open) { state.moreOpen = !!open; paint(); },
  };
}
export default createUI;
