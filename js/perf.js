// AirHarp adaptive quality — pure, clock-injected tier machine.
// No DOM at import time; runs in Node unit tests with scripted frames.
// Spec: research/piece-perf.md §2 (tiers T0–T3, hysteresis, anti-flap).
//
// Tiers degrade in perceptual-loss order: particles/trails -> glow ->
// DPR -> string/skeleton detail -> detect stride. Sound never degrades.
// The app feeds one sample per rendered frame and applies `params`.

/* ------------------------------------------------------------------ */
/* Tier table (piece-perf §2.1, verbatim values)                       */
/* ------------------------------------------------------------------ */

export const TIERS = Object.freeze([
  Object.freeze({
    tier: 0, name: 'T0 High',
    dpr: 2.0, glowPasses: 3, particles: 512, particleSpawn: 24,
    trails: true, trailPoints: 12, sparkles: true, sparkleRate: 1,
    stringSegments: 32, vibrationModes: 3, shimmer: true,
    skeleton: 'thin', detectStride: 1, trackingDownscale: false,
    reverb: true, echo: true, drone: true, recordFps: 30,
    ksCacheBytes: 16 * 1024 * 1024, ksBuckets: 4, instruments: 3,
  }),
  Object.freeze({
    tier: 1, name: 'T1 Balanced',
    dpr: 1.5, glowPasses: 2, particles: 256, particleSpawn: 14,
    trails: true, trailPoints: 8, sparkles: true, sparkleRate: 0.5,
    stringSegments: 24, vibrationModes: 2, shimmer: true,
    skeleton: 'thin', detectStride: 1, trackingDownscale: false,
    reverb: true, echo: true, drone: true, recordFps: 30,
    ksCacheBytes: 16 * 1024 * 1024, ksBuckets: 4, instruments: 3,
  }),
  Object.freeze({
    tier: 2, name: 'T2 Low',
    dpr: 1.25, glowPasses: 1, particles: 96, particleSpawn: 6,
    trails: false, trailPoints: 0, sparkles: false, sparkleRate: 0,
    stringSegments: 16, vibrationModes: 1, shimmer: false,
    skeleton: 'thin-sparse', detectStride: 2, trackingDownscale: 'cpu-only',
    reverb: true, echo: false, drone: false, recordFps: 24,
    ksCacheBytes: 8 * 1024 * 1024, ksBuckets: 2, instruments: 2,
  }),
  Object.freeze({
    tier: 3, name: 'T3 Survival',
    dpr: 1.0, glowPasses: 1, particles: 0, particleSpawn: 0,
    trails: false, trailPoints: 0, sparkles: false, sparkleRate: 0,
    stringSegments: 12, vibrationModes: 1, shimmer: false,
    skeleton: 'dots', detectStride: 3, trackingDownscale: true,
    reverb: false, echo: false, drone: false, recordFps: 24,
    ksCacheBytes: 8 * 1024 * 1024, ksBuckets: 2, instruments: 1,
  }),
]);

/** Thresholds + hysteresis timings (piece-perf §2.5, exact). */
export const PERF = Object.freeze({
  windowFrames: 90,
  minWindowMs: 1500,
  warmupMs: 1000,
  downgradeWorkP95Ms: 14,
  upgradeWorkP95Ms: 8, // dead band 8<->14: sitting at 11 ms never moves
  downgradeMissRate: 0.10,
  upgradeMissRate: 0.01,
  missIntervalMs: 25, // missed vsync at 60 Hz
  downgradeInferMs: 22, // stride 1
  downgradeInferStrideMs: 40, // stride >= 2
  upgradeInferMs: 10,
  upgradeInferStrideMs: 18,
  inferEmaAlpha: 0.1,
  emergencyFrameMs: 50,
  emergencyFrames: 3,
  emergencyWorkP95Ms: 33,
  downgradeCooldownMs: 3000,
  upgradeCleanMs: 8000,
  upgradeSinceChangeMs: 10000,
  flapWindowMs: 20000,
  flapLockMs: 60000,
  ceilingCleanMs: 60000,
  pinchDeferMaxMs: 2000,
  upgradeHandRatio: 0.30,
});

const clampTier = (t) => Math.min(3, Math.max(0, Math.round(Number(t) || 0)));

/** Params for a tier (fresh copy; reduced-motion kills particles/trails). */
export function tierParams(tier, opts = {}) {
  const params = { ...TIERS[clampTier(tier)] };
  if (opts.reducedMotion) {
    params.particles = 0;
    params.particleSpawn = 0;
    params.trails = false;
    params.trailPoints = 0;
    params.sparkles = false;
    params.sparkleRate = 0;
  }
  return params;
}

/**
 * Initial tier before any measurement (§2.4). Unknown memory/cores (iOS)
 * means "judge by frames", never "weak".
 * @param {{delegate?:'gpu'|'cpu', deviceMemory?:number,
 *          hardwareConcurrency?:number, cores?:number, demo?:boolean}} env
 */
export function initialTier(env = {}) {
  if (env.demo) return 1;
  const mem = Number(env.deviceMemory);
  const cores = Number(env.hardwareConcurrency ?? env.cores);
  const memKnown = Number.isFinite(mem) && mem > 0;
  const coresKnown = Number.isFinite(cores) && cores > 0;
  if ((memKnown && mem <= 2) || (coresKnown && cores <= 4)) return 2;
  if (env.delegate === 'cpu') return 2;
  // GPU (or unknown delegate): strong or unknown-iOS -> T0, weaker -> T1.
  const strong =
    (!memKnown || mem >= 4) && (!coresKnown || cores >= 6);
  return strong ? 0 : 1;
}

/** Percentile (0..100) of a numeric array; NaN-safe, input not mutated. */
export function percentile(values, p) {
  const sorted = [...values].filter(Number.isFinite).sort((a, b) => a - b);
  if (!sorted.length) return 0;
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((p / 100) * sorted.length) - 1),
  );
  return sorted[idx];
}

export const p95 = (values) => percentile(values, 95);

/* ------------------------------------------------------------------ */
/* QualityManager                                                      */
/* ------------------------------------------------------------------ */

/**
 * @param {object} [opts]
 * @param {number} [opts.tier] starting tier (else initialTier(opts.env))
 * @param {object} [opts.env] for initialTier: {delegate, deviceMemory, cores, demo}
 * @param {()=>number} [opts.now] ms clock (samples may also carry timestamps)
 * @param {(tier:number, params:object, reason:string)=>void} [opts.onTierChange]
 * @param {boolean} [opts.reducedMotion]
 * @param {number} [opts.warmupMs] ignore samples this long after start/reset
 * @param {number} [opts.windowFrames] rolling window size (default 90)
 * @param {number} [opts.vsyncMs] observed vsync interval (120 Hz scaling)
 */
export class QualityManager {
  constructor(opts = {}) {
    this._now = opts.now || (() => Date.now());
    this._onTierChange = opts.onTierChange || (() => {});
    this._reducedMotion = Boolean(opts.reducedMotion);
    this._warmupMs = opts.warmupMs ?? PERF.warmupMs;
    this._windowFrames = opts.windowFrames ?? PERF.windowFrames;
    this._vsyncMs = opts.vsyncMs > 0 ? opts.vsyncMs : 1000 / 60;

    this.tier = clampTier(opts.tier !== undefined ? opts.tier : initialTier(opts.env));
    this._startedAt = this._now();
    this._warmupUntil = this._startedAt + this._warmupMs;
    this._window = []; // {t, workMs, intervalMs} hand-present frames only
    this._handWindow = []; // booleans, all frames, for upgrade hand ratio
    this._inferEMA = null;
    this._consecutiveEmergency = 0;
    this._lastChangeAt = -Infinity;
    this._lastDirection = 0; // +1 downgrade (tier up), -1 upgrade
    this.flapCount = 0;
    this._lockedUntil = -Infinity; // upgrades blocked until this time
    this._sessionLocked = false;
    this._ceiling = null; // best (lowest index) tier allowed until 60 s clean
    this._ceilingCleanSince = null;
    this._cleanSince = null; // upgrade conditions continuously true since
    this._recording = false;
    this._pinchPreview = false;
    this._pendingTier = null; // downgrade deferred by pinch preview
    this._pendingSince = null;
    this._batteryCeiling = null; // best tier allowed by battery
    this.lastReason = 'initial';
    this._lastSampleAt = null;
  }

  /** Effective params. During a pinch-deferred downgrade, particle/glow
   *  steps apply immediately; DPR/stride wait (§2.5 / PERF-07). */
  get params() {
    const params = tierParams(this.tier, { reducedMotion: this._reducedMotion });
    if (this._pendingTier !== null) {
      const pending = tierParams(this._pendingTier, { reducedMotion: this._reducedMotion });
      params.particles = pending.particles;
      params.particleSpawn = pending.particleSpawn;
      params.glowPasses = pending.glowPasses;
      params.trails = pending.trails;
      params.trailPoints = pending.trailPoints;
      params.sparkles = pending.sparkles;
      params.sparkleRate = pending.sparkleRate;
      params.pendingTier = this._pendingTier;
    }
    return params;
  }

  get pendingTier() { return this._pendingTier; }
  get ceiling() { return this._ceiling; }
  get recording() { return this._recording; }

  /** Snapshot for the ?perf=1 debug overlay. */
  stats(nowMs) {
    const now = nowMs !== undefined ? nowMs : this._now();
    return {
      tier: this.tier,
      params: this.params,
      workP95: this._workP95(),
      missRate: this._missRate(),
      inferEMA: this._inferEMA,
      windowFrames: this._window.length,
      handRatio: this._handRatio(),
      flapCount: this.flapCount,
      ceiling: this._ceiling,
      batteryCeiling: this._batteryCeiling,
      locked: this._sessionLocked || now < this._lockedUntil,
      pendingTier: this._pendingTier,
      lastReason: this.lastReason,
      lastChangeAt: this._lastChangeAt === -Infinity ? null : this._lastChangeAt,
    };
  }

  /** Ignore samples for warmupMs (Start / camera flip / resize / record start). */
  resetWarmup(nowMs) {
    const now = nowMs !== undefined ? nowMs : this._now();
    this._warmupUntil = now + this._warmupMs;
    this._window.length = 0;
    this._handWindow.length = 0;
    this._cleanSince = null;
    this._ceilingCleanSince = null;
    this._consecutiveEmergency = 0;
  }

  setRecording(recording, nowMs) {
    this._recording = Boolean(recording);
    if (this._recording) {
      this._cleanSince = null; // upgrades suppressed while recording
      this.resetWarmup(nowMs); // recording-start transient (§2.5)
    }
  }

  /** Pinch preview active: DPR/stride downgrade steps defer (≤2 s). */
  setPinchPreview(active, nowMs) {
    const now = nowMs !== undefined ? nowMs : this._now();
    this._pinchPreview = Boolean(active);
    if (!this._pinchPreview) this._applyPending(now, 'pinch-idle');
  }

  /**
   * Battery ceiling (§5): discharging <20% -> best T1, <10% -> best T2.
   * Ceiling only, never a forced instant drop. Absent API = no cap.
   */
  setBattery(battery) {
    if (!battery || battery.charging || !Number.isFinite(battery.level)) {
      this._batteryCeiling = null;
    } else if (battery.level < 0.10) this._batteryCeiling = 2;
    else if (battery.level < 0.20) this._batteryCeiling = 1;
    else this._batteryCeiling = null;
    return this._batteryCeiling;
  }

  /** Force a tier (debug / demo switch). Resets flap/ceiling bookkeeping. */
  forceTier(tier, reason = 'forced') {
    const now = this._now();
    this._pendingTier = null;
    this._pendingSince = null;
    this._applyTier(clampTier(tier), now, reason, { force: true });
    return this.tier;
  }

  /**
   * Feed one rendered frame.
   * @param {{workMs:number, intervalMs?:number, inferMs?:number,
   *          handsPresent?:boolean, hands?:number, timestamp?:number,
   *          pinchPreview?:boolean, recording?:boolean}} frame
   * @returns {number} current tier after any change
   */
  sample(frame = {}) {
    const now =
      frame.timestamp !== undefined ? frame.timestamp
      : frame.now !== undefined ? frame.now
      : this._now();
    if (frame.recording !== undefined) this._recording = Boolean(frame.recording);
    if (frame.pinchPreview !== undefined) this._pinchPreview = Boolean(frame.pinchPreview);
    if (now < this._warmupUntil) return this.tier;

    const workMs = Number(frame.workMs);
    if (!Number.isFinite(workMs) || workMs < 0) return this.tier;
    const intervalMs =
      frame.intervalMs !== undefined
        ? Number(frame.intervalMs)
        : this._lastSampleAt !== null
          ? now - this._lastSampleAt
          : this._vsyncMs;
    this._lastSampleAt = now;

    const handsPresent =
      frame.handsPresent !== undefined
        ? Boolean(frame.handsPresent)
        : frame.hands !== undefined
          ? Number(frame.hands) > 0
          : true;
    this._handWindow.push(handsPresent);
    if (this._handWindow.length > this._windowFrames) this._handWindow.shift();

    // Emergency: 3 consecutive frames over 50 ms, hands or not.
    this._consecutiveEmergency =
      workMs > PERF.emergencyFrameMs ? this._consecutiveEmergency + 1 : 0;
    if (this._consecutiveEmergency >= PERF.emergencyFrames) {
      this._consecutiveEmergency = 0;
      this._downgrade(2, now, 'emergency-frames', { emergency: true });
      return this.tier;
    }

    // Idle exclusion: no-hands frames don't feed the quality window and
    // break any clean streak, so cheap idle time can't earn an upgrade.
    if (!handsPresent) {
      this._cleanSince = null;
      this._ceilingCleanSince = null;
      this._maybeApplyPending(now);
      return this.tier;
    }

    this._window.push({ t: now, workMs, intervalMs });
    if (this._window.length > this._windowFrames) this._window.shift();

    if (Number.isFinite(frame.inferMs)) {
      this._inferEMA =
        this._inferEMA === null
          ? Number(frame.inferMs)
          : this._inferEMA + PERF.inferEmaAlpha * (Number(frame.inferMs) - this._inferEMA);
    }

    this._maybeApplyPending(now);
    if (!this._windowReady(now)) return this.tier;

    const workP95 = this._workP95();
    const missRate = this._missRate();
    const stride = TIERS[this.tier].detectStride;
    const inferDown = stride >= 2 ? PERF.downgradeInferStrideMs : PERF.downgradeInferMs;
    const inferUp = stride >= 2 ? PERF.upgradeInferStrideMs : PERF.upgradeInferMs;

    // Emergency: sustained p95 beyond two vsyncs.
    if (workP95 > PERF.emergencyWorkP95Ms && this.tier < 3) {
      if (now - this._lastChangeAt >= PERF.downgradeCooldownMs || this._lastDirection !== 1) {
        this._downgrade(2, now, 'emergency-p95', { emergency: true });
        return this.tier;
      }
    }

    const tooSlow =
      workP95 > PERF.downgradeWorkP95Ms ||
      missRate > PERF.downgradeMissRate ||
      (this._inferEMA !== null && this._inferEMA > inferDown);
    if (tooSlow) {
      this._cleanSince = null;
      this._ceilingCleanSince = null;
      if (this.tier < 3 && now - this._lastChangeAt >= PERF.downgradeCooldownMs) {
        const reason =
          workP95 > PERF.downgradeWorkP95Ms ? 'work-p95'
          : missRate > PERF.downgradeMissRate ? 'miss-rate'
          : 'infer-ema';
        this._downgrade(1, now, reason);
      }
      return this.tier;
    }

    // Upgrade path: everything comfortably inside the dead band.
    const clean =
      workP95 < PERF.upgradeWorkP95Ms &&
      missRate < PERF.upgradeMissRate &&
      (this._inferEMA === null || this._inferEMA < inferUp) &&
      this._handRatio() >= PERF.upgradeHandRatio;
    if (!clean || this._recording) {
      this._cleanSince = null;
      if (!clean) this._ceilingCleanSince = null;
      return this.tier;
    }
    if (this._cleanSince === null) this._cleanSince = now;
    if (this._ceiling !== null && this.tier === this._ceiling) {
      if (this._ceilingCleanSince === null) this._ceilingCleanSince = now;
      if (now - this._ceilingCleanSince >= PERF.ceilingCleanMs) {
        this._ceiling = null; // 60 s clean at the ceiling: one retry allowed
        this._ceilingCleanSince = null;
      }
    }

    const bestAllowed = Math.max(
      this._ceiling ?? 0,
      this._batteryCeiling ?? 0,
      this._recording ? 1 : 0,
    );
    const locked = this._sessionLocked || now < this._lockedUntil;
    if (
      this.tier > 0 &&
      this.tier - 1 >= bestAllowed &&
      !locked &&
      this._pendingTier === null &&
      now - this._cleanSince >= PERF.upgradeCleanMs &&
      now - this._lastChangeAt >= PERF.upgradeSinceChangeMs
    ) {
      this._upgrade(now, 'clean');
    }
    return this.tier;
  }

  /** Convenience: sample(workMs, intervalMs, inferMs, opts). */
  frame(workMs, intervalMs, inferMs, opts = {}) {
    return this.sample({ ...opts, workMs, intervalMs, inferMs });
  }

  /* --- internals --- */

  _windowReady(now) {
    // Full 90-frame window = the spec's min ~1.5 s of data at 60 fps.
    return this._window.length >= this._windowFrames;
  }

  _windowSpanMs() {
    if (this._window.length < 2) return 0;
    return this._window[this._window.length - 1].t - this._window[0].t;
  }

  _workP95() {
    return p95(this._window.map((f) => f.workMs));
  }

  _missRate() {
    if (!this._window.length) return 0;
    const threshold = Math.max(PERF.missIntervalMs, 1.5 * this._vsyncMs);
    const misses = this._window.filter((f) => f.intervalMs > threshold).length;
    return misses / this._window.length;
  }

  _handRatio() {
    if (!this._handWindow.length) return 0;
    return this._handWindow.filter(Boolean).length / this._handWindow.length;
  }

  _downgrade(steps, now, reason, opts = {}) {
    const target = clampTier(this.tier + steps);
    if (target === this.tier) return false;
    // Pinch preview: shed particles/glow now, defer DPR/stride (≤2 s).
    // Emergency downgrades apply immediately regardless.
    if (this._pinchPreview && !opts.emergency) {
      if (this._pendingTier === null) this._pendingSince = now; // keep earliest
      this._pendingTier = Math.max(this._pendingTier ?? 0, target);
      this.lastReason = `${reason}-deferred-pinch`;
      return false;
    }
    this._pendingTier = null;
    this._pendingSince = null;
    this._applyTier(target, now, reason);
    // Ceiling memory: don't retry the tier that just failed for 60 s.
    this._ceiling = target;
    this._ceilingCleanSince = null;
    return true;
  }

  _upgrade(now, reason) {
    const target = clampTier(this.tier - 1);
    if (target === this.tier) return false;
    this._applyTier(target, now, reason);
    return true;
  }

  _applyTier(target, now, reason, opts = {}) {
    const direction = target > this.tier ? 1 : target < this.tier ? -1 : 0;
    if (!opts.force && direction !== 0) {
      // Flap detection: reversal within 20 s of the previous change.
      if (
        this._lastDirection !== 0 &&
        direction !== this._lastDirection &&
        now - this._lastChangeAt <= PERF.flapWindowMs
      ) {
        this.flapCount++;
        if (this.flapCount >= 3) this._sessionLocked = true;
        else if (this.flapCount === 2) this._lockedUntil = now + PERF.flapLockMs;
      }
    }
    this.tier = target;
    this._lastChangeAt = now;
    if (direction !== 0) this._lastDirection = direction;
    this.lastReason = reason;
    this._cleanSince = null;
    // Fresh window after a change: old-tier frames must not judge the new
    // tier (also enforces "one step, then re-measure").
    this._window.length = 0;
    this._handWindow.length = 0;
    try { this._onTierChange(this.tier, this.params, reason); } catch { /* UI */ }
  }

  _maybeApplyPending(now) {
    if (this._pendingTier === null) return;
    if (!this._pinchPreview || now - this._pendingSince >= PERF.pinchDeferMaxMs) {
      this._applyPending(now, this._pinchPreview ? 'pinch-defer-timeout' : 'pinch-idle');
    }
  }

  _applyPending(now, reason) {
    if (this._pendingTier === null) return;
    const target = this._pendingTier;
    this._pendingTier = null;
    this._pendingSince = null;
    if (target > this.tier) {
      this._applyTier(target, now, reason);
      this._ceiling = target;
      this._ceilingCleanSince = null;
    }
  }
}

export default QualityManager;
