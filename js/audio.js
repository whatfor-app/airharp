// AirHarp audio engine — vanilla ES module, no dependencies.
//
// Two layers:
//   1. Pure, testable functions (scales, length->note, freq math, velocity
//      mapping, Karplus-Strong buffer rendering, impulse-response generation).
//      These run anywhere, including Node unit tests.
//   2. `AudioEngine` — the WebAudio graph. The AudioContext is created lazily
//      inside ensure()/unlock() (call it from the Start tap / any user
//      gesture), so importing this module never touches WebAudio and never
//      crashes outside a browser.
//
// Pluck synthesis: Karplus-Strong rendered offline into an AudioBuffer
// (noise burst -> feedback delay line with averaging lowpass), cached per
// pitch + velocity bucket. Buffer playback is far more reliable across
// iOS Safari / Android Chrome than a live feedback-delay graph, and the
// render is a few ms for a ~3 s buffer.
//
// Graph:  voices -> dry -----------------------> master -> limiter -> destination
//         voices -> sendReverb -> convolver -> wet -> master
//         voices -> sendEcho -> delay 340ms -+-> echoReturn -> master
//                                            +-> LP/HP fb 0.32 -> delay
//         drone -> LP900 -> droneBus ----------> master (+0.15 reverb send)
//         preview osc -> previewGain ----------> master
//         limiter also feeds a MediaStreamDestination for recording.

/* ------------------------------------------------------------------ */
/* Pure helpers                                                        */
/* ------------------------------------------------------------------ */

/** Clamp to 0..1. NaN / non-finite input becomes 0. */
export function clamp01(value) {
  const v = Number(value);
  if (!Number.isFinite(v)) return 0;
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

/** Clamp a velocity to 0..1 (NaN -> 0). */
export function clampVelocity(velocity) {
  return clamp01(velocity);
}

/** Instruments (piece-music §1). Default 'harp' = original behaviour. */
export const INSTRUMENTS = Object.freeze(['harp', 'koto', 'piano']);

/** Per-instrument send trims (piece-music §1 tables). */
export const INSTRUMENT_TRIMS = Object.freeze({
  harp: Object.freeze({ reverb: 1.0, echo: 1.0 }),
  koto: Object.freeze({ reverb: 0.8, echo: 0.7 }),
  piano: Object.freeze({ reverb: 0.9, echo: 0.85 }),
});

export function resolveInstrument(name) {
  return INSTRUMENTS.includes(name) ? name : 'harp';
}

/**
 * Perceptual velocity -> voice gain, per instrument. Max ~0.55 (harp)
 * so a dozen simultaneous plucks sum into the limiter rather than clipping.
 * Optional instrument arg defaults 'harp' (original curve, unchanged).
 */
export function velocityToGain(velocity, instrument = 'harp') {
  const v = clampVelocity(velocity);
  switch (resolveInstrument(instrument)) {
    case 'koto': return 0.48 * Math.pow(v, 1.35);
    case 'piano': return 0.60 * Math.pow(v, 1.7);
    default: return 0.55 * Math.pow(v, 1.5);
  }
}

/** Velocity -> lowpass cutoff (Hz) for pluck brightness, per instrument. */
export function velocityToBrightness(velocity, instrument = 'harp') {
  const v = clampVelocity(velocity);
  switch (resolveInstrument(instrument)) {
    case 'koto': return 1600 * Math.pow(8.75, v); // 1.6k .. 14k
    case 'piano': return 700 * Math.pow(9.3, v); // ~700 .. 6.5k, never bright
    default: return 900 * Math.pow(10, v); // 900 Hz (soft) .. 9000 Hz (hard)
  }
}

/**
 * Fingertip speed (stage-units/sec, aspect-corrected) -> velocity for a
 * genuine string crossing (piece-music §1.4): dead zone below 0.15,
 * full scale at 2.2, floor 0.12 so a crossed string always speaks.
 * Call only on a real crossing — speed 0 still returns the floor.
 */
export function velocityFromSpeed(speed) {
  const s = Number(speed);
  if (Number.isNaN(s)) return 0.12;
  if (s === Infinity) return 1;
  return Math.max(0.12, clamp01((s - 0.15) / (2.2 - 0.15)));
}

/** MIDI note number -> frequency in Hz (A4 = 69 = 440 Hz). */
export function freqFromMidi(midi) {
  return 440 * Math.pow(2, (midi - 69) / 12);
}

/** Frequency in Hz -> nearest MIDI note number. */
export function midiFromFreq(freq) {
  return Math.round(69 + 12 * Math.log2(freq / 440));
}

const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

/** MIDI note number -> name like "C3", "F#4". */
export function noteName(midi) {
  const m = Math.round(midi);
  return NOTE_NAMES[((m % 12) + 12) % 12] + (Math.floor(m / 12) - 1);
}

/* ------------------------------------------------------------------ */
/* Scales + length -> note                                             */
/* ------------------------------------------------------------------ */

/** Semitone offsets from the root, one octave each. Root is C. */
export const SCALES = Object.freeze({
  majorPent: Object.freeze([0, 2, 4, 7, 9]),
  minorPent: Object.freeze([0, 3, 5, 7, 10]),
  hirajoshi: Object.freeze([0, 2, 3, 7, 8]),
});

export const SCALE_NAMES = Object.freeze(Object.keys(SCALES));

/** Lowest note (longest string): C3. */
export const ROOT_MIDI = 48;

/** Pitch span across the full string-length range, in octaves. */
export const RANGE_OCTAVES = 2.5;

function resolveScale(scaleName) {
  return Object.prototype.hasOwnProperty.call(SCALES, scaleName)
    ? SCALES[scaleName]
    : SCALES.majorPent;
}

/**
 * Map a normalised string length to a scale-quantised note.
 * Longer string = lower pitch: lengthNorm 1 -> root (C3),
 * lengthNorm 0 -> top of the ~2.5-octave range. Monotonic non-increasing
 * in lengthNorm. Out-of-range lengths are clamped; unknown scale names
 * fall back to majorPent.
 *
 * @param {number} lengthNorm 0..1 (0 = shortest, 1 = longest)
 * @param {string} [scaleName] 'majorPent' | 'minorPent' | 'hirajoshi'
 * @param {number} [rootMidi] MIDI note of the longest string
 * @returns {{midi:number, freq:number, name:string, degree:number, scale:string}}
 */
export function noteFromLength(lengthNorm, scaleName = 'majorPent', rootMidi = ROOT_MIDI) {
  const scale = resolveScale(scaleName);
  const totalDegrees = Math.floor(RANGE_OCTAVES * scale.length) + 1; // 13 for 5-note scales
  const t = clamp01(lengthNorm);
  const degree = Math.round((1 - t) * (totalDegrees - 1)); // 0 = lowest
  const midi = rootMidi + 12 * Math.floor(degree / scale.length) + scale[degree % scale.length];
  return {
    midi,
    freq: freqFromMidi(midi),
    name: noteName(midi),
    degree,
    scale: Object.prototype.hasOwnProperty.call(SCALES, scaleName) ? scaleName : 'majorPent',
  };
}

/** MIDI for a scale degree (0 = root, 12 = top). Degree-preserving retune (§6). */
export function midiForDegree(degree, scaleName = 'majorPent', rootMidi = ROOT_MIDI) {
  const scale = resolveScale(scaleName);
  const totalDegrees = Math.floor(RANGE_OCTAVES * scale.length) + 1;
  const d = Math.min(totalDegrees - 1, Math.max(0, Math.round(Number(degree) || 0)));
  return rootMidi + 12 * Math.floor(d / scale.length) + scale[d % scale.length];
}

/**
 * Continuous (unquantised) MIDI for a length, piecewise-linear between
 * degree pitches so it is exact at every degree length (piece-strings §3.1).
 */
export function continuousMidiFromLength(lengthNorm, scaleName = 'majorPent', rootMidi = ROOT_MIDI) {
  const scale = resolveScale(scaleName);
  const totalDegrees = Math.floor(RANGE_OCTAVES * scale.length) + 1;
  const degreeFloat = (1 - clamp01(lengthNorm)) * (totalDegrees - 1);
  const k = Math.min(totalDegrees - 2, Math.floor(degreeFloat));
  const frac = degreeFloat - k;
  const lo = midiForDegree(k, scaleName, rootMidi);
  const hi = midiForDegree(k + 1, scaleName, rootMidi);
  return lo + (hi - lo) * frac;
}

/**
 * Magnetised pitch-bend preview (piece-strings §3.2): continuous pitch
 * pulled toward the quantised scale note, 0.18 st deadband, max offset
 * ~0.99 st. Anchoring still lands exactly on the quantised note.
 * @returns {{midi:number, bendMidi:number, continuousMidi:number,
 *   quantisedMidi:number, offset:number, freq:number, name:string,
 *   degree:number, scale:string}}
 */
export function previewBend(lengthNorm, scaleName = 'majorPent', rootMidi = ROOT_MIDI) {
  const note = noteFromLength(lengthNorm, scaleName, rootMidi);
  const continuousMidi = continuousMidiFromLength(lengthNorm, scaleName, rootMidi);
  const d = continuousMidi - note.midi;
  const excess = Math.max(0, Math.abs(d) - 0.18);
  // Cap at 0.99 st (STR-12): hirajoshi's octave-wrap gap is 4 st, wider
  // than the 3 st the uncapped formula assumed.
  const offset = Math.sign(d) * Math.min(0.99, excess * 0.75);
  const bendMidi = note.midi + offset;
  return {
    ...note,
    midi: bendMidi,
    bendMidi,
    continuousMidi,
    quantisedMidi: note.midi,
    offset,
    freq: freqFromMidi(bendMidi),
  };
}

/** Bend-preview frequency (Hz) for a length. Alias of previewBend().freq. */
export function bendFreqForLength(lengthNorm, scaleName = 'majorPent', rootMidi = ROOT_MIDI) {
  return previewBend(lengthNorm, scaleName, rootMidi).freq;
}

/**
 * Live rubber-band stretch pitch (.5): frequency while holding a
 * stretched string. ratio 1 = rest freq; bend = clamp(18*log2(ratio),
 * 0, 12) semitones, so freq rises monotonically with stretch and caps
 * at one octave. Pure — unit-tested without WebAudio.
 */
export function stretchBendSemitones(ratio) {
  const r = Number.isFinite(ratio) ? Math.max(1, ratio) : 1;
  return Math.min(12, Math.max(0, 18 * Math.log2(r)));
}
export function stretchFreq(baseFreq, ratio) {
  if (!Number.isFinite(baseFreq) || baseFreq <= 0) return baseFreq;
  return baseFreq * Math.pow(2, stretchBendSemitones(ratio) / 12);
}

/* ------------------------------------------------------------------ */
/* Karplus-Strong + impulse response (pure DSP, no WebAudio)           */
/* ------------------------------------------------------------------ */

// Small deterministic PRNG so renders are reproducible in tests.
function mulberry32(seed) {
  let a = (seed >>> 0) || 1;
  return function next() {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Render a Karplus-Strong plucked string into a Float32Array.
 * Noise burst (brightness shaped by velocity) circulating in a delay line
 * whose feedback is an averaging lowpass — the classic harp/guitar synth.
 * A faint decaying fundamental is mixed in so low notes survive phone
 * speakers. Peak-normalised to 0.9, tail faded to avoid clicks.
 *
 * @param {{freq:number, sampleRate?:number, durationSec?:number,
 *          velocity?:number, seed?:number, instrument?:string}} opts
 *   instrument 'harp' (default, original output bit-for-bit) or 'koto'
 *   (brighter/shorter KS + pick transient, piece-music §1.2).
 *   'piano' is not KS — use renderAdditivePiano; passing it here renders harp.
 * @returns {Float32Array}
 */
export function renderKarplusStrong(opts = {}) {
  const freq = Number(opts.freq);
  if (!Number.isFinite(freq) || freq <= 0) {
    throw new RangeError(`renderKarplusStrong: freq must be > 0, got ${opts.freq}`);
  }
  const sampleRate = opts.sampleRate > 0 ? opts.sampleRate : 44100;
  const velocity = clampVelocity(opts.velocity === undefined ? 0.7 : opts.velocity);
  const rng = mulberry32(opts.seed === undefined ? 1 : opts.seed);
  const koto = opts.instrument === 'koto';

  // Decay time (to -60 dB): low strings ring longer. Koto rings ~half as long.
  const t60 = koto
    ? Math.min(2.2, Math.max(0.9, 2.2 - Math.log2(freq / 130) * 0.45))
    : Math.min(4.2, Math.max(1.8, 4.2 - Math.log2(freq / 130) * 0.7));
  const durationSec = opts.durationSec > 0 ? opts.durationSec : t60 * 0.95 + 0.1;
  const length = Math.max(1, Math.floor(durationSec * sampleRate));
  const out = new Float32Array(length);

  const period = Math.max(2, Math.round(sampleRate / freq));
  // Initial noise burst, one-pole lowpassed: harder pluck = brighter burst.
  const alpha = koto ? 0.65 + 0.35 * velocity : 0.2 + 0.8 * velocity;
  let lp = 0;
  for (let i = 0; i < Math.min(period, length); i++) {
    lp += alpha * ((rng() * 2 - 1) - lp);
    out[i] = lp;
  }
  // Feedback: y[i] = g * ((1-b)*y[i-N] + b*y[i-N-1]).
  // b = 0.5 is classic KS; harder plucks average less (brighter, longer highs).
  const blend = koto ? 0.5 - 0.32 * velocity : 0.5 - 0.18 * velocity;
  const g = Math.min(0.9995, Math.pow(10, -3 / (freq * t60)));
  for (let i = period; i < length; i++) {
    const prev = out[i - period];
    const prev2 = i - period - 1 >= 0 ? out[i - period - 1] : prev;
    out[i] = g * ((1 - blend) * prev + blend * prev2);
  }
  // Faint body fundamental, decaying faster than the string.
  const bodyAmp = koto ? 0.05 : 0.12;
  const bodyTau = koto ? t60 / 8 : t60 / 6;
  const w = (2 * Math.PI * freq) / sampleRate;
  for (let i = 0; i < length; i++) {
    out[i] += bodyAmp * Math.sin(w * i) * Math.exp(-i / (bodyTau * sampleRate));
  }
  if (koto) {
    // 2nd-harmonic sheen (metallic edge) + pick transient: differentiated
    // noise, first 8 ms, exp decay tau 1.8 ms, added pre-normalisation.
    const sheenTau = t60 / 10;
    for (let i = 0; i < length; i++) {
      out[i] += 0.04 * Math.sin(2 * w * i) * Math.exp(-i / (sheenTau * sampleRate));
    }
    const pickLen = Math.min(length, Math.floor(sampleRate * 0.008));
    const pickAmp = 0.35 * (0.4 + 0.6 * velocity);
    let prevNoise = 0;
    for (let i = 0; i < pickLen; i++) {
      const n = rng() * 2 - 1;
      out[i] += pickAmp * (n - prevNoise) * Math.exp(-i / (0.0018 * sampleRate));
      prevNoise = n;
    }
  }
  // Peak-normalise, then fade the last ~50 ms so truncation never clicks.
  let peak = 0;
  for (let i = 0; i < length; i++) peak = Math.max(peak, Math.abs(out[i]));
  const norm = peak > 0 ? 0.9 / peak : 1;
  const fade = Math.min(length, Math.floor(sampleRate * 0.05));
  for (let i = 0; i < length; i++) {
    let s = out[i] * norm;
    if (i >= length - fade) s *= (length - i) / fade;
    out[i] = s;
  }
  return out;
}

/**
 * Render a soft/felt piano-ish tone offline (piece-music §1.3): additive
 * harmonics 1..8 with slight inharmonicity, velocity spectral tilt,
 * per-harmonic decay (upper harmonics die first), detuned chorus pairs
 * for n>=2, raised-cosine attack, lowpassed hammer thud. Peak 0.9.
 * Phase-recurrence oscillators (no sin in the sample loop).
 *
 * @param {{freq:number, sampleRate?:number, durationSec?:number,
 *          velocity?:number, seed?:number}} opts
 * @returns {Float32Array}
 */
export function renderAdditivePiano(opts = {}) {
  const freq = Number(opts.freq);
  if (!Number.isFinite(freq) || freq <= 0) {
    throw new RangeError(`renderAdditivePiano: freq must be > 0, got ${opts.freq}`);
  }
  const sampleRate = opts.sampleRate > 0 ? opts.sampleRate : 44100;
  const velocity = clampVelocity(opts.velocity === undefined ? 0.7 : opts.velocity);
  const rng = mulberry32(opts.seed === undefined ? 1 : opts.seed);

  const t60 = Math.min(3.6, Math.max(1.6, 3.6 - Math.log2(freq / 130) * 0.65));
  const durationSec = opts.durationSec > 0 ? opts.durationSec : t60 * 0.95 + 0.1;
  const length = Math.max(1, Math.floor(durationSec * sampleRate));
  const out = new Float32Array(length);

  const baseAmps = [1.0, 0.55, 0.32, 0.18, 0.10, 0.055, 0.030, 0.016];
  const tilt = 0.35 + 0.65 * velocity;
  const amps = baseAmps.map((a, i) => a * Math.pow(tilt, i));
  const ampSum = amps.reduce((s, a) => s + a, 0);
  const normAmps = amps.map((a) => a / ampSum); // sum = fundamental-only level
  const B = 2e-4 * (130 / freq);
  const tau1 = t60 / 6.91;

  // Partial list: {amp, decayPerSample, cosStep, sinStep, re, im}
  const partials = [];
  for (let n = 1; n <= 8; n++) {
    const fn = n * freq * Math.sqrt(1 + B * n * n);
    if (fn >= sampleRate / 2) break;
    const tau = tau1 / (1 + 0.55 * (n - 1));
    const decay = Math.exp(-1 / (tau * sampleRate));
    const detunes = n === 1 ? [0] : [-1.5, 1.5]; // cents, chorus pair
    for (const cents of detunes) {
      const f = fn * Math.pow(2, cents / 1200);
      const step = (2 * Math.PI * f) / sampleRate;
      partials.push({
        amp: normAmps[n - 1] / detunes.length,
        decay,
        cosStep: Math.cos(step), sinStep: Math.sin(step),
        re: 1, im: 0, env: 1,
      });
    }
  }

  const attackSec = (3 + 5 * (1 - velocity)) / 1000;
  const attackLen = Math.max(1, Math.floor(attackSec * sampleRate));
  for (let i = 0; i < length; i++) {
    let s = 0;
    for (const p of partials) {
      s += p.amp * p.env * p.im; // sine component
      const re = p.re * p.cosStep - p.im * p.sinStep;
      p.im = p.re * p.sinStep + p.im * p.cosStep;
      p.re = re;
      p.env *= p.decay;
    }
    if (i < attackLen) s *= 0.5 - 0.5 * Math.cos((Math.PI * i) / attackLen);
    out[i] = s;
  }
  // Hammer thud: lowpassed noise, first 12 ms, tau 3 ms.
  const hammerLen = Math.min(length, Math.floor(sampleRate * 0.012));
  const hammerAmp = 0.10 * (0.3 + 0.7 * velocity);
  let lp = 0;
  for (let i = 0; i < hammerLen; i++) {
    lp += 0.25 * ((rng() * 2 - 1) - lp);
    out[i] += hammerAmp * lp * Math.exp(-i / (0.003 * sampleRate));
  }
  // Peak-normalise + 50 ms tail fade, same as KS.
  let peak = 0;
  for (let i = 0; i < length; i++) peak = Math.max(peak, Math.abs(out[i]));
  const norm = peak > 0 ? 0.9 / peak : 1;
  const fade = Math.min(length, Math.floor(sampleRate * 0.05));
  for (let i = 0; i < length; i++) {
    let s = out[i] * norm;
    if (i >= length - fade) s *= (length - i) / fade;
    out[i] = s;
  }
  return out;
}

/** Drone chord per scale (piece-music §5): [{midi, gain}], all scale members. */
export const DRONE_CHORDS = Object.freeze({
  majorPent: Object.freeze([
    Object.freeze({ midi: 36, gain: 0.050 }),
    Object.freeze({ midi: 43, gain: 0.032 }),
    Object.freeze({ midi: 52, gain: 0.020 }),
  ]),
  minorPent: Object.freeze([
    Object.freeze({ midi: 36, gain: 0.050 }),
    Object.freeze({ midi: 43, gain: 0.032 }),
    Object.freeze({ midi: 51, gain: 0.020 }),
  ]),
  hirajoshi: Object.freeze([
    Object.freeze({ midi: 36, gain: 0.050 }),
    Object.freeze({ midi: 44, gain: 0.028 }),
    Object.freeze({ midi: 51, gain: 0.020 }),
  ]),
});

/**
 * Generate a stereo impulse response for the convolver reverb:
 * decorrelated noise with a smooth exponential-ish decay, darkened by a
 * one-pole lowpass. Peak-normalised to 1 per channel.
 *
 * @param {{sampleRate?:number, durationSec?:number, seed?:number}} [opts]
 * @returns {[Float32Array, Float32Array]} [left, right]
 */
export function generateImpulseResponse(opts = {}) {
  const sampleRate = opts.sampleRate > 0 ? opts.sampleRate : 44100;
  const durationSec = opts.durationSec > 0 ? opts.durationSec : 2.8;
  const length = Math.max(1, Math.floor(durationSec * sampleRate));
  const seed = opts.seed === undefined ? 7 : opts.seed;
  const channels = [];
  for (let ch = 0; ch < 2; ch++) {
    const rng = mulberry32(seed + ch * 1013904223);
    const data = new Float32Array(length);
    let lp = 0;
    let peak = 0;
    for (let i = 0; i < length; i++) {
      const t = i / length;
      const envelope = Math.pow(1 - t, 2.2);
      lp += 0.35 * ((rng() * 2 - 1) - lp); // darken the tail
      data[i] = lp * envelope;
      peak = Math.max(peak, Math.abs(data[i]));
    }
    if (peak > 0) for (let i = 0; i < length; i++) data[i] /= peak;
    channels.push(data);
  }
  return channels;
}

/* ------------------------------------------------------------------ */
/* AudioEngine (WebAudio, lazily initialised)                          */
/* ------------------------------------------------------------------ */

/**
 * iOS silent-switch fix (build .3, "no sound" on Subhankar's iPhone):
 * WebAudio alone gets the ambient audio session, which the Ring/Silent
 * switch mutes while ctx.state still reads 'running'. Safari 16.4+
 * supports navigator.audioSession; type 'playback' moves WebAudio to the
 * media channel. Guarded no-op elsewhere. NOTE: 'playback' is output-only
 * and WebKit rejects *audio* capture while it is held — AirHarp captures
 * video only (audio:false), and main.js still releases it before every
 * getUserMedia and re-claims after, so the working camera path is safe.
 */
export function claimPlaybackSession(nav = globalThis.navigator) {
  try {
    if (nav && 'audioSession' in nav && nav.audioSession) {
      nav.audioSession.type = 'playback';
      return nav.audioSession.type === 'playback';
    }
  } catch { /* older Safari / non-iOS: silent-element fallback covers */ }
  return false;
}
export function releaseAudioSession(nav = globalThis.navigator) {
  try {
    if (nav && 'audioSession' in nav && nav.audioSession) {
      nav.audioSession.type = 'auto';
      return true;
    }
  } catch { /* noop */ }
  return false;
}
export function audioSessionSupported(nav = globalThis.navigator) {
  try { return !!(nav && 'audioSession' in nav && nav.audioSession); }
  catch { return false; }
}

const MAX_VOICES = 24;
const MAX_CACHED_BUFFERS = 64;
const PREVIEW_GAIN = 0.055; // soft gliss, well under a pluck

export class AudioEngine {
  /**
   * @param {{volume?:number, muted?:boolean, reverbMix?:number,
   *          scale?:string, rootMidi?:number, instrument?:string,
   *          echoMix?:number, drone?:boolean}} [opts]
   * Safe to construct anywhere (incl. Node) — no AudioContext yet.
   */
  constructor(opts = {}) {
    this._volume = opts.volume === undefined ? 0.75 : clamp01(opts.volume);
    this._muted = Boolean(opts.muted);
    this._reverbMix = opts.reverbMix === undefined ? 0.35 : clamp01(opts.reverbMix);
    this._scale = SCALE_NAMES.includes(opts.scale) ? opts.scale : 'majorPent';
    this._rootMidi = Number.isFinite(opts.rootMidi) ? opts.rootMidi : ROOT_MIDI;
    this._instrument = resolveInstrument(opts.instrument);
    this._echoMix = opts.echoMix === undefined ? 0.12 : clamp01(opts.echoMix);
    this._droneOn = Boolean(opts.drone);

    this._ctx = null;
    this._master = null;
    this._dry = null;
    this._wet = null;
    this._convolver = null;
    this._echoDelay = null;
    this._echoFeedback = null;
    this._echoReturn = null;
    this._recentPlucks = []; // ctx times, for echo strum-duck
    this._drone = null; // {bus, filter, notes:Map<midi,note>, generation}
    this._recordDest = null;
    this._bufferCache = new Map();
    this._voices = new Set();
    this._preview = null; // {osc, gain, harmonicOsc, harmonicGain, baseGain}
    this._previewGainOverride = null;
    this._prewarmGeneration = 0;
    this._wasRunningBeforeHidden = false;
    this._onVisibility = null;
    this._sessionClaimed = false;
  }

  /* --- state --- */

  /** 'uninitialized' | AudioContext state ('running'/'suspended'/'interrupted'/'closed') */
  get state() { return this._ctx ? this._ctx.state : 'uninitialized'; }
  get isReady() { return Boolean(this._ctx); }
  get muted() { return this._muted; }
  get volume() { return this._volume; }
  get scale() { return this._scale; }
  get reverbMix() { return this._reverbMix; }
  get instrument() { return this._instrument; }
  get echoMix() { return this._echoMix; }
  get droneOn() { return this._droneOn; }
  /** Sounding voice count — for the palm-damp silent check (§4.2). */
  get activeVoiceCount() { return this._voices.size; }
  /** The AudioContext, or null before ensure(). For integrator escape hatches. */
  get context() { return this._ctx; }
  get sessionClaimed() { return this._sessionClaimed; }
  claimPlaybackSession() {
    this._sessionClaimed = claimPlaybackSession();
    return this._sessionClaimed;
  }
  releaseAudioSession() {
    this._sessionClaimed = false;
    return releaseAudioSession();
  }

  setScale(scaleName) {
    if (SCALE_NAMES.includes(scaleName) && scaleName !== this._scale) {
      this._scale = scaleName;
      // Drone crossfades around held common tones; strings retune by
      // degree on next pluck (length is source of truth). No auto-sound.
      if (this._droneOn && this._ctx && this._drone) this._reconcileDroneNotes();
    }
    return this._scale;
  }

  /**
   * Switch instrument ('harp'|'koto'|'piano'); invalid name ignored,
   * returns current. Sounding voices finish in the old timbre, cache is
   * kept, no auto-sound. New instrument prewarms lazily on idle.
   */
  setInstrument(name) {
    if (INSTRUMENTS.includes(name) && name !== this._instrument) {
      this._instrument = name;
      this._scheduleIdlePrewarm();
    }
    return this._instrument;
  }

  /** Note for a string length in the current scale. Pure; works pre-ensure. */
  noteForLength(lengthNorm) {
    return noteFromLength(lengthNorm, this._scale, this._rootMidi);
  }

  /* --- lifecycle --- */

  /**
   * Create the AudioContext + graph if needed and resume it.
   * MUST be called from a user gesture at least once (the Start tap).
   * Resolves true if audio is running, false if WebAudio is unavailable
   * (e.g. Node) or resume was rejected — never throws.
   */
  async ensure(opts = {}) {
    // Claim playback session synchronously in the gesture, before the
    // context exists. main.js passes claimSession:false on the Start tap
    // and claims after the camera is acquired instead.
    if (opts.claimSession !== false) this.claimPlaybackSession();
    if (!this._ctx) {
      const AC = typeof globalThis !== 'undefined'
        ? (globalThis.AudioContext || globalThis.webkitAudioContext)
        : undefined;
      if (!AC) return false;
      try {
        this._ctx = new AC({ latencyHint: 'interactive' });
      } catch {
        try { this._ctx = new AC(); } catch { return false; }
      }
      this._buildGraph();
      this._installLifecycleHandlers();
      if (this._droneOn) this._startDrone(); // remembered pre-ensure intent
    }
    if (this._ctx.state !== 'running') {
      try { await this._ctx.resume(); } catch { /* stays suspended; caller sees state */ }
    }
    return this._ctx.state === 'running';
  }

  /** Alias for ensure() — call from the Start tap. */
  unlock(opts) { return this.ensure(opts); }

  /** Resume after interruption/suspension. No-op before ensure(). */
  async resume() {
    if (!this._sessionClaimed) this.claimPlaybackSession();
    if (!this._ctx) return false;
    if (this._ctx.state !== 'running') {
      try { await this._ctx.resume(); } catch { return false; }
    }
    return this._ctx.state === 'running';
  }

  async suspend() {
    if (!this._ctx || this._ctx.state !== 'running') return;
    try { await this._ctx.suspend(); } catch { /* ignore */ }
  }

  /** Tear down: stop preview/voices, remove listeners, close context. */
  async dispose() {
    this.stopPreview();
    this._stopDroneNow();
    this._prewarmGeneration++;
    for (const voice of this._voices) { try { voice.source.stop(); } catch { /* done */ } }
    this._voices.clear();
    if (this._onVisibility && typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this._onVisibility);
    }
    this._onVisibility = null;
    if (this._ctx) {
      const ctx = this._ctx;
      this._ctx = null; this._master = null; this._dry = null; this._wet = null;
      this._convolver = null; this._echoDelay = null;
      this._echoFeedback = null; this._echoReturn = null; this._recentPlucks = [];
      this._recordDest = null; this._bufferCache.clear();
      try { await ctx.close(); } catch { /* already closed */ }
    }
  }

  _buildGraph() {
    const ctx = this._ctx;

    // Limiter: fast, high-ratio compressor catching summed plucks.
    const limiter = ctx.createDynamicsCompressor();
    limiter.threshold.value = -8;
    limiter.knee.value = 0;
    limiter.ratio.value = 20;
    limiter.attack.value = 0.003;
    limiter.release.value = 0.25;
    limiter.connect(ctx.destination);
    if (typeof ctx.createMediaStreamDestination === 'function') {
      this._recordDest = ctx.createMediaStreamDestination();
      limiter.connect(this._recordDest);
    }

    this._master = ctx.createGain();
    this._master.gain.value = this._muted ? 0 : this._volume;
    this._master.connect(limiter);

    this._dry = ctx.createGain();
    this._dry.gain.value = 0.9;
    this._dry.connect(this._master);

    const convolver = ctx.createConvolver();
    const [left, right] = generateImpulseResponse({ sampleRate: ctx.sampleRate });
    const ir = ctx.createBuffer(2, left.length, ctx.sampleRate);
    ir.copyToChannel(left, 0);
    ir.copyToChannel(right, 1);
    convolver.buffer = ir;
    this._wet = ctx.createGain();
    this._wet.gain.value = this._reverbMix;
    convolver.connect(this._wet);
    this._wet.connect(this._master);
    this._convolver = convolver;

    // Echo (piece-music §3): fixed 340 ms, feedback 0.32 through
    // LP 2800 + HP 180 so repeats darken and never muddy. Return feeds
    // master only (repeats stay distinct from the reverb wash).
    this._echoDelay = ctx.createDelay(1);
    this._echoDelay.delayTime.value = 0.34;
    const echoLp = ctx.createBiquadFilter();
    echoLp.type = 'lowpass'; echoLp.frequency.value = 2800; echoLp.Q.value = 0.5;
    const echoHp = ctx.createBiquadFilter();
    echoHp.type = 'highpass'; echoHp.frequency.value = 180; echoHp.Q.value = 0.5;
    this._echoFeedback = ctx.createGain();
    this._echoFeedback.gain.value = 0.32;
    this._echoDelay.connect(echoLp);
    echoLp.connect(echoHp);
    echoHp.connect(this._echoFeedback);
    this._echoFeedback.connect(this._echoDelay);
    this._echoReturn = ctx.createGain();
    this._echoReturn.gain.value = this._echoMix;
    this._echoDelay.connect(this._echoReturn);
    this._echoReturn.connect(this._master);
  }

  _installLifecycleHandlers() {
    // iOS suspends/interrupts the context on calls, Siri, tab switches.
    // Suspend when hidden (saves battery, matches app pause), resume on
    // return if we were running — resume() outside a gesture is allowed
    // once the context has been unlocked by one.
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      this._onVisibility = () => {
        if (document.visibilityState === 'hidden') {
          this._wasRunningBeforeHidden = this._ctx && this._ctx.state === 'running';
          if (this._wasRunningBeforeHidden) this.suspend();
        } else if (this._wasRunningBeforeHidden) {
          this._wasRunningBeforeHidden = false;
          this.resume();
        }
      };
      document.addEventListener('visibilitychange', this._onVisibility);
    }
    if (this._ctx && 'onstatechange' in this._ctx) {
      this._ctx.onstatechange = () => {
        // 'interrupted' (iOS) sometimes clears on its own; nudge a resume
        // when the page is visible. Harmless if it stays interrupted.
        if (this._ctx && this._ctx.state === 'interrupted'
            && typeof document !== 'undefined' && document.visibilityState === 'visible') {
          this.resume();
        }
      };
    }
  }

  /* --- master controls --- */

  /** Set master volume 0..1 (remembered across mute toggles). */
  setVolume(volume) {
    this._volume = clamp01(volume);
    if (this._master && !this._muted) this._rampMaster(this._volume);
    return this._volume;
  }

  setMuted(muted) {
    this._muted = Boolean(muted);
    if (this._master) this._rampMaster(this._muted ? 0 : this._volume);
    return this._muted;
  }

  toggleMute() { return this.setMuted(!this._muted); }

  setReverbMix(mix) {
    this._reverbMix = clamp01(mix);
    if (this._wet && this._ctx) {
      this._wet.gain.setTargetAtTime(this._reverbMix, this._ctx.currentTime, 0.05);
    }
    return this._reverbMix;
  }

  /** Echo return level 0..1 (default 0.12, 0 = off), ramped. Pre-ensure safe. */
  setEchoMix(mix) {
    this._echoMix = clamp01(mix);
    if (this._echoReturn && this._ctx) {
      const now = this._ctx.currentTime;
      this._echoReturn.gain.cancelScheduledValues(now);
      this._echoReturn.gain.setTargetAtTime(this._echoMix, now, 0.05);
    }
    return this._echoMix;
  }

  /**
   * Damp all sounding voices (open-palm, §4.3): fast click-free fade,
   * echo feedback killed + return ducked then restored after 350 ms,
   * reverb wet ducked to 15% then restored. Drone/preview untouched.
   * Safe pre-ensure (no-op). Returns number of voices damped.
   */
  dampAll() {
    if (!this._ctx) return 0;
    const now = this._ctx.currentTime;
    const damped = this._voices.size;
    for (const voice of [...this._voices]) {
      this._voices.delete(voice);
      try {
        voice.gain.gain.cancelScheduledValues(now);
        voice.gain.gain.setTargetAtTime(0, now, 0.025);
        voice.source.stop(now + 0.09);
      } catch { /* already stopped */ }
    }
    if (this._echoFeedback && this._echoReturn) {
      const fb = this._echoFeedback.gain;
      const ret = this._echoReturn.gain;
      fb.cancelScheduledValues(now);
      fb.setTargetAtTime(0, now, 0.01);
      fb.setTargetAtTime(0.32, now + 0.35, 0.05);
      ret.cancelScheduledValues(now);
      ret.setTargetAtTime(0, now, 0.03);
      ret.setTargetAtTime(this._echoMix, now + 0.35, 0.15);
    }
    if (this._wet) {
      const wet = this._wet.gain;
      wet.cancelScheduledValues(now);
      wet.setTargetAtTime(this._reverbMix * 0.15, now, 0.03);
      wet.setTargetAtTime(this._reverbMix, now + 0.25, 0.3);
    }
    this._recentPlucks = [];
    return damped;
  }

  /**
   * Drone/backing toggle (§5), default off. Remembered pre-ensure and
   * applied on unlock; never creates an AudioContext by itself.
   * Rapid toggles settle to the last state (single drone graph).
   */
  setDrone(on) {
    this._droneOn = Boolean(on);
    if (!this._ctx) return this._droneOn;
    if (this._droneOn) this._startDrone();
    else this._fadeOutDrone();
    return this._droneOn;
  }

  _startDrone() {
    if (!this._ctx || !this._master) return;
    const ctx = this._ctx;
    const now = ctx.currentTime;
    if (this._drone) {
      // Re-on during fade-out: cancel the stop, ramp the bus back up.
      this._drone.generation++;
      const bus = this._drone.bus.gain;
      bus.cancelScheduledValues(now);
      bus.setTargetAtTime(1, now, 0.6);
      this._reconcileDroneNotes();
      return;
    }
    const filter = ctx.createBiquadFilter();
    filter.type = 'lowpass'; filter.frequency.value = 900; filter.Q.value = 0.5;
    const bus = ctx.createGain();
    bus.gain.value = 0;
    bus.gain.setTargetAtTime(1, now, 0.6); // ~1.8 s fade-in
    filter.connect(bus);
    bus.connect(this._master); // mute/volume apply; no echo
    if (this._convolver) {
      const send = ctx.createGain();
      send.gain.value = 0.15; // a little room (x wet in convolver path)
      bus.connect(send);
      send.connect(this._convolver);
    }
    this._drone = { bus, filter, notes: new Map(), generation: 0 };
    this._reconcileDroneNotes();
  }

  _reconcileDroneNotes() {
    if (!this._drone || !this._ctx) return;
    const ctx = this._ctx;
    const now = ctx.currentTime;
    const chord = DRONE_CHORDS[this._scale] || DRONE_CHORDS.majorPent;
    const wanted = new Map(chord.map((n) => [n.midi, n.gain]));
    // Departing notes fade out; common tones keep running untouched.
    for (const [midi, note] of [...this._drone.notes]) {
      if (!wanted.has(midi)) {
        this._drone.notes.delete(midi);
        try {
          note.gain.gain.cancelScheduledValues(now);
          note.gain.gain.setTargetAtTime(0, now, 0.4);
          for (const osc of note.oscs) osc.stop(now + 1.4);
          if (note.lfo) note.lfo.stop(now + 1.4);
        } catch { /* already stopped */ }
      }
    }
    chord.forEach(({ midi, gain }, idx) => {
      if (this._drone.notes.has(midi)) return;
      const noteGain = ctx.createGain();
      noteGain.gain.value = 0;
      noteGain.gain.setTargetAtTime(gain, now, 0.4); // 1.2 s crossfade
      noteGain.connect(this._drone.filter);
      const oscs = [-3, 3].map((cents) => {
        const osc = ctx.createOscillator();
        osc.type = 'sine';
        osc.frequency.value = freqFromMidi(midi);
        osc.detune.value = cents;
        osc.connect(noteGain);
        osc.start();
        return osc;
      });
      // Breathing LFO: +-15%, 7 s period, phase offset by 1/3 per note.
      let lfo = null;
      try {
        lfo = ctx.createOscillator();
        lfo.frequency.value = 1 / 7;
        if (typeof ctx.createPeriodicWave === 'function') {
          const phase = (idx * 2 * Math.PI) / 3;
          lfo.setPeriodicWave(ctx.createPeriodicWave(
            new Float32Array([0, Math.sin(phase)]),
            new Float32Array([0, Math.cos(phase)]),
          ));
        }
        const lfoGain = ctx.createGain();
        lfoGain.gain.value = gain * 0.15;
        lfo.connect(lfoGain);
        lfoGain.connect(noteGain.gain);
        lfo.start();
      } catch { lfo = null; /* static drone is fine */ }
      this._drone.notes.set(midi, { gain: noteGain, oscs, lfo });
    });
  }

  _fadeOutDrone() {
    if (!this._drone || !this._ctx) { this._drone = null; return; }
    const drone = this._drone;
    const generation = ++drone.generation;
    const now = this._ctx.currentTime;
    drone.bus.gain.cancelScheduledValues(now);
    drone.bus.gain.setTargetAtTime(0, now, 0.4); // ~1.2 s fade-out
    setTimeout(() => {
      if (this._drone !== drone || drone.generation !== generation || this._droneOn) return;
      this._stopDroneNow();
    }, 1500);
  }

  _stopDroneNow() {
    if (!this._drone) return;
    const drone = this._drone;
    this._drone = null;
    for (const note of drone.notes.values()) {
      for (const osc of note.oscs) { try { osc.stop(); } catch { /* done */ } }
      if (note.lfo) { try { note.lfo.stop(); } catch { /* done */ } }
    }
    try { drone.bus.disconnect(); drone.filter.disconnect(); } catch { /* noop */ }
  }

  _rampMaster(target) {
    // Short ramp avoids clicks; cancelScheduledValues keeps rapid toggles sane.
    const now = this._ctx.currentTime;
    this._master.gain.cancelScheduledValues(now);
    this._master.gain.setTargetAtTime(target, now, 0.02);
  }

  /**
   * MediaStream of the master output (post-limiter) for MediaRecorder,
   * or null before ensure() / if unsupported.
   */
  getRecordStream() {
    return this._recordDest ? this._recordDest.stream : null;
  }

  /**
   * Pre-render pluck buffers for every note in the current scale (mid
   * velocity bucket) so the first pluck of each pitch has no render hitch.
   * Call after ensure(), e.g. while the camera starts. Returns buffers made.
   */
  prewarm() {
    if (!this._ctx) return 0;
    let made = 0;
    const scale = SCALES[this._scale];
    const totalDegrees = Math.floor(RANGE_OCTAVES * scale.length) + 1;
    for (let degree = 0; degree < totalDegrees; degree++) {
      const midi = this._rootMidi + 12 * Math.floor(degree / scale.length)
        + scale[degree % scale.length];
      if (!this._bufferCache.has(`${this._instrument}:${midi}:2`)) made++;
      this._bufferFor(midi, freqFromMidi(midi), 2 / 3);
    }
    return made;
  }

  /** Lazily prewarm the (new) instrument, one buffer per idle frame. */
  _scheduleIdlePrewarm() {
    if (!this._ctx) return;
    const generation = ++this._prewarmGeneration;
    const instrument = this._instrument;
    const scale = SCALES[this._scale];
    const totalDegrees = Math.floor(RANGE_OCTAVES * scale.length) + 1;
    let degree = 0;
    const step = () => {
      if (generation !== this._prewarmGeneration || !this._ctx
          || this._instrument !== instrument) return;
      if (degree >= totalDegrees) return;
      const midi = this._rootMidi + 12 * Math.floor(degree / scale.length)
        + scale[degree % scale.length];
      degree++;
      this._bufferFor(midi, freqFromMidi(midi), 2 / 3);
      schedule();
    };
    const schedule = () => {
      if (typeof globalThis.requestIdleCallback === 'function') {
        globalThis.requestIdleCallback(step, { timeout: 500 });
      } else if (typeof globalThis.requestAnimationFrame === 'function') {
        globalThis.requestAnimationFrame(step);
      } else {
        setTimeout(step, 16);
      }
    };
    schedule();
  }

  /* --- plucking --- */

  /**
   * Pluck a MIDI note. Returns true if a voice was started, false if the
   * engine isn't initialised yet (call ensure() from a gesture first).
   * Velocity 0..1 (finger speed) drives gain + brightness.
   */
  pluckNote(midi, velocity = 0.7) {
    return this._pluck(freqFromMidi(midi), midi, velocity);
  }

  /** Pluck an arbitrary frequency in Hz. Same contract as pluckNote. */
  pluckFreq(freq, velocity = 0.7) {
    if (!Number.isFinite(freq) || freq <= 0) return false;
    return this._pluck(freq, midiFromFreq(freq), velocity);
  }

  /**
   * Pluck the note for a string length in the current scale (string anchor
   * / release sound). Always returns the note, plus `played` saying whether
   * audio actually sounded (false pre-ensure).
   */
  pluckLength(lengthNorm, velocity = 0.7) {
    const note = this.noteForLength(lengthNorm);
    const played = this._pluck(note.freq, note.midi, velocity);
    return { ...note, played };
  }

  _pluck(freq, midi, velocity) {
    if (!this._ctx || !this._master) return false;
    const v = clampVelocity(velocity);
    if (v <= 0) return false;
    if (this._ctx.state !== 'running') {
      // Drop, don't pile up: sources started against a suspended /
      // interrupted (frozen) clock would all sound at once on resume
      // (strum during a phone call -> chord burst). Nudge resume so
      // the next pluck lands. Preview gliss is exempt (it just glides).
      this.resume();
      return false;
    }

    // Voice stealing: cap polyphony so strums can't pile up unbounded.
    while (this._voices.size >= MAX_VOICES) {
      const oldest = this._voices.values().next().value;
      this._stopVoice(oldest, 0.03);
    }

    const ctx = this._ctx;
    const source = ctx.createBufferSource();
    source.buffer = this._bufferFor(midi, freq, v);

    const filter = ctx.createBiquadFilter();
    filter.type = 'lowpass';
    filter.frequency.value = velocityToBrightness(v, this._instrument);
    filter.Q.value = 0.4;

    const gain = ctx.createGain();
    gain.gain.value = velocityToGain(v, this._instrument);

    source.connect(filter);
    filter.connect(gain);
    gain.connect(this._dry);
    const trims = INSTRUMENT_TRIMS[this._instrument];
    const reverbSend = ctx.createGain();
    reverbSend.gain.value = trims.reverb;
    gain.connect(reverbSend);
    reverbSend.connect(this._convolver);
    let echoSend = null;
    if (this._echoDelay) {
      echoSend = ctx.createGain();
      // Soft plucks echo less; anchor notes send at their fixed v.
      echoSend.gain.value = trims.echo * (0.35 + 0.65 * v);
      gain.connect(echoSend);
      echoSend.connect(this._echoDelay);
    }
    this._notePluckForEchoDuck();

    const voice = { source, gain };
    this._voices.add(voice);
    source.onended = () => {
      this._voices.delete(voice);
      try {
        source.disconnect(); filter.disconnect(); gain.disconnect();
        reverbSend.disconnect(); if (echoSend) echoSend.disconnect();
      } catch { /* noop */ }
    };
    source.start();
    return true;
  }

  /** Strum guard (§3): >=5 plucks/150 ms ducks echo return to 40% for 400 ms. */
  _notePluckForEchoDuck() {
    if (!this._ctx || !this._echoReturn) return;
    const now = this._ctx.currentTime;
    this._recentPlucks = this._recentPlucks.filter((t) => now - t <= 0.15);
    this._recentPlucks.push(now);
    if (this._recentPlucks.length >= 5) {
      const ret = this._echoReturn.gain;
      ret.cancelScheduledValues(now);
      ret.setTargetAtTime(this._echoMix * 0.4, now, 0.03);
      ret.setTargetAtTime(this._echoMix, now + 0.4, 0.2);
      this._recentPlucks = [];
    }
  }

  _stopVoice(voice, fadeSec) {
    if (!this._voices.has(voice)) return;
    this._voices.delete(voice);
    const now = this._ctx.currentTime;
    try {
      voice.gain.gain.cancelScheduledValues(now);
      voice.gain.gain.setTargetAtTime(0, now, fadeSec / 3);
      voice.source.stop(now + fadeSec + 0.02);
    } catch { /* already stopped */ }
  }

  _bufferFor(midi, freq, velocity) {
    const bucket = Math.round(velocity * 3); // 0..3 brightness buckets
    const instrument = this._instrument;
    const key = `${instrument}:${midi}:${bucket}`;
    let buffer = this._bufferCache.get(key);
    if (buffer) {
      // Refresh LRU position.
      this._bufferCache.delete(key);
      this._bufferCache.set(key, buffer);
      return buffer;
    }
    const ctx = this._ctx;
    // Harp index 0 => original seeds/sound unchanged (§1.2).
    const seed = (midi * 7919 + bucket * 104729
      + INSTRUMENTS.indexOf(instrument) * 2654435761) >>> 0;
    const samples = instrument === 'piano'
      ? renderAdditivePiano({ freq, sampleRate: ctx.sampleRate, velocity: bucket / 3, seed })
      : renderKarplusStrong({
        freq, sampleRate: ctx.sampleRate, velocity: bucket / 3, seed, instrument,
      });
    buffer = ctx.createBuffer(1, samples.length, ctx.sampleRate);
    buffer.copyToChannel(samples, 0);
    this._bufferCache.set(key, buffer);
    while (this._bufferCache.size > MAX_CACHED_BUFFERS) {
      // Piano renders are expensive: evict non-piano first, then oldest piano.
      let evict = null;
      for (const k of this._bufferCache.keys()) {
        if (!k.startsWith('piano:')) { evict = k; break; }
      }
      this._bufferCache.delete(evict ?? this._bufferCache.keys().next().value);
    }
    return buffer;
  }

  /* --- pitch preview gliss (while stretching a string) --- */

  /**
   * Start the soft preview tone at freq (Hz). No-op (returns false) before
   * ensure(). Safe to call repeatedly — restarts glide from current pitch.
   */
  startPreview(freq) {
    if (!this._ctx || !this._master || !Number.isFinite(freq) || freq <= 0) return false;
    if (this._ctx.state !== 'running') this.resume();
    if (this._preview) { this.updatePreview(freq); return true; }
    const ctx = this._ctx;
    // Preview timbre follows instrument loosely (§1.4): harp sine 0.055,
    // koto triangle 0.04, piano sine 0.045 + 2nd harmonic at -12 dB.
    const baseGain = this._previewGainOverride ?? (
      this._instrument === 'koto' ? 0.04
        : this._instrument === 'piano' ? 0.045 : PREVIEW_GAIN);
    const osc = ctx.createOscillator();
    osc.type = this._instrument === 'koto' ? 'triangle' : 'sine';
    osc.frequency.value = freq;
    const gain = ctx.createGain();
    gain.gain.value = 0;
    gain.gain.setTargetAtTime(baseGain, ctx.currentTime, 0.03);
    osc.connect(gain);
    gain.connect(this._master); // through master: mute/volume apply
    osc.start();
    let harmonicOsc = null;
    let harmonicGain = null;
    if (this._instrument === 'piano') {
      harmonicOsc = ctx.createOscillator();
      harmonicOsc.type = 'sine';
      harmonicOsc.frequency.value = freq * 2;
      harmonicGain = ctx.createGain();
      harmonicGain.gain.value = 0.251; // -12 dB relative
      harmonicOsc.connect(harmonicGain);
      harmonicGain.connect(gain);
      harmonicOsc.start();
    }
    this._preview = { osc, gain, harmonicOsc, harmonicGain, baseGain };
    return true;
  }

  /**
   * Glide the preview tone to a new frequency (the gliss). Starts it if
   * needed. tauMs: 45 calm hold, 35 while stretching (piece-strings §3.3).
   */
  updatePreview(freq, tauMs = 45) {
    if (!Number.isFinite(freq) || freq <= 0) return false;
    if (!this._preview) return this.startPreview(freq);
    const tau = (Number.isFinite(tauMs) && tauMs > 0 ? tauMs : 45) / 1000;
    const now = this._ctx.currentTime;
    this._preview.osc.frequency.setTargetAtTime(freq, now, tau);
    if (this._preview.harmonicOsc) {
      this._preview.harmonicOsc.frequency.setTargetAtTime(freq * 2, now, tau);
    }
    return true;
  }

  /** Set preview gain (tension swell); null restores instrument default. */
  setPreviewGain(value) {
    this._previewGainOverride = value === null || value === undefined
      ? null : Math.min(0.15, Math.max(0, Number(value) || 0));
    if (this._preview && this._ctx && this._previewGainOverride !== null) {
      this._preview.gain.gain.setTargetAtTime(
        this._previewGainOverride, this._ctx.currentTime, 0.06);
    }
    return this._previewGainOverride;
  }

  /** Preview the note for a string length; returns the note (plus `played`). */
  previewLength(lengthNorm) {
    const note = this.noteForLength(lengthNorm);
    const played = this._preview ? this.updatePreview(note.freq) : this.startPreview(note.freq);
    return { ...note, played };
  }

  /**
   * Magnetised pitch-bend preview for a length (piece-strings §3.2):
   * continuous pitch pulled toward the scale note. Returns the pure
   * previewBend() result plus `played`. Anchor still quantises exactly.
   */
  previewBend(lengthNorm, tauMs = 35) {
    const bend = previewBend(lengthNorm, this._scale, this._rootMidi);
    const played = this._preview
      ? this.updatePreview(bend.freq, tauMs) : this.startPreview(bend.freq);
    return { ...bend, played };
  }

  /**
   * Live stretch tone (.5): continuous oscillator whose frequency
   * follows stretch ratio in real time (glide tau 30ms), soft gain
   * swelling slightly with tension. Starts on grab, call every frame
   * while pulling, stopPreview() on release before the snap pluck.
   * Returns the live frequency (Hz), or null pre-ensure.
   */
  updateStretchPreview(baseFreq, ratio) {
    const freq = stretchFreq(baseFreq, ratio);
    if (!Number.isFinite(freq) || freq <= 0) return null;
    const r = Number.isFinite(ratio) ? Math.max(1, ratio) : 1;
    this.setPreviewGain(Math.min(0.11, 0.045 + (r - 1) * 0.12));
    const played = this._preview ? this.updatePreview(freq, 30) : this.startPreview(freq);
    return played ? freq : null;
  }

  /** Fade out and stop the preview tone. Safe to call when not previewing. */
  stopPreview() {
    this._previewGainOverride = null;
    if (!this._preview || !this._ctx) { this._preview = null; return; }
    const { osc, gain, harmonicOsc, harmonicGain } = this._preview;
    this._preview = null;
    const now = this._ctx.currentTime;
    try {
      gain.gain.cancelScheduledValues(now);
      gain.gain.setTargetAtTime(0, now, 0.025);
      osc.stop(now + 0.15);
      if (harmonicOsc) harmonicOsc.stop(now + 0.15);
      osc.onended = () => {
        try {
          osc.disconnect(); gain.disconnect();
          if (harmonicOsc) harmonicOsc.disconnect();
          if (harmonicGain) harmonicGain.disconnect();
        } catch { /* noop */ }
      };
    } catch { /* already stopped */ }
  }

  get isPreviewing() { return Boolean(this._preview); }
}

export default AudioEngine;
