// AirHarp — pinch gesture + 2D geometry. Pure, no DOM/WebAudio.
// All coordinates are normalised stage space (0..1 x, 0..1 y), points {x, y}
// ([x, y] arrays are also accepted and normalised by toPoint).

export const WRIST = 0;
export const THUMB_TIP = 4;
export const INDEX_TIP = 8;
export const MIDDLE_MCP = 9;

// Pinch ratio = thumbTip<->indexTip distance / hand size (wrist<->middle MCP).
// Pinched fingers sit around 0.1-0.3, an open hand around 0.8-1.5.
// on < off gives a hysteresis band so a pinch near the threshold cannot flicker.
export const DEFAULT_PINCH_ON = 0.35;
export const DEFAULT_PINCH_OFF = 0.55;
export const DEFAULT_CROSSING_TOLERANCE = 0.02; // stage units (~fingertip radius)

const EPS = 1e-9;

export function toPoint(p) {
  if (!p) return null;
  const x = Array.isArray(p) ? p[0] : p.x;
  const y = Array.isArray(p) ? p[1] : p.y;
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return { x, y };
}

export function dist(a, b) {
  const pa = toPoint(a);
  const pb = toPoint(b);
  if (!pa || !pb) return NaN;
  return Math.hypot(pb.x - pa.x, pb.y - pa.y);
}

export function midpoint(a, b) {
  const pa = toPoint(a);
  const pb = toPoint(b);
  if (!pa || !pb) return null;
  return { x: (pa.x + pb.x) / 2, y: (pa.y + pb.y) / 2 };
}

/** Hand size reference: wrist (0) to middle-finger MCP (9). 0 if unusable. */
export function handSize(landmarks) {
  if (!landmarks || landmarks.length <= MIDDLE_MCP) return 0;
  const d = dist(landmarks[WRIST], landmarks[MIDDLE_MCP]);
  return Number.isFinite(d) ? d : 0;
}

/**
 * Normalised pinch closeness: 0 = tips touching, ~1+ = open hand.
 * Infinity when landmarks are missing/degenerate (never reads as a pinch).
 */
export function pinchRatio(landmarks) {
  if (!landmarks || landmarks.length <= INDEX_TIP) return Infinity;
  const size = handSize(landmarks);
  if (size <= EPS) return Infinity;
  const d = dist(landmarks[THUMB_TIP], landmarks[INDEX_TIP]);
  return Number.isFinite(d) ? d / size : Infinity;
}

/** Midpoint of thumb tip (4) and index tip (8), or null. */
export function pinchPoint(landmarks) {
  if (!landmarks || landmarks.length <= INDEX_TIP) return null;
  return midpoint(landmarks[THUMB_TIP], landmarks[INDEX_TIP]);
}

/**
 * Per-hand pinch state machine with hysteresis.
 * One tracker per hand; feed it that hand's 21 landmarks each frame
 * (or null/undefined when the hand is not tracked).
 */
export class PinchTracker {
  /**
   * @param {object} [opts]
   * @param {number} [opts.onThreshold=0.35]  ratio below this starts a pinch
   * @param {number} [opts.offThreshold=0.55] ratio above this ends a pinch
   * @param {number} [opts.smoothing=0] 0..1 EMA factor for the reported point
   *   (0 = raw). Ratio/state always use raw landmarks.
   */
  constructor({ onThreshold = DEFAULT_PINCH_ON, offThreshold = DEFAULT_PINCH_OFF, smoothing = 0 } = {}) {
    if (!(onThreshold > 0) || !(offThreshold > onThreshold)) {
      throw new RangeError(`PinchTracker: need 0 < onThreshold < offThreshold, got ${onThreshold}/${offThreshold}`);
    }
    this.onThreshold = onThreshold;
    this.offThreshold = offThreshold;
    this.smoothing = Math.min(0.95, Math.max(0, smoothing || 0));
    this.pinching = false;
    this.point = null; // last known pinch point (kept across a lost hand)
    this.ratio = Infinity;
  }

  reset() {
    this.pinching = false;
    this.point = null;
    this.ratio = Infinity;
  }

  /**
   * @param {Array<{x:number,y:number}>|null} landmarks 21 hand landmarks
   * @returns {{pinching:boolean, point:{x,y}|null, ratio:number,
   *            justStarted:boolean, justReleased:boolean, lost:boolean}}
   *   `lost` = no usable landmarks this frame. If a pinch was active it is
   *   released (justReleased true, point = last known) so the integrator can
   *   decide whether a lost hand anchors a string or discards it.
   */
  update(landmarks) {
    const ratio = pinchRatio(landmarks);
    const rawPoint = pinchPoint(landmarks);
    const lost = !rawPoint || !Number.isFinite(ratio);
    let justStarted = false;
    let justReleased = false;

    if (lost) {
      if (this.pinching) justReleased = true;
      this.pinching = false;
      this.ratio = Infinity;
      return { pinching: false, point: this.point, ratio: Infinity, justStarted, justReleased, lost: true };
    }

    this.ratio = ratio;
    if (!this.pinching && ratio < this.onThreshold) {
      this.pinching = true;
      justStarted = true;
    } else if (this.pinching && ratio > this.offThreshold) {
      this.pinching = false;
      justReleased = true;
    }

    if (this.smoothing > 0 && this.point && !justStarted) {
      const k = 1 - this.smoothing;
      this.point = {
        x: this.point.x + (rawPoint.x - this.point.x) * k,
        y: this.point.y + (rawPoint.y - this.point.y) * k,
      };
    } else {
      this.point = rawPoint;
    }

    return { pinching: this.pinching, point: this.point, ratio, justStarted, justReleased, lost: false };
  }
}

// --- Segment geometry -------------------------------------------------------

function orient(a, b, c) {
  // Signed area x2 of triangle a-b-c; sign = side of c wrt line a->b.
  return (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
}

function onSegment(a, b, p) {
  // p assumed (near-)collinear with a-b.
  return (
    p.x >= Math.min(a.x, b.x) - EPS && p.x <= Math.max(a.x, b.x) + EPS &&
    p.y >= Math.min(a.y, b.y) - EPS && p.y <= Math.max(a.y, b.y) + EPS
  );
}

/**
 * Do segments p1-p2 and p3-p4 intersect? Inclusive: touching at endpoints
 * and collinear overlap count as crossing.
 */
export function segmentsCross(p1, p2, p3, p4) {
  const a = toPoint(p1); const b = toPoint(p2);
  const c = toPoint(p3); const d = toPoint(p4);
  if (!a || !b || !c || !d) return false;
  const o1 = orient(a, b, c);
  const o2 = orient(a, b, d);
  const o3 = orient(c, d, a);
  const o4 = orient(c, d, b);
  if (((o1 > EPS && o2 < -EPS) || (o1 < -EPS && o2 > EPS)) &&
      ((o3 > EPS && o4 < -EPS) || (o3 < -EPS && o4 > EPS))) return true;
  if (Math.abs(o1) <= EPS && onSegment(a, b, c)) return true;
  if (Math.abs(o2) <= EPS && onSegment(a, b, d)) return true;
  if (Math.abs(o3) <= EPS && onSegment(c, d, a)) return true;
  if (Math.abs(o4) <= EPS && onSegment(c, d, b)) return true;
  return false;
}

/**
 * Closest point on segment a-b to p.
 * @returns {{point:{x,y}, t:number, distance:number}|null}
 *   t is 0 at a, 1 at b (clamped). Degenerate segment -> t 0, point = a.
 */
export function closestPointOnSegment(p, a, b) {
  const pp = toPoint(p); const pa = toPoint(a); const pb = toPoint(b);
  if (!pp || !pa || !pb) return null;
  const dx = pb.x - pa.x;
  const dy = pb.y - pa.y;
  const lenSq = dx * dx + dy * dy;
  const t = lenSq <= EPS ? 0 : Math.min(1, Math.max(0, ((pp.x - pa.x) * dx + (pp.y - pa.y) * dy) / lenSq));
  const point = { x: pa.x + dx * t, y: pa.y + dy * t };
  return { point, t, distance: Math.hypot(pp.x - point.x, pp.y - point.y) };
}

/** Distance from p to segment a-b (Infinity for invalid points). */
export function pointSegmentDistance(p, a, b) {
  const c = closestPointOnSegment(p, a, b);
  return c ? c.distance : Infinity;
}

/** Minimum distance between segments p1-p2 and p3-p4 (0 if they cross). */
export function segmentSegmentDistance(p1, p2, p3, p4) {
  if (segmentsCross(p1, p2, p3, p4)) return 0;
  return Math.min(
    pointSegmentDistance(p1, p3, p4),
    pointSegmentDistance(p2, p3, p4),
    pointSegmentDistance(p3, p1, p2),
    pointSegmentDistance(p4, p1, p2),
  );
}

function intersectionT(prev, curr, a, b) {
  // t along string a-b where path prev->curr crosses it, or null if parallel.
  const r = { x: curr.x - prev.x, y: curr.y - prev.y };
  const s = { x: b.x - a.x, y: b.y - a.y };
  const denom = r.x * s.y - r.y * s.x;
  if (Math.abs(denom) <= EPS) return null;
  const qp = { x: a.x - prev.x, y: a.y - prev.y };
  const tPath = (qp.x * s.y - qp.y * s.x) / denom;
  const tString = (qp.x * r.y - qp.y * r.x) / denom;
  if (tPath < -EPS || tPath > 1 + EPS || tString < -EPS || tString > 1 + EPS) return null;
  return Math.min(1, Math.max(0, tString));
}

/**
 * Detailed fingertip pluck check: did the fingertip path prev->curr cross
 * string a-b? Counts as crossed when:
 *   1. the path segment intersects the string, or
 *   2. near-miss: the fingertip changed side of the string's line while
 *      passing within `tolerance` of the segment (grazed an endpoint), or
 *   3. touch: curr is within `tolerance` of the string and prev was not
 *      (finger entered the string's band this frame; hovering inside the
 *      band does not retrigger).
 * @returns {{crossed:boolean, t:number, point:{x,y}|null, distance:number}}
 *   t = position along the string (0 at a, 1 at b) nearest the crossing,
 *   point = that spot on the string, distance = path-to-string distance.
 */
export function checkFingertipCrossing(prev, curr, a, b, tolerance = DEFAULT_CROSSING_TOLERANCE) {
  const p0 = toPoint(prev); const p1 = toPoint(curr);
  const pa = toPoint(a); const pb = toPoint(b);
  const none = { crossed: false, t: 0.5, point: null, distance: Infinity };
  if (!p0 || !p1 || !pa || !pb) return none;
  const tol = Math.max(0, tolerance || 0);
  const distance = segmentSegmentDistance(p0, p1, pa, pb);
  const near = closestPointOnSegment(p1, pa, pb);

  if (segmentsCross(p0, p1, pa, pb)) {
    const t = intersectionT(p0, p1, pa, pb);
    const tt = t === null ? near.t : t; // collinear overlap: use nearest spot
    return { crossed: true, t: tt, point: { x: pa.x + (pb.x - pa.x) * tt, y: pa.y + (pb.y - pa.y) * tt }, distance: 0 };
  }

  const sidePrev = orient(pa, pb, p0);
  const sideCurr = orient(pa, pb, p1);
  const changedSide = (sidePrev > EPS && sideCurr < -EPS) || (sidePrev < -EPS && sideCurr > EPS);
  const enteredBand = near.distance <= tol && pointSegmentDistance(p0, pa, pb) > tol;

  if ((changedSide && distance <= tol) || enteredBand) {
    return { crossed: true, t: near.t, point: near.point, distance };
  }
  return { crossed: false, t: near.t, point: near.point, distance };
}

/** Boolean form of checkFingertipCrossing. */
export function fingertipCrossed(prev, curr, a, b, tolerance = DEFAULT_CROSSING_TOLERANCE) {
  return checkFingertipCrossing(prev, curr, a, b, tolerance).crossed;
}
