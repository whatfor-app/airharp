// AirHarp — integrator. Wires UI, camera + MediaPipe tracking, the
// interaction FSM, touch, demo, audio, renderer, recorder and adaptive
// quality into one stage. All other modules are pure-ish; this file owns
// the DOM, the rAF loop and every cross-module decision.
//
// Clock: performance.now() everywhere (strings, interaction, tracker,
// demo, particles). The Recorder keeps its own Date.now() clock — its
// tick()/drawFrame() are fed Date.now(), never performance.now().
//
// Modes: 'idle' (start overlay) | 'camera' (hands create, touch drag
// plucks) | 'touch' (two touches = two pinches) | 'demo' (scripted;
// any stage pointer exits to touch, strings stay up).
//
// QA query params: ?demo=1 auto-start demo (no camera), ?preset=fan
// auto touch+preset, ?debug=1 fps/tier/hands overlay.

import {
  AudioEngine, midiForDegree, noteName as midiNoteName, velocityFromSpeed,
  freqFromMidi,
} from './audio.js';
import { checkFingertipCrossing } from './gesture.js';
import { StringModel, lengthNorm, tensionFromLength, MIN_STRING_LENGTH_NORM } from './strings.js';
import {
  InteractionController, findStretchCandidate, stretchGeometry,
} from './interaction.js';
import { HandTracker, loadHandLandmarker, startCamera, flipCamera, stopCamera,
  ensureVideoPlaying, withTimeout, createModelLoader, shouldPreloadModel,
  warmRuntimeCache } from './tracking.js';
import { renderScene, ParticlePool, TrailBuffer } from './render.js';
import { createUI, guidanceFor } from './ui.js';
import { applyPreset, isPresetName, isEntranceComplete, noteForString } from './presets.js';
import { TouchController } from './touch.js';
import { DemoPlayer } from './demo.js';
import { PalmDampDetector } from './palm.js';
import { Recorder, RECORD_COPY } from './recorder.js';
import { QualityManager } from './perf.js';

const params = new URLSearchParams(location.search);
const DEBUG = params.get('debug') === '1';
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;

const videoEl = document.getElementById('camera');
const canvas = document.getElementById('stage-canvas');
const ctx = canvas.getContext('2d');

/* ------------------------------------------------------------------ */
/* State                                                               */
/* ------------------------------------------------------------------ */

const S = {
  mode: 'idle', // idle | camera | touch | demo
  started: false,
  scale: 'majorPent',
  instrument: 'harp',
  theme: 'video', // render name; UI says 'videoGreen'
  skeleton: 'auto',
  beauty: false,
  touchMode: false, // user toggle: full touch create even with camera on
  muted: false,
  facing: 'user',
  mirrored: true,
  cameraOn: false,
  landmarkerReady: false,
  starting: false,
  // Bumped on every mode entry. Async camera/model continuations capture
  // it and bail if it moved: a mode switch mid-start always wins (F3).
  modeGeneration: 0,
  flipping: false,
  stageW: innerWidth,
  stageH: innerHeight,
  hands: [], // tracker hands (slot A/B), stage coords
  renderHands: [], // {landmarks, pinching, pinchPoint} for renderer
  confidence: 0,
  elegance: 0,
  preview: null, // {a,b,tension,noteName,tooShort,kind}
  grab: null, // {string, end}
  grabCandidate: null,
  stretch: null, // {string, point, t, ratio, tension, noteName}
  deleteProgress: null, // {string, point, progress}
  damp: 0, // 0..1 visual damp amount
  lastPluckAt: -Infinity,
  lastAnchorAt: -Infinity,
  lastHandsAt: 0,
  onePinchSince: null,
  onePinchHintShown: false,
  noHandsHintShown: false,
  undoStack: [], // {type:'batch', snapshot} | {type:'single'}
  entranceQueue: [], // {string, at, velocity}
  demoHands: [],
  demoPrevPoint: null,
  touchPointers: [],
  pendingClip: null,
  firstStringDone: false, // guidance + install hint gate on this (.3)
  cameraStuck: false,
};

function markFirstString() {
  if (S.firstStringDone) return;
  S.firstStringDone = true;
  try { ui.setState({ installBlocked: false }); } catch { /* ui not built yet */ }
  // One-time silent-switch hint (.3): his .2 "no sound" was the switch.
  // Stored, shown once ever, never nagging.
  setTimeout(() => {
    try {
      if (localStorage.getItem('airharp.soundHintShown')) return;
      localStorage.setItem('airharp.soundHintShown', '1');
      ui.setHint('No sound? Check silent switch + volume', { timeout: 7000 });
    } catch { /* private mode: skip hint */ }
  }, 1400);
}

const audio = new AudioEngine({ scale: S.scale, instrument: S.instrument });
const model = new StringModel();
const tracker = new HandTracker({ aspect: S.stageW / S.stageH, facing: 'user' });
const sparkles = new ParticlePool(512);
const trails = [new TrailBuffer(18), new TrailBuffer(18), new TrailBuffer(18), new TrailBuffer(18)];
const palmDetectors = [new PalmDampDetector(), new PalmDampDetector()];

const perf = new QualityManager({
  env: {
    deviceMemory: navigator.deviceMemory,
    hardwareConcurrency: navigator.hardwareConcurrency,
    demo: params.get('demo') === '1',
  },
  reducedMotion,
  now: () => performance.now(),
  onTierChange: () => { resizeCanvas(); sparkles.setCapacity(Math.max(1, perf.params.particles)); },
});
sparkles.setCapacity(Math.max(1, perf.params.particles));

const sparkleMult = () => (reducedMotion ? 0 : perf.params.sparkleRate);
const renderTier = () => ['high', 'medium', 'low', 'low'][perf.tier] || 'high';
const aspect = () => S.stageW / Math.max(1, S.stageH);

// Every mode entry bumps the generation; async work that captured an
// older one must not touch mode/UI when it finally resolves.
function bumpModeGeneration() { return ++S.modeGeneration; }

/* ------------------------------------------------------------------ */
/* Note names                                                          */
/* ------------------------------------------------------------------ */

// Degree-preserving: preset strings keep their degree across scale
// changes; user strings derive degree from length. Either way the
// label is recomputed in the current scale.
function refreshNoteName(str) {
  if (!str) return null;
  const note = noteForString(str, S.scale);
  str.noteName = note.name;
  return note;
}
function refreshAllNoteNames() {
  for (const str of model.strings) refreshNoteName(str);
}
function noteNameForLength(norm) {
  return audio.noteForLength(norm).name;
}

/* ------------------------------------------------------------------ */
/* Plucking / anchoring (shared by hands, touch, demo)                 */
/* ------------------------------------------------------------------ */

function pluckString(str, velocity, atT, now, point, { dir = 1, hand = null } = {}) {
  if (!str || str.fading || !isEntranceComplete(str, now)) return false;
  if (hand !== null && S.mode === 'camera' && !controller.canPluck(hand, str, now)) return false;
  if (!str.pluck(velocity, atT, now, dir)) return false;
  const note = refreshNoteName(str);
  audio.pluckNote(note.midi, velocity);
  S.lastPluckAt = now;
  if (hand !== null) controller.notePluck(hand, now);
  const p = point || str.midpoint;
  sparkles.spawnPluck(p, velocity, now, { mult: sparkleMult() });
  return true;
}

// Anchor a brand-new string (touch/demo path; hand path anchors inside
// the InteractionController and arrives via onAnchor).
function anchorString(a, b, now, { velocity = 0.65, source = 'user', pushUndo = true } = {}) {
  const str = model.add(a, b, now, { source });
  if (str && source !== 'demo') markFirstString();
  if (!str) return null;
  if (pushUndo) pushUndoSingle();
  soundAnchor(str, velocity, now);
  return str;
}

function soundAnchor(str, velocity, now) {
  refreshNoteName(str);
  S.lastAnchorAt = now;
  const note = noteForString(str, S.scale);
  audio.pluckNote(note.midi, velocity);
  str.pluck(velocity, 0.5, now, 1); // visual vibration + label timing
  sparkles.spawnAnchor(str.a, str.b, now, { mult: sparkleMult() });
}

// Crossing check for one moving point (fingertip / touch drag / demo
// fingertip) against every live string. Returns strings plucked.
function pluckCrossings(prev, curr, velocity, now, { hand = null } = {}) {
  if (!prev || !curr) return 0;
  let plucked = 0;
  for (const str of model.active) {
    if (str.stretch) continue; // held rubber band: release plucks it
    if (!isEntranceComplete(str, now)) continue;
    const hit = checkFingertipCrossing(prev, curr, str.a, str.b);
    if (!hit.crossed) continue;
    // Direction: sign of travel across the string normal (visual only).
    const sx = str.b.x - str.a.x, sy = str.b.y - str.a.y;
    const dir = (sx * (curr.y - prev.y) - sy * (curr.x - prev.x)) >= 0 ? 1 : -1;
    if (pluckString(str, velocity, hit.t, now, hit.point, { dir, hand })) plucked++;
  }
  return plucked;
}

/* ------------------------------------------------------------------ */
/* Rubber-band stretch (one-hand pinch / pointer drag on a string)     */
/* ------------------------------------------------------------------ */

// Live stretch (.5): deform + continuous tone whose FREQUENCY follows
// stretch ratio in real time + bent note label. Shared hand/touch.
function applyStretchVisual(string, t, point, now) {
  const g = stretchGeometry(string, point, t, aspect());
  if (!g) return null;
  string.stretch = {
    point: { ...g.point }, t, ratio: g.ratio, tension: g.tension,
    bendSemitones: g.bendSemitones, velocity: g.velocity,
    freqMultiplier: g.freqMultiplier,
  };
  const base = noteForString(string, S.scale);
  const bentMidi = base.midi + g.bendSemitones;
  S.stretch = {
    string, point: { ...g.point }, t, ratio: g.ratio,
    tension: g.tension, noteName: midiNoteName(Math.round(bentMidi)),
  };
  audio.updateStretchPreview(freqFromMidi(base.midi), g.ratio);
  return g;
}

function endStretchVisual(string) {
  if (string) string.stretch = null;
  S.stretch = null;
  audio.stopPreview();
}

// Release: snap back straight and pluck at the bent pitch, velocity
// from stretch amount. Tiny stretches stay silent.
function releaseStretchPluck(string, t, point, now) {
  const g = stretchGeometry(string, point, t, aspect());
  endStretchVisual(string);
  if (!g || !g.shouldSound || string.fading) return false;
  const base = noteForString(string, S.scale);
  const bentMidi = base.midi + g.bendSemitones;
  // Deflect away from the pull side: sign of pull across the normal.
  const sx = string.b.x - string.a.x, sy = string.b.y - string.a.y;
  const mx = string.a.x + sx * t, my = string.a.y + sy * t;
  const dir = (sx * (point.y - my) - sy * (point.x - mx)) >= 0 ? 1 : -1;
  string.pluck(g.velocity, t, now, dir);
  refreshNoteName(string);
  audio.pluckNote(bentMidi, g.velocity);
  S.lastPluckAt = now;
  sparkles.spawnPluck(point, g.velocity, now, { mult: sparkleMult() });
  return true;
}

/* ------------------------------------------------------------------ */
/* Undo (batch snapshot for preset/clear, single for one string)       */
/* ------------------------------------------------------------------ */

function pushUndo(entry) {
  S.undoStack.push(entry);
  if (S.undoStack.length > 24) S.undoStack.shift();
}
function pushUndoSingle() { pushUndo({ type: 'single' }); }
function pushUndoBatch() { pushUndo({ type: 'batch', snapshot: model.snapshot() }); }

/* ------------------------------------------------------------------ */
/* Presets                                                             */
/* ------------------------------------------------------------------ */

function applyPresetFlow(name, now, { pushUndo: doUndo = true, hint = true } = {}) {
  if (!isPresetName(name)) name = 'fan';
  controller.cancel('preset', now);
  touch.cancel('escape');
  if (doUndo) pushUndoBatch();
  const strings = applyPreset(model, name, { aspect: aspect(), now, reducedMotion });
  if (strings.length) markFirstString();
  S.entranceQueue = S.entranceQueue.filter((e) => model.get(e.string));
  for (const str of strings) {
    refreshNoteName(str);
    // Renderer pops a string in 180ms after createdAt and hides it
    // before: stagger createdAt to the entrance start for draw-on feel.
    if (str.entrance) str.createdAt = str.entrance.startAt;
    if (str.entrance?.sound) {
      S.entranceQueue.push({ string: str, at: str.entrance.completeAt, velocity: str.entrance.velocity });
    }
  }
  S.lastAnchorAt = now;
  if (hint && strings.hint) ui.setHint(strings.hint, { timeout: 2600 });
  return strings;
}

function processEntranceQueue(now) {
  if (!S.entranceQueue.length) return;
  const due = S.entranceQueue.filter((e) => now >= e.at);
  if (!due.length) return;
  S.entranceQueue = S.entranceQueue.filter((e) => now < e.at);
  for (const e of due) {
    if (!model.get(e.string) || e.string.fading) continue;
    const note = refreshNoteName(e.string);
    audio.pluckNote(note.midi, e.velocity);
    e.string.pluck(e.velocity, 0.5, now, 1);
    sparkles.spawnPluck(e.string.midpoint, e.velocity, now, { mult: sparkleMult() * 0.6 });
  }
}

/* ------------------------------------------------------------------ */
/* Interaction controller (hand gestures)                              */
/* ------------------------------------------------------------------ */

const controller = new InteractionController({
  model,
  aspect: aspect(),
  inputMode: 'hand',
  callbacks: {
    onPreview(p) {
      S.preview = {
        a: p.a, b: p.b, kind: p.kind,
        tension: p.tension, tooShort: p.tooShort,
        noteName: noteNameForLength(p.lengthNorm),
      };
      if (p.tooShort) audio.stopPreview();
      else audio.previewBend(p.lengthNorm);
      if (p.kind === 'grab' && p.string) {
        S.grab = { string: p.string, end: p.end };
        refreshNoteName(p.string);
      }
    },
    onPreviewEnd() {
      S.preview = null;
      S.grab = null;
      audio.stopPreview();
    },
    onAnchor({ string, velocity, now }) {
      markFirstString();
      pushUndoSingle();
      soundAnchor(string, velocity ?? 0.65, now);
    },
    onDiscard() { audio.stopPreview(); },
    onGrabCandidate({ string, end }) { S.grabCandidate = { string, end }; },
    onGrabStart({ string, end, now }) {
      S.grabCandidate = null;
      S.grab = { string, end };
      sparkles.spawnGrab(string[end], now, { mult: sparkleMult() });
    },
    onGrabCommit({ string, shouldSound, velocity, now }) {
      S.grab = null;
      S.preview = null;
      audio.stopPreview();
      refreshNoteName(string);
      if (shouldSound) {
        const note = noteForString(string, S.scale);
        audio.pluckNote(note.midi, velocity ?? 0.55);
        string.pluck(velocity ?? 0.55, 0.5, now, 1);
        S.lastAnchorAt = now;
        sparkles.spawnAnchor(string.a, string.b, now, { mult: sparkleMult() * 0.7 });
      }
    },
    onGrabRevert({ string }) {
      S.grab = null; S.preview = null; audio.stopPreview();
      refreshNoteName(string);
    },
    onGrabCancel() { S.grab = null; S.grabCandidate = null; },
    onDeleteProgress({ string, point, progress }) {
      S.deleteProgress = progress > 0 ? { string, point, progress } : null;
    },
    onDelete({ string, point, velocity, now }) {
      S.deleteProgress = null;
      // One Undo unit restores the deleted string (batch snapshot of
      // the set without it would lose it; snapshot was taken by the
      // controller before deletion — rebuild via single-string entry).
      pushUndo({ type: 'deleted', string: string.snapshot() });
      audio.pluckNote(noteForString(string, S.scale).midi, velocity ?? 0.18);
      sparkles.spawnDelete(point || string.midpoint, now, { mult: sparkleMult() });
    },
    onDeleteCancel() { S.deleteProgress = null; },
    onStretchStart({ string, t, point, now }) {
      S.deleteProgress = null;
      applyStretchVisual(string, t, point, now);
      sparkles.spawnGrab(point, now, { mult: sparkleMult() });
    },
    onStretchMove({ string, t, point, now }) {
      applyStretchVisual(string, t, point, now);
    },
    onStretchRelease({ string, t, point, now }) {
      releaseStretchPluck(string, t, point, now);
    },
    onStretchCancel({ string }) { endStretchVisual(string); },
    onCancel() { S.preview = null; audio.stopPreview(); },
    onHint({ message }) { ui.setHint(message, { timeout: 2400 }); },
  },
});

/* ------------------------------------------------------------------ */
/* Touch controller                                                    */
/* ------------------------------------------------------------------ */

const touch = new TouchController({ mode: 'touch' });
touch.attach(canvas, {
  onPreview(p) {
    if (!p) {
      if (S.mode !== 'camera') { S.preview = null; audio.stopPreview(); }
      return;
    }
    const tooShort = p.lengthNorm < MIN_STRING_LENGTH_NORM;
    S.preview = {
      a: p.a, b: p.b, kind: 'create',
      tension: tensionFromLength(p.lengthNorm), tooShort,
      noteName: noteNameForLength(p.lengthNorm),
    };
    if (tooShort) audio.stopPreview();
    else audio.previewBend(p.lengthNorm);
  },
  onAnchor({ a, b }) {
    S.preview = null;
    audio.stopPreview();
    anchorString(a, b, performance.now(), { velocity: 0.65, source: 'user' });
  },
  onPluckPath({ prev, curr, velocity }) {
    pluckCrossings(prev, curr, velocity, performance.now());
  },
  onCancel({ reason }) {
    S.preview = null;
    audio.stopPreview();
    if (reason === 'too-short') ui.setHint('Too short — pull further apart', { timeout: 2400 });
  },
  onStretchProbe(point) {
    if (!S.started || S.mode === 'demo') return null;
    const hit = findStretchCandidate(point, model, aspect(), { touch: true });
    if (!hit) return null;
    return {
      string: hit.string, t: hit.t,
      offset: { x: hit.point.x - point.x, y: hit.point.y - point.y },
      grabPoint: { ...hit.point },
    };
  },
  onStretchStart({ point, token }) {
    // Instant grab highlight + live tone at rest pitch (.5).
    applyStretchVisual(token.string, token.t,
      { x: point.x + token.offset.x, y: point.y + token.offset.y },
      performance.now());
    sparkles.spawnGrab(token.grabPoint, performance.now(), { mult: sparkleMult() });
  },
  onStretchMove({ point, token }) {
    applyStretchVisual(token.string, token.t,
      { x: point.x + token.offset.x, y: point.y + token.offset.y },
      performance.now());
  },
  onStretchEnd({ point, token, cancelled }) {
    if (cancelled || !point) endStretchVisual(token.string);
    else releaseStretchPluck(token.string, token.t,
      { x: point.x + token.offset.x, y: point.y + token.offset.y },
      performance.now());
  },
  onPointers(list) { S.touchPointers = list; },
});

function syncTouchMode() {
  // Camera mode: drag plucks, hands create. Touch/demo-exit: full touch.
  const full = S.mode !== 'camera' || S.touchMode;
  touch.setMode(full ? 'touch' : 'camera');
  touch.setEnabled(S.mode !== 'demo' && S.started);
}

/* ------------------------------------------------------------------ */
/* Demo                                                                */
/* ------------------------------------------------------------------ */

const demo = new DemoPlayer({
  onHands(hands) {
    if (S.mode !== 'demo') return; // stale demo must not drive other modes
    S.demoHands = hands;
    const now = performance.now();
    const [h0, h1] = hands;
    if (h0?.pinching && h1?.pinching) {
      const norm = lengthNorm(h0.point, h1.point);
      const tooShort = norm < MIN_STRING_LENGTH_NORM;
      S.preview = {
        a: h0.point, b: h1.point, kind: 'create',
        tension: tensionFromLength(norm), tooShort,
        noteName: noteNameForLength(norm),
      };
      if (!tooShort) audio.previewBend(norm);
      S.demoPrevPoint = null;
    } else {
      if (S.preview?.kind === 'create') { S.preview = null; audio.stopPreview(); }
      // Strum fingertip: crossing check, teleport-guarded so pluck-beat
      // ring hops don't double-pluck.
      const curr = h0?.visible ? h0.point : null;
      if (curr && S.demoPrevPoint) {
        const jump = Math.hypot(curr.x - S.demoPrevPoint.x, curr.y - S.demoPrevPoint.y);
        if (jump > 0.004 && jump < 0.05) {
          pluckCrossings(S.demoPrevPoint, curr, 0.5, now);
        }
      }
      S.demoPrevPoint = curr ? { ...curr } : null;
    }
  },
  onAction(action) {
    if (S.mode !== 'demo') return;
    const now = performance.now();
    switch (action.type) {
      case 'preset':
        applyPresetFlow(action.preset, now, { pushUndo: false, hint: false });
        break;
      case 'create':
        S.preview = null;
        audio.stopPreview();
        anchorString(action.a, action.b, now, { velocity: 0.6, source: 'demo', pushUndo: false });
        break;
      case 'pluck': {
        const live = model.active
          .filter((s) => isEntranceComplete(s, now))
          .sort((x, y) => (x.presetIndex ?? 99) - (y.presetIndex ?? 99));
        const str = live[action.index] || live.find((s) => s.degree === action.degree);
        if (str) pluckString(str, action.velocity ?? 0.5, 0.5, now, str.midpoint);
        break;
      }
      case 'clear':
        model.clear(now);
        break;
      default:
        break; // strum/pinchCreate/breathe/loop: hands carry the motion
    }
  },
  onExit() { /* mode switch handled by exitDemo()/stopDemo() */ },
}, { reducedMotion }); // demo.js wraps rAF itself (F6) — default path is the tested path

function startDemoMode() {
  cancelPendingPreload(); // no-camera choice: don't start the download
  bumpModeGeneration(); // invalidate any in-flight camera/model start
  S.preDemoMode = S.mode;
  stopCameraMode();
  S.mode = 'demo';
  S.started = true;
  ui.setStarted(true);
  ui.hideDenied();
  syncTouchMode();
  ui.setHint('Demo — tap anywhere to play', { timeout: 3200 });
  demo.start();
}

function exitDemoToTouch() {
  if (S.mode !== 'demo') return;
  bumpModeGeneration();
  demo.interrupt();
  S.mode = 'touch';
  S.demoHands = [];
  S.preview = null;
  audio.stopPreview();
  syncTouchMode();
  if (S.preDemoMode === 'camera' && landmarkerHandle) {
    // Back to hands: permission was already granted, no new prompt
    // expected; strings stay up either way.
    S.preDemoMode = null;
    startCameraFlow();
    return;
  }
  S.preDemoMode = null;
  ui.setHint('Drag through strings · two touches make a new one', { timeout: 3200 });
}

// Any stage pointer exits demo (capture on document, before touch).
document.addEventListener('pointerdown', (e) => {
  if (S.mode === 'demo' && (e.target === canvas || e.target === videoEl)) {
    e.preventDefault();
    e.stopPropagation();
    audio.unlock();
    exitDemoToTouch();
  }
}, true);

/* ------------------------------------------------------------------ */
/* Camera                                                              */
/* ------------------------------------------------------------------ */

let landmarkerHandle = null; // {landmarker, delegate, fallbackToCpu}
let startingGeneration = -1; // generation owning the in-flight start
let queuedCameraStartGeneration = -1; // newer camera intent waiting on it

// ONE shared model load (.3 startup-speed): background preload on the
// Start screen and the Start tap join the same promise — the tap never
// restarts the ~11.5 MB download, and there is never a second
// landmarker instance to leak. Success is kept for reuse across mode
// switches / camera denial (retry is instant); failure clears so the
// next tap retries fresh.
let runtimeCacheWarmed = false;
const modelLoader = createModelLoader(() => loadHandLandmarker(), {
  onState(state) {
    // Honest progress: only on the Start screen, only while actually
    // downloading. Start stays tappable throughout (tap joins the load).
    try { ui.setPreparing(state === 'loading' && S.mode === 'idle' && !S.started); }
    catch { /* ui not built yet (preload is scheduled after boot) */ }
  },
});
function ensureModelLoad() {
  const promise = modelLoader.ensure();
  promise.then((handle) => {
    landmarkerHandle = handle;
    ui.setPreparing(false);
    if (!runtimeCacheWarmed) {
      runtimeCacheWarmed = true;
      // First load may have bypassed the SW (not controlling yet):
      // warm its runtime cache from the page so visit two is cache-first.
      void warmRuntimeCache().catch(() => { /* best-effort */ });
    }
  }, () => { ui.setPreparing(false); });
  return promise;
}

// Background preload scheduling: idle after first paint, Start screen
// only. Choosing preset/demo before it fires cancels it (no-camera
// means no 11.5 MB download); if it is already downloading when preset
// is chosen it continues quietly — there is no abort for the MediaPipe
// import/fetch, and finishing makes a later Flip-to-camera instant.
// Preset/touch entry itself never waits on it.
let preloadIdleId = null;
let preloadTimerId = null;
function cancelPendingPreload() {
  if (preloadIdleId != null && typeof cancelIdleCallback === 'function') {
    cancelIdleCallback(preloadIdleId);
  }
  if (preloadTimerId != null) clearTimeout(preloadTimerId);
  preloadIdleId = null;
  preloadTimerId = null;
}
function scheduleModelPreload() {
  if (S.mode !== 'idle' || S.started) return;
  if (!shouldPreloadModel(navigator.connection)) return; // data-saver / 2g
  const begin = () => {
    preloadIdleId = null; preloadTimerId = null;
    if (S.mode !== 'idle' || S.started) return; // user already chose
    ensureModelLoad().catch(() => { /* tap retries + touch fallback */ });
  };
  if (typeof requestIdleCallback === 'function') {
    preloadIdleId = requestIdleCallback(begin, { timeout: 1500 });
  } else {
    preloadTimerId = setTimeout(begin, 350); // Safari: after first paint
  }
}

function stopCameraMode() {
  if (S.cameraOn || videoEl.srcObject) {
    stopCamera(videoEl);
    S.cameraOn = false;
  }
  S.hands = [];
  S.renderHands = [];
  S.cameraStuck = false;
}

function endCameraFlow() {
  S.starting = false;
  startingGeneration = -1;
  ui.setBusy(false);
  // A camera intent queued while an older start settled runs now —
  // but only if no newer mode switch has superseded it since.
  const queued = queuedCameraStartGeneration;
  queuedCameraStartGeneration = -1;
  if (queued === S.modeGeneration) startCameraFlow();
}

async function startCameraFlow() {
  if (S.starting) {
    if (startingGeneration !== S.modeGeneration) {
      queuedCameraStartGeneration = S.modeGeneration;
    }
    return;
  }
  const gen = bumpModeGeneration();
  startingGeneration = gen;
  const stale = () => gen !== S.modeGeneration;
  S.starting = true;
  ui.setBusy(true, 'Starting…');
  // Camera + model in parallel; audio was unlocked synchronously in
  // the tap handler before we got here. ensureModelLoad() joins the
  // background preload if one is already downloading (.3 startup).
  cancelPendingPreload();
  ui.setPreparing(false);
  audio.releaseAudioSession(); // never hold playback across getUserMedia
  const cameraPromise = startCamera(videoEl, { facing: S.facing });
  const modelPromise = ensureModelLoad();
  // Avoid unhandled rejection if one fails first.
  cameraPromise.catch(() => {});
  modelPromise.catch(() => {});

  let cameraResult;
  try {
    cameraResult = await cameraPromise;
  } catch (err) {
    // Shared load keeps running / stays cached: Retry camera reuses it
    // instead of re-downloading (single instance, nothing to leak).
    if (!stale()) {
      const denied = err?.name === 'NotAllowedError' || err?.name === 'SecurityError';
      ui.showDenied(denied
        ? 'Camera is off, so AirHarp can’t see your hands.'
        : 'No camera found here — touch and demo still play.');
    }
    endCameraFlow();
    return;
  }
  if (stale()) {
    // Mode switch mid-start wins: release the just-acquired stream and
    // touch neither mode nor UI. Model is kept for a later entry.
    stopCameraMode();
    endCameraFlow();
    return;
  }
  S.cameraOn = true;
  audio.claimPlaybackSession(); // silent-switch-proof from here on
  void audio.unlock();
  S.facing = cameraResult.facing;
  S.mirrored = cameraResult.mirrored;
  ui.setState({ mirrored: S.mirrored });
  tracker.setFacing(S.facing);
  tracker.setMirrored(S.mirrored);
  if (videoEl.videoWidth && videoEl.videoHeight) {
    tracker.setAspect(aspect(), videoEl.videoWidth / videoEl.videoHeight);
  }
  S.mode = 'camera';
  S.started = true;
  S.lastHandsAt = performance.now();
  ui.setStarted(true);
  ui.hideDenied();
  syncTouchMode();
  void ensureVideoPlaying(videoEl); // overlay just hid: iOS play() retry
  ui.setBusy(true, 'Loading hands…');
  // No expiring hint: persistent guidance (frame loop) owns first play.

  let handle;
  try {
    // Overall deadline: a hung CDN/WASM/GPU load must fall back to touch
    // with a clear hint, never sit on a silent stage (.3).
    handle = await withTimeout(modelPromise, 30000, 'Hand model load');
  } catch (err) {
    // Late load is kept by the shared loader for reuse. CDN/model
    // failure: never a dead end — touch + preset fallback.
    console.warn('[AirHarp] hand model failed to load', err);
    if (stale()) {
      if (S.mode !== 'camera') stopCameraMode();
      endCameraFlow();
      return;
    }
    bumpModeGeneration(); // entering touch
    stopCameraMode(); // F5: no useless camera left running
    S.landmarkerReady = false;
    S.mode = 'touch';
    ui.setState({ touchMode: true });
    S.touchMode = true;
    syncTouchMode();
    ui.pulsePreset();
    ui.setHint('Hand tracking couldn’t load — touch mode: drag to pluck, two touches to create', { timeout: 6000 });
    endCameraFlow();
    return;
  }
  landmarkerHandle = handle;
  if (stale()) {
    // Switched away while the model loaded: keep the handle for reuse,
    // do not attach or yank the user back into camera mode.
    if (S.mode !== 'camera') stopCameraMode();
    S.landmarkerReady = false;
    endCameraFlow();
    return;
  }
  tracker.attach({
    landmarker: landmarkerHandle.landmarker,
    video: videoEl,
    delegate: landmarkerHandle.delegate,
    fallbackToCpu: landmarkerHandle.fallbackToCpu,
  });
  S.landmarkerReady = true;
  audio.prewarm();
  perf.resetWarmup(performance.now());
  endCameraFlow();
}

/* ------------------------------------------------------------------ */
/* Recorder                                                            */
/* ------------------------------------------------------------------ */

function sceneState(now, { clean = false } = {}) {
  const hands = S.mode === 'camera' && !clean ? S.renderHands : [];
  return {
    strings: model.strings,
    preview: S.preview?.kind === 'create' ? S.preview : null,
    hands,
    sparkles,
    trails: perf.params.trails
      ? trails.map((t) => t.points(now)).filter((p) => p.length > 1)
      : null,
    theme: S.theme,
    skeletonMode: clean ? 'off' : S.skeleton,
    elegance: S.elegance,
    beauty: S.beauty,
    qualityTier: renderTier(),
    now,
    background: S.cameraOn && S.mode === 'camera' ? undefined : 'demo',
    dimAlpha: S.cameraOn && S.mode === 'camera' ? 0.12 : 0,
    reducedMotion,
    deleteProgress: clean ? null : S.deleteProgress,
    grab: clean ? null : S.grab,
    grabCandidate: clean ? null : S.grabCandidate,
    stretch: S.stretch,
    damp: S.damp,
    labels: clean ? false : undefined,
  };
}

// Draw video (cover, mirrored to match stage) + clean scene into the
// record canvas. opts.crop is the stage-space rect being recorded.
function renderRecordFrame(rctx, w, h, opts = {}) {
  const crop = opts.crop || { x: 0, y: 0, w: 1, h: 1 };
  const now = performance.now();
  rctx.setTransform(1, 0, 0, 1, 0, 0);
  rctx.globalAlpha = 1;
  rctx.globalCompositeOperation = 'source-over';

  const hasVideo = S.cameraOn && videoEl.readyState >= 2 && videoEl.videoWidth > 0;
  if (hasVideo) {
    const A = aspect();
    const V = videoEl.videoWidth / videoEl.videoHeight;
    const uScale = Math.min(1, A / V);
    const vScale = Math.min(1, V / A);
    const u0 = 0.5 + (crop.x - 0.5) * uScale;
    const v0 = 0.5 + (crop.y - 0.5) * vScale;
    const sx = u0 * videoEl.videoWidth;
    const sy = v0 * videoEl.videoHeight;
    const sw = crop.w * uScale * videoEl.videoWidth;
    const sh = crop.h * vScale * videoEl.videoHeight;
    rctx.save();
    if (S.mirrored) { rctx.translate(w, 0); rctx.scale(-1, 1); }
    rctx.drawImage(videoEl, sx, sy, sw, sh, 0, 0, w, h);
    rctx.restore();
  }

  // Scene in stage CSS px, transformed so the crop rect fills w×h.
  const scaleX = w / (crop.w * S.stageW);
  const scaleY = h / (crop.h * S.stageH);
  rctx.save();
  rctx.setTransform(scaleX, 0, 0, scaleY, -crop.x * S.stageW * scaleX, -crop.y * S.stageH * scaleY);
  const state = sceneState(now, { clean: opts.cleanClip !== false });
  if (hasVideo) { state.background = undefined; state.dimAlpha = 0.12; }
  if (!opts.skeleton) state.skeletonMode = 'off';
  if (!opts.labels) state.labels = false;
  renderScene(rctx, S.stageW, S.stageH, state);
  rctx.restore();
  rctx.setTransform(1, 0, 0, 1, 0, 0);
}

const recorder = new Recorder({
  renderRecordFrame,
  getAudioStream: () => audio.getRecordStream(),
  isMuted: () => S.muted,
  onCountdown: (n) => ui.setCountdown(n),
  onState(state, detail) {
    if (state === 'review' && detail.result) {
      ui.setRecording(false);
      ui.setState({ framing: false });
      perf.setRecording(false, performance.now());
      presentClip(detail.result);
    } else if (state === 'error') {
      ui.setRecording(false);
      ui.setCountdown(0);
      ui.setState({ framing: false });
      perf.setRecording(false, performance.now());
      if (detail.copy) ui.setHint(detail.copy, { timeout: 5000 });
    }
  },
});

function presentClip(result) {
  if (document.hidden) { S.pendingClip = result; return; }
  const note = result.note ? `${result.note} ` : '';
  // F1: never auto-share from the async recorder onstop (or worse, on
  // visibilitychange) — iOS share needs user activation from a real tap,
  // and the user gets to choose share vs save vs discard. Share/save are
  // called synchronously inside those tap callbacks, with no await first.
  if (typeof ui.showClipReview === 'function') {
    ui.setHint(`${note}Clip ready (${result.meta}) — Share or Save`, { timeout: 8000 });
    ui.showClipReview({
      label: `${note}Clip ready (${result.meta})`,
      onShare() {
        // Synchronous in the tap: user activation survives on iOS.
        recorder.share(result).then((r) => {
          if (r.ok) {
            ui.hideClipReview?.();
            recorder.discard();
            ui.setHint('Shared ✓', { timeout: 3000 });
          } else if (r.cancelled) {
            // Sheet dismissed: review stays open, don't force a
            // download the user didn't ask for.
            ui.setHint('Share cancelled — Save it or Discard', { timeout: 5000 });
          } else {
            ui.setHint(`${RECORD_COPY.shareFailed} Try Save instead.`, { timeout: 6000 });
          }
        });
      },
      onSave() {
        const r = recorder.save(result); // synchronous in the tap
        if (r.ok) {
          ui.hideClipReview?.();
          recorder.discard();
          ui.setHint(`${note}Clip saved (${result.meta}) — check your downloads`, { timeout: 6000 });
        } else {
          ui.setHint(RECORD_COPY.shareFailed, { timeout: 6000 });
        }
      },
      onDiscard() {
        ui.hideClipReview?.();
        recorder.discard();
        ui.setHint('Clip discarded', { timeout: 2500 });
      },
    });
    return;
  }
  // No review UI available: save/download by default + hint (never an
  // async auto-share). The clip is not lost; user can share from Files.
  const r = recorder.save(result);
  if (r.ok) recorder.discard();
  ui.setHint(r.ok
    ? `${note}Clip saved (${result.meta}) — check your downloads`
    : RECORD_COPY.shareFailed, { timeout: 6000 });
}

function onRecordToggle() {
  audio.unlock();
  if (recorder.state === 'countdown') {
    recorder.cancelCountdown();
    // F4: fully disarm — cancelCountdown alone returns to 'framing' with
    // the canvas capture track live and the loop rendering record frames
    // forever. discard() stops the track and returns to idle.
    recorder.discard();
    ui.setCountdown(0);
    ui.setState({ framing: false });
    ui.setHint('Recording cancelled', { timeout: 2500 });
    return;
  }
  if (recorder.state === 'recording') {
    recorder.stop('user'); // onState('review') presents the clip
    return;
  }
  if (recorder.state === 'stopping') return;

  const support = recorder.preflight();
  if (!support.ok) {
    ui.setHint(support.copy || RECORD_COPY.unsupportedBody, { timeout: 6500 });
    return;
  }
  let info;
  try {
    info = recorder.arm({
      stageW: S.stageW, stageH: S.stageH,
      low: perf.tier >= 2, fps: perf.params.recordFps,
      cleanClip: true,
    });
  } catch (err) {
    ui.setHint(err?.copy || RECORD_COPY.ladderExhausted, { timeout: 6500 });
    return;
  }
  ui.setState({ framing: true });
  ui.setMoreOpen(false); // stage clear for countdown + performance
  if (info.mutedWarning) ui.setHint(info.mutedWarning, { timeout: 4000 });
  else if (info.silentWarning) ui.setHint(info.silentWarning, { timeout: 4000 });
  recorder.startWithCountdown((n) => ui.setCountdown(n)).then((started) => {
    if (started) {
      ui.setRecording(true);
      perf.setRecording(true, performance.now());
      ui.setHint('Recording — tap Record again to stop', { timeout: 3000 });
    } else {
      ui.setState({ framing: false });
    }
  });
}

/* ------------------------------------------------------------------ */
/* UI callbacks                                                        */
/* ------------------------------------------------------------------ */

function enterTouchMode({ preset = null } = {}) {
  cancelPendingPreload(); // preset stays instant; no download started
  bumpModeGeneration(); // invalidate any in-flight camera/model start
  if (S.mode === 'demo') demo.interrupt();
  stopCameraMode(); // no-camera entry: no stream left running
  S.mode = 'touch';
  S.started = true;
  S.touchMode = true;
  ui.setStarted(true);
  ui.hideDenied();
  ui.setState({ touchMode: true });
  syncTouchMode();
  if (preset) applyPresetFlow(preset, performance.now());
}

const ui = createUI({
  onStart() {
    // Synchronous unlock inside the tap, BEFORE any await (iOS).
    // Session claim waits until the camera is acquired (playback session
    // vs capture); startCameraFlow claims it right after.
    audio.unlock({ claimSession: false });
    startCameraFlow();
  },
  onPresetNoCamera() {
    audio.unlock();
    enterTouchMode({ preset: 'fan' });
    ui.showPresetChips?.(); // Fan/Cross/Rain switchable without an extra tap
    ui.setHint('Sweep across → drag through the strings', { timeout: 3600 });
  },
  onPreset(name) {
    audio.unlock();
    if (S.mode === 'demo') exitDemoToTouch();
    applyPresetFlow(name, performance.now());
  },
  onClear() {
    const now = performance.now();
    if (S.mode === 'demo') exitDemoToTouch();
    controller.cancel('clear', now);
    touch.cancel('escape');
    if (model.activeCount) pushUndoBatch();
    model.clear(now);
    S.preview = null;
    audio.stopPreview();
  },
  onUndo() {
    const now = performance.now();
    if (S.mode === 'demo') exitDemoToTouch();
    controller.cancel('undo', now);
    const entry = S.undoStack.pop();
    if (!entry) { ui.setHint('Nothing to undo', { timeout: 2000 }); return; }
    if (entry.type === 'batch') {
      const restored = model.restore(entry.snapshot, now);
      if (restored) refreshAllNoteNames();
    } else if (entry.type === 'deleted' && entry.string) {
      const s = entry.string;
      const str = model.add(s.a, s.b, now, {
        degree: s.degree, source: s.source, presetId: s.presetId, presetIndex: s.presetIndex,
      });
      if (str) refreshNoteName(str);
    } else {
      model.undo(now);
    }
  },
  onMute(muted) {
    S.muted = audio.setMuted(muted);
    if (S.muted) audio.stopPreview();
    return S.muted;
  },
  onScale(scale) {
    S.scale = scale;
    audio.setScale(scale); // drone crossfades; strings retune by degree
    refreshAllNoteNames();
    if (S.preview) S.preview.noteName = noteNameForLength(lengthNorm(S.preview.a, S.preview.b));
  },
  onInstrument(name) {
    S.instrument = audio.setInstrument(name);
    refreshAllNoteNames();
  },
  onTheme(theme) {
    S.theme = theme === 'videoGreen' ? 'video' : theme;
  },
  onSkeleton(mode) { S.skeleton = mode; },
  onDrone(on) {
    audio.unlock();
    audio.setDrone(on);
  },
  onTouchMode(on) {
    S.touchMode = on;
    if (on && S.mode === 'demo') exitDemoToTouch();
    syncTouchMode();
    ui.setHint(on
      ? 'Touch on — two touches make a string, drag to pluck'
      : 'Touch create off — drag still plucks', { timeout: 3200 });
  },
  onDemo() {
    audio.unlock();
    if (S.mode === 'demo') { exitDemoToTouch(); return; }
    startDemoMode();
  },
  async onFlipCamera() {
    audio.unlock();
    if (S.flipping || S.starting) return; // concurrent flips leak streams
    if (!S.cameraOn) {
      // No Start overlay any more (touch/demo): Flip doubles as
      // "camera on" so there's always a way back to hands.
      startCameraFlow();
      return;
    }
    const gen = S.modeGeneration;
    S.flipping = true;
    controller.cancel('flip', performance.now());
    const applyCamera = (result) => {
      S.cameraOn = true;
      audio.claimPlaybackSession();
      void audio.unlock();
      S.facing = result.facing;
      S.mirrored = result.mirrored;
      ui.setState({ mirrored: S.mirrored });
      tracker.setFacing(S.facing);
      tracker.setMirrored(S.mirrored);
      tracker.reset();
          void ensureVideoPlaying(videoEl);
      palmDetectors.forEach((d) => d.reset());
      perf.resetWarmup(performance.now());
    };
    try {
      audio.releaseAudioSession();
      // flipCamera stops the old stream before acquiring the new one.
      const result = await flipCamera(videoEl, S.facing);
      if (gen !== S.modeGeneration || S.mode !== 'camera') {
        stopCameraMode(); // switched away mid-flip: don't keep it running
        return;
      }
      applyCamera(result);
      ui.setHint(S.facing === 'user' ? 'Front camera' : 'Back camera', { timeout: 2000 });
    } catch {
      if (gen !== S.modeGeneration || S.mode !== 'camera') {
        S.cameraOn = false;
        return;
      }
      ui.setHint('Couldn’t flip camera here', { timeout: 3000 });
      // Old stream was stopped first, so restore the previous camera
      // rather than dead-ending on a black stage.
      try {
        audio.releaseAudioSession();
        const restored = await startCamera(videoEl, { facing: S.facing });
        if (gen !== S.modeGeneration || S.mode !== 'camera') { stopCameraMode(); return; }
        applyCamera(restored);
      } catch {
        S.cameraOn = false; // Flip now acts as camera-on retry
        ui.setHint('Camera off — tap Flip to retry', { timeout: 4000 });
      }
    } finally {
      S.flipping = false;
    }
  },
  onRecord() { onRecordToggle(); },
  onBeauty(on) { S.beauty = on; },
  onRetryCamera() {
    audio.unlock({ claimSession: false });
    ui.hideDenied();
    startCameraFlow();
  },
  async onCameraRetry() {
    audio.unlock({ claimSession: false });
    const playing = await ensureVideoPlaying(videoEl);
    if (!playing || videoEl.paused || (videoEl.readyState ?? 0) < 2) {
      startCameraFlow(); // re-acquire through the proven start path
    }
  },
});

/* ------------------------------------------------------------------ */
/* Canvas sizing                                                       */
/* ------------------------------------------------------------------ */

function resizeCanvas() {
  const w = canvas.clientWidth || innerWidth;
  const h = canvas.clientHeight || innerHeight;
  S.stageW = w;
  S.stageH = h;
  const dpr = Math.min(devicePixelRatio || 1, perf.params.dpr);
  const pw = Math.round(w * dpr);
  const ph = Math.round(h * dpr);
  if (canvas.width !== pw || canvas.height !== ph) {
    canvas.width = pw;
    canvas.height = ph;
  }
  canvas.dataset.dpr = String(dpr);
  tracker.setAspect(aspect(), videoEl.videoWidth && videoEl.videoHeight
    ? videoEl.videoWidth / videoEl.videoHeight : undefined);
  controller.aspect = aspect();
  if (recorder.state === 'recording' || recorder.state === 'countdown') {
    recorder.updateStage(w, h);
  }
  // Strings are normalised stage coords: resize/orientation keeps them.
}
addEventListener('resize', resizeCanvas);
addEventListener('orientationchange', () => setTimeout(resizeCanvas, 60));
videoEl.addEventListener('loadedmetadata', () => {
  resizeCanvas();
  if (S.cameraOn) void ensureVideoPlaying(videoEl);
});
videoEl.addEventListener('canplay', () => {
  if (S.cameraOn) void ensureVideoPlaying(videoEl);
});

/* ------------------------------------------------------------------ */
/* Hand frame processing                                               */
/* ------------------------------------------------------------------ */

function processHands(result, now) {
  S.hands = result.hands;
  S.confidence = result.confidence;
  if (result.hands.some((h) => h.present)) {
    S.lastHandsAt = now;
    S.noHandsHintShown = false;
  }

  // Slot A/B -> interaction indices 0/1. Coasting hands feed as still
  // pinching at the frozen point; only a vanished slot is "lost".
  const bySlot = [null, null];
  for (const hand of result.hands) bySlot[hand.slot === 'B' ? 1 : 0] = hand;
  const pinchStates = bySlot.map((hand) => {
    if (!hand) return null;
    return {
      pinching: hand.pinch.pinching,
      point: hand.pinch.anchorPoint || hand.pinchPoint,
      justStarted: hand.pinch.justStarted,
      justReleased: hand.pinch.justReleased,
      lost: false,
    };
  });
  controller.update(pinchStates, now, { aspect: aspect(), inputMode: 'hand' });
  const istate = controller.getState();
  S.grab = istate.grab ? { string: istate.grab.string, end: istate.grab.end } : S.grab;
  if (!istate.grab && controller.state !== 'grabbing') S.grab = null;
  S.deleteProgress = istate.delete && istate.delete.progress > 0
    ? { string: istate.delete.string, point: istate.delete.point, progress: istate.delete.progress }
    : S.deleteProgress;
  if (!istate.delete) S.deleteProgress = null;

  // Fingertip plucks (index 8 / middle 12, half-lead landmarks).
  bySlot.forEach((hand, idx) => {
    if (!hand || !hand.present || hand.pinch.pinching) return;
    for (const tip of [8, 12]) {
      const seg = hand.fingertipsPluck?.[tip];
      if (!seg?.prev || !seg?.curr) continue;
      const dtSec = Math.max(1 / 240, (now - (hand._prevPluckAt || now - 16)) / 1000);
      const speed = Math.hypot(seg.curr.x - seg.prev.x, seg.curr.y - seg.prev.y) / dtSec;
      pluckCrossings(seg.prev, seg.curr, velocityFromSpeed(speed), now, { hand: idx });
    }
    hand._prevPluckAt = now;
  });

  // Open-palm damp, per hand.
  const eitherPinching = bySlot.some((h) => h?.pinch.pinching);
  bySlot.forEach((hand, idx) => {
    const out = palmDetectors[idx].update({
      landmarks: hand?.present ? hand.filteredLandmarks : null,
      aspect: aspect(),
      nowMs: now,
      pinching: !!hand?.pinch.pinching,
      eitherPinching,
      previewActive: !!S.preview,
      lastPluckAtMs: Number.isFinite(S.lastPluckAt) ? S.lastPluckAt : null,
      lastAnchorAtMs: Number.isFinite(S.lastAnchorAt) ? S.lastAnchorAt : null,
      audible: audio.activeVoiceCount > 0,
    });
    if (out.candidate) S.damp = Math.max(S.damp, out.holdProgress * 0.55);
    if (out.justDamped) {
      audio.dampAll();
      for (const str of model.active) str.dampExcitations(0.08);
      S.damp = 1;
      ui.setHint('Damped', { timeout: 1400, dim: true });
    }
  });

  // Renderer hands + trails.
  S.renderHands = result.hands.map((hand) => ({
    landmarks: hand.landmarks,
    pinching: hand.pinch.pinching,
    pinchPoint: hand.pinchPoint,
  }));
  if (perf.params.trails) {
    bySlot.forEach((hand, idx) => {
      if (!hand?.present) return;
      const tip = hand.landmarks[8];
      const prev = hand.halfLeadLandmarks?.[8];
      trails[idx].push(tip, now, prev ? Math.hypot(tip.x - prev.x, tip.y - prev.y) * 60 : Infinity);
      trails[idx + 2].push(hand.landmarks[12], now, Infinity);
    });
  }

  // One-pinch guidance (create needs both pinches close together).
  const pinchingCount = bySlot.filter((h) => h?.pinch.pinching).length;
  if (pinchingCount === 1 && !S.preview) {
    if (S.onePinchSince === null) { S.onePinchSince = now; S.onePinchHintShown = false; }
    else if (!S.onePinchHintShown && now - S.onePinchSince > 900) {
      S.onePinchHintShown = true;
      // guidanceFor() already says pinch both hands — no duplicate toast.
    }
  } else {
    S.onePinchSince = null;
  }
}

/* ------------------------------------------------------------------ */
/* Debug overlay                                                       */
/* ------------------------------------------------------------------ */

let debugEl = null;
if (DEBUG) {
  debugEl = document.createElement('div');
  debugEl.style.cssText = 'position:fixed;left:8px;top:8px;z-index:99;'
    + 'font:12px/1.5 monospace;color:#9f9;background:rgba(0,0,0,.55);'
    + 'padding:6px 9px;border-radius:8px;pointer-events:none;white-space:pre';
  document.body.append(debugEl);
}

/* ------------------------------------------------------------------ */
/* Camera watchdog + persistent guidance (build .3)                    */
/* ------------------------------------------------------------------ */

function updateGuidance() {
  const g = guidanceFor({
    mode: S.mode,
    started: S.started,
    firstStringDone: S.firstStringDone,
    landmarkerReady: S.landmarkerReady,
    handsPresent: S.hands.filter((h) => h.present).length,
    previewActive: !!S.preview,
    cameraStuck: S.cameraStuck,
    busy: S.starting,
    busyLabel: 'Loading hands…',
  });
  ui.setGuidance(g.text);
  ui.setCameraRetryVisible(g.retry);
}

/* ------------------------------------------------------------------ */
/* Main loop                                                           */
/* ------------------------------------------------------------------ */

let rafId = null;
let lastFrameAt = null;
let frameCount = 0;
let fpsEma = 60;
let detectErrorShown = false;

function frame(now) {
  rafId = requestAnimationFrame(frame);
  const workStart = performance.now();
  const dtMs = lastFrameAt === null ? 16.7 : now - lastFrameAt;
  lastFrameAt = now;
  frameCount++;
  if (dtMs > 0 && dtMs < 250) fpsEma += (1000 / dtMs - fpsEma) * 0.05;

  resizeCanvas();
  updateGuidance();
  model.prune(now);
  processEntranceQueue(now);
  S.damp *= Math.exp(-Math.max(0, dtMs) / 420);
  if (S.damp < 0.01) S.damp = 0;

  let inferMs;
  let handsPresent = false;

  if (S.mode === 'camera' && S.landmarkerReady) {
    const stride = perf.params.detectStride || 1;
    if (frameCount % stride === 0) {
      try {
        const t0 = performance.now();
        const result = tracker.detectFrame(now);
        inferMs = performance.now() - t0;
        if (result) processHands(result, now);
        else if (S.hands.length) {
          // No new video frame: keep interaction timing alive (holds).
          const bySlot = [null, null];
          for (const hand of S.hands) bySlot[hand.slot === 'B' ? 1 : 0] = hand;
          controller.update(bySlot.map((hand) => (hand ? {
            pinching: hand.pinch.pinching,
            point: hand.pinch.anchorPoint || hand.pinchPoint,
            justStarted: false, justReleased: false, lost: false,
          } : null)), now, { aspect: aspect(), inputMode: 'hand' });
        }
      } catch (err) {
        // GPU inference died mid-session: one CPU recreation attempt,
        // then honest touch fallback. Never a frozen dead end.
        console.warn('[AirHarp] detectFrame failed', err);
        if (landmarkerHandle?.delegate === 'GPU' && landmarkerHandle.fallbackToCpu && !detectErrorShown) {
          detectErrorShown = true;
          const gen = S.modeGeneration;
          landmarkerHandle.fallbackToCpu().then((swapped) => {
            landmarkerHandle = swapped; // keep for reuse either way
            if (gen !== S.modeGeneration || S.mode !== 'camera') return;
            tracker.attach({
              landmarker: swapped.landmarker, video: videoEl,
              delegate: swapped.delegate, fallbackToCpu: swapped.fallbackToCpu,
            });
          }).catch(() => {
            // A late failure must not yank the user out of demo/touch.
            if (gen === S.modeGeneration && S.mode === 'camera') enterTouchFallback();
          });
        } else {
          enterTouchFallback();
        }
      }
    }
    handsPresent = S.hands.some((h) => h.present);
    // Elegance: skeleton fades as tracking confidence settles.
    if (handsPresent) {
      S.elegance += (S.confidence - S.elegance) * Math.min(1, dtMs / 1400);
    } else {
      S.elegance *= Math.exp(-Math.max(0, dtMs) / 900);
      // Persistent guidance covers no-hands; no dim one-shot hint.
    }
  } else if (S.mode === 'demo') {
    handsPresent = true; // demo frames count for quality sampling
    // Synthetic fingertip trails.
    if (perf.params.trails) {
      S.demoHands.forEach((hand, i) => {
        if (hand.visible) trails[i].push(hand.point, now, Infinity);
      });
    }
  } else if (S.mode === 'touch') {
    handsPresent = S.touchPointers.length > 0;
    if (perf.params.trails) {
      S.touchPointers.slice(0, 2).forEach((p, i) => {
        if (p.point) trails[i].push(p.point, now, Infinity);
      });
    }
  }

  // Preview sparkles while stretching.
  if (S.preview && !S.preview.tooShort && sparkleMult() > 0) {
    sparkles.emitPreview(S.preview.a, S.preview.b, S.preview.tension, dtMs, now, { mult: sparkleMult() });
  }

  // Draw.
  const dpr = Number(canvas.dataset.dpr || 1);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, S.stageW, S.stageH);
  const state = sceneState(now);
  if (S.mode === 'demo') {
    // Synthetic hands as fingertip/pinch rings (no skeleton to draw).
    state.hands = S.demoHands
      .filter((h) => h.visible)
      .map((h) => ({ landmarks: null, pinching: true, pinchPoint: h.point }));
  } else if (S.mode === 'touch') {
    state.hands = S.touchPointers
      .filter((p) => p.point)
      .map((p) => ({ landmarks: null, pinching: true, pinchPoint: p.point }));
  }
  renderScene(ctx, S.stageW, S.stageH, state);

  // Recorder frames (its own Date.now clock). Never tick in 'framing':
  // a cancelled countdown must not keep rendering record frames (F4).
  if (recorder.state === 'recording' || recorder.state === 'countdown') {
    recorder.tick(Date.now());
  }

  perf.sample({
    workMs: performance.now() - workStart,
    intervalMs: dtMs,
    inferMs,
    handsPresent: S.mode === 'camera' ? handsPresent : true,
    timestamp: now,
    pinchPreview: !!S.preview,
    recording: recorder.state === 'recording',
  });

  if (debugEl && frameCount % 15 === 0) {
    const st = perf.stats(now);
    debugEl.textContent =
      `fps ${fpsEma.toFixed(0)} tier T${st.tier} dpr ${canvas.dataset.dpr}\n`
      + `mode ${S.mode} hands ${S.hands.filter((h) => h.present).length} strings ${model.activeCount}\n`
      + `work p95 ${st.workP95?.toFixed(1)}ms infer ${st.inferEMA?.toFixed(1) ?? '–'}ms`;
  }
}

function enterTouchFallback() {
  bumpModeGeneration();
  stopCameraMode(); // F5: tracking died — camera indicator must go off too
  S.landmarkerReady = false;
  S.mode = 'touch';
  S.touchMode = true;
  ui.setState({ touchMode: true });
  syncTouchMode();
  ui.pulsePreset();
  ui.setHint('Hand tracking stopped — touch mode still plays', { timeout: 6000 });
}

function startLoop() {
  if (rafId === null) {
    lastFrameAt = null;
    rafId = requestAnimationFrame(frame);
  }
}
function stopLoop() {
  if (rafId !== null) cancelAnimationFrame(rafId);
  rafId = null;
}

document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    stopLoop();
    recorder.handleVisibility(true);
    // AudioEngine + DemoPlayer pause themselves on hidden.
  } else {
    lastFrameAt = null;
    perf.resetWarmup(performance.now());
    audio.resume();
    if (S.cameraOn) void ensureVideoPlaying(videoEl);
    if (S.pendingClip) {
      const clip = S.pendingClip;
      S.pendingClip = null;
      presentClip(clip);
    }
    startLoop();
  }
});

// First stage tap unlocks audio in preset/demo/touch (and camera) modes:
// ?preset=/?demo= auto-entry and stage drags never passed a Start tap, so
// without this the first strum is silent (F8). unlock() is ensure():
// creates the context synchronously in the gesture, resumes if needed,
// and is a cheap no-op once running. Other taps just re-nudge a
// suspended/interrupted context (iOS).
document.addEventListener('pointerdown', (e) => {
  const onStage = e.target === canvas || e.target === videoEl;
  if (onStage && S.mode === 'camera' && S.cameraOn) void ensureVideoPlaying(videoEl);
  // EVERY tap (stage or controls) unlocks/resumes audio.
  if (S.mode !== 'idle' || onStage) void audio.unlock();
}, true);

/* ------------------------------------------------------------------ */
/* Boot                                                                */
/* ------------------------------------------------------------------ */

resizeCanvas();
syncTouchMode();
startLoop();

const presetParam = params.get('preset');
// Background-preload the hand model behind the Start screen so the tap
// joins a download already in flight instead of starting it (.3).
if (params.get('demo') !== '1' && !(presetParam && isPresetName(presetParam))) {
  scheduleModelPreload();
}
if (params.get('demo') === '1') {
  // No camera, no permission. Audio stays locked until first tap
  // (autoplay policy) — visuals run regardless.
  startDemoMode();
} else if (presetParam && isPresetName(presetParam)) {
  enterTouchMode({ preset: presetParam });
  ui.showPresetChips?.();
}
