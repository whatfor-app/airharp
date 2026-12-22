// AirHarp — interaction finite-state machine. Pure, no DOM/WebAudio.
// Implements research/piece-strings.md §4-§8. The one-sentence model:
//   one pinch = edit an existing string (grab endpoint / stretch the
//   middle rubber-band style), two pinches = create.
//   Mid-string pinch GRABS IMMEDIATELY (.5): any drag stretches with
//   live pitch; holding still never deletes. Delete is endpoint
//   pinch-hold (still, ~1s) or Undo/Clear only.
//
// The controller MUTATES the StringModel it is given (anchors, moves
// endpoints, deletes) and emits intents through callbacks for the
// integrator's audio/render/hint layers. Do NOT re-add a string in
// onAnchor or re-delete in onDelete — they are notifications, the model
// is already updated when they fire.
//
// Feed it once per frame:
//   controller.update(hands, now, { aspect, inputMode })
//   // or controller.update({ hands, now, aspect, inputMode })
// hands is an array of 2 pinch states (either may be null/missing):
//   { pinching, point:{x,y}, justStarted, justReleased, lost, speed }
// `point` is the pinch midpoint in normalised stage space; `speed` is the
// pinch-point speed in short-side units/second (ss/s, see distSs) — the
// alias `speedSs` is also accepted, and if neither is given the speed is
// derived from point movement between frames. `lost` means no usable
// landmarks this frame: lost is a CANCEL, never a commit (a released
// pinch anchors/commits, a lost hand reverts/discards). Edge flags are
// inferred from pinching transitions if the integrator omits them.
// Optional per-hand extras: `lastPluckAt` (ms) or `pluckedRecently`
// (bool) feed the post-pluck delete block; or call notePluck(hand, now).
// `aspect` is stage width/height in px (resize-safe; default 1).
// `inputMode` is 'hand' (default), 'touch' or 'mouse' (touch/mouse get
// the larger hit radii; a mouse is a single pointer so it can grab /
// delete / pluck-drag but not two-pinch create), or 'demo' (synthetic
// hands: two-pinch create only — a single demo pinch never arms grab or
// delete, piece-strings §6.5/§9.3).
//
// States: idle -> creating | grab-candidate -> grabbing |
//         delete-candidate -> delete-hold | inert-pinch -> idle.
// A pinch that cannot start a gesture (second pinch after the confirm
// window, the hand left holding after an anchor/delete, a cancelled
// delete...) is "spent": it must fully release before it can start
// anything. That is what stops a stale held pinch spawning a string.
//
// Callbacks (all optional; payloads always carry `now`):
//   onPreview({active:true, kind:'create'|'grab', a, b, lengthNorm,
//              tension, tooShort, anchorPoint, anchorHand, string?, end?})
//   onPreviewEnd({active:false, kind, reason, string?})
//   onAnchor({string, a, b, lengthNorm, degree, releasedHand, velocity})
//   onDiscard({a, b, lengthNorm, reason:'too-short'})
//   onGrabCandidate({string, end, point, distanceSs, hand})
//   onGrabStart({string, end, point, originalPoint, hand})
//   onGrabMove({string, end, point, fixedPoint, lengthNorm, tension,
//               tooShort, hand})        // + onPreview kind:'grab'
//   onGrabCommit({string, end, point, originalPoint, movedSs, lengthNorm,
//                 degree, shouldSound, velocity, suppressUntil, hand})
//   onGrabRevert({string, end, from, to, reason:'too-short'|'lost'|
//                 'system', durationMs, hand})  // model already restored;
//                 // durationMs is for a renderer tween of the ghost
//   onGrabCancel({string, end, reason:'released-before-confirm'|'lost'|
//                 'converted-to-create'|'system'|'string-gone', hand})
//   onDeleteCandidate({string, t, point, hand})
//   onDeleteProgress({string, progress:0..1, point, t, phase, hand})
//   onDelete({string, snapshot, point, t, velocity, hand})
//   onDeleteCancel({string, reason:'released'|'lost'|'drift'|
//                   'off-string'|'moved'|'converted-to-create'|
//                   'converted-to-stretch'|'system'|'string-gone', hand})
//   onStretchCandidate({string, t, point, distanceSs, hand})
//   onStretchStart({string, t, point, hand})  // pull confirmed
//   onStretchMove({string, t, point, ratio, tension, bendSemitones,
//                  velocity, hand})
//   onStretchRelease({string, t, point, ratio, bendSemitones, velocity,
//                     shouldSound, hand}) // snap-back pluck intent
//   onStretchCancel({string, reason:'released-before-confirm'|'too-small'|
//                    'lost'|'converted-to-create'|'system'|'string-gone',
//                    hand})
//   onCancel({phase:'creating', reason:'lost'|'system', hand})
//   onHint({code:'too-short'|'grab-too-short'|'pinch-to-move'|
//           'hold-to-remove', message, point?})
//   onStateChange({state, previous, reason})
//   onIntent({type, ...payload}) — if present, also called for every
//           callback above with type = callback name minus the "on".

import { toPoint } from './gesture.js';
import {
  StringModel,
  MIN_STRING_LENGTH_NORM,
  DELETE_FADE_MS,
  lengthNorm as lengthNormOf,
  tensionFromLength,
  degreeFromLengthNorm,
} from './strings.js';

// --- Constants (piece-strings §1.2-§1.3) ------------------------------------
// All radii/distances/speeds are in short-side units (ss): see distSs.
export const GRAB_RADIUS = 0.055;
export const GRAB_RADIUS_TOUCH = 0.075;
export const HOVER_RADIUS = 0.10;
export const DELETE_BAND = 0.035;
export const DELETE_BAND_TOUCH = 0.045;
export const DELETE_T_MIN = 0.12; // delete only mid-string; outside is
export const DELETE_T_MAX = 0.88; // endpoint (grab) territory
export const TIE_EPSILON = 0.012;

export const CONFIRM_WINDOW_MS = 250; // 2nd pinch inside this = create
export const DELETE_HOLD_MS = 650;
export const DELETE_STILL_MS = 120; // stillness required before hold timer
export const DELETE_DRIFT = 0.045; // max pinch wander from hold anchor (ss)
export const DELETE_MAX_START_SPEED = 0.25; // ss/s; faster = strum, no delete
export const DELETE_STILL_SPEED = 0.08; // ss/s, trailing-150ms average
export const POST_PLUCK_DELETE_BLOCK_MS = 300;
export const GRAB_COMMIT_MIN_MOVE = 0.03; // ss; smaller commit = silent
export const GRAB_CONFIRM_MOVE = 0.02; // ss of drag confirms a grab early
export const PLUCK_SUPPRESS_AFTER_GRAB_MS = 250;
export const PLUCK_SUPPRESS_AFTER_ANCHOR_MS = 250;
export const GRAB_REVERT_TWEEN_MS = 180;
export const STRETCH_RADIUS = 0.09; // generous (.5): pinch near string grabs it
export const STRETCH_RADIUS_TOUCH = 0.11;
export const STRETCH_T_MIN = 0.08; // outside this is endpoint-grab territory
export const STRETCH_T_MAX = 0.92;
export const STRETCH_CONFIRM_PULL = 0.008; // .5: grab is instant; tiny drag deforms
export const STRETCH_MIN_RATIO = 1.01; // below: release is silent
export const ENDPOINT_DELETE_HOLD_MS = 1000; // still endpoint pinch-hold deletes
export const ENDPOINT_DELETE_MAX_DRAG = 0.02; // ss; dragging = re-tune, never delete
export const PLUCK_SUPPRESS_AFTER_STRETCH_MS = 250;

export const INTERACTION_STATES = Object.freeze({
  IDLE: 'idle',
  CREATING: 'creating',
  GRAB_CANDIDATE: 'grab-candidate',
  GRABBING: 'grabbing',
  DELETE_CANDIDATE: 'delete-candidate',
  DELETE_HOLD: 'delete-hold',
  STRETCH_CANDIDATE: 'stretch-candidate',
  STRETCHING: 'stretching',
  INERT_PINCH: 'inert-pinch',
});

const clamp01 = (v) => (Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0);

// --- Aspect-corrected geometry (piece-strings §4.1) --------------------------
// Stage coords are normalised per-axis, so a raw-distance "circle" is a
// tall ellipse on a portrait phone. Short-side units fix that:
//   dist_ss = hypot(dx*W, dy*H) / min(W, H),  aspect = W/H.
// On a 390x844 phone, 0.055 ss is ~21px in every direction.

function ssScale(aspect) {
  const a = Number.isFinite(aspect) && aspect > 0 ? aspect : 1;
  return a >= 1 ? { x: a, y: 1 } : { x: 1, y: 1 / a };
}

/** Aspect-corrected distance between two stage points, in ss units. */
export function distSs(a, b, aspect = 1) {
  const pa = toPoint(a);
  const pb = toPoint(b);
  if (!pa || !pb) return NaN;
  const s = ssScale(aspect);
  return Math.hypot((pb.x - pa.x) * s.x, (pb.y - pa.y) * s.y);
}

/**
 * Closest point on segment a-b to p, computed in ss space (so `t` and the
 * distance are true on-screen geometry at any aspect).
 * @returns {{point:{x,y}, t:number, distanceSs:number}|null}
 */
export function closestPointOnSegmentSs(p, a, b, aspect = 1) {
  const pp = toPoint(p);
  const pa = toPoint(a);
  const pb = toPoint(b);
  if (!pp || !pa || !pb) return null;
  const s = ssScale(aspect);
  const px = pp.x * s.x; const py = pp.y * s.y;
  const ax = pa.x * s.x; const ay = pa.y * s.y;
  const dx = pb.x * s.x - ax;
  const dy = pb.y * s.y - ay;
  const lenSq = dx * dx + dy * dy;
  const t = lenSq <= 1e-12
    ? 0
    : Math.min(1, Math.max(0, ((px - ax) * dx + (py - ay) * dy) / lenSq));
  const point = { x: pa.x + (pb.x - pa.x) * t, y: pa.y + (pb.y - pa.y) * t };
  return { point, t, distanceSs: Math.hypot(px - (ax + dx * t), py - (ay + dy * t)) };
}

function stringList(strings) {
  if (!strings) return [];
  if (Array.isArray(strings)) return strings;
  if (Array.isArray(strings.strings)) return strings.strings; // StringModel
  return [];
}

function isTouchOpts(opts) {
  return opts?.touch === true || opts?.inputMode === 'touch' || opts?.inputMode === 'mouse';
}

// Newest-wins tie-break: within TIE_EPSILON of the best distance, the most
// recently created (topmost drawn) string wins.
function isNewer(candidate, incumbent) {
  const dc = candidate.createdAt ?? 0;
  const di = incumbent.createdAt ?? 0;
  if (dc !== di) return dc > di;
  return (candidate.id ?? 0) > (incumbent.id ?? 0);
}

/**
 * Nearest grabbable endpoint within GRAB_RADIUS (touch: GRAB_RADIUS_TOUCH)
 * of `point`. Fading strings are never candidates.
 * @returns {{string, end:'a'|'b', distanceSs:number}|null}
 */
export function findGrabCandidate(point, strings, aspect = 1, opts = {}) {
  const p = toPoint(point);
  if (!p) return null;
  const radius = opts.radius ?? (isTouchOpts(opts) ? GRAB_RADIUS_TOUCH : GRAB_RADIUS);
  let best = null;
  for (const s of stringList(strings)) {
    if (!s || s.fading) continue;
    for (const end of ['a', 'b']) {
      const d = distSs(p, s[end], aspect);
      if (!Number.isFinite(d) || d > radius) continue;
      if (!best || d < best.distanceSs - TIE_EPSILON
        || (Math.abs(d - best.distanceSs) <= TIE_EPSILON && isNewer(s, best.string))) {
        best = { string: s, end, distanceSs: d };
      }
    }
  }
  return best;
}

/**
 * Nearest deletable string segment within DELETE_BAND (touch:
 * DELETE_BAND_TOUCH) of `point`, with the closest point at
 * t in [DELETE_T_MIN, DELETE_T_MAX] (near an endpoint is grab territory,
 * never delete). Fading strings are never candidates. When both a grab
 * and a delete candidate match, grab wins — the caller checks grab first.
 * @returns {{string, t:number, point:{x,y}, distanceSs:number}|null}
 */
export function findDeleteCandidate(point, strings, aspect = 1, opts = {}) {
  const p = toPoint(point);
  if (!p) return null;
  const band = opts.band ?? opts.radius ?? (isTouchOpts(opts) ? DELETE_BAND_TOUCH : DELETE_BAND);
  let best = null;
  for (const s of stringList(strings)) {
    if (!s || s.fading) continue;
    const c = closestPointOnSegmentSs(p, s.a, s.b, aspect);
    if (!c || c.distanceSs > band || c.t < DELETE_T_MIN || c.t > DELETE_T_MAX) continue;
    if (!best || c.distanceSs < best.distanceSs - TIE_EPSILON
      || (Math.abs(c.distanceSs - best.distanceSs) <= TIE_EPSILON && isNewer(s, best.string))) {
      best = { string: s, t: c.t, point: c.point, distanceSs: c.distanceSs };
    }
  }
  return best;
}

/**
 * Nearest stretchable string segment within STRETCH_RADIUS (touch:
 * STRETCH_RADIUS_TOUCH) of `point`, closest point at t in
 * [STRETCH_T_MIN, STRETCH_T_MAX] (near an endpoint is grab territory).
 * Fading/pinned strings are never candidates. Priority at pinch-start:
 * endpoint grab > delete/stretch candidate (same string) > create.
 * @returns {{string, t:number, point:{x,y}, distanceSs:number}|null}
 */
export function findStretchCandidate(point, strings, aspect = 1, opts = {}) {
  const p = toPoint(point);
  if (!p) return null;
  const radius = opts.radius ?? (isTouchOpts(opts) ? STRETCH_RADIUS_TOUCH : STRETCH_RADIUS);
  let best = null;
  for (const s of stringList(strings)) {
    if (!s || s.fading || s.pinned) continue;
    const c = closestPointOnSegmentSs(p, s.a, s.b, aspect);
    if (!c || c.distanceSs > radius || c.t < STRETCH_T_MIN || c.t > STRETCH_T_MAX) continue;
    if (!best || c.distanceSs < best.distanceSs - TIE_EPSILON
      || (Math.abs(c.distanceSs - best.distanceSs) <= TIE_EPSILON && isNewer(s, best.string))) {
      best = { string: s, t: c.t, point: c.point, distanceSs: c.distanceSs };
    }
  }
  return best;
}

/**
 * Rubber-band geometry for pulling `string` at grab point `point`
 * (fractional position `t` along the rest string). Pure.
 * ratio = deformed length / rest length (>= ~1); pitch bends UP with
 * stretch: bendSemitones = clamp(18*log2(ratio), 0, 12); release
 * velocity grows with ratio; tension (colour/glow) rises toward 1.
 */
/** Pitch bend (semitones) for a stretch ratio: monotonic, capped +12. */
export function stretchBendSemitones(ratio) {
  const r = Number.isFinite(ratio) ? Math.max(1, ratio) : 1;
  return Math.min(12, Math.max(0, 18 * Math.log2(r)));
}

/** Live frequency multiplier for a stretch ratio (1 = rest pitch). */
export function stretchFreqMultiplier(ratio) {
  return Math.pow(2, stretchBendSemitones(ratio) / 12);
}

export function stretchGeometry(string, point, t = 0.5, aspect = 1) {
  const p = toPoint(point);
  if (!string || !p || !toPoint(string.a) || !toPoint(string.b)) return null;
  const rest = Math.hypot(string.b.x - string.a.x, string.b.y - string.a.y);
  if (!(rest > 1e-9)) return null;
  const deformed = Math.hypot(p.x - string.a.x, p.y - string.a.y)
    + Math.hypot(string.b.x - p.x, string.b.y - p.y);
  const ratio = Math.max(1, deformed / rest);
  const bendSemitones = stretchBendSemitones(ratio);
  const velocity = Math.min(1, Math.max(0.2, 0.25 + (ratio - 1) * 1.1));
  const baseTension = Number.isFinite(string.tension)
    ? string.tension : tensionFromLength(lengthNormOf(string.a, string.b));
  const tension = clamp01(baseTension + (ratio - 1) * 0.9);
  const closest = closestPointOnSegmentSs(p, string.a, string.b, aspect);
  return {
    string, point: { ...p }, t: clamp01(t), ratio, bendSemitones,
    freqMultiplier: stretchFreqMultiplier(ratio),
    velocity, tension, pullSs: closest ? closest.distanceSs : 0,
    shouldSound: ratio >= STRETCH_MIN_RATIO,
  };
}

// --- Controller ---------------------------------------------------------------

const DEFAULT_CONFIG = {
  confirmWindowMs: CONFIRM_WINDOW_MS,
  deleteHoldMs: DELETE_HOLD_MS,
  deleteStillMs: DELETE_STILL_MS,
  deleteDrift: DELETE_DRIFT,
  deleteMaxStartSpeed: DELETE_MAX_START_SPEED,
  deleteStillSpeed: DELETE_STILL_SPEED,
  postPluckDeleteBlockMs: POST_PLUCK_DELETE_BLOCK_MS,
  grabCommitMinMove: GRAB_COMMIT_MIN_MOVE,
  grabConfirmMove: GRAB_CONFIRM_MOVE,
  pluckSuppressAfterGrabMs: PLUCK_SUPPRESS_AFTER_GRAB_MS,
  pluckSuppressAfterAnchorMs: PLUCK_SUPPRESS_AFTER_ANCHOR_MS,
  minStringLengthNorm: MIN_STRING_LENGTH_NORM,
  grabRadius: GRAB_RADIUS,
  grabRadiusTouch: GRAB_RADIUS_TOUCH,
  deleteBand: DELETE_BAND,
  deleteBandTouch: DELETE_BAND_TOUCH,
  stretchRadius: STRETCH_RADIUS,
  stretchRadiusTouch: STRETCH_RADIUS_TOUCH,
  stretchConfirmPull: STRETCH_CONFIRM_PULL,
};

export class InteractionController {
  /**
   * @param {object} [opts]
   * @param {StringModel} [opts.model] created internally if omitted
   * @param {object} [opts.callbacks] intents (see file header)
   * @param {number} [opts.aspect=1] stage W/H; overridable per update
   * @param {string} [opts.inputMode='hand'] 'hand'|'touch'|'mouse'
   * Remaining opts override the timing/radius constants (camelCase names
   * in DEFAULT_CONFIG); defaults are the piece-strings spec values.
   */
  constructor({ model = null, callbacks = {}, aspect = 1, inputMode = 'hand', ...config } = {}) {
    this.model = model ?? new StringModel();
    this.callbacks = callbacks ?? {};
    this.aspect = Number.isFinite(aspect) && aspect > 0 ? aspect : 1;
    this.inputMode = inputMode;
    this.config = { ...DEFAULT_CONFIG };
    for (const [k, v] of Object.entries(config)) {
      if (k in DEFAULT_CONFIG && Number.isFinite(v) && v >= 0) this.config[k] = v;
    }
    this.state = INTERACTION_STATES.IDLE;
    this._ctx = null; // active gesture context, shape depends on state
    this._hands = [null, null]; // last normalised frame
    this._lastNow = 0;
    this._spent = new Set(); // hand indices whose pinch must release first
    this._pinchStartedAt = [null, null];
    this._lastPluckAt = [null, null];
    this._suppressions = []; // [{hand, string, stringId, until}]
    this._hintsShown = new Set(); // once-per-controller micro-hints
  }

  // -- Renderer/integrator polling -------------------------------------------

  /** Live preview descriptor while creating/grabbing, else null. */
  get preview() {
    const c = this._ctx;
    if (this.state === INTERACTION_STATES.CREATING && c) {
      return this._previewPayload('create', c.lastPoints[0], c.lastPoints[1], this._lastNow, c);
    }
    if (this.state === INTERACTION_STATES.GRABBING && c) {
      return this._previewPayload('grab', c.string.a, c.string.b, this._lastNow, c);
    }
    return null;
  }

  /** Delete-hold progress 0..1 (0 unless delete-candidate/hold). */
  get deleteProgress() {
    return (this.state === INTERACTION_STATES.DELETE_CANDIDATE
      || this.state === INTERACTION_STATES.DELETE_HOLD)
      ? (this._ctx?.progress ?? 0)
      : 0;
  }

  /** Snapshot of FSM state for rendering (rings, highlights, dimming). */
  getState() {
    const c = this._ctx;
    const grab = c?.kind === 'grab'
      ? { string: c.string, end: c.end, hand: c.hand, confirmed: !!c.confirmed, originalPoint: { ...c.originalPoint } }
      : null;
    const del = c?.kind === 'delete'
      ? { string: c.string, hand: c.hand, progress: c.progress ?? 0, point: { ...c.pointOnString }, t: c.t, phase: this.state }
      : null;
    const stretch = c?.kind === 'stretch'
      ? { string: c.string, hand: c.hand, t: c.t, confirmed: !!c.confirmed,
          point: c.geometry ? { ...c.geometry.point } : { ...c.pointOnString },
          ratio: c.geometry?.ratio ?? 1, tension: c.geometry?.tension ?? c.string.tension,
          bendSemitones: c.geometry?.bendSemitones ?? 0,
          freqMultiplier: c.geometry?.freqMultiplier ?? 1,
          velocity: c.geometry?.velocity ?? 0 }
      : null;
    return {
      state: this.state,
      now: this._lastNow,
      preview: this.preview,
      grab,
      delete: del,
      stretch,
      spentHands: [...this._spent],
      hands: this._hands.map((h) => (h ? { ...h, point: h.point ? { ...h.point } : null } : null)),
    };
  }

  // -- Pluck bookkeeping -------------------------------------------------------

  /** Record that `hand` just plucked (feeds the post-pluck delete block). */
  notePluck(hand, now = this._lastNow) {
    if (hand === 0 || hand === 1) this._lastPluckAt[hand] = now;
  }

  /** Alias for notePluck. */
  recordPluck(hand, now) { this.notePluck(hand, now); }

  /** Suppress plucks of `string` by `hand` for `durationMs` from `now`. */
  suppressPluck(hand, string, durationMs, now = this._lastNow) {
    this._suppressions.push({ hand, string, stringId: string?.id ?? null, until: now + durationMs });
  }

  /**
   * Should a fingertip crossing by `hand` be ignored for `string`?
   * True while that hand is pinching (global rule: a pinching hand never
   * plucks), during the post-grab/post-anchor suppression window for that
   * string, or — with string omitted — while a creation preview is live
   * (the preview itself is not pluckable).
   */
  isPluckSuppressed(hand, string = null, now = this._lastNow) {
    if (this._hands[hand]?.pinching) return true;
    if (!string && this.state === INTERACTION_STATES.CREATING) return true;
    this._suppressions = this._suppressions.filter((s) => now < s.until);
    return this._suppressions.some((s) => s.hand === hand && string
      && (s.string === string || (s.stringId !== null && s.stringId === string.id)));
  }

  /** isPluckSuppressed + the string's own cooldown/fading rules. */
  canPluck(hand, string, now = this._lastNow) {
    if (!string || string.fading || string.stretch) return false;
    if (this.isPluckSuppressed(hand, string, now)) return false;
    return typeof string.canPluck === 'function' ? string.canPluck(now) : true;
  }

  // -- System cancel / reset ---------------------------------------------------

  /**
   * Cancel any in-progress gesture without committing (Clear / Undo /
   * preset tap: call this first, then apply). A grab reverts to its
   * original endpoint, a preview is discarded, a delete ring unwinds.
   * Hands still pinching become spent. Returns true if anything was active.
   * (Scale change mid-grab need not cancel — bend/labels recompute live;
   * mute never cancels. The integrator decides.)
   */
  cancel(reason = 'system', now = this._lastNow) {
    const c = this._ctx;
    if (!c || this.state === INTERACTION_STATES.IDLE) return false;
    if (this.state === INTERACTION_STATES.CREATING) {
      this._emit('onPreviewEnd', { active: false, kind: 'create', reason, now });
      this._emit('onCancel', { phase: 'creating', reason, hand: c.firstHand, now });
    } else if (c.kind === 'grab') {
      this._releaseGrabFlags(c);
      if (c.confirmed) {
        const from = { ...c.string[c.end] };
        c.string.moveEndpoint(c.end, c.originalPoint, { margin: 0 });
        c.string.retune();
        this._emit('onPreviewEnd', { active: false, kind: 'grab', reason, string: c.string, now });
        this._emit('onGrabRevert', {
          string: c.string, end: c.end, from, to: { ...c.originalPoint },
          reason, durationMs: GRAB_REVERT_TWEEN_MS, hand: c.hand, now,
        });
      } else {
        this._emit('onGrabCancel', { string: c.string, end: c.end, reason, hand: c.hand, now });
      }
    } else if (c.kind === 'delete') {
      this._emit('onDeleteProgress', {
        string: c.string, progress: 0, point: { ...c.pointOnString }, t: c.t,
        phase: 'cancelled', hand: c.hand, now,
      });
      this._emit('onDeleteCancel', { string: c.string, reason, hand: c.hand, now });
    } else if (c.kind === 'stretch') {
      this._clearStretch(c);
      this._emit('onStretchCancel', { string: c.string, reason, hand: c.hand, now });
    }
    this._settle(now, reason);
    return true;
  }

  /** Cancel + forget spent/suppression/hint/pluck history. */
  reset(now = this._lastNow) {
    this.cancel('reset', now);
    this._spent.clear();
    this._suppressions = [];
    this._lastPluckAt = [null, null];
    this._pinchStartedAt = [null, null];
    this._hintsShown.clear();
    this._hands = [null, null];
    this._ctx = null;
    this._setState(INTERACTION_STATES.IDLE, now, 'reset');
  }

  // -- Per-frame update ----------------------------------------------------------

  /**
   * Advance the FSM by one frame. Accepts update(hands, now, opts) or
   * update({hands, now, aspect, inputMode}). Returns getState().
   */
  update(input, nowArg, optsArg = {}) {
    let handsRaw;
    let now;
    let opts;
    if (Array.isArray(input)) {
      handsRaw = input;
      now = nowArg;
      opts = optsArg ?? {};
    } else {
      handsRaw = input?.hands ?? [];
      now = input?.now ?? nowArg;
      opts = input ?? {};
    }
    if (!Number.isFinite(now)) now = Date.now();
    if (Number.isFinite(opts.aspect) && opts.aspect > 0) this.aspect = opts.aspect;
    const inputMode = opts.inputMode ?? (opts.touch ? 'touch' : this.inputMode);
    this._demo = inputMode === 'demo';
    this._touch = inputMode === 'touch' || inputMode === 'mouse';
    this._lastNow = now;

    const hands = [0, 1].map((i) => this._normaliseHand(handsRaw[i], i, now));
    this._hands = hands;
    for (const h of hands) {
      if (h.justStarted) this._pinchStartedAt[h.index] = now;
      if (!h.pinching) this._spent.delete(h.index);
    }

    switch (this.state) {
      case INTERACTION_STATES.CREATING: this._updateCreating(hands, now); break;
      case INTERACTION_STATES.GRAB_CANDIDATE:
      case INTERACTION_STATES.GRABBING: this._updateGrab(hands, now); break;
      case INTERACTION_STATES.DELETE_CANDIDATE:
      case INTERACTION_STATES.DELETE_HOLD: this._updateDelete(hands, now); break;
      case INTERACTION_STATES.STRETCH_CANDIDATE:
      case INTERACTION_STATES.STRETCHING: this._updateStretch(hands, now); break;
      case INTERACTION_STATES.INERT_PINCH: this._updateInert(hands, now); break;
      default: this._updateIdle(hands, now);
    }
    return this.getState();
  }

  _normaliseHand(raw, index, now) {
    const prev = this._hands[index];
    const point = toPoint(raw?.point);
    // Lost is an explicit signal (PinchTracker sets it, keeping the last
    // point). A missing point alone is NOT lost if the hand just released
    // (touch-up often reports no point) — that release must still anchor.
    // A vanished hand (no state at all) after pinching, or a claimed
    // pinch with no usable point, is lost.
    const lost = !!raw?.lost
      || (!raw && !!prev?.pinching)
      || (!point && !!raw?.pinching && !raw?.justReleased);
    let pinching = !!raw?.pinching && !lost;
    if (raw?.justStarted && point && !lost) pinching = true;
    if (raw?.justReleased && !raw?.justStarted) pinching = false;
    const justStarted = pinching && (!!raw?.justStarted || !prev?.pinching);
    const justReleased = !pinching && (!!raw?.justReleased || !!prev?.pinching);

    let speed = raw?.speedSs ?? raw?.speed;
    if (!Number.isFinite(speed)) {
      const dtMs = prev ? now - prev.now : 0;
      speed = (point && prev?.point && dtMs > 0)
        ? distSs(prev.point, point, this.aspect) / (dtMs / 1000)
        : 0;
    }
    speed = Math.abs(speed);

    if (Number.isFinite(raw?.lastPluckAt)) this._lastPluckAt[index] = raw.lastPluckAt;
    else if (raw?.pluckedRecently && justStarted) this._lastPluckAt[index] = now;

    return { index, pinching, point, justStarted, justReleased, lost, speed, now };
  }

  // -- Idle / gesture entry ------------------------------------------------------

  _updateIdle(hands, now) {
    const starts = hands.filter((h) => h.justStarted && !this._spent.has(h.index));
    if (starts.length === 2) {
      this._startCreating(hands, now, starts[0].index);
      return;
    }
    if (starts.length === 1) {
      const h = starts[0];
      const other = hands[1 - h.index];
      if (other.pinching) {
        // Defensive: a live unspent pinch in idle (e.g. first frame fed
        // mid-pinch). Inside the confirm window it is a creation; a stale
        // held pinch makes the new one spent instead.
        const otherStartedAt = this._pinchStartedAt[other.index];
        if (!this._spent.has(other.index) && otherStartedAt !== null
          && now - otherStartedAt <= this.config.confirmWindowMs) {
          this._startCreating(hands, now, other.index);
        } else {
          this._spent.add(h.index);
          this._spent.add(other.index);
          this._enterInert(now, h.index, false, 'stale-pinch');
        }
        return;
      }
      this._enterSinglePinch(h, now);
      return;
    }
    if (hands.some((h) => h.pinching)) {
      // Pinching but no fresh start (spent leftovers): wait for release.
      for (const h of hands) if (h.pinching) this._spent.add(h.index);
      this._enterInert(now, hands.find((h) => h.pinching).index, false, 'spent');
    }
  }

  _enterSinglePinch(hand, now) {
    if (this._demo) {
      this._enterInert(now, hand.index, true, 'demo');
      return;
    }
    const opts = { touch: this._touch };
    const grab = findGrabCandidate(hand.point, this.model, this.aspect, {
      ...opts,
      radius: this._touch ? this.config.grabRadiusTouch : this.config.grabRadius,
    });
    if (grab && !grab.string.pinned) {
      const c = {
        kind: 'grab',
        hand: hand.index,
        string: grab.string,
        end: grab.end,
        originalPoint: { ...grab.string[grab.end] },
        originalDegree: grab.string.effectiveDegree,
        startPoint: { ...hand.point },
        startedAt: now,
        confirmed: false,
        offset: null,
      };
      grab.string.pinned = true; // never cap-evict from under the hand
      grab.string.grabbed = true;
      this._ctx = c;
      this._setState(INTERACTION_STATES.GRAB_CANDIDATE, now, 'grab-candidate');
      this._emit('onGrabCandidate', {
        string: c.string, end: c.end, point: { ...c.originalPoint },
        distanceSs: grab.distanceSs, hand: hand.index, now,
      });
      this._hintOnce('pinch-to-move', 'Pinch to move', c.originalPoint, now);
      return;
    }

    // Stretch grab (.5): pinch near the middle of a string grabs that
    // point IMMEDIATELY — no delete candidate, no pull threshold.
    // Endpoint grab already won above.
    const stretch = findStretchCandidate(hand.point, this.model, this.aspect, {
      ...opts,
      radius: this._touch ? this.config.stretchRadiusTouch : this.config.stretchRadius,
    });
    if (stretch) {
      this._enterStretchCandidate(hand, stretch, now);
      return;
    }

    // No candidate (or the only candidate is pinned by the other hand):
    // one pinch alone does nothing confusing; a second inside the
    // confirm window creates.
    this._enterInert(now, hand.index, true, grab ? 'candidate-pinned' : 'no-candidate');
  }

  _enterInert(now, hand, convertible, reason) {
    this._ctx = { kind: 'inert', hand, startedAt: now, convertible, reason };
    this._setState(INTERACTION_STATES.INERT_PINCH, now, reason);
  }

  _updateInert(hands, now) {
    const c = this._ctx;
    const pinching = hands.filter((h) => h.pinching);
    if (!pinching.length) {
      this._ctx = null;
      this._setState(INTERACTION_STATES.IDLE, now, 'released');
      return;
    }
    const starts = hands.filter((h) => h.justStarted && !this._spent.has(h.index));
    for (const h of starts) {
      const primary = hands[c.hand];
      if (c.convertible && h.index !== c.hand && primary?.pinching
        && now - c.startedAt <= this.config.confirmWindowMs) {
        this._startCreating(hands, now, c.hand);
        return;
      }
      this._spent.add(h.index); // stale/second pinch: spent until release
    }
    if (!hands[c.hand]?.pinching) {
      // Primary released; a spent pinch is still held. It stays spent.
      c.hand = pinching[0].index;
      c.convertible = false;
    }
  }

  // -- Creating --------------------------------------------------------------------

  _startCreating(hands, now, firstHand) {
    // Converting from grab/delete candidate: nothing has moved/deleted
    // yet, so there is nothing to undo — just unwind the affordance.
    const prev = this._ctx;
    if (prev?.kind === 'grab') {
      this._releaseGrabFlags(prev);
      this._emit('onGrabCancel', {
        string: prev.string, end: prev.end, reason: 'converted-to-create', hand: prev.hand, now,
      });
    } else if (prev?.kind === 'delete') {
      this._emit('onDeleteProgress', {
        string: prev.string, progress: 0, point: { ...prev.pointOnString }, t: prev.t,
        phase: 'cancelled', hand: prev.hand, now,
      });
      this._emit('onDeleteCancel', { string: prev.string, reason: 'converted-to-create', hand: prev.hand, now });
    } else if (prev?.kind === 'stretch') {
      this._clearStretch(prev);
      this._emit('onStretchCancel', {
        string: prev.string, reason: 'converted-to-create', hand: prev.hand, now,
      });
    }
    this._ctx = {
      kind: 'create',
      firstHand,
      startedAt: now,
      lastPoints: [hands[0].point ? { ...hands[0].point } : null,
        hands[1].point ? { ...hands[1].point } : null],
    };
    this._setState(INTERACTION_STATES.CREATING, now, 'creating');
    this._emitPreview(now);
  }

  _updateCreating(hands, now) {
    const c = this._ctx;
    for (const h of hands) if (h.point) c.lastPoints[h.index] = { ...h.point };

    const lostHand = hands.find((h) => h.lost && (h.justReleased || !h.pinching));
    if (lostHand) {
      // Lost != release: nothing anchors.
      this._emit('onPreviewEnd', { active: false, kind: 'create', reason: 'lost', now });
      this._emit('onCancel', { phase: 'creating', reason: 'lost', hand: lostHand.index, now });
      this._settle(now, 'lost');
      return;
    }

    const released = hands.filter((h) => h.justReleased || !h.pinching);
    if (released.length) {
      const [a, b] = c.lastPoints;
      const norm = a && b ? lengthNormOf(a, b) : 0;
      this._emit('onPreviewEnd', { active: false, kind: 'create', reason: 'released', now });
      if (!a || !b || norm < this.config.minStringLengthNorm) {
        this._emit('onDiscard', { a, b, lengthNorm: norm, reason: 'too-short', now });
        this._emit('onHint', {
          code: 'too-short', message: 'Too short — pull further apart',
          point: a && b ? { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 } : null, now,
        });
      } else {
        const string = this.model.add(a, b, now, { source: 'user' });
        if (string) {
          for (const h of released) {
            this.suppressPluck(h.index, string, this.config.pluckSuppressAfterAnchorMs, now);
          }
          this._emit('onAnchor', {
            string, a: { ...a }, b: { ...b }, lengthNorm: norm,
            degree: degreeFromLengthNorm(norm),
            releasedHand: released[0].index, velocity: 0.65, now,
          });
        } else {
          this._emit('onDiscard', { a, b, lengthNorm: norm, reason: 'too-short', now });
        }
      }
      this._settle(now, 'anchored');
      return;
    }

    this._emitPreview(now);
  }

  // -- Grab -------------------------------------------------------------------------

  _updateGrab(hands, now) {
    const c = this._ctx;
    const hand = hands[c.hand];
    const other = hands[1 - c.hand];

    if (c.string.fading || !this._inModel(c.string)) {
      this._releaseGrabFlags(c);
      if (c.confirmed) this._emit('onPreviewEnd', { active: false, kind: 'grab', reason: 'string-gone', string: c.string, now });
      this._emit('onGrabCancel', { string: c.string, end: c.end, reason: 'string-gone', hand: c.hand, now });
      this._settle(now, 'string-gone');
      return;
    }

    if (hand.lost) {
      this._revertGrab(now, 'lost', hand);
      return;
    }
    if (!hand.pinching) {
      if (c.confirmed) this._commitGrab(now, hand);
      else {
        this._releaseGrabFlags(c);
        this._emit('onGrabCancel', {
          string: c.string, end: c.end, reason: 'released-before-confirm', hand: c.hand, now,
        });
        this._settle(now, 'released-before-confirm');
      }
      return;
    }

    if (other.justStarted && !this._spent.has(other.index)) {
      if (!c.confirmed && now - c.startedAt <= this.config.confirmWindowMs) {
        this._startCreating(hands, now, c.hand);
        return;
      }
      this._spent.add(other.index); // grab intent established; no creation
    }

    // Endpoint pinch-hold delete (.5, the only pinch delete): still
    // for ~1s with negligible drag. Any real drag = re-tune instead.
    {
      const dragNow = distSs(hand.point, c.startPoint, this.aspect);
      c.maxDragSs = Math.max(c.maxDragSs ?? 0, dragNow);
      const heldMs = now - c.startedAt;
      if (c.maxDragSs <= ENDPOINT_DELETE_MAX_DRAG && heldMs >= 400) {
        const progress = Math.min(1, (heldMs - 400) / (ENDPOINT_DELETE_HOLD_MS - 400));
        this._emit('onDeleteProgress', {
          string: c.string, progress, point: { ...c.originalPoint },
          t: c.end === 'a' ? 0 : 1, phase: 'endpoint-hold', hand: c.hand, now,
        });
        if (heldMs >= ENDPOINT_DELETE_HOLD_MS) {
          const snapshot = typeof c.string.snapshot === 'function' ? c.string.snapshot()
            : { a: { ...c.string.a }, b: { ...c.string.b } };
          this._releaseGrabFlags(c);
          const deleted = this.model.deleteString(c.string, now, { fadeMs: DELETE_FADE_MS });
          if (deleted) {
            this._emit('onDelete', {
              string: deleted, snapshot, point: { ...c.originalPoint },
              t: c.end === 'a' ? 0 : 1, velocity: 0.18, hand: c.hand, now,
            });
          }
          this._settle(now, 'deleted');
          return;
        }
      } else if ((c.deleteProgressShown ?? 0) > 0) {
        c.deleteProgressShown = 0;
        this._emit('onDeleteProgress', {
          string: c.string, progress: 0, point: { ...c.originalPoint },
          t: c.end === 'a' ? 0 : 1, phase: 'cancelled', hand: c.hand, now,
        });
      }
      if (c.maxDragSs <= ENDPOINT_DELETE_MAX_DRAG && heldMs >= 400) {
        c.deleteProgressShown = Math.min(1, (heldMs - 400) / (ENDPOINT_DELETE_HOLD_MS - 400));
      }
    }

    if (!c.confirmed) {
      const dragged = distSs(hand.point, c.startPoint, this.aspect);
      const waited = now - c.startedAt >= this.config.confirmWindowMs;
      if (!waited && !(dragged > this.config.grabConfirmMove)) return; // still candidate
      // Confirm: offset keeps the endpoint where it is this frame (no
      // snap jump to the fingertip), clamped to the grab radius.
      let ox = c.string[c.end].x - hand.point.x;
      let oy = c.string[c.end].y - hand.point.y;
      const offsetSs = distSs(hand.point, c.string[c.end], this.aspect);
      const maxOffset = this._touch ? this.config.grabRadiusTouch : this.config.grabRadius;
      if (offsetSs > maxOffset && offsetSs > 0) {
        ox *= maxOffset / offsetSs;
        oy *= maxOffset / offsetSs;
      }
      c.offset = { x: ox, y: oy };
      c.confirmed = true;
      c.string.dampExcitations?.(0.4); // grabbing a ringing string quietens it
      this._setState(INTERACTION_STATES.GRABBING, now, 'grab-confirmed');
      this._emit('onGrabStart', {
        string: c.string, end: c.end, point: { ...c.string[c.end] },
        originalPoint: { ...c.originalPoint }, hand: c.hand, now,
      });
    }

    // Dragging: endpoint follows pinch + offset, clamped to stage margin.
    // No retune per frame (vibration phase continuity); retune on commit.
    c.string.moveEndpoint(c.end, {
      x: hand.point.x + c.offset.x,
      y: hand.point.y + c.offset.y,
    }, { retune: false, detach: false });
    const point = { ...c.string[c.end] };
    const fixedPoint = { ...c.string[c.end === 'a' ? 'b' : 'a'] };
    const norm = c.string.lengthNorm;
    this._emit('onGrabMove', {
      string: c.string, end: c.end, point, fixedPoint,
      lengthNorm: norm, tension: tensionFromLength(norm),
      tooShort: norm < this.config.minStringLengthNorm, hand: c.hand, now,
    });
    this._emitPreview(now);
  }

  _commitGrab(now, hand) {
    const c = this._ctx;
    const string = c.string;
    const point = { ...string[c.end] };
    const norm = string.lengthNorm;
    if (norm < this.config.minStringLengthNorm) {
      // Never deletes: put it back where it was.
      this._revertGrab(now, 'too-short', hand, { hint: true });
      return;
    }
    const movedSs = distSs(c.originalPoint, point, this.aspect);
    const degree = degreeFromLengthNorm(norm);
    const shouldSound = movedSs > this.config.grabCommitMinMove || degree !== c.originalDegree;
    this._releaseGrabFlags(c);
    string.retune();
    if (shouldSound) {
      // A deliberately re-tuned string is the user's now (preset detach).
      string.degree = null;
      string.presetId = null;
      string.preset = null;
      string.presetIndex = null;
      string.source = 'user';
    }
    const suppressUntil = now + this.config.pluckSuppressAfterGrabMs;
    this.suppressPluck(c.hand, string, this.config.pluckSuppressAfterGrabMs, now);
    this._emit('onPreviewEnd', { active: false, kind: 'grab', reason: 'committed', string, now });
    this._emit('onGrabCommit', {
      string, end: c.end, point, originalPoint: { ...c.originalPoint },
      movedSs, lengthNorm: norm, degree, shouldSound,
      velocity: shouldSound ? 0.55 : 0, suppressUntil, hand: c.hand, now,
    });
    this._settle(now, 'grab-committed');
  }

  _revertGrab(now, reason, hand, { hint = false } = {}) {
    const c = this._ctx;
    const string = c.string;
    this._releaseGrabFlags(c);
    if (!c.confirmed) {
      this._emit('onGrabCancel', { string, end: c.end, reason, hand: c.hand, now });
      this._settle(now, reason);
      return;
    }
    const from = { ...string[c.end] };
    string.moveEndpoint(c.end, c.originalPoint, { margin: 0 });
    string.retune();
    this.suppressPluck(c.hand, string, this.config.pluckSuppressAfterGrabMs, now);
    this._emit('onPreviewEnd', { active: false, kind: 'grab', reason, string, now });
    this._emit('onGrabRevert', {
      string, end: c.end, from, to: { ...c.originalPoint }, reason,
      durationMs: GRAB_REVERT_TWEEN_MS, hand: c.hand, now,
    });
    if (hint) {
      this._emit('onHint', {
        code: 'grab-too-short', message: 'Too short — put it back',
        point: { ...c.originalPoint }, now,
      });
    }
    this._settle(now, reason);
  }

  _releaseGrabFlags(c) {
    if (c?.string) {
      c.string.pinned = false;
      c.string.grabbed = false;
    }
  }

  // -- Delete -------------------------------------------------------------------------

  _updateDelete(hands, now) {
    const c = this._ctx;
    const hand = hands[c.hand];
    const other = hands[1 - c.hand];

    if (c.string.fading || !this._inModel(c.string)) {
      this._cancelDelete(now, 'string-gone');
      return;
    }
    if (hand.lost) {
      this._cancelDelete(now, 'lost');
      return;
    }
    if (!hand.pinching) {
      this._cancelDelete(now, 'released');
      return;
    }
    if (other.justStarted && !this._spent.has(other.index)) {
      if (now - c.startedAt <= this.config.confirmWindowMs) {
        this._startCreating(hands, now, c.hand);
        return;
      }
      this._spent.add(other.index); // delete intent established
    }

    // Pulling away from the string converts delete -> stretch (the
    // rubber band). Checked before drift/speed guards: a deliberate pull
    // is fast and off-band by definition. Drift ALONG the string still
    // cancels delete below.
    const pull = closestPointOnSegmentSs(hand.point, c.string.a, c.string.b, this.aspect);
    if (pull && pull.distanceSs > this.config.stretchConfirmPull) {
      this._emit('onDeleteProgress', {
        string: c.string, progress: 0, point: { ...c.pointOnString }, t: c.t,
        phase: 'cancelled', hand: c.hand, now,
      });
      this._emit('onDeleteCancel', { string: c.string, reason: 'converted-to-stretch', hand: c.hand, now });
      const stretchCtx = this._stretchCtx(c.hand, c.string, c.t, c.pointOnString, c.startPoint, c.startedAt);
      this._ctx = stretchCtx;
      this._confirmStretch(stretchCtx, hand, now);
      return;
    }

    // Drift / off-string guards: exceeding either cancels to inert —
    // sliding into a grab from a failed delete is not allowed, and
    // pinching elsewhere then sliding on never arms delete at all
    // (the candidate is locked at pinch-start).
    if (distSs(hand.point, c.anchorPoint, this.aspect) > this.config.deleteDrift) {
      this._cancelDelete(now, 'drift', { inert: true });
      return;
    }
    const closest = closestPointOnSegmentSs(hand.point, c.string.a, c.string.b, this.aspect);
    const band = this._touch ? this.config.deleteBandTouch : this.config.deleteBand;
    if (!closest || closest.distanceSs > band + 0.02) {
      this._cancelDelete(now, 'off-string', { inert: true });
      return;
    }
    c.t = closest.t;
    c.pointOnString = { ...closest.point };

    // Trailing-150ms average speed for the stillness gate.
    c.speedSamples.push({ now, speed: hand.speed });
    c.speedSamples = c.speedSamples.filter((s) => now - s.now <= 150);
    const avgSpeed = c.speedSamples.reduce((sum, s) => sum + s.speed, 0) / c.speedSamples.length;
    if (avgSpeed >= this.config.deleteMaxStartSpeed) {
      this._cancelDelete(now, 'moved', { inert: true });
      return;
    }

    if (c.holdStartedAt === null) {
      if (avgSpeed < this.config.deleteStillSpeed) {
        if (c.stillSince === null) c.stillSince = now;
        if (now - c.stillSince >= this.config.deleteStillMs) {
          // Backdate to when stillness was satisfied so a dropped frame
          // does not stretch the hold.
          c.holdStartedAt = c.stillSince + this.config.deleteStillMs;
          this._setState(INTERACTION_STATES.DELETE_HOLD, now, 'delete-hold');
        }
      } else {
        c.stillSince = null;
      }
    }

    c.progress = c.holdStartedAt === null
      ? 0
      : clamp01((now - c.holdStartedAt) / this.config.deleteHoldMs);
    this._emit('onDeleteProgress', {
      string: c.string, progress: c.progress, point: { ...c.pointOnString },
      t: c.t, phase: this.state, hand: c.hand, now,
    });

    if (c.progress >= 1) {
      const snapshot = typeof c.string.snapshot === 'function' ? c.string.snapshot()
        : { a: { ...c.string.a }, b: { ...c.string.b }, degree: c.string.degree ?? null, source: c.string.source ?? 'user' };
      const deleted = this.model.deleteString(c.string, now, { fadeMs: DELETE_FADE_MS });
      if (deleted) {
        this._emit('onDelete', {
          string: deleted, snapshot, point: { ...c.pointOnString }, t: c.t,
          velocity: 0.18, hand: c.hand, now,
        });
      }
      this._settle(now, 'deleted');
    }
  }

  // -- Stretch (rubber band) ---------------------------------------------------

  _stretchCtx(handIndex, string, t, pointOnString, startPoint, startedAt) {
    return {
      kind: 'stretch',
      hand: handIndex,
      string,
      t,
      pointOnString: { ...pointOnString },
      startPoint: { ...startPoint },
      startedAt,
      confirmed: false,
      geometry: null,
      // Deformation point = pointOnString + hand movement, so a pinch
      // slightly off the string does not make it jump to the fingers.
      grabOffset: { x: pointOnString.x - startPoint.x, y: pointOnString.y - startPoint.y },
    };
  }

  _enterStretchCandidate(hand, candidate, now) {
    const c = this._stretchCtx(hand.index, candidate.string, candidate.t,
      candidate.point, hand.point, now);
    candidate.string.pinned = true; // never cap-evict from under the hand
    this._ctx = c;
    this._emit('onStretchCandidate', {
      string: c.string, t: c.t, point: { ...c.pointOnString },
      distanceSs: candidate.distanceSs, hand: hand.index, now,
    });
    this._hintOnce('pinch-string-stretch', 'Hold the string · pull to stretch · pitch follows',
      c.pointOnString, now);
    // .5: grab is instant — highlight + live tone start this frame.
    this._confirmStretch(c, hand, now);
  }

  _clearStretch(c) {
    if (c?.string) {
      c.string.pinned = false;
      if (c.string.stretch) c.string.stretch = null;
    }
  }

  _confirmStretch(c, hand, now) {
    c.confirmed = true;
    c.string.pinned = true;
    c.string.dampExcitations?.(0.4); // holding a ringing string quietens it
    this._setState(INTERACTION_STATES.STRETCHING, now, 'stretch-confirmed');
    this._emit('onStretchStart', {
      string: c.string, t: c.t, point: { ...hand.point }, hand: c.hand, now,
    });
    this._applyStretch(c, hand, now);
  }

  _applyStretch(c, hand, now) {
    const off = c.grabOffset ?? { x: 0, y: 0 };
    const point = {
      x: Math.min(0.98, Math.max(0.02, hand.point.x + off.x)),
      y: Math.min(0.98, Math.max(0.02, hand.point.y + off.y)),
    };
    const geometry = stretchGeometry(c.string, point, c.t, this.aspect);
    if (!geometry) return;
    c.geometry = geometry;
    // Renderer deformation state; endpoints never move, so release/lost
    // snap-back is just clearing this.
    c.string.stretch = {
      point: { ...point }, t: c.t, ratio: geometry.ratio,
      tension: geometry.tension, bendSemitones: geometry.bendSemitones,
      velocity: geometry.velocity,
    };
    this._emit('onStretchMove', {
      string: c.string, t: c.t, point: { ...point },
      ratio: geometry.ratio, tension: geometry.tension,
      bendSemitones: geometry.bendSemitones, velocity: geometry.velocity,
      freqMultiplier: geometry.freqMultiplier,
      pullSs: geometry.pullSs, hand: c.hand, now,
    });
  }

  _updateStretch(hands, now) {
    const c = this._ctx;
    const hand = hands[c.hand];
    const other = hands[1 - c.hand];

    if (c.string.fading || !this._inModel(c.string)) {
      this._clearStretch(c);
      this._emit('onStretchCancel', { string: c.string, reason: 'string-gone', hand: c.hand, now });
      this._settle(now, 'string-gone');
      return;
    }
    if (hand.lost) {
      // Lost is a cancel, never a pluck: string snaps back silently.
      this._clearStretch(c);
      this._emit('onStretchCancel', { string: c.string, reason: 'lost', hand: c.hand, now });
      this._settle(now, 'lost');
      return;
    }
    if (!hand.pinching) {
      if (!c.confirmed) {
        this._clearStretch(c);
        this._emit('onStretchCancel', {
          string: c.string, reason: 'released-before-confirm', hand: c.hand, now,
        });
        this._settle(now, 'released-before-confirm');
        return;
      }
      // Snap back + pluck. Geometry from the last held frame (release
      // point may already be opening fingers).
      const g = c.geometry ?? stretchGeometry(c.string, c.pointOnString, c.t, this.aspect);
      this._clearStretch(c);
      this.suppressPluck(c.hand, c.string, PLUCK_SUPPRESS_AFTER_STRETCH_MS, now);
      if (g && g.shouldSound) {
        this._emit('onStretchRelease', {
          string: c.string, t: c.t, point: { ...g.point }, ratio: g.ratio,
          bendSemitones: g.bendSemitones, velocity: g.velocity,
          freqMultiplier: g.freqMultiplier,
          shouldSound: true, hand: c.hand, now,
        });
      } else {
        this._emit('onStretchCancel', { string: c.string, reason: 'too-small', hand: c.hand, now });
      }
      this._settle(now, 'stretch-released');
      return;
    }

    if (other.justStarted && !this._spent.has(other.index)) {
      // Two pinches starting together still create — but only while the
      // grab is fresh and barely stretched. A real pull wins.
      const barely = (c.geometry?.ratio ?? 1) < 1.08;
      if (barely && now - c.startedAt <= this.config.confirmWindowMs) {
        this._startCreating(hands, now, c.hand);
        return;
      }
      this._spent.add(other.index); // stretch intent established; no creation
    }
    this._applyStretch(c, hand, now);
  }

  _cancelDelete(now, reason, { inert = false } = {}) {
    const c = this._ctx;
    this._emit('onDeleteProgress', {
      string: c.string, progress: 0, point: { ...c.pointOnString }, t: c.t,
      phase: 'cancelled', hand: c.hand, now,
    });
    this._emit('onDeleteCancel', { string: c.string, reason, hand: c.hand, now });
    if (inert && this._hands[c.hand]?.pinching) {
      // Pinch still held but delete is dead: spent until release.
      this._spent.add(c.hand);
      this._enterInert(now, c.hand, false, `delete-${reason}`);
    } else {
      this._settle(now, reason);
    }
  }

  // -- Shared helpers -------------------------------------------------------------------

  _inModel(string) {
    if (typeof this.model.get === 'function') return !!this.model.get(string);
    return stringList(this.model).includes(string);
  }

  /** After a terminal transition: held pinches become spent/inert. */
  _settle(now, reason) {
    const pinching = this._hands.filter((h) => h?.pinching);
    for (const h of pinching) this._spent.add(h.index);
    if (pinching.length) {
      this._ctx = { kind: 'inert', hand: pinching[0].index, startedAt: now, convertible: false, reason };
      this._setState(INTERACTION_STATES.INERT_PINCH, now, reason);
    } else {
      this._ctx = null;
      this._setState(INTERACTION_STATES.IDLE, now, reason);
    }
  }

  _setState(state, now, reason) {
    if (this.state === state) return;
    const previous = this.state;
    this.state = state;
    this._emit('onStateChange', { state, previous, reason, now });
  }

  _previewPayload(kind, a, b, now, c) {
    const norm = a && b ? lengthNormOf(a, b) : 0;
    const payload = {
      active: true,
      kind,
      a: a ? { ...a } : null,
      b: b ? { ...b } : null,
      lengthNorm: norm,
      tension: tensionFromLength(norm),
      tooShort: norm < this.config.minStringLengthNorm,
      now,
    };
    if (kind === 'create') {
      payload.anchorHand = c.firstHand;
      payload.anchorPoint = c.lastPoints[c.firstHand] ? { ...c.lastPoints[c.firstHand] } : null;
    } else {
      payload.string = c.string;
      payload.end = c.end;
      payload.anchorHand = c.hand;
      payload.anchorPoint = { ...c.string[c.end === 'a' ? 'b' : 'a'] }; // fixed end
    }
    return payload;
  }

  _emitPreview(now) {
    const p = this.preview;
    if (p) this._emit('onPreview', { ...p, now });
  }

  _hintOnce(code, message, point, now) {
    if (this._hintsShown.has(code)) return;
    this._hintsShown.add(code);
    this._emit('onHint', { code, message, point: point ? { ...point } : null, now });
  }

  _emit(name, payload) {
    const cb = this.callbacks[name];
    if (typeof cb === 'function') cb(payload);
    if (name !== 'onIntent' && typeof this.callbacks.onIntent === 'function') {
      this.callbacks.onIntent({ type: name.replace(/^on/, ''), ...payload });
    }
  }
}
