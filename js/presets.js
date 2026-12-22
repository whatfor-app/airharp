// AirHarp — preset harps (Fan / Cross / Rain). Pure, no DOM/WebAudio.
// Implements research/piece-magic.md §2: exact endpoint tables, explicit
// scale degrees, replace-with-fade, staggered entrance data, batch-undo
// snapshot. Coordinates are normalised stage space {x, y}, 0..1, y down,
// mirrored/displayed frame. String 1 = lowest/longest … 7 = highest.

import { dist } from './gesture.js';
import { lengthNorm, MIN_STRING_LENGTH_NORM } from './strings.js';
import { SCALES, ROOT_MIDI, noteFromLength } from './audio.js';

export const PRESET_NAMES = Object.freeze(['fan', 'cross', 'rain']);
export const DEFAULT_PRESET = 'fan';
export const PRESET_STRING_COUNT = 7;

// Safe play rect every preset endpoint respects (piece-magic D10).
export const SAFE_RECT = Object.freeze({ xMin: 0.05, xMax: 0.95, yMin: 0.12, yMax: 0.85 });

// Entrance (piece-magic §2.5): old strings fade 250 ms; preset strings
// enter low->high, 70 ms stagger, 280 ms draw-on, soft note on completion.
export const PRESET_FADE_MS = 250;
export const ENTRANCE_STAGGER_MS = 70;
export const ENTRANCE_DRAW_MS = 280;
export const ENTRANCE_TOTAL_MS = (PRESET_STRING_COUNT - 1) * ENTRANCE_STAGGER_MS + ENTRANCE_DRAW_MS; // 700
export const REDUCED_ENTRANCE_MS = 150;

const P = (x, y) => Object.freeze({ x, y });
const S = (degree, ax, ay, bx, by) =>
  Object.freeze({ degree, a: P(ax, ay), b: P(bx, by) });

// Exact tables from piece-magic §2.3 (rounded coords as printed; lengths sit
// near degree-band centres so noteFromLength agrees with the stored degree).
export const PRESETS = Object.freeze({
  fan: Object.freeze({
    name: 'fan',
    label: 'Fan',
    hint: 'Sweep across →',
    degrees: Object.freeze([4, 5, 6, 7, 8, 9, 10]),
    // Strum sweep that crosses strings 1..7 in pitch order (§2.3).
    strum: Object.freeze({
      portrait: Object.freeze({ from: P(0.42, 0.68), to: P(0.98, 0.68) }),
      landscape: Object.freeze({ from: P(0.42, 0.68), to: P(0.98, 0.68) }),
    }),
    portrait: Object.freeze([
      S(4, 0.630, 0.830, 0.051, 0.141),
      S(5, 0.660, 0.790, 0.213, 0.127),
      S(6, 0.690, 0.820, 0.477, 0.164),
      S(7, 0.720, 0.780, 0.660, 0.208),
      S(8, 0.750, 0.820, 0.806, 0.363),
      S(9, 0.780, 0.790, 0.898, 0.466),
      S(10, 0.810, 0.830, 0.932, 0.635),
    ]),
    landscape: Object.freeze([
      S(4, 0.630, 0.850, 0.051, 0.161),
      S(5, 0.660, 0.810, 0.213, 0.147),
      S(6, 0.690, 0.840, 0.465, 0.188),
      S(7, 0.720, 0.800, 0.640, 0.231),
      S(8, 0.750, 0.840, 0.782, 0.381),
      S(9, 0.780, 0.810, 0.881, 0.480),
      S(10, 0.810, 0.850, 0.925, 0.651),
    ]),
  }),
  cross: Object.freeze({
    name: 'cross',
    label: 'Cross',
    hint: 'Swipe down the middle ↓',
    degrees: Object.freeze([4, 5, 6, 7, 8, 9, 10]),
    strum: Object.freeze({
      portrait: Object.freeze({ from: P(0.50, 0.18), to: P(0.50, 0.90) }),
      landscape: Object.freeze({ from: P(0.50, 0.18), to: P(0.50, 0.90) }),
    }),
    portrait: Object.freeze([
      S(4, 0.055, 0.120, 0.945, 0.420),
      S(5, 0.110, 0.495, 0.890, 0.225),
      S(6, 0.167, 0.330, 0.833, 0.570),
      S(7, 0.223, 0.640, 0.777, 0.440),
      S(8, 0.279, 0.550, 0.721, 0.710),
      S(9, 0.333, 0.780, 0.667, 0.660),
      S(10, 0.389, 0.755, 0.611, 0.845),
    ]),
    landscape: Object.freeze([
      S(4, 0.066, 0.120, 0.934, 0.480),
      S(5, 0.122, 0.547, 0.878, 0.217),
      S(6, 0.178, 0.319, 0.822, 0.609),
      S(7, 0.231, 0.666, 0.769, 0.426),
      S(8, 0.285, 0.533, 0.715, 0.723),
      S(9, 0.337, 0.780, 0.663, 0.640),
      S(10, 0.391, 0.747, 0.609, 0.837),
    ]),
  }),
  rain: Object.freeze({
    name: 'rain',
    label: 'Rain',
    hint: 'Sweep across, low →',
    degrees: Object.freeze([5, 6, 7, 8, 9, 10, 11]),
    strum: Object.freeze({
      portrait: Object.freeze({ from: P(0.05, 0.72), to: P(0.85, 0.72) }),
      landscape: Object.freeze({ from: P(0.05, 0.72), to: P(0.85, 0.72) }),
    }),
    portrait: Object.freeze([
      S(5, 0.058, 0.794, 0.542, 0.126),
      S(6, 0.165, 0.799, 0.581, 0.227),
      S(7, 0.273, 0.804, 0.619, 0.328),
      S(8, 0.380, 0.809, 0.657, 0.428),
      S(9, 0.487, 0.815, 0.695, 0.528),
      S(10, 0.595, 0.820, 0.733, 0.629),
      S(11, 0.687, 0.846, 0.787, 0.709),
    ]),
    landscape: Object.freeze([
      S(5, 0.061, 0.840, 0.499, 0.140),
      S(6, 0.165, 0.835, 0.539, 0.235),
      S(7, 0.268, 0.830, 0.580, 0.330),
      S(8, 0.371, 0.825, 0.621, 0.425),
      S(9, 0.475, 0.820, 0.662, 0.520),
      S(10, 0.578, 0.815, 0.703, 0.615),
      S(11, 0.667, 0.832, 0.758, 0.688),
    ]),
  }),
});

export function isPresetName(name) {
  return PRESET_NAMES.includes(name);
}

/**
 * Resolve orientation from an aspect spec: a number (width/height),
 * 'portrait'|'landscape', {width, height}, {aspect}, or undefined
 * (defaults portrait). Rule (D7): width >= height -> landscape.
 */
export function orientationFor(aspect) {
  if (aspect === 'landscape' || aspect === 'portrait') return aspect;
  let ratio = NaN;
  if (typeof aspect === 'number') ratio = aspect;
  else if (aspect && typeof aspect === 'object') {
    if (Number.isFinite(aspect.aspect)) ratio = aspect.aspect;
    else if (Number.isFinite(aspect.width) && Number.isFinite(aspect.height) && aspect.height > 0) {
      ratio = aspect.width / aspect.height;
    } else if (aspect.orientation) return orientationFor(aspect.orientation);
  }
  return Number.isFinite(ratio) && ratio >= 1 ? 'landscape' : 'portrait';
}

/**
 * Layout data for a preset at an aspect, without touching a model.
 * @returns {{name, label, hint, orientation, strum:{from,to},
 *   strings: Array<{index, degree, a, b, length, lengthNorm}>}}
 *   Points are fresh copies. Throws RangeError on an unknown preset name.
 */
export function presetLayout(name = DEFAULT_PRESET, aspect) {
  const preset = PRESETS[name];
  if (!preset) throw new RangeError(`presetLayout: unknown preset "${name}" (want ${PRESET_NAMES.join('|')})`);
  const orientation = orientationFor(aspect);
  return {
    name: preset.name,
    label: preset.label,
    hint: preset.hint,
    orientation,
    strum: { from: { ...preset.strum[orientation].from }, to: { ...preset.strum[orientation].to } },
    strings: preset[orientation].map((s, index) => ({
      index,
      degree: s.degree,
      a: { ...s.a },
      b: { ...s.b },
      length: dist(s.a, s.b),
      lengthNorm: lengthNorm(s.a, s.b),
    })),
  };
}

/** MIDI for an explicit scale degree (degree 0 = root). Unknown scale -> majorPent. */
export function degreeToMidi(degree, scaleName = 'majorPent', rootMidi = ROOT_MIDI) {
  const scale = Object.prototype.hasOwnProperty.call(SCALES, scaleName) ? SCALES[scaleName] : SCALES.majorPent;
  const d = Math.max(0, Math.round(Number(degree) || 0));
  return rootMidi + 12 * Math.floor(d / scale.length) + scale[d % scale.length];
}

/**
 * Note for any string: explicit degree wins (preset strings stay tuned
 * across scale switches), otherwise length-derived. Same shape as
 * noteFromLength plus `degree`. Integrator: clear `string.degree`
 * (set null) when the user grabs/moves an endpoint.
 */
export function noteForString(string, scaleName = 'majorPent', rootMidi = ROOT_MIDI) {
  if (string && Number.isFinite(string.degree)) {
    const midi = degreeToMidi(string.degree, scaleName, rootMidi);
    const byLength = noteFromLength(string.lengthNorm ?? lengthNorm(string.a, string.b), scaleName, rootMidi);
    return { ...byLength, midi, degree: string.degree };
  }
  return noteFromLength(string.lengthNorm ?? lengthNorm(string.a, string.b), scaleName, rootMidi);
}

/** Snapshot of the model's alive strings, for one-step batch undo (D2). */
export function snapshotStrings(model) {
  return model.active.map((s) => ({
    a: { ...s.a },
    b: { ...s.b },
    degree: Number.isFinite(s.degree) ? s.degree : null,
    source: s.source ?? 'user',
    preset: s.preset ?? s.presetId ?? null,
    presetId: s.presetId ?? s.preset ?? null,
    presetIndex: Number.isFinite(s.presetIndex) ? s.presetIndex : null,
    createdAt: s.createdAt,
  }));
}

/**
 * Restore a previous set whole (batch undo, D2). Accepts either the
 * model.snapshot() object applyPreset returns as `.previous` (delegates
 * to model.restore) or a snapshotStrings() array (current strings fade
 * 250 ms, snapshot strings re-anchor with degree/source intact).
 * @returns {HarpString[]} the restored strings, oldest first.
 */
export function restoreSnapshot(model, snapshot, { now = Date.now() } = {}) {
  if (snapshot && !Array.isArray(snapshot) && Array.isArray(snapshot.strings) &&
      typeof model.restore === 'function') {
    return model.restore(snapshot, now) ?? [];
  }
  fadeAlive(model, now);
  const restored = [];
  for (const item of snapshot ?? []) {
    const s = model.add(item.a, item.b, now, {
      degree: item.degree ?? null,
      source: item.source ?? 'user',
      presetId: item.presetId ?? item.preset ?? null,
    });
    if (!s) continue;
    s.degree = item.degree ?? null;
    s.source = item.source ?? 'user';
    s.presetId = item.presetId ?? item.preset ?? null;
    if (s.presetId) s.preset = s.presetId;
    if (Number.isFinite(item.presetIndex)) s.presetIndex = item.presetIndex;
    restored.push(s);
  }
  return restored;
}

function fadeAlive(model, now) {
  let n = 0;
  for (const s of model.active) {
    s.fadeMs = PRESET_FADE_MS;
    s.markFading(now);
    n++;
  }
  return n;
}

/**
 * Apply a preset: replaces ALL existing strings (fade out 250 ms, D1),
 * anchors the 7 tuned strings tagged degree + source:'preset', each with
 * staggered entrance data the renderer/audio layer consumes:
 *   string.entrance = { index, delayMs, drawMs, startAt, completeAt,
 *                       velocity, sound }
 * A string is pluckable only once entrance completes (isEntranceComplete);
 * play entrance.velocity softly at completeAt if entrance.sound.
 * Reduced motion: no stagger, 150 ms fade-in, only strings 1+5 sound.
 *
 * @param {StringModel} model
 * @param {string} [name='fan'] 'fan'|'cross'|'rain'
 * @param {object} [opts] { aspect (number|'portrait'|'landscape'|{width,height}),
 *                          now (ms), reducedMotion (boolean) }
 * @returns {HarpString[]} the 7 new strings, low->high, with extra props:
 *   .preset, .orientation, .hint, .strum, .previous (batch-undo snapshot
 *   of the replaced set), .replacedCount,
 *   .entrance {startedAt, staggerMs, drawMs, totalMs, reducedMotion}
 */
export function applyPreset(model, name = DEFAULT_PRESET, { aspect, now = Date.now(), reducedMotion = false } = {}) {
  const layout = presetLayout(name, aspect); // throws on unknown name
  // Batch-undo snapshot in the model's own format when available, so the
  // integrator can model.restore(result.previous) directly.
  const previous = typeof model.snapshot === 'function' ? model.snapshot() : snapshotStrings(model);
  const replacedCount = fadeAlive(model, now);

  const strings = layout.strings.map((spec, i) => {
    const s = model.add(spec.a, spec.b, now, {
      degree: spec.degree, source: 'preset', presetId: layout.name,
    });
    s.degree = spec.degree;
    s.source = 'preset';
    s.preset = layout.name;
    s.presetId = layout.name;
    s.presetIndex = i;
    const delayMs = reducedMotion ? 0 : i * ENTRANCE_STAGGER_MS;
    const drawMs = reducedMotion ? REDUCED_ENTRANCE_MS : ENTRANCE_DRAW_MS;
    s.entrance = {
      index: i,
      delayMs,
      drawMs,
      startAt: now + delayMs,
      completeAt: now + delayMs + drawMs,
      velocity: reducedMotion ? 0.4 : 0.35 + 0.05 * i,
      sound: reducedMotion ? i === 0 || i === 4 : true,
    };
    return s;
  });

  strings.preset = layout.name;
  strings.orientation = layout.orientation;
  strings.hint = layout.hint;
  strings.strum = layout.strum;
  strings.previous = previous;
  strings.replacedCount = replacedCount;
  strings.entrance = {
    startedAt: now,
    staggerMs: reducedMotion ? 0 : ENTRANCE_STAGGER_MS,
    drawMs: reducedMotion ? REDUCED_ENTRANCE_MS : ENTRANCE_DRAW_MS,
    totalMs: reducedMotion ? REDUCED_ENTRANCE_MS : ENTRANCE_TOTAL_MS,
    reducedMotion: !!reducedMotion,
  };
  return strings;
}

/** True when a string has no entrance or its draw-on has completed. */
export function isEntranceComplete(string, now = Date.now()) {
  return !string?.entrance || now >= string.entrance.completeAt;
}

/**
 * Entrance draw-on fraction 0..1 at `now` (ease-out cubic; renderer draws
 * A -> lerp(A,B,fraction)). 1 for strings without entrance data.
 */
export function entranceProgress(string, now = Date.now()) {
  const e = string?.entrance;
  if (!e) return 1;
  if (now <= e.startAt) return 0;
  if (now >= e.completeAt) return 1;
  const t = (now - e.startAt) / e.drawMs;
  return 1 - Math.pow(1 - t, 3);
}

export { MIN_STRING_LENGTH_NORM };
