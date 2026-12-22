// AirHarp open-palm damp detection — pure, unit-testable (piece-music §4).
//
// Two layers:
//   1. Pure pose tests: fingerExtension / openPalmScore / isOpenPalm
//      (P1-P10). Aspect correction first: x is multiplied by aspect (w/h)
//      before any distance, so ratios hold on a tall phone.
//   2. PalmDampDetector: per-hand hold/guard state machine with an
//      injected clock. Hard to trigger by accident by design — splay
//      defence (P6/P7), stillness, 280 ms hold, guards G1-G5, cooldown,
//      pose-exit re-arm. One detector per hand; either hand can damp.
//
// Landmarks: MediaPipe 21 points, {x, y} (or [x, y]) in 0..1 stage units.
// NaN / degenerate input => safe false/0/null, never throws.

/* ------------------------------------------------------------------ */
/* Pure pose detection                                                 */
/* ------------------------------------------------------------------ */

const FINGERS = {
  index: { mcp: 5, pip: 6, dip: 7, tip: 8 },
  middle: { mcp: 9, pip: 10, dip: 11, tip: 12 },
  ring: { mcp: 13, pip: 14, dip: 15, tip: 16 },
  pinky: { mcp: 17, pip: 18, dip: 19, tip: 20 },
};
// Thumb straightness is measured 2->4 over segments 2-3, 3-4 (P4).
const THUMB = { mcp: 2, pip: 3, dip: 3, tip: 4 };

function toXY(p) {
  if (!p) return null;
  const x = Array.isArray(p) ? Number(p[0]) : Number(p.x);
  const y = Array.isArray(p) ? Number(p[1]) : Number(p.y);
  return Number.isFinite(x) && Number.isFinite(y) ? { x, y } : null;
}

/** Validate + aspect-correct landmarks. Returns corrected points or null. */
function corrected(landmarks, aspect) {
  if (!Array.isArray(landmarks) || landmarks.length < 21) return null;
  const a = Number(aspect);
  const scaleX = Number.isFinite(a) && a > 0 ? a : 1;
  const pts = [];
  for (let i = 0; i < 21; i++) {
    const p = toXY(landmarks[i]);
    if (!p) return null;
    pts.push({ x: p.x * scaleX, y: p.y, rawX: p.x, rawY: p.y });
  }
  return pts;
}

function dist(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

/**
 * Per-finger extension measures, or null on degenerate input.
 * straightness ~0.92-1.00 straight, <0.75 curled.
 * reach = wrist->tip / handSize (handSize = dist(wrist, middle MCP)).
 * @returns {{handSize:number, pinchRatio:number,
 *   index:{straightness:number,reach:number}, middle:object,
 *   ring:object, pinky:object, thumb:object} | null}
 */
export function fingerExtension(landmarks, aspect = 1) {
  const pts = corrected(landmarks, aspect);
  if (!pts) return null;
  const handSize = dist(pts[0], pts[9]);
  if (!(handSize > 1e-9)) return null;
  const measure = ({ mcp, pip, dip, tip }) => {
    const segments = dist(pts[mcp], pts[pip]) + dist(pts[pip], pts[dip])
      + (dip === tip ? 0 : dist(pts[dip], pts[tip]));
    return {
      straightness: segments > 1e-9 ? dist(pts[mcp], pts[tip]) / segments : 0,
      reach: dist(pts[0], pts[tip]) / handSize,
    };
  };
  return {
    handSize,
    pinchRatio: dist(pts[4], pts[8]) / handSize,
    index: measure(FINGERS.index),
    middle: measure(FINGERS.middle),
    ring: measure(FINGERS.ring),
    pinky: measure(FINGERS.pinky),
    thumb: measure(THUMB),
  };
}

/** All P1-P10 margins as ratios (≥1 = pass), or null on degenerate input. */
function palmMargins(landmarks, aspect) {
  const pts = corrected(landmarks, aspect);
  const ext = fingerExtension(landmarks, aspect);
  if (!pts || !ext) return null;
  const hs = ext.handSize;
  const gaps = [[8, 12], [12, 16], [16, 20]]
    .map(([a, b]) => dist(pts[a], pts[b]) / hs);
  const inFrame = pts.every(
    (p) => p.rawX >= 0.02 && p.rawX <= 0.98 && p.rawY >= 0.02 && p.rawY <= 0.98);
  return {
    ext,
    inFrame,
    sizeOk: hs >= 0.08 && hs <= 0.45,
    ratios: [
      ext.index.straightness / 0.88, // P1
      ext.middle.straightness / 0.88,
      ext.ring.straightness / 0.88,
      ext.pinky.straightness / 0.85, // P2
      ext.index.reach / 1.50, // P3
      ext.middle.reach / 1.65,
      ext.ring.reach / 1.50,
      ext.pinky.reach / 1.30,
      ext.thumb.straightness / 0.85, // P4
      (dist(pts[4], pts[17]) / hs) / 0.85, // P5 thumb spread
      (dist(pts[8], pts[20]) / hs) / 1.05, // P6 splay (key defence)
      ...gaps.map((g) => g / 0.28), // P7 adjacent fingertip gaps
      ext.pinchRatio / 0.75, // P8 not pinching (must be > 0.75)
    ],
  };
}

/**
 * Open-palm margin score 0..1 for QA debug overlay: 1 = qualifies
 * (P1-P10 all pass), lower = weakest margin ratio. 0 on degenerate
 * input, out-of-frame hand, or handSize outside 0.08..0.45.
 */
export function openPalmScore(landmarks, aspect = 1) {
  const m = palmMargins(landmarks, aspect);
  if (!m || !m.inFrame || !m.sizeOk) return 0;
  return Math.min(1, Math.max(0, Math.min(...m.ratios)));
}

/** True iff the pose passes all of P1-P10 (piece-music §4.1). */
export function isOpenPalm(landmarks, aspect = 1) {
  const m = palmMargins(landmarks, aspect);
  if (!m || !m.inFrame || !m.sizeOk) return false;
  // P8 is strict (>0.75); the rest are >=. Ratio form covers both to
  // within float equality on P8, so check pinch explicitly.
  return m.ext.pinchRatio > 0.75 && m.ratios.every((r) => r >= 1);
}

/* ------------------------------------------------------------------ */
/* Hold / guard state machine                                          */
/* ------------------------------------------------------------------ */

const CENTRE_IDX = [0, 5, 9, 13, 17];
const TIP_IDX = [4, 8, 12, 16, 20];

function centreAndTips(landmarks, aspect) {
  const pts = corrected(landmarks, aspect);
  if (!pts) return null;
  const handSize = dist(pts[0], pts[9]);
  if (!(handSize > 1e-9)) return null;
  const centre = CENTRE_IDX.reduce(
    (acc, i) => ({ x: acc.x + pts[i].x / CENTRE_IDX.length, y: acc.y + pts[i].y / CENTRE_IDX.length }),
    { x: 0, y: 0 });
  return { centre, tips: TIP_IDX.map((i) => pts[i]), handSize };
}

/**
 * Per-hand open-palm damp detector (piece-music §4.2).
 *
 * update({landmarks, aspect, nowMs, pinching, previewActive,
 *         eitherPinching, lastPluckAtMs, lastAnchorAtMs, audible})
 *   -> {candidate, holdProgress, justDamped, qualifying, score}
 *
 * Guards (candidate suppressed/reset while any is true):
 *   G1 this hand pinching; G2 either hand pinching / preview active;
 *   G3 pluck within 450 ms; G4 anchor within 600 ms; G5 hand lost.
 * Fire once after a still 280 ms hold, 900 ms cooldown, re-arm only
 * after the pose exits for >=200 ms. audible===false fires the visual
 * signal without consuming the cooldown (still one fire per hold).
 */
export class PalmDampDetector {
  constructor(opts = {}) {
    this.holdMs = opts.holdMs ?? 280;
    this.cooldownMs = opts.cooldownMs ?? 900;
    this.pluckGuardMs = opts.pluckGuardMs ?? 450;
    this.anchorGuardMs = opts.anchorGuardMs ?? 600;
    this.reset();
  }

  reset() {
    this._holdStart = null;
    this._samples = []; // {t, qualifying} within current hold
    this._lastQualifyingAt = null;
    this._prev = null; // {t, centre, tips, handSize}
    this._cooldownUntil = -Infinity;
    this._needsExit = false;
    this._exitSince = null;
  }

  _resetHold() {
    this._holdStart = null;
    this._samples = [];
    this._lastQualifyingAt = null;
  }

  update(input = {}) {
    const nowMs = Number(input.nowMs);
    const now = Number.isFinite(nowMs) ? nowMs : 0;
    const aspect = input.aspect ?? 1;
    const landmarks = input.landmarks ?? null;
    const score = landmarks ? openPalmScore(landmarks, aspect) : 0;
    const qualifying = landmarks ? isOpenPalm(landmarks, aspect) : false;

    // Pose-exit re-arm tracking uses the raw pose, guards aside.
    // Hand lost (G5) counts as exit: leave frame to re-arm is allowed.
    if (this._needsExit) {
      if (!qualifying) {
        if (this._exitSince === null) this._exitSince = now;
        if (now - this._exitSince >= 200) {
          this._needsExit = false;
          this._exitSince = null;
        }
      } else {
        this._exitSince = null;
      }
    }

    const lastPluck = input.lastPluckAtMs ?? input.lastPluckMs ?? null;
    const lastAnchor = input.lastAnchorAtMs ?? input.lastAnchorMs ?? null;
    const suppressed = Boolean(
      input.pinching // G1
      || input.eitherPinching || input.anyPinching || input.otherPinching // G2
      || input.previewActive // G2
      || input.suppressed
      || (lastPluck !== null && now - lastPluck < this.pluckGuardMs) // G3
      || (lastAnchor !== null && now - lastAnchor < this.anchorGuardMs), // G4
    );

    // Stillness: centre <0.35 handSizes/s, fingertips <0.8 handSizes/s.
    const geom = landmarks ? centreAndTips(landmarks, aspect) : null;
    let still = true;
    if (geom && this._prev) {
      const dt = (now - this._prev.t) / 1000;
      if (dt > 0.2) {
        still = false; // long tracking gap: cannot verify stillness/hold
        this._resetHold();
      } else if (dt > 0) {
        const hs = geom.handSize;
        const centreSpeed = dist(geom.centre, this._prev.centre) / hs / dt;
        const tipSpeed = Math.max(
          ...geom.tips.map((tip, i) => dist(tip, this._prev.tips[i]) / hs / dt));
        still = centreSpeed < 0.35 && tipSpeed < 0.8;
      }
    }
    this._prev = geom ? { t: now, ...geom } : null;

    if (suppressed || !landmarks || this._needsExit || now < this._cooldownUntil) {
      this._resetHold();
      return { candidate: false, holdProgress: 0, justDamped: false, qualifying, score };
    }

    if (!qualifying || !still) {
      // Tolerate a brief dropout: <=70 ms non-qualifying gap, >=80%
      // qualifying samples across the window, final sample qualifies.
      // Movement (not still) is not a dropout — it resets the hold.
      if (!still) {
        this._resetHold();
      } else if (this._holdStart !== null) {
        if (this._lastQualifyingAt !== null && now - this._lastQualifyingAt > 70) {
          this._resetHold();
        } else {
          this._samples.push({ t: now, qualifying: false });
        }
      }
      return {
        candidate: this._holdStart !== null,
        holdProgress: this._holdStart !== null
          ? Math.min(1, (now - this._holdStart) / this.holdMs) : 0,
        justDamped: false, qualifying, score,
      };
    }

    // Qualifying + still.
    if (this._holdStart === null) {
      this._holdStart = now;
      this._samples = [];
    } else if (this._lastQualifyingAt !== null
        && now - this._lastQualifyingAt > 70
        && this._samples.some((s) => !s.qualifying && s.t > this._lastQualifyingAt)) {
      // A recorded dropout gap longer than 70 ms breaks the hold; restart here.
      this._holdStart = now;
      this._samples = [];
    }
    this._samples.push({ t: now, qualifying: true });
    this._lastQualifyingAt = now;

    const heldMs = now - this._holdStart;
    const qualFraction = this._samples.filter((s) => s.qualifying).length
      / this._samples.length;
    if (heldMs >= this.holdMs && qualFraction >= 0.8) {
      this._resetHold();
      this._needsExit = true;
      this._exitSince = null;
      // Silent fire: visual only, cooldown not consumed (§4.2).
      this._cooldownUntil = input.audible === false ? now : now + this.cooldownMs;
      return { candidate: false, holdProgress: 1, justDamped: true, qualifying, score };
    }
    return {
      candidate: true,
      holdProgress: Math.min(1, heldMs / this.holdMs),
      justDamped: false, qualifying, score,
    };
  }
}

/** Spec name alias (piece-music §4.2 calls it PalmDampTracker). */
export const PalmDampTracker = PalmDampDetector;

export default PalmDampDetector;
