// AirHarp — demo auto-play (piece-magic §4). Deterministic scripted
// timeline (data, no randomness): preset -> strum -> pinch-create ->
// pluck pattern -> Cross -> Rain -> create -> clear -> loop (~22 s).
// Pure and Node-testable: demoHandsAt(t) / demoActionsBetween(a, b) are
// functions of demo-time only; DemoPlayer drives them from rAF (or manual
// tick(nowMs) calls in tests), pauses on visibilitychange, and any-touch
// exit is the integrator's call: player.interrupt() (strings stay up).
//
// Callbacks (all optional):
//   onHands(hands, timeMs)  every tick. hands = [
//     {id: 0|1, point:{x,y}, pinching, visible}, ... ]
//     Two synthetic pinch points with trails left to the renderer.
//     During a pinchCreate both hands pinch: integrator draws the live
//     preview between them (tension colour/ticks/gliss) exactly as for
//     camera pinches. During strum/pluck, hand 0 is the fingertip —
//     integrator runs the usual crossing check prev->curr to pluck.
//   onAction(action)  discrete beats, in timeline order:
//     {t, type:'preset', preset:'fan'|'cross'|'rain', velocityCap}
//     {t, type:'strum', from, to, durationMs, velocity, return?}
//     {t, type:'pinchCreate', fromA, fromB, toA, toB, durationMs}
//     {t, type:'create', a, b, source:'demo'}   release: anchor + note
//     {t, type:'pluck', index, degree, velocity, pattern}
//       index = string index low->high in the current preset set;
//       integrator plucks that string directly (ring is already there).
//     {t, type:'clear'}  {t, type:'breathe', durationMs}
//     {t, type:'loop', loopCount}  emitted by the player on wrap.
//   Specific aliases onPreset/onStrum/onCreate/onPluck/onClear fire in
//   addition to onAction when provided (use one style or the other).
//   onExit({reason, keepStrings:true})  from stop()/interrupt().
//   onStateChange({playing, paused, timeMs})

export const DEMO_DURATION_MS = 22000;
export const DEMO_VELOCITY_CAP = 0.6;

const P = (x, y) => Object.freeze({ x, y });
const cap = (v) => Math.min(DEMO_VELOCITY_CAP, v);

// Pluck-pattern expansion: eighth notes at 100 BPM, strings 1-3-5-7-5-3-2-4
// (indices 0-based) over the Fan degrees 4..10.
const FAN_PATTERN = [0, 2, 4, 6, 4, 2, 1, 3];
const RAINFALL = [6, 5, 4, 3, 2, 1, 0]; // Rain degrees 11..5, falling pitch

export const DEMO_TIMELINE = Object.freeze([
  { t: 0, type: 'preset', preset: 'fan' },
  { t: 1200, type: 'strum', from: P(0.42, 0.68), to: P(0.98, 0.68), durationMs: 900, velocity: cap(0.55) },
  { t: 2400, type: 'strum', from: P(0.98, 0.68), to: P(0.42, 0.68), durationMs: 700, velocity: cap(0.4), return: true },
  { t: 3600, type: 'pinchCreate', fromA: P(0.30, 0.72), fromB: P(0.46, 0.72), toA: P(0.16, 0.30), toB: P(0.88, 0.24), durationMs: 1100 },
  { t: 4700, type: 'create', a: P(0.16, 0.30), b: P(0.88, 0.24), source: 'demo' },
  { t: 4950, type: 'pinchCreate', fromA: P(0.20, 0.84), fromB: P(0.38, 0.84), toA: P(0.12, 0.52), toB: P(0.92, 0.60), durationMs: 1100 },
  { t: 6050, type: 'create', a: P(0.12, 0.52), b: P(0.92, 0.60), source: 'demo' },
  ...FAN_PATTERN.map((index, i) => ({
    t: 6400 + i * 300, type: 'pluck', index, degree: 4 + index,
    velocity: cap(0.4 + 0.025 * i), pattern: 'fan-1-3-5-7-5-3-2-4',
  })),
  { t: 9200, type: 'preset', preset: 'cross' },
  { t: 10400, type: 'strum', from: P(0.50, 0.18), to: P(0.50, 0.90), durationMs: 900, velocity: cap(0.55) },
  { t: 11700, type: 'strum', from: P(0.25, 0.30), to: P(0.75, 0.75), durationMs: 1000, velocity: cap(0.45) },
  { t: 13000, type: 'preset', preset: 'rain' },
  { t: 14200, type: 'strum', from: P(0.05, 0.72), to: P(0.85, 0.72), durationMs: 900, velocity: cap(0.55) },
  ...RAINFALL.map((index, i) => ({
    t: 15400 + i * 180, type: 'pluck', index, degree: 5 + index,
    velocity: cap(0.6 - 0.04 * i), pattern: 'rainfall-7-6-5-4-3-2-1',
  })),
  { t: 16500, type: 'pinchCreate', fromA: P(0.35, 0.85), fromB: P(0.55, 0.85), toA: P(0.10, 0.35), toB: P(0.90, 0.30), durationMs: 1100 },
  { t: 17600, type: 'create', a: P(0.10, 0.35), b: P(0.90, 0.30), source: 'demo' },
  { t: 18200, type: 'strum', from: P(0.08, 0.65), to: P(0.92, 0.65), durationMs: 1000, velocity: cap(0.6) },
  { t: 20000, type: 'clear' },
  { t: 20000, type: 'breathe', durationMs: 2000 },
].map((e) => Object.freeze(e)).sort((a, b) => a.t - b.t));

export function easeInOutCubic(t) {
  const x = Math.min(1, Math.max(0, t));
  return x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2;
}

const lerpPoint = (a, b, k) => ({ x: a.x + (b.x - a.x) * k, y: a.y + (b.y - a.y) * k });

// Where the fingertip ring sits for a pluck beat (fan/rain sweep lines).
function pluckPoint(action) {
  if (action.pattern?.startsWith('rainfall')) {
    return { x: 0.11 + action.index * 0.111, y: 0.72 };
  }
  return { x: 0.49 + action.index * 0.07, y: 0.68 };
}

const REST = [P(0.35, 0.75), P(0.65, 0.75)];
const CENTRE = [P(0.42, 0.55), P(0.58, 0.55)];

/**
 * Synthetic hands at demo-time t (ms, wraps into the loop).
 * @returns {[{id,point,pinching,visible},{id,point,pinching,visible}]}
 * Reduced motion: strum sweeps run at half speed and return sweeps are
 * dropped (calmer; timeline beats unchanged).
 */
export function demoHandsAt(timeMs, { reducedMotion = false } = {}) {
  const t = ((timeMs % DEMO_DURATION_MS) + DEMO_DURATION_MS) % DEMO_DURATION_MS;
  let hands = null;
  let segStart = -Infinity;

  const consider = (start, end, make) => {
    if (t >= start && t <= end && start >= segStart) {
      segStart = start;
      hands = make(Math.min(1, Math.max(0, (t - start) / Math.max(1, end - start))));
    }
  };

  for (const e of DEMO_TIMELINE) {
    if (e.type === 'strum') {
      if (reducedMotion && e.return) continue;
      const dur = e.durationMs * (reducedMotion ? 2 : 1);
      consider(e.t, e.t + dur, (k) => [
        { id: 0, point: lerpPoint(e.from, e.to, easeInOutCubic(k)), pinching: false, visible: true },
        { id: 1, point: { ...REST[1] }, pinching: false, visible: false },
      ]);
    } else if (e.type === 'pinchCreate') {
      // Pull apart pinched, then a 300 ms unpinched release tail.
      consider(e.t, e.t + e.durationMs + 300, () => {
        const pull = Math.min(1, Math.max(0, (t - e.t) / e.durationMs));
        const k = easeInOutCubic(pull);
        const pinching = t < e.t + e.durationMs;
        return [
          { id: 0, point: lerpPoint(e.fromA, e.toA, k), pinching, visible: true },
          { id: 1, point: lerpPoint(e.fromB, e.toB, k), pinching, visible: true },
        ];
      });
    } else if (e.type === 'pluck') {
      // Ring hops tap-to-tap: hold at this string, glide to the next.
      consider(e.t - 150, e.t + 150, (k) => [
        { id: 0, point: pluckPoint(e), pinching: false, visible: true },
        { id: 1, point: { ...REST[1] }, pinching: false, visible: false },
      ]);
    } else if (e.type === 'breathe') {
      consider(e.t, e.t + e.durationMs, (k) => [
        { id: 0, point: lerpPoint(REST[0], CENTRE[0], easeInOutCubic(k)), pinching: false, visible: true },
        { id: 1, point: lerpPoint(REST[1], CENTRE[1], easeInOutCubic(k)), pinching: false, visible: true },
      ]);
    }
  }

  if (!hands) {
    // Between beats: hands rest unpinched (preset entrance plays alone).
    hands = [
      { id: 0, point: { ...REST[0] }, pinching: false, visible: t >= 1000 },
      { id: 1, point: { ...REST[1] }, pinching: false, visible: t >= 1000 },
    ];
  }
  return hands;
}

/**
 * Actions with fromMs < t <= toMs, in timeline order (fresh copies).
 * Pass fromMs = -1 to include the t=0 Fan preset.
 */
export function demoActionsBetween(fromMs, toMs) {
  return DEMO_TIMELINE
    .filter((e) => e.t > fromMs && e.t <= toMs)
    .map((e) => ({ ...e, velocityCap: DEMO_VELOCITY_CAP }));
}

export class DemoPlayer {
  /**
   * @param {object} [callbacks] see file header.
   * @param {object} [opts] {loop=true, reducedMotion=false,
   *   raf, cancelRaf, now, document} — injectable for tests; document
   *   defaults to globalThis.document when present (pause on hidden).
   */
  constructor(callbacks = {}, opts = {}) {
    this._cb = callbacks ?? {};
    this.loop = opts.loop !== false;
    this.reducedMotion = !!opts.reducedMotion;
    // Arrow wrappers via globalThis: bare requestAnimationFrame stored
    // and called as a method (this._raf(step)) throws "Illegal
    // invocation" in Chrome/Safari — it requires this === window.
    // Never store the bare globals.
    this._raf = opts.raf ?? (typeof requestAnimationFrame === 'function'
      ? (cb) => globalThis.requestAnimationFrame(cb) : null);
    this._cancelRaf = opts.cancelRaf ?? (typeof cancelAnimationFrame === 'function'
      ? (id) => globalThis.cancelAnimationFrame(id) : null);
    this._now = opts.now ?? (() => (typeof performance !== 'undefined' ? performance.now() : Date.now()));
    this._document = opts.document ?? (typeof document !== 'undefined' ? document : null);
    this.playing = false;
    this.paused = false;
    this.timeMs = 0;
    this.loopCount = 0;
    this._lastTickAt = null;
    this._lastActionT = -1; // so the t=0 preset fires on the first tick
    this._rafId = null;
    this._autoPaused = false;
    this._onVisibility = () => {
      if (!this.playing) return;
      if (this._document.hidden) {
        if (!this.paused) { this._autoPaused = true; this.pause(); }
      } else if (this._autoPaused) {
        this._autoPaused = false;
        this.resume();
      }
    };
  }

  setCallbacks(callbacks) { this._cb = callbacks ?? {}; }

  /** Start (or restart) from t=0. start(nowMs) pins the clock for tests. */
  start(nowMs) {
    this.stop('restart', { silent: true });
    this.playing = true;
    this.paused = false;
    this._autoPaused = false;
    this.timeMs = 0;
    this.loopCount = 0;
    this._lastActionT = -1;
    this._lastTickAt = Number.isFinite(nowMs) ? nowMs : this._now();
    this._document?.addEventListener?.('visibilitychange', this._onVisibility);
    this._emitState();
    this.tick(this._lastTickAt); // fire t=0 preset + first hands immediately
    this._schedule();
    return this;
  }

  /**
   * Stop. Fires onExit({reason, keepStrings:true}) unless silent.
   * reason: 'interrupt' (any-touch) | 'user' | 'ended' | 'restart'.
   */
  stop(reason = 'user', { silent = false } = {}) {
    const wasPlaying = this.playing;
    this.playing = false;
    this.paused = false;
    this._autoPaused = false;
    if (this._rafId !== null) this._cancelRaf?.(this._rafId);
    this._rafId = null;
    this._document?.removeEventListener?.('visibilitychange', this._onVisibility);
    if (wasPlaying && !silent) {
      this._cb.onExit?.({ reason, keepStrings: true, timeMs: this.timeMs });
      this._emitState();
    }
    return this;
  }

  /** Any-touch exit: demo stops, current strings stay playable. */
  interrupt() { return this.stop('interrupt'); }

  pause() {
    if (!this.playing || this.paused) return this;
    this.paused = true;
    this._emitState();
    return this;
  }

  resume(nowMs) {
    if (!this.playing || !this.paused) return this;
    this.paused = false;
    this._lastTickAt = Number.isFinite(nowMs) ? nowMs : this._now();
    this._emitState();
    this._schedule();
    return this;
  }

  /**
   * Advance to wall-time nowMs (rAF timestamp or manual test clock).
   * Demo-time accumulates only while playing and not paused, so hiding
   * the tab never causes a burst of skipped notes on return.
   */
  tick(nowMs) {
    if (!this.playing) return this;
    const now = Number.isFinite(nowMs) ? nowMs : this._now();
    if (this.paused) { this._lastTickAt = now; return this; }
    const dt = Math.max(0, now - (this._lastTickAt ?? now));
    this._lastTickAt = now;
    let target = this.timeMs + dt;

    while (target >= DEMO_DURATION_MS) {
      // Fire the tail of this loop, then wrap (or end).
      this._fireActions(this._lastActionT, DEMO_DURATION_MS);
      if (!this.loop) {
        this.timeMs = DEMO_DURATION_MS;
        this._cb.onHands?.(demoHandsAt(this.timeMs, { reducedMotion: this.reducedMotion }), this.timeMs);
        this.stop('ended');
        return this;
      }
      target -= DEMO_DURATION_MS;
      this.loopCount++;
      this._lastActionT = -1;
      this._dispatch({ t: 0, type: 'loop', loopCount: this.loopCount, velocityCap: DEMO_VELOCITY_CAP });
      if (target < DEMO_DURATION_MS) {
        this._fireActions(this._lastActionT, target);
        this._lastActionT = target;
      }
    }

    this._fireActions(this._lastActionT, target);
    this._lastActionT = target;
    this.timeMs = target;
    this._cb.onHands?.(demoHandsAt(target, { reducedMotion: this.reducedMotion }), target);
    return this;
  }

  _fireActions(fromMs, toMs) {
    for (const action of demoActionsBetween(fromMs, toMs)) this._dispatch(action);
  }

  _dispatch(action) {
    const a = { ...action, reducedMotion: this.reducedMotion };
    this._cb.onAction?.(a);
    const specific = {
      preset: this._cb.onPreset, strum: this._cb.onStrum,
      create: this._cb.onCreate, pluck: this._cb.onPluck, clear: this._cb.onClear,
    }[a.type];
    specific?.(a);
  }

  _schedule() {
    if (!this._raf || !this.playing || this.paused || this._rafId !== null) return;
    const step = (now) => {
      this._rafId = null;
      if (!this.playing || this.paused) return;
      this.tick(now);
      this._schedule();
    };
    this._rafId = this._raf(step);
  }

  _emitState() {
    this._cb.onStateChange?.({ playing: this.playing, paused: this.paused, timeMs: this.timeMs });
  }
}

/** Convenience: new DemoPlayer(callbacks, opts).start(). */
export function startDemo(callbacks, opts = {}) {
  return new DemoPlayer(callbacks, opts).start(opts.startAt);
}
