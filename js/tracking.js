// AirHarp — hand tracking: MediaPipe loading, camera, smoothing/prediction,
// stable slot identity (A/B), pinch state and lost-hand coasting.
//
// No DOM / navigator access at import time: importing this module in Node is
// safe. Browser APIs are touched only inside loadHandLandmarker(),
// startCamera()/flipCamera()/stopCamera() and HandTracker.detectFrame*().
//
// COORDINATE / MIRROR CONTRACT (read this, integrator):
//   * MediaPipe landmarks arrive in unmirrored *image* coordinates.
//   * HandTracker.update() takes those raw detections and returns hands in
//     *stage* coordinates (0..1 x, 0..1 y of the visible canvas).
//   * Front camera (facing 'user'): landmark x is flipped (x -> 1-x) so the
//     stage matches the mirrored selfie video. startCamera() also mirrors
//     the <video> element itself (transform: scaleX(-1)) — do NOT mirror
//     it again in CSS or the video and skeleton will disagree.
//   * Back camera (facing 'environment'): neither video nor landmarks are
//     mirrored.
//   * If you pass {aspect: stageW/stageH, videoAspect: videoW/videoH} the
//     image->stage mapping also applies the object-fit:cover crop, so stage
//     points line up with a full-screen cover video. Without videoAspect,
//     stage == (mirrored) image coordinates.
//   * Internally all maths (filtering, distances, speeds, pinch ratio) runs
//     in q-space (qx = stageX * aspect, qy = stageY) so constants mean the
//     same in portrait and landscape (research/piece-tracking.md §1).
//
// Per-hand output (see HandTracker.update):
//   landmarks          smoothed + predicted (full lead) — draw/preview this
//   filteredLandmarks  smoothed only — logic/pinch uses this
//   halfLeadLandmarks  smoothed + half lead — pluck crossing / anchor point
//   rawLandmarks       this frame's raw landmarks, mapped to stage
//   imageLandmarks     this frame's raw landmarks, original image coords
//   pinchPoint         midpoint of predicted thumb/index tips (stage)
//   pinch              {pinching, ratio, point, filteredPoint, anchorPoint,
//                       justStarted, justReleased, lost, coasting, ...}

export const MP_VERSION = '1.5.0';
export const MP_BUNDLE_URL =
  `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${MP_VERSION}/vision_bundle.mjs`;
export const MP_WASM_URL =
  `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${MP_VERSION}/wasm`;
export const MODEL_URL =
  'https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task';

/**
 * Runtime cache shared with sw.js: VERSION + '-runtime' there must equal
 * this. The page warms it after a successful load because the SW does not
 * control the very first page load, so first-load model/WASM fetches can
 * bypass the SW fetch handler entirely (startup-speed fix, build .3).
 */
export const MP_RUNTIME_CACHE = 'airharp-2026-12-22.5-runtime';

/** Same allowlist as sw.js RUNTIME_ALLOW (SW cannot import this module). */
export const MP_RUNTIME_ALLOW = Object.freeze([
  /^https:\/\/cdn\.jsdelivr\.net\/npm\/@mediapipe\/tasks-vision@1\.5\.0\//,
  /^https:\/\/unpkg\.com\/@mediapipe\/tasks-vision@1\.5\.0\//,
  /^https:\/\/storage\.googleapis\.com\/mediapipe-models\/hand_landmarker\//,
]);

export function isRuntimeUrl(url) {
  const href = typeof url === 'string' ? url : url?.href;
  return typeof href === 'string' && MP_RUNTIME_ALLOW.some((re) => re.test(href));
}

/**
 * Background-preload gate (pure): never burn ~11.5 MB on a metered /
 * data-saver / very slow connection without a tap. Unknown connection
 * (Safari has no navigator.connection) preloads — first-load speed is
 * the point, and the Start screen says a download is happening.
 */
export function shouldPreloadModel(connection) {
  if (!connection) return true;
  if (connection.saveData) return false;
  const type = String(connection.effectiveType || '').toLowerCase();
  if (type === 'slow-2g' || type === '2g') return false;
  return true;
}

/**
 * Single shared model load: background preload and the Start tap join the
 * SAME promise (never two downloads / two landmarker instances). Success
 * caches the handle for reuse; failure clears the promise so the next
 * tap retries fresh. onState: 'idle'|'loading'|'ready'|'failed'.
 */
export function createModelLoader(loadFn, { onState } = {}) {
  let state = 'idle';
  let promise = null;
  let handle = null;
  const setState = (next) => { state = next; try { onState?.(next); } catch { /* UI only */ } };
  return {
    get state() { return state; },
    get handle() { return handle; },
    ensure() {
      if (handle) return Promise.resolve(handle);
      if (promise) return promise; // join in-flight preload
      setState('loading');
      let started;
      try { started = Promise.resolve(loadFn()); }
      catch (err) { started = Promise.reject(err); }
      promise = started
        .then((loaded) => {
          handle = loaded;
          promise = null;
          setState('ready');
          return loaded;
        }, (err) => {
          promise = null; // retry fresh on next ensure()
          setState('failed');
          throw err;
        });
      return promise;
    },
  };
}

/**
 * Warm the SW runtime cache from the page after a successful load.
 * Warms the exact runtime URLs this page actually fetched (performance
 * entries — covers whichever WASM variant FilesetResolver chose, never
 * downloads an unused variant), plus bundle+model unconditionally.
 * Already-cached entries are skipped without a fetch; everything is
 * best-effort and guarded (no Cache Storage -> no-op).
 */
export async function warmRuntimeCache({
  caches: cacheStorage = globalThis.caches,
  fetchFn = (...args) => fetch(...args),
  performanceEntries = null,
  cacheName = MP_RUNTIME_CACHE,
} = {}) {
  const result = { warmed: [], skipped: [], failed: [] };
  if (!cacheStorage?.open) return result;
  const urls = new Set([MP_BUNDLE_URL, MODEL_URL]);
  const entries = performanceEntries
    ?? globalThis.performance?.getEntriesByType?.('resource')
    ?? [];
  for (const entry of entries) {
    const name = typeof entry === 'string' ? entry : entry?.name;
    if (name && isRuntimeUrl(name)) urls.add(name);
  }
  let cache;
  try { cache = await cacheStorage.open(cacheName); } catch { return result; }
  await Promise.all([...urls].map(async (url) => {
    try {
      if (await cache.match(url)) { result.skipped.push(url); return; }
      const res = await fetchFn(url, { mode: 'cors', credentials: 'omit' });
      if (!res?.ok) { result.failed.push(url); return; }
      await cache.put(url, res.clone ? res.clone() : res);
      result.warmed.push(url);
    } catch { result.failed.push(url); }
  }));
  return result;
}

/** Landmarker confidences per research/piece-tracking.md §8 (defaults 0.5). */
export const LANDMARKER_CONFIDENCES = Object.freeze({
  minHandDetectionConfidence: 0.4,
  minHandPresenceConfidence: 0.4,
  minTrackingConfidence: 0.4,
});

/** All tuning constants in one place (piece-tracking.md §10). */
export const TRACKING = Object.freeze({
  oneEuro: Object.freeze({
    tip: Object.freeze({ minCutoff: 1.8, beta: 8.0, dCutoff: 1.2 }),
    joint: Object.freeze({ minCutoff: 1.3, beta: 6.5, dCutoff: 1.0 }),
    palm: Object.freeze({ minCutoff: 0.9, beta: 4.5, dCutoff: 1.0 }),
  }),
  predict: Object.freeze({
    leadMinMs: 10, leadMaxMs: 34, damping: 0.85,
    velCapQs: 3.5, dispCapQ: 0.045, deadbandQs: 0.08,
    pluckLeadCapMs: 16, pluckDispCapQ: 0.030,
  }),
  pinch: Object.freeze({
    onNear: 0.30, onFar: 0.38, offNear: 0.52, offFar: 0.62, // .5 wider off-band: grab survives a pull
    confirmMs: 40, refractoryMs: 150, coastMs: 120, reserveMs: 800,
    minHandSizeQ: 0.05,
  }),
  identity: Object.freeze({
    swapPenalty: 0.05, swapPenaltyPinching: 0.12,
    gateBaseQ: 0.22, gateMaxQ: 0.45, duplicateCentroidQ: 0.06,
  }),
});

const TIP_INDICES = new Set([4, 8, 12, 16, 20]);
const PALM_INDICES = new Set([0, 1, 5, 9, 13, 17]);
const CENTROID_INDICES = [0, 5, 9, 13, 17];

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const lerp = (a, b, t) => a + (b - a) * t;
const finite = (v) => typeof v === 'number' && Number.isFinite(v);

/* ------------------------------------------------------------------ */
/* Pure helpers                                                        */
/* ------------------------------------------------------------------ */

/** One-Euro params for a landmark index (tips fastest, palm steadiest). */
export function landmarkParams(index) {
  if (TIP_INDICES.has(index)) return TRACKING.oneEuro.tip;
  if (PALM_INDICES.has(index)) return TRACKING.oneEuro.palm;
  return TRACKING.oneEuro.joint;
}

/** Smoothing factor for a cutoff frequency over dt seconds. */
export function alphaForCutoff(cutoffHz, dtSec) {
  const dt = clamp(finite(dtSec) ? dtSec : 1 / 30, 0.001, 1);
  const tau = 1 / (2 * Math.PI * Math.max(0.01, cutoffHz));
  return 1 / (1 + tau / dt);
}

/**
 * One-Euro filter (Casiez et al.) for one scalar axis.
 * filter(value, dtSec) -> smoothed value. `.velocity` is the smoothed
 * derivative (units/sec) — HandTracker reuses it for prediction.
 * dtSec is clamped to [0.004, 0.100]; callers snap() across longer gaps.
 */
export class OneEuroFilter {
  constructor({ minCutoff = 1.8, beta = 8.0, dCutoff = 1.2 } = {}) {
    this.minCutoff = minCutoff;
    this.beta = beta;
    this.dCutoff = dCutoff;
    this.value = null; // xHat
    this.velocity = 0; // dxHat
    this._prevRaw = null;
  }

  reset(value = null) {
    this.value = finite(value) ? value : null;
    this.velocity = 0;
    this._prevRaw = finite(value) ? value : null;
    return this.value;
  }

  /** Jump straight to `value`, zero velocity (acquire / teleport / gap). */
  snap(value) {
    return this.reset(value);
  }

  filter(x, dtSec) {
    if (!finite(x)) return this.value;
    if (this.value === null || this._prevRaw === null) {
      this.value = x;
      this._prevRaw = x;
      this.velocity = 0;
      return x;
    }
    const dt = clamp(finite(dtSec) && dtSec > 0 ? dtSec : 1 / 30, 0.004, 0.100);
    const dxRaw = (x - this._prevRaw) / dt;
    this.velocity = lerp(this.velocity, dxRaw, alphaForCutoff(this.dCutoff, dt));
    const cutoff = this.minCutoff + this.beta * Math.abs(this.velocity);
    this.value = lerp(this.value, x, alphaForCutoff(cutoff, dt));
    this._prevRaw = x;
    return this.value;
  }

  update(x, dtSec) { return this.filter(x, dtSec); }
}

/**
 * Mirror landmarks horizontally (x -> 1-x). Returns a new array of new
 * points; input is never mutated. mirrored=false returns plain copies.
 * Extra fields (z, visibility, ...) are preserved.
 */
export function mirrorLandmarks(landmarks, mirrored = true) {
  if (!Array.isArray(landmarks)) return [];
  return landmarks.map((p) => {
    if (!p) return p;
    const x = Array.isArray(p) ? p[0] : p.x;
    const y = Array.isArray(p) ? p[1] : p.y;
    const out = Array.isArray(p) ? { x, y } : { ...p, x, y };
    if (mirrored && finite(x)) out.x = 1 - x;
    return out;
  });
}

/**
 * Extrapolate a point along a velocity for leadMs, with the spec clamps:
 * deadband for still hands, velocity cap, 0.85 damping, displacement cap.
 * Coordinates/velocity are assumed q-space (caps are in q units).
 * @returns {{x:number,y:number}} new point (input untouched)
 */
export function predict(point, velocity, leadMs, opts = {}) {
  const p = { x: point?.x ?? 0, y: point?.y ?? 0 };
  const vx = finite(velocity?.x) ? velocity.x : 0;
  const vy = finite(velocity?.y) ? velocity.y : 0;
  const speed = Math.hypot(vx, vy);
  const deadband = opts.deadbandQs ?? TRACKING.predict.deadbandQs;
  if (speed < deadband || !(leadMs > 0)) return p;
  const velCap = opts.velCapQs ?? TRACKING.predict.velCapQs;
  const dispCap = opts.dispCapQ ?? TRACKING.predict.dispCapQ;
  const damping = opts.damping ?? TRACKING.predict.damping;
  const vScale = Math.min(1, velCap / speed);
  let stepX = vx * vScale * (leadMs / 1000) * damping;
  let stepY = vy * vScale * (leadMs / 1000) * damping;
  const stepLen = Math.hypot(stepX, stepY);
  if (stepLen > dispCap) {
    stepX *= dispCap / stepLen;
    stepY *= dispCap / stepLen;
  }
  return { x: p.x + stepX, y: p.y + stepY };
}

/** predict() over parallel landmark/velocity arrays. */
export function predictLandmarks(landmarks, velocities, leadMs, opts = {}) {
  return (landmarks || []).map((p, i) => predict(p, velocities?.[i], leadMs, opts));
}

/** Prediction lead from measured inference/interval EMAs (spec §3.1). */
export function computeLeadMs(inferEmaMs, intervalEmaMs) {
  const infer = finite(inferEmaMs) ? inferEmaMs : 12;
  const interval = finite(intervalEmaMs) ? intervalEmaMs : 33;
  return clamp(
    0.5 * infer + 0.5 * interval,
    TRACKING.predict.leadMinMs,
    TRACKING.predict.leadMaxMs,
  );
}

/** Palm centroid (mean of wrist + finger MCPs) — identity feature. */
export function palmCentroid(landmarks) {
  const pts = CENTROID_INDICES.map((i) => landmarks?.[i]).filter(
    (p) => p && finite(p.x) && finite(p.y),
  );
  if (!pts.length) return null;
  return {
    x: pts.reduce((s, p) => s + p.x, 0) / pts.length,
    y: pts.reduce((s, p) => s + p.y, 0) / pts.length,
  };
}

/** Hand size = wrist(0) -> middle MCP(9) distance (0 if unusable). */
export function handSizeOf(landmarks) {
  const a = landmarks?.[0];
  const b = landmarks?.[9];
  if (!a || !b || !finite(a.x) || !finite(b.x)) return 0;
  return Math.hypot(b.x - a.x, b.y - a.y);
}

/**
 * Pinch thresholds adapted by on-screen hand size (q units, spec §4.1):
 * far/noisy hands get looser thresholds than near hands.
 */
export function pinchThresholdsForHandSize(handSizeQ) {
  const hs = finite(handSizeQ) ? handSizeQ : 0.19;
  const t = clamp((hs - 0.09) / (0.26 - 0.09), 0, 1);
  return {
    onThreshold: lerp(TRACKING.pinch.onFar, TRACKING.pinch.onNear, t),
    offThreshold: lerp(TRACKING.pinch.offFar, TRACKING.pinch.offNear, t),
  };
}

/** Normalise a facing value: 'front'/'user' -> 'user', else 'environment'. */
export function normalizeFacing(facing) {
  return facing === 'environment' || facing === 'back' || facing === 'rear'
    ? 'environment'
    : 'user';
}

/** Front camera is mirrored; back camera is not. */
export function isMirroredFacing(facing) {
  return normalizeFacing(facing) === 'user';
}

/**
 * Map one image-space point to stage space: mirror (front only), then the
 * object-fit:cover crop when both aspects are known.
 */
export function imageToStage(point, { mirrored = true, videoAspect = null, aspect = null } = {}) {
  let { x, y } = point;
  if (mirrored) x = 1 - x;
  if (finite(videoAspect) && videoAspect > 0 && finite(aspect) && aspect > 0) {
    // Cover: the visible fraction of the video along the cropped axis.
    if (videoAspect > aspect) {
      const visible = aspect / videoAspect; // width fraction visible
      x = (x - (1 - visible) / 2) / visible;
    } else if (videoAspect < aspect) {
      const visible = videoAspect / aspect; // height fraction visible
      y = (y - (1 - visible) / 2) / visible;
    }
  }
  return { x, y };
}

const stageToQ = (p, aspect) => ({ x: p.x * aspect, y: p.y });
const qToStage = (p, aspect) => ({ x: p.x / aspect, y: p.y });

function handednessOf(det) {
  const h = det?.handedness ?? det?.handednesses;
  const first = Array.isArray(h) ? h[0] : h;
  if (!first) return { label: null, score: 0 };
  return {
    label: first.categoryName ?? first.label ?? first.displayName ?? null,
    score: finite(first.score) ? first.score : 0,
  };
}

/**
 * Match detections to existing slots (spec §5.1). Pure.
 * @param {Array<{centroid,wrist,handSize,label,score}>} detections q-space
 * @param {Array<{slot,centroid,predictedCentroid,wrist,handSize,label,
 *                pinching,lastDetectionIndex,dtSinceSeenMs}>} slots q-space
 * @returns {{assignments:Array<{detectionIndex,slotIndex,slot,cost}>,
 *            unmatchedDetections:number[], unmatchedSlots:number[],
 *            totalCost:number}}
 * Pairings beyond the distance gate are forbidden. A swap penalty biases
 * toward last frame's assignment (stronger while pinching).
 */
export function matchSlots(detections, slots, opts = {}) {
  const swapPenalty = opts.swapPenalty ?? TRACKING.identity.swapPenalty;
  const swapPenaltyPinching =
    opts.swapPenaltyPinching ?? TRACKING.identity.swapPenaltyPinching;
  const dets = detections || [];
  const slts = slots || [];

  const pairCost = (det, slot) => {
    const target = slot.predictedCentroid || slot.centroid;
    if (!det?.centroid || !target) return Infinity;
    const dtSec = clamp((slot.dtSinceSeenMs ?? 0) / 1000, 0, 1);
    const gate = clamp(
      TRACKING.identity.gateBaseQ + 2.5 * dtSec,
      TRACKING.identity.gateBaseQ,
      TRACKING.identity.gateMaxQ,
    );
    const dCentroid = Math.hypot(det.centroid.x - target.x, det.centroid.y - target.y);
    if (dCentroid > gate) return Infinity;
    let cost = dCentroid;
    if (det.wrist && slot.wrist) {
      cost += 0.35 * Math.hypot(det.wrist.x - slot.wrist.x, det.wrist.y - slot.wrist.y);
    }
    if (det.handSize > 0 && slot.handSize > 0) {
      cost += 0.5 * Math.abs(Math.log(det.handSize / slot.handSize));
    }
    if (det.label && slot.label && det.label !== slot.label && (det.score ?? 0) > 0.8) {
      cost += 0.06;
    }
    return cost;
  };

  // Enumerate every injective partial assignment (<=2x2 in practice, but
  // this stays correct for small n). Prefer more assignments, then cost.
  let best = null;
  const consider = (pairs) => {
    let total = 0;
    let swapped = false;
    for (const [di, si] of pairs) {
      const c = pairCost(dets[di], slts[si]);
      if (!Number.isFinite(c)) return;
      total += c;
      if (finite(slts[si].lastDetectionIndex) && slts[si].lastDetectionIndex !== di) {
        swapped = true;
      }
    }
    if (swapped && pairs.length > 1) {
      total += slts.some((s) => s.pinching) ? swapPenaltyPinching : swapPenalty;
    }
    if (
      !best ||
      pairs.length > best.pairs.length ||
      (pairs.length === best.pairs.length && total < best.total)
    ) {
      best = { pairs: pairs.map(([di, si]) => [di, si]), total };
    }
  };
  const walk = (di, usedSlots, pairs) => {
    if (di >= dets.length) { consider(pairs); return; }
    walk(di + 1, usedSlots, pairs); // detection unmatched
    for (let si = 0; si < slts.length; si++) {
      if (usedSlots.has(si)) continue;
      usedSlots.add(si);
      pairs.push([di, si]);
      walk(di + 1, usedSlots, pairs);
      pairs.pop();
      usedSlots.delete(si);
    }
  };
  walk(0, new Set(), []);

  const pairs = best?.pairs ?? [];
  const usedD = new Set(pairs.map(([di]) => di));
  const usedS = new Set(pairs.map(([, si]) => si));
  return {
    assignments: pairs.map(([di, si]) => ({
      detectionIndex: di,
      slotIndex: si,
      slot: slts[si].slot ?? si,
      cost: pairCost(dets[di], slts[si]),
    })),
    unmatchedDetections: dets.map((_, i) => i).filter((i) => !usedD.has(i)),
    unmatchedSlots: slts.map((_, i) => i).filter((i) => !usedS.has(i)),
    totalCost: best?.total ?? 0,
  };
}

/**
 * Drop duplicate detections of the same hand (spec §5.2): centroids within
 * 0.06q and similar hand size — keep higher handedness score / larger hand.
 * Input items need {centroid, handSize, score}. Returns kept items.
 */
export function dedupeDetections(detections) {
  const kept = [];
  for (const det of detections || []) {
    const dupIdx = kept.findIndex((k) => {
      if (!k.centroid || !det.centroid) return false;
      const d = Math.hypot(k.centroid.x - det.centroid.x, k.centroid.y - det.centroid.y);
      if (d >= TRACKING.identity.duplicateCentroidQ) return false;
      const ratio = k.handSize > 0 && det.handSize > 0
        ? Math.max(k.handSize, det.handSize) / Math.min(k.handSize, det.handSize)
        : 1;
      return ratio <= 1.3;
    });
    if (dupIdx === -1) {
      kept.push(det);
    } else {
      const k = kept[dupIdx];
      const detWins = (det.score ?? 0) > (k.score ?? 0) ||
        ((det.score ?? 0) === (k.score ?? 0) && (det.handSize ?? 0) > (k.handSize ?? 0));
      if (detWins) kept[dupIdx] = det;
    }
  }
  return kept;
}

/* ------------------------------------------------------------------ */
/* Timeouts + video playback robustness (build .3 device bug)          */
/* ------------------------------------------------------------------ */

/** Race a promise against a deadline; rejects with a TimeoutError. */
export function withTimeout(promise, ms, label = 'operation') {
  if (!(ms > 0)) return Promise.resolve(promise);
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error(`${label} timed out after ${ms}ms`);
      err.name = 'TimeoutError';
      reject(err);
    }, ms);
  });
  return Promise.race([Promise.resolve(promise), timeout])
    .finally(() => clearTimeout(timer));
}

/**
 * Make sure the camera <video> is actually playing. iOS Safari can reject
 * or silently ignore the first play() (called while the Start overlay
 * still covers the video, before loadedmetadata) while the track stays
 * live — green camera dot, black stage, no error anywhere (Subhankar's
 * 2026-12-22 screenshot). Never swallow that: callers retry this on
 * loadedmetadata/canplay, on stage tap, and from the watchdog.
 * Returns true if play() resolved (or was already playing).
 */
export async function ensureVideoPlaying(videoEl) {
  if (!videoEl || !videoEl.srcObject) return false;
  videoEl.muted = true;
  videoEl.playsInline = true;
  videoEl.setAttribute?.('playsinline', '');
  videoEl.setAttribute?.('muted', '');
  if (videoEl.paused === false && (videoEl.readyState ?? 0) >= 2) return true;
  try {
    await withTimeout(videoEl.play?.(), 1500, 'video.play()');
    return true;
  } catch {
    return false;
  }
}

/* ------------------------------------------------------------------ */
/* MediaPipe loading                                                   */
/* ------------------------------------------------------------------ */

function landmarkerOptions(delegate, modelUrl) {
  return {
    baseOptions: { modelAssetPath: modelUrl, delegate },
    runningMode: 'VIDEO',
    numHands: 2,
    ...LANDMARKER_CONFIDENCES,
  };
}

/**
 * Load the HandLandmarker: dynamic import of the pinned jsDelivr bundle,
 * pinned WASM dir, Google-storage float16 model, GPU delegate with CPU
 * fallback, VIDEO mode, numHands=2, confidences 0.4/0.4/0.4.
 *
 * @param {object} [opts]
 * @param {'GPU'|'CPU'} [opts.delegate='GPU'] first delegate to try
 * @param {string} [opts.bundleUrl] override (tests / fallback CDN)
 * @param {string} [opts.wasmUrl]
 * @param {string} [opts.modelUrl]
 * @param {(url:string)=>Promise<object>} [opts.importModule] test injection
 * @returns {Promise<{landmarker, delegate:'GPU'|'CPU', version:string,
 *   fallbackToCpu:()=>Promise<{landmarker,delegate}>}>}
 *   fallbackToCpu recreates as CPU (for "GPU created but first
 *   detectForVideo throws", TECH.md) and closes the old landmarker.
 */
export async function loadHandLandmarker(opts = {}) {
  const bundleUrl = opts.bundleUrl ?? MP_BUNDLE_URL;
  const wasmUrl = opts.wasmUrl ?? MP_WASM_URL;
  const modelUrl = opts.modelUrl ?? MODEL_URL;
  const importModule = opts.importModule ?? ((url) => import(/* @vite-ignore */ url));
  const mod = await importModule(bundleUrl);
  const { FilesetResolver, HandLandmarker } = mod;
  if (!FilesetResolver || !HandLandmarker) {
    throw new Error('loadHandLandmarker: bundle missing FilesetResolver/HandLandmarker');
  }
  const vision = await FilesetResolver.forVisionTasks(wasmUrl);
  const create = (delegate) =>
    HandLandmarker.createFromOptions(vision, landmarkerOptions(delegate, modelUrl));

  let landmarker;
  let delegate = opts.delegate === 'CPU' ? 'CPU' : 'GPU';
  try {
    landmarker = await create(delegate);
  } catch (err) {
    if (delegate !== 'GPU') throw err;
    console.warn('[AirHarp] GPU delegate failed, falling back to CPU', err);
    delegate = 'CPU';
    landmarker = await create('CPU');
  }

  const result = {
    landmarker,
    delegate,
    version: MP_VERSION,
    async fallbackToCpu() {
      if (result.delegate === 'CPU') return result;
      const cpu = await create('CPU');
      try { result.landmarker?.close?.(); } catch { /* already gone */ }
      result.landmarker = cpu;
      result.delegate = 'CPU';
      return result;
    },
  };
  return result;
}

/* ------------------------------------------------------------------ */
/* Camera                                                              */
/* ------------------------------------------------------------------ */

/**
 * Start (or flip) the camera into a <video> element.
 * getUserMedia 1280x720 ideal, no audio; playsinline+muted set for iOS;
 * front camera mirrored via transform, back camera not.
 * Flip (opts.stopFirst, set by flipCamera): the old stream's tracks are
 * stopped BEFORE acquiring the new one — many phones won't run front+back
 * concurrently, so acquire-first flip fails or silently re-acquires the
 * same camera. First start / restart keeps acquire-first (old stream is
 * only released once the new one is in hand, so a failure keeps video).
 * OverconstrainedError/NotFoundError retry with looser constraints;
 * NotAllowedError (permission denied) is rethrown at once.
 *
 * @param {HTMLVideoElement} videoEl
 * @param {object} [opts] {facing='user'|'environment', width=1280,
 *   height=720, mirrorStyle=true, stopFirst=false,
 *   getUserMedia (test injection)}
 * @returns {Promise<{stream, facing, mirrored, width, height,
 *   stop:()=>void}>} mirrored reflects the track's actual facingMode
 *   when the browser reports one, else the requested facing.
 */
export async function startCamera(videoEl, opts = {}) {
  if (!videoEl) throw new TypeError('startCamera: videoEl is required');
  const facing = normalizeFacing(opts.facing ?? 'user');
  const width = opts.width ?? 1280;
  const height = opts.height ?? 720;
  const gum = opts.getUserMedia ??
    ((constraints) => {
      const md = globalThis.navigator?.mediaDevices;
      if (!md?.getUserMedia) {
        const err = new Error(
          'Camera unavailable: navigator.mediaDevices.getUserMedia missing ' +
          '(needs HTTPS or localhost, and a browser that allows camera here)',
        );
        err.name = 'NotSupportedError';
        throw err;
      }
      return md.getUserMedia(constraints);
    });

  const stopFirst = Boolean(opts.stopFirst ?? opts.flip);
  if (stopFirst) stopCamera(videoEl); // flip: release old camera first

  const attempts = [
    { video: { facingMode: { ideal: facing }, width: { ideal: width }, height: { ideal: height } }, audio: false },
    { video: { facingMode: { ideal: facing } }, audio: false },
    { video: true, audio: false },
  ];
  let stream = null;
  let lastErr = null;
  for (const constraints of attempts) {
    try {
      stream = await gum(constraints);
      break;
    } catch (err) {
      lastErr = err;
      if (err?.name === 'NotAllowedError' || err?.name === 'SecurityError') throw err;
      // OverconstrainedError / NotFoundError / etc: try looser constraints.
    }
  }
  if (!stream) throw lastErr ?? new Error('startCamera: getUserMedia failed');

  if (!stopFirst) stopCamera(videoEl); // acquire-first: release previous now
  videoEl.muted = true;
  videoEl.playsInline = true;
  videoEl.autoplay = true;
  videoEl.setAttribute?.('playsinline', '');
  videoEl.setAttribute?.('muted', '');
  videoEl.srcObject = stream;

  const track = stream.getVideoTracks?.()[0];
  const settings = track?.getSettings?.() ?? {};
  const actualFacing = settings.facingMode ? normalizeFacing(settings.facingMode) : facing;
  const mirrored = isMirroredFacing(actualFacing);
  if (videoEl.dataset) {
    videoEl.dataset.facing = actualFacing;
    videoEl.dataset.mirrored = String(mirrored);
  }
  if (opts.mirrorStyle !== false && videoEl.style) {
    videoEl.style.transform = mirrored ? 'scaleX(-1)' : '';
  }
  // iOS: first play() can reject/stall while the Start overlay covers the
  // video or before metadata arrives — retry when frames can actually
  // show, and never let a hung play() block camera start.
  if (videoEl.addEventListener) {
    const retry = () => { void ensureVideoPlaying(videoEl); };
    videoEl.addEventListener('loadedmetadata', retry, { once: true });
    videoEl.addEventListener('canplay', retry, { once: true });
  }
  await ensureVideoPlaying(videoEl);

  return {
    stream,
    facing: actualFacing,
    mirrored,
    width: settings.width ?? videoEl.videoWidth ?? null,
    height: settings.height ?? videoEl.videoHeight ?? null,
    stop: () => stopCamera(videoEl),
  };
}

/**
 * Flip front<->back. Returns the same shape as startCamera().
 * Stops the old stream before acquiring the new one, and concurrent
 * flips on the same element share the in-flight flip (a double-tap must
 * not run two getUserMedia calls and leak the overwritten stream).
 */
const flipInFlight = new WeakMap();
export function flipCamera(videoEl, currentFacing, opts = {}) {
  if (videoEl && flipInFlight.has(videoEl)) return flipInFlight.get(videoEl);
  const next = normalizeFacing(currentFacing) === 'user' ? 'environment' : 'user';
  const promise = startCamera(videoEl, { ...opts, facing: next, stopFirst: true });
  if (videoEl) {
    flipInFlight.set(videoEl, promise);
    const clear = () => { if (flipInFlight.get(videoEl) === promise) flipInFlight.delete(videoEl); };
    promise.then(clear, clear);
  }
  return promise;
}

/** Stop all tracks on the element and detach the stream. Safe to repeat. */
export function stopCamera(videoEl) {
  if (!videoEl) return;
  const stream = videoEl.srcObject;
  if (stream?.getTracks) {
    for (const track of stream.getTracks()) {
      try { track.stop(); } catch { /* already stopped */ }
    }
  }
  videoEl.srcObject = null;
  if (videoEl.style) videoEl.style.transform = '';
  if (videoEl.dataset) {
    delete videoEl.dataset.facing;
    delete videoEl.dataset.mirrored;
  }
}

/* ------------------------------------------------------------------ */
/* HandTracker                                                         */
/* ------------------------------------------------------------------ */

function emptySlot(slot) {
  return {
    slot,
    state: 'empty', // empty | active | coasting | reserved
    filters: null, // [21][{x:OneEuroFilter, y:OneEuroFilter}]
    filteredQ: null,
    velocitiesQ: null,
    rawStage: null,
    imageLandmarks: null,
    centroidQ: null,
    wristQ: null,
    centroidVelQ: { x: 0, y: 0 },
    handSizeQ: 0,
    hsFilter: new OneEuroFilter({ minCutoff: 0.7, beta: 2, dCutoff: 1.0 }),
    hsSlow: 0,
    hsSamples: [], // [{t, hsSlow}] trailing 1s for the peak floor
    label: null,
    score: 0,
    lastSeenMs: null,
    acquiredMs: null,
    lastDetectionIndex: null,
    jitterSamples: [],
    dropouts: [], // timestamps of lost transitions (trailing 2s)
    prevPluckStage: null, // {8:{x,y},12:{x,y}} half-lead, previous frame
    lastHand: null, // last emitted hand object (frozen while coasting)
    coastFired: false,
    pinch: {
      pinching: false, ratio: Infinity, candidateMs: 0,
      frozenOff: null, refractoryUntilMs: 0, pointStage: null,
    },
  };
}

function normalizeDetections(input) {
  if (!input) return [];
  // MediaPipe result object: {landmarks: [[...21],...], handedness: [[...]]}
  if (!Array.isArray(input) && Array.isArray(input.landmarks)) {
    return input.landmarks.map((landmarks, i) => ({
      landmarks,
      handedness: input.handedness?.[i] ?? input.handednesses?.[i] ?? null,
    }));
  }
  if (!Array.isArray(input)) return [];
  return input.map((det) => {
    if (Array.isArray(det)) return { landmarks: det, handedness: null };
    return { landmarks: det?.landmarks ?? det?.points ?? null, handedness: det?.handedness ?? det?.handednesses ?? null };
  }).filter((d) => Array.isArray(d.landmarks) && d.landmarks.length >= 21);
}

export class HandTracker {
  /**
   * @param {object} [opts]
   * @param {number} [opts.aspect=1] stage width/height (update on resize)
   * @param {number|null} [opts.videoAspect] video width/height for cover crop
   * @param {string} [opts.facing='user'] 'user' (mirrored) | 'environment'
   * @param {boolean} [opts.mirrored] overrides facing-derived mirroring
   * @param {number} [opts.leadMs] fixed prediction lead (default: adaptive)
   * @param {number} [opts.coastMs=120] lost-hand coast before cancel
   * @param {number} [opts.reserveMs=800] slot identity reservation
   */
  constructor(opts = {}) {
    this.aspect = finite(opts.aspect) && opts.aspect > 0 ? opts.aspect : 1;
    this.videoAspect = finite(opts.videoAspect) && opts.videoAspect > 0 ? opts.videoAspect : null;
    this.facing = normalizeFacing(opts.facing ?? 'user');
    this.mirrored = opts.mirrored ?? isMirroredFacing(this.facing);
    this.fixedLeadMs = finite(opts.leadMs) ? opts.leadMs : null;
    this.coastMs = opts.coastMs ?? TRACKING.pinch.coastMs;
    this.reserveMs = opts.reserveMs ?? TRACKING.pinch.reserveMs;
    this.slots = [emptySlot('A'), emptySlot('B')];
    this.inferEmaMs = 12;
    this.intervalEmaMs = 33;
    this.leadMs = this.fixedLeadMs ?? computeLeadMs(this.inferEmaMs, this.intervalEmaMs);
    this._lastUpdateMs = null;
    // detectFrame plumbing
    this.landmarker = null;
    this.video = null;
    this.delegate = null;
    this._fallbackToCpu = null;
    this._triedCpuFallback = false;
    this._lastVideoTime = -1;
    this._lastDetectTs = 0;
  }

  setAspect(aspect, videoAspect) {
    if (finite(aspect) && aspect > 0) this.aspect = aspect;
    if (videoAspect !== undefined) {
      this.videoAspect = finite(videoAspect) && videoAspect > 0 ? videoAspect : null;
    }
  }

  /** Change camera facing. Identity across a flip is meaningless: resets. */
  setFacing(facing) {
    const next = normalizeFacing(facing);
    if (next === this.facing && this.mirrored === isMirroredFacing(next)) return;
    this.facing = next;
    this.mirrored = isMirroredFacing(next);
    this.reset();
  }

  setMirrored(mirrored) {
    if (Boolean(mirrored) === this.mirrored) return;
    this.mirrored = Boolean(mirrored);
    this.reset();
  }

  reset() {
    this.slots = [emptySlot('A'), emptySlot('B')];
    this._lastUpdateMs = null;
    this._lastVideoTime = -1;
  }

  /** Attach a loaded landmarker + video for detectFrame()/detectFrameAsync(). */
  attach({ landmarker, video, delegate = null, fallbackToCpu = null } = {}) {
    this.landmarker = landmarker ?? null;
    this.video = video ?? null;
    this.delegate = delegate;
    this._fallbackToCpu = fallbackToCpu;
    this._triedCpuFallback = false;
    this._lastVideoTime = -1;
    return this;
  }

  /**
   * Run inference on the newest video frame and update(). Returns null when
   * there is no new frame (readyState < 2 or currentTime unchanged) so the
   * caller can skip rendering work. Timestamps are monotonic-guarded.
   */
  detectFrame(nowMs) {
    if (!this.landmarker || !this.video) {
      throw new Error('HandTracker.detectFrame: attach({landmarker, video}) first');
    }
    const video = this.video;
    if ((video.readyState ?? 0) < 2) return null;
    if (video.currentTime === this._lastVideoTime) return null;
    this._lastVideoTime = video.currentTime;
    const now = finite(nowMs) ? nowMs : performance.now();
    const ts = Math.max(now, this._lastDetectTs + 1);
    this._lastDetectTs = ts;
    const t0 = performance.now();
    const result = this.landmarker.detectForVideo(video, ts);
    const inferMs = performance.now() - t0;
    if (video.videoWidth && video.videoHeight) {
      this.videoAspect = video.videoWidth / video.videoHeight;
    }
    return this.update(result, now, { inferMs });
  }

  /** detectFrame with one GPU->CPU recreation if inference throws. */
  async detectFrameAsync(nowMs) {
    try {
      return this.detectFrame(nowMs);
    } catch (err) {
      if (this.delegate === 'GPU' && this._fallbackToCpu && !this._triedCpuFallback) {
        this._triedCpuFallback = true;
        console.warn('[AirHarp] GPU detectForVideo failed, recreating as CPU', err);
        const swapped = await this._fallbackToCpu();
        this.landmarker = swapped.landmarker;
        this.delegate = swapped.delegate;
        this._lastVideoTime = -1;
        return this.detectFrame(nowMs);
      }
      throw err;
    }
  }

  _expireStaleSlots(now, lostEvents) {
    for (const slot of this.slots) {
      if (slot.state === 'empty' || slot.lastSeenMs === null) continue;
      const sinceSeen = now - slot.lastSeenMs;
      if (slot.state === 'active' && sinceSeen > this.coastMs) {
        slot.state = 'coasting'; // will be handled below in same pass
      }
      if ((slot.state === 'coasting') && sinceSeen > this.coastMs && !slot.coastFired) {
        slot.coastFired = true;
        slot.state = 'reserved';
        const wasPinching = slot.pinch.pinching;
        if (wasPinching) {
          slot.pinch.refractoryUntilMs = now + TRACKING.pinch.refractoryMs;
        }
        slot.pinch.pinching = false;
        slot.pinch.candidateMs = 0;
        slot.pinch.frozenOff = null;
        slot.prevPluckStage = null;
        lostEvents.push({
          slot: slot.slot,
          wasPinching,
          cancelled: wasPinching, // preview cancels; NEVER anchors (TC-57)
          pinchPoint: slot.pinch.pointStage,
          lastSeenMs: slot.lastSeenMs,
        });
      }
      if (slot.state === 'reserved' && sinceSeen > this.reserveMs) {
        const keep = slot.slot;
        Object.assign(slot, emptySlot(keep));
      }
    }
  }

  _initFilters(slot, qLandmarks) {
    slot.filters = qLandmarks.map((p, i) => {
      const params = landmarkParams(i);
      const fx = new OneEuroFilter(params); fx.snap(p.x);
      const fy = new OneEuroFilter(params); fy.snap(p.y);
      return { x: fx, y: fy };
    });
    slot.filteredQ = qLandmarks.map((p) => ({ ...p }));
    slot.velocitiesQ = qLandmarks.map(() => ({ x: 0, y: 0 }));
  }

  _pinchRatioQ(slot, qLandmarks, now) {
    const hsRaw = handSizeOf(qLandmarks);
    // Slow hand-size filter + trailing peak floor (foreshortening guard).
    const dtSec = slot.lastSeenMs === null ? 1 / 30 : clamp((now - slot.lastSeenMs) / 1000, 0.004, 0.1);
    slot.hsSlow = slot.hsFilter.value === null
      ? slot.hsFilter.snap(hsRaw)
      : slot.hsFilter.filter(hsRaw, dtSec);
    slot.hsSamples.push({ t: now, hs: slot.hsSlow });
    slot.hsSamples = slot.hsSamples.filter((s) => now - s.t <= 1000);
    const hsPeak = Math.max(...slot.hsSamples.map((s) => s.hs), slot.hsSlow);
    const denominator = Math.max(slot.hsSlow, 0.78 * hsPeak);
    slot.handSizeQ = slot.hsSlow;
    if (slot.hsSlow < TRACKING.pinch.minHandSizeQ || denominator <= 1e-9) return Infinity;
    const tipDist = Math.hypot(
      qLandmarks[4].x - qLandmarks[8].x,
      qLandmarks[4].y - qLandmarks[8].y,
    );
    return tipDist / denominator;
  }

  /**
   * Feed one inference result. Accepts a MediaPipe result object
   * ({landmarks, handedness}) or an array of hands (landmark arrays or
   * {landmarks, handedness}). Landmarks are raw image coordinates.
   *
   * @param {*} detections
   * @param {number} [nowMs] monotonic ms (performance.now()-like)
   * @param {{inferMs?:number}} [opts] measured detectForVideo duration
   * @returns {{hands:Array, lost:Array, leadMs:number, inferEmaMs:number,
   *   intervalEmaMs:number, timestampMs:number, mirrored:boolean,
   *   facing:string, confidence:number}}
   *   hands: active + coasting (<=120ms) hands, sorted slot A then B.
   *   lost: slots whose coast just expired this frame; if wasPinching the
   *   preview must CANCEL (cancelled:true), never anchor.
   */
  update(detections, nowMs, opts = {}) {
    const now = finite(nowMs) ? nowMs : performance.now();
    const frameDtMs = this._lastUpdateMs === null ? 33 : Math.max(0, now - this._lastUpdateMs);
    if (this._lastUpdateMs !== null && frameDtMs > 0 && frameDtMs < 1000) {
      this.intervalEmaMs = lerp(this.intervalEmaMs, frameDtMs, 0.15);
    }
    if (finite(opts.inferMs)) {
      this.inferEmaMs = lerp(this.inferEmaMs, opts.inferMs, 0.15);
    }
    this.leadMs = this.fixedLeadMs ?? computeLeadMs(this.inferEmaMs, this.intervalEmaMs);
    this._lastUpdateMs = now;

    const lostEvents = [];
    this._expireStaleSlots(now, lostEvents);

    // Normalise detections into stage + q space.
    let dets = normalizeDetections(detections).map((det, index) => {
      const imageLandmarks = det.landmarks.map((p) => ({ ...p }));
      const stage = det.landmarks.map((p) => imageToStage(p, {
        mirrored: this.mirrored, videoAspect: this.videoAspect, aspect: this.aspect,
      }));
      const q = stage.map((p) => stageToQ(p, this.aspect));
      const { label, score } = handednessOf(det);
      return {
        index, imageLandmarks, stage, q, label, score,
        centroid: palmCentroid(q),
        wrist: q[0],
        handSize: handSizeOf(q),
      };
    }).filter((d) => d.centroid);
    dets = dedupeDetections(dets).slice(0, 2);

    // Match to occupied slots; unmatched detections take free slots.
    const occupied = this.slots.filter((s) => s.state !== 'empty');
    const match = matchSlots(
      dets,
      occupied.map((s) => {
        const dtMs = s.lastSeenMs === null ? 0 : now - s.lastSeenMs;
        const dtCapSec = Math.min(dtMs, 200) / 1000;
        return {
          slot: s.slot,
          centroid: s.centroidQ,
          predictedCentroid: s.centroidQ ? {
            x: s.centroidQ.x + s.centroidVelQ.x * dtCapSec,
            y: s.centroidQ.y + s.centroidVelQ.y * dtCapSec,
          } : null,
          wrist: s.wristQ,
          handSize: s.hsSlow || s.handSizeQ,
          label: s.label,
          pinching: s.pinch.pinching,
          lastDetectionIndex: s.lastDetectionIndex,
          dtSinceSeenMs: dtMs,
        };
      }),
    );
    const detToSlot = new Map();
    for (const a of match.assignments) detToSlot.set(a.detectionIndex, occupied[a.slotIndex]);
    const freeSlots = this.slots
      .filter((s) => s.state === 'empty' || !occupied.includes(s) ||
        (s.state === 'reserved' && ![...detToSlot.values()].includes(s)))
      .filter((s) => ![...detToSlot.values()].includes(s))
      .sort((a, b) => {
        const rank = (s) => (s.state === 'empty' ? 0 : 1);
        return rank(a) - rank(b) || (a.lastSeenMs ?? 0) - (b.lastSeenMs ?? 0);
      });
    for (const di of match.unmatchedDetections) {
      const slot = freeSlots.shift();
      if (slot) detToSlot.set(di, slot);
    }

    const hands = [];
    const seenSlots = new Set();

    for (const [di, slot] of [...detToSlot.entries()].sort((a, b) => a[0] - b[0])) {
      const det = dets[di];
      seenSlots.add(slot);
      const wasCoasting = slot.state === 'coasting';
      const wasReserved = slot.state === 'reserved';
      const gapMs = slot.lastSeenMs === null ? Infinity : now - slot.lastSeenMs;
      const isNew = slot.state === 'empty' || !slot.filters;
      let justAcquired = false;

      // Coast-resume with fingers now open = release at the frozen point.
      let coastRelease = false;
      const frozenPinchPoint = slot.pinch.pointStage;
      if (wasCoasting && slot.pinch.pinching) {
        const rawRatio = (() => {
          const denom = Math.max(slot.hsSlow, 1e-9);
          return Math.hypot(det.q[4].x - det.q[8].x, det.q[4].y - det.q[8].y) / denom;
        })();
        if (rawRatio > (slot.pinch.frozenOff ?? pinchThresholdsForHandSize(slot.hsSlow).offThreshold)) {
          coastRelease = true;
        }
      }

      // Filtering: snap on acquire / long gap / teleport, else One-Euro.
      const rawCentroid = det.centroid;
      const teleport = slot.centroidQ &&
        Math.hypot(rawCentroid.x - slot.centroidQ.x, rawCentroid.y - slot.centroidQ.y) > 0.25;
      if (isNew || gapMs > 120 || teleport) {
        this._initFilters(slot, det.q);
        justAcquired = true;
        slot.acquiredMs = now;
        slot.prevPluckStage = null;
        slot.hsFilter.reset();
        slot.hsSamples = [];
        if (isNew || gapMs > this.reserveMs) {
          slot.pinch = emptySlot(slot.slot).pinch;
        }
      } else {
        const dtSec = clamp(gapMs / 1000, 0.004, 0.100);
        slot.filteredQ = det.q.map((p, i) => ({
          x: slot.filters[i].x.filter(p.x, dtSec),
          y: slot.filters[i].y.filter(p.y, dtSec),
        }));
        slot.velocitiesQ = slot.filters.map((f) => ({ x: f.x.velocity, y: f.y.velocity }));
      }
      if (justAcquired) slot.velocitiesQ = det.q.map(() => ({ x: 0, y: 0 }));

      slot.state = 'active';
      slot.coastFired = false;
      slot.centroidQ = palmCentroid(slot.filteredQ);
      slot.wristQ = slot.filteredQ[0];
      slot.centroidVelQ = {
        x: CENTROID_INDICES.reduce((s, i) => s + slot.velocitiesQ[i].x, 0) / CENTROID_INDICES.length,
        y: CENTROID_INDICES.reduce((s, i) => s + slot.velocitiesQ[i].y, 0) / CENTROID_INDICES.length,
      };
      slot.label = det.label;
      slot.score = det.score;
      slot.lastDetectionIndex = di;
      slot.rawStage = det.stage;
      slot.imageLandmarks = det.imageLandmarks;

      // Jitter proxy: |rawCentroid - filteredCentroid| trailing 30 frames.
      slot.jitterSamples.push(
        Math.hypot(rawCentroid.x - slot.centroidQ.x, rawCentroid.y - slot.centroidQ.y),
      );
      if (slot.jitterSamples.length > 30) slot.jitterSamples.shift();

      // Pinch state machine on filtered landmarks (never predicted).
      const ratio = this._pinchRatioQ(slot, slot.filteredQ, now);
      const thresholds = pinchThresholdsForHandSize(slot.hsSlow);
      const pinch = slot.pinch;
      pinch.ratio = ratio;
      let justStarted = false;
      let justReleased = false;
      if (coastRelease) {
        pinch.pinching = false;
        pinch.candidateMs = 0;
        pinch.frozenOff = null;
        pinch.refractoryUntilMs = now + TRACKING.pinch.refractoryMs;
        justReleased = true;
      } else if (pinch.pinching) {
        if (ratio > (pinch.frozenOff ?? thresholds.offThreshold)) {
          pinch.pinching = false;
          pinch.candidateMs = 0;
          pinch.frozenOff = null;
          pinch.refractoryUntilMs = now + TRACKING.pinch.refractoryMs;
          justReleased = true;
        }
      } else if (ratio < thresholds.onThreshold && now >= pinch.refractoryUntilMs) {
        // Confirm: accumulate frame time below ON (40ms). Coast-resume
        // while pinching never reaches here (pinching stayed true).
        // A >100ms gap is absence, not held time: it adds nothing.
        pinch.candidateMs += frameDtMs <= 100 ? frameDtMs : 0;
        if (pinch.candidateMs >= TRACKING.pinch.confirmMs) {
          pinch.pinching = true;
          pinch.candidateMs = 0;
          pinch.frozenOff = thresholds.offThreshold; // freeze release rule
          justStarted = true;
        }
      } else {
        pinch.candidateMs = 0;
      }

      // Stage-space outputs.
      const filteredStage = slot.filteredQ.map((p) => qToStage(p, this.aspect));
      const predictedQ = predictLandmarks(slot.filteredQ, slot.velocitiesQ, this.leadMs);
      const landmarks = predictedQ.map((p) => qToStage(p, this.aspect));
      const halfLeadMs = Math.min(this.leadMs / 2, TRACKING.predict.pluckLeadCapMs);
      const halfLeadQ = predictLandmarks(slot.filteredQ, slot.velocitiesQ, halfLeadMs, {
        dispCapQ: TRACKING.predict.pluckDispCapQ,
      });
      const halfLeadLandmarks = halfLeadQ.map((p) => qToStage(p, this.aspect));
      const pinchPoint = {
        x: (landmarks[4].x + landmarks[8].x) / 2,
        y: (landmarks[4].y + landmarks[8].y) / 2,
      };
      const filteredPinchPoint = {
        x: (filteredStage[4].x + filteredStage[8].x) / 2,
        y: (filteredStage[4].y + filteredStage[8].y) / 2,
      };
      const anchorPoint = coastRelease && frozenPinchPoint ? frozenPinchPoint : {
        x: (halfLeadLandmarks[4].x + halfLeadLandmarks[8].x) / 2,
        y: (halfLeadLandmarks[4].y + halfLeadLandmarks[8].y) / 2,
      };
      pinch.pointStage = pinch.pinching || justReleased ? anchorPoint : filteredPinchPoint;

      const fingertipsPluck = {};
      for (const idx of [8, 12]) {
        fingertipsPluck[idx] = {
          prev: justAcquired || wasCoasting || wasReserved
            ? null
            : slot.prevPluckStage?.[idx] ?? null,
          curr: halfLeadLandmarks[idx],
        };
      }
      slot.prevPluckStage = { 8: halfLeadLandmarks[8], 12: halfLeadLandmarks[12] };

      const ageMs = slot.acquiredMs === null ? 0 : now - slot.acquiredMs;
      const jitterRms = slot.jitterSamples.length
        ? Math.sqrt(slot.jitterSamples.reduce((s, v) => s + v * v, 0) / slot.jitterSamples.length)
        : 0;
      slot.dropouts = slot.dropouts.filter((t) => now - t <= 2000);
      const confidence = clamp(
        0.35 * clamp(ageMs / 1200, 0, 1) +
        0.35 * clamp(1 - (jitterRms - 0.003) / 0.009, 0, 1) +
        0.15 * (slot.hsSlow >= 0.07 && slot.hsSlow <= 0.34 ? 1 : 0.4) +
        0.15 * clamp(1 - slot.dropouts.length / 3, 0, 1),
        0, 1,
      );

      const hand = {
        slot: slot.slot,
        state: 'active',
        present: true,
        coasting: false,
        lost: false,
        justAcquired,
        landmarks,
        filteredLandmarks: filteredStage,
        halfLeadLandmarks,
        rawLandmarks: det.stage,
        imageLandmarks: det.imageLandmarks,
        pinchPoint,
        filteredPinchPoint,
        anchorPoint,
        pinch: {
          pinching: pinch.pinching,
          ratio,
          point: pinchPoint,
          filteredPoint: filteredPinchPoint,
          anchorPoint,
          justStarted,
          justReleased,
          lost: false,
          coasting: false,
          onThreshold: thresholds.onThreshold,
          offThreshold: pinch.frozenOff ?? thresholds.offThreshold,
        },
        fingertipsPluck,
        centroid: qToStage(slot.centroidQ, this.aspect),
        handSizeQ: slot.hsSlow,
        handedness: { label: det.label, score: det.score },
        confidence,
        jitterRmsQ: jitterRms,
        ageMs,
        lastSeenMs: now,
        alpha: 1,
      };
      slot.lastSeenMs = now;
      slot.lastHand = hand;
      hands.push(hand);
    }

    // Unmatched occupied slots: coast (frozen) up to coastMs.
    for (const slot of this.slots) {
      if (seenSlots.has(slot) || slot.state === 'empty' || slot.state === 'reserved') continue;
      if (slot.state === 'active') {
        slot.state = 'coasting';
        slot.dropouts.push(now);
        slot.prevPluckStage = null;
      }
      const sinceSeen = now - (slot.lastSeenMs ?? now);
      if (sinceSeen <= this.coastMs && slot.lastHand) {
        const frozen = slot.lastHand;
        hands.push({
          ...frozen,
          state: 'coasting',
          present: false,
          coasting: true,
          lost: true,
          justAcquired: false,
          alpha: clamp(1 - sinceSeen / 150, 0, 1),
          pinch: {
            ...frozen.pinch,
            justStarted: false,
            justReleased: false, // lost != released: never anchor from coast
            lost: true,
            coasting: true,
          },
          fingertipsPluck: {
            8: { prev: null, curr: frozen.halfLeadLandmarks[8] },
            12: { prev: null, curr: frozen.halfLeadLandmarks[12] },
          },
        });
      }
    }

    hands.sort((a, b) => a.slot.localeCompare(b.slot));
    const activeConf = hands.filter((h) => h.present).map((h) => h.confidence);
    return {
      hands,
      lost: lostEvents,
      leadMs: this.leadMs,
      inferEmaMs: this.inferEmaMs,
      intervalEmaMs: this.intervalEmaMs,
      timestampMs: now,
      mirrored: this.mirrored,
      facing: this.facing,
      confidence: activeConf.length ? Math.min(...activeConf) : 0,
    };
  }

  /** Alias matching the piece-tracking pipeline naming. */
  push(detections, nowMs, opts) {
    return this.update(detections, nowMs, opts);
  }
}
