// AirHarp — touch/mouse/pen controller (piece-magic §3). Pointer Events,
// unified: two touches = two pinches, one drag = pluck, mouse click-click
// and Shift-drag = two-point create, Esc/right-click cancels, SPENT
// leftover-finger state after a two-touch anchor.
//
// The state machine is pure and Node-testable: feed plain event-like
// objects to handlePointerDown/Move/Up/Cancel/Key/Blur, or attach(el, cb)
// to wire real DOM listeners. All callback coordinates are normalised
// stage space {x, y} 0..1 (clamped), y down.
//
// Callbacks (all optional except as needed):
//   onPreview(preview|null)
//     preview = {a, b, lengthNorm, source, armed}
//     source: 'two-touch' | 'click-click' | 'shift-drag'; armed=true only
//     for click-click awaiting the second click (b follows the cursor).
//     null = preview ended (sent before onAnchor/onCancel).
//     Integrator: only gliss when lengthNorm >= MIN_STRING_LENGTH_NORM.
//   onAnchor({a, b, lengthNorm, source})  a string should anchor + sound.
//   onPluckPath({prev, curr, velocity, speed, pointerId, pointerType,
//                segmentIndex, segmentCount})
//     One call per <=0.01-stage-unit sub-segment, in path order, so a fast
//     flick can't tunnel; integrator runs checkFingertipCrossing per call.
//   onCancel({reason, a?, b?, lengthNorm?, source?})
//     reason: 'too-short' (show "Pull further apart") | 'escape' |
//     'right-click' | 'pointercancel' | 'blur' | 'mode' | 'disabled' |
//     'touch-takeover' | 'drag'
//   onPointers([{pointerId, pointerType, point, role}])  role:
//     'pluck'|'pinch'|'spent'|'ignored'|'stretch' — fingertip rings/trails.
//   onStretchProbe(point) -> token|null  (optional; single pointer down
//     near an existing string: truthy token = this drag stretches it)
//   onStretchStart({point, token, pointerId}) — instant grab (.5)
//   onStretchMove({point, token, pointerId})
//   onStretchEnd({point, token, pointerId, cancelled, reason?})
//     A second pointer within 250ms converts stretch -> two-touch create.
//   onStateChange(state, prevState)
//
// Modes: 'touch' (full create+pluck) and 'camera' (pluck-drag only;
// second pointer / click-click / Shift-create disabled — hands create).

import { dist } from './gesture.js';
import { lengthNorm, MIN_STRING_LENGTH_NORM } from './strings.js';

export const TOUCH_STATES = Object.freeze(['IDLE', 'ONE', 'TWO', 'ARMED', 'SHIFT', 'SPENT', 'STRETCH']);
export const STRETCH_CREATE_WINDOW_MS = 250;
export const PLUCK_MOVE_THRESHOLD = 0.015; // move before a drag plucks / a click stops being a click
export const SPENT_MOVE_THRESHOLD = 0.03; // leftover finger must move this far to pluck
export const CLICK_MAX_MS = 400;
export const PALM_MAX_PX = 60; // pointer width/height above this = palm, ignored
export const PLUCK_SEGMENT_MAX = 0.01; // sub-segment cap for onPluckPath

const clamp01 = (v) => Math.min(1, Math.max(0, v));

/** Pointer speed (stage units/sec) -> pluck velocity 0.25..1 (§3.3). */
export function pluckVelocity(speed) {
  const s = Number.isFinite(speed) ? speed : 0;
  return Math.min(1, Math.max(0.25, (s - 0.15) / (2.2 - 0.15)));
}

export class TouchController {
  /**
   * @param {object} [opts]
   * @param {'touch'|'camera'} [opts.mode='touch']
   * @param {Function} [opts.getRect] () => {left, top, width, height}
   *   CSS px; defaults to el.getBoundingClientRect() after attach().
   * @param {number} [opts.minLengthNorm] anchor minimum (default 0.05)
   */
  constructor({ mode = 'touch', getRect = null, minLengthNorm = MIN_STRING_LENGTH_NORM } = {}) {
    this.mode = mode === 'camera' ? 'camera' : 'touch';
    this.minLengthNorm = minLengthNorm;
    this.enabled = true;
    this.state = 'IDLE';
    this._getRect = getRect;
    this._el = null;
    this._callbacks = {};
    this._pointers = new Map(); // id -> record (active + spent)
    this._ignored = new Set(); // ids ignored until pointerup (3rd touch, palm, Esc'd)
    this._preview = null; // {a, b, source, armed}
    this._armedA = null;
    this._armedDownId = null; // mouse down that may complete click-click
    this._shiftId = null;
    this._stretch = null; // {id, token, downTime}
    this._listeners = [];
  }

  // --- wiring -------------------------------------------------------------

  /**
   * Attach to a canvas/element. Returns this (chainable).
   * @param {Element} el  needs addEventListener; getBoundingClientRect
   *   used for normalisation unless getRect was given.
   * @param {object} callbacks  see file header.
   * @param {object} [opts] {mode, getRect, keyTarget} — keyTarget defaults
   *   to el.ownerDocument ?? globalThis (for Esc + blur).
   */
  attach(el, callbacks = {}, opts = {}) {
    this.detach();
    this._el = el ?? null;
    this._callbacks = callbacks ?? {};
    if (opts.mode) this.mode = opts.mode === 'camera' ? 'camera' : 'touch';
    if (opts.getRect) this._getRect = opts.getRect;
    if (!el || typeof el.addEventListener !== 'function') return this;

    const on = (target, type, fn, options) => {
      target.addEventListener(type, fn, options);
      this._listeners.push([target, type, fn, options]);
    };
    on(el, 'pointerdown', (e) => this.handlePointerDown(e));
    on(el, 'pointermove', (e) => this.handlePointerMove(e));
    on(el, 'pointerup', (e) => this.handlePointerUp(e));
    on(el, 'pointercancel', (e) => this.handlePointerCancel(e));
    on(el, 'contextmenu', (e) => { e.preventDefault?.(); this._cancelArmed('right-click'); });
    const keyTarget = opts.keyTarget ?? el.ownerDocument ?? globalThis;
    if (keyTarget && typeof keyTarget.addEventListener === 'function') {
      on(keyTarget, 'keydown', (e) => this.handleKey(e));
      on(keyTarget, 'blur', () => this.handleBlur());
    }
    return this;
  }

  /** Remove DOM listeners (state is reset silently). Alias: destroy(). */
  detach() {
    for (const [target, type, fn, options] of this._listeners) {
      target.removeEventListener?.(type, fn, options);
    }
    this._listeners = [];
    this._el = null;
    this._reset();
  }
  destroy() { this.detach(); }

  setCallbacks(callbacks) { this._callbacks = callbacks ?? {}; }

  /** 'touch' | 'camera'. Switching cancels any preview/armed anchor. */
  setMode(mode) {
    const next = mode === 'camera' ? 'camera' : 'touch';
    if (next === this.mode) return;
    this.mode = next;
    if (this.state === 'STRETCH') this._endStretch('mode', true);
    this._cancelPreview('mode');
    this._resetPointersToIgnored();
    this._setState('IDLE');
    this._emitPointers();
  }

  setEnabled(enabled) {
    this.enabled = !!enabled;
    if (!this.enabled) {
      if (this.state === 'STRETCH') this._endStretch('disabled', true);
      this._cancelPreview('disabled');
      this._resetPointersToIgnored();
      this._setState('IDLE');
      this._emitPointers();
    }
  }

  /** Cancel preview/armed/shift without anchoring (e.g. Preset tapped). */
  cancel(reason = 'escape') {
    if (this.state === 'STRETCH') this._endStretch(reason, true);
    else if (this.state === 'ARMED') this._cancelArmed(reason);
    else if (this.state === 'TWO' || this.state === 'SHIFT') {
      this._cancelPreview(reason);
      this._resetPointersToIgnored();
      this._setState('IDLE');
      this._emitPointers();
    }
  }

  get preview() { return this._preview ? { ...this._preview, a: { ...this._preview.a }, b: { ...this._preview.b } } : null; }

  // --- coordinate normalisation ------------------------------------------

  /**
   * Event-like -> normalised {x, y} clamped 0..1, or null.
   * Uses clientX/clientY against getRect()/el rect; if the event already
   * carries finite x/y and no clientX, those are taken as normalised
   * (synthetic/test input).
   */
  pointFromEvent(e) {
    if (!e) return null;
    if (Number.isFinite(e.clientX) && Number.isFinite(e.clientY)) {
      const rect = this._getRect?.() ?? this._el?.getBoundingClientRect?.();
      if (!rect || !(rect.width > 0) || !(rect.height > 0)) return null;
      return {
        x: clamp01((e.clientX - (rect.left ?? 0)) / rect.width),
        y: clamp01((e.clientY - (rect.top ?? 0)) / rect.height),
      };
    }
    if (Number.isFinite(e.x) && Number.isFinite(e.y)) {
      return { x: clamp01(e.x), y: clamp01(e.y) };
    }
    return null;
  }

  // --- event handlers (pure; also the DOM listener bodies) ----------------

  handlePointerDown(e) {
    if (!this.enabled) return false;
    const point = this.pointFromEvent(e);
    if (!point) return false;
    const id = e.pointerId ?? 1;
    const type = e.pointerType ?? 'touch';
    const button = e.button ?? 0;

    if (button === 2) { // right-click cancels click-click arming
      e.preventDefault?.();
      return this._cancelArmed('right-click');
    }
    if (button !== 0) return false;
    e.preventDefault?.();
    this._capture(id);

    // Palm rejection + already-ignored ids.
    if (this._ignored.has(id)) return true;
    if (type !== 'mouse' && ((e.width ?? 0) > PALM_MAX_PX || (e.height ?? 0) > PALM_MAX_PX)) {
      this._ignored.add(id);
      this._emitPointers();
      return true;
    }

    const now = e.timeStamp ?? Date.now();
    const rec = {
      id, type, point, downPoint: point, lastPoint: point,
      downTime: now, lastTime: now, maxMove: 0, plucking: false,
      speed: 0, role: 'pluck', spentOrigin: null,
    };

    switch (this.state) {
      case 'IDLE': {
        const token = !(type === 'mouse' && e.shiftKey)
          ? this._callbacks.onStretchProbe?.(point) : null;
        if (token) {
          rec.role = 'stretch';
          this._pointers.set(id, rec);
          this._stretch = { id, token, downTime: now };
          this._setState('STRETCH');
          this._callbacks.onStretchStart?.({ point, token, pointerId: id });
        } else if (this.mode === 'touch' && type === 'mouse' && e.shiftKey) {
          rec.role = 'pinch';
          this._pointers.set(id, rec);
          this._shiftId = id;
          this._setState('SHIFT');
          this._setPreview(point, point, 'shift-drag', false);
        } else {
          this._pointers.set(id, rec);
          this._setState('ONE');
        }
        break;
      }

      case 'STRETCH': {
        // Second pointer fast = two-touch create intent wins.
        if (this.mode === 'touch' && this._stretch
            && now - this._stretch.downTime <= STRETCH_CREATE_WINDOW_MS) {
          const first = [...this._pointers.values()][0];
          this._endStretch('converted-to-create', true, { keepPointers: true });
          first.role = 'pinch'; first.plucking = false;
          rec.role = 'pinch';
          this._pointers.set(id, rec);
          this._setState('TWO');
          this._setPreview(first.point, point, 'two-touch', false);
        } else {
          this._ignored.add(id);
        }
        break;
      }

      case 'ONE': {
        if (this.mode !== 'touch') { this._ignored.add(id); break; }
        // Second pointer: both become pinches (§3.2). First stops plucking.
        const first = [...this._pointers.values()][0];
        first.role = 'pinch'; first.plucking = false;
        rec.role = 'pinch';
        this._pointers.set(id, rec);
        this._setState('TWO');
        this._setPreview(first.point, point, 'two-touch', false);
        break;
      }

      case 'ARMED':
        if (type === 'mouse') {
          // Possible completing click; decided on pointerup.
          rec.role = 'pinch';
          this._pointers.set(id, rec);
          this._armedDownId = id;
        } else {
          // Touch/pen takes over; armed anchor cancelled, no mixed state.
          this._cancelArmed('touch-takeover');
          this._pointers.set(id, rec);
          this._setState('ONE');
        }
        break;

      default: // TWO / SHIFT / SPENT: extra pointers ignored until up
        this._ignored.add(id);
        break;
    }
    this._emitPointers();
    return true;
  }

  handlePointerMove(e) {
    if (!this.enabled) return false;
    const point = this.pointFromEvent(e);
    if (!point) return false;
    const id = e.pointerId ?? 1;
    const now = e.timeStamp ?? Date.now();

    // Hover: only click-click preview follows a buttonless mouse.
    if (this.state === 'ARMED' && this._armedDownId === null &&
        (e.pointerType ?? 'mouse') === 'mouse' && !(e.buttons > 0)) {
      this._setPreview(this._armedA, point, 'click-click', true);
      return true;
    }

    const rec = this._pointers.get(id);
    if (!rec) return false;
    e.preventDefault?.();
    const prev = rec.lastPoint;
    const dt = (now - rec.lastTime) / 1000;
    if (dt > 0) {
      const inst = dist(prev, point) / dt;
      rec.speed = rec.speed === 0 ? inst : 0.5 * rec.speed + 0.5 * inst;
    }
    rec.point = point;
    rec.lastTime = now;
    rec.maxMove = Math.max(rec.maxMove, dist(rec.downPoint, point));

    switch (this.state) {
      case 'ONE':
        if (!rec.plucking && dist(rec.downPoint, point) > PLUCK_MOVE_THRESHOLD) rec.plucking = true;
        if (rec.plucking) this._emitPluckPath(rec, prev, point);
        break;

      case 'SPENT':
        if (dist(rec.spentOrigin, point) > SPENT_MOVE_THRESHOLD) {
          // Becomes a pluck drag; prev reset so no phantom crossing.
          rec.role = 'pluck';
          rec.plucking = true;
          rec.downPoint = point;
          rec.maxMove = 0;
          this._setState('ONE');
        }
        break;

      case 'STRETCH':
        if (this._stretch && id === this._stretch.id) {
          this._callbacks.onStretchMove?.({ point, token: this._stretch.token, pointerId: id });
        }
        break;

      case 'TWO': {
        const [p, q] = [...this._pointers.values()];
        this._setPreview(p.point, q.point, 'two-touch', false);
        break;
      }

      case 'SHIFT':
        if (id === this._shiftId) {
          this._setPreview(rec.downPoint, point, 'shift-drag', false);
        }
        break;

      case 'ARMED':
        if (id === this._armedDownId) {
          if (dist(rec.downPoint, point) > PLUCK_MOVE_THRESHOLD) {
            // Dragged instead of clicking: abandon arming, pluck from here.
            this._armedDownId = null;
            this._armedA = null;
            this._clearPreview();
            this._callbacks.onCancel?.({ reason: 'drag', source: 'click-click' });
            rec.role = 'pluck';
            rec.plucking = true;
            rec.downPoint = point;
            rec.maxMove = 0;
            this._setState('ONE');
          } else {
            this._setPreview(this._armedA, point, 'click-click', true);
          }
        }
        break;

      default:
        break;
    }
    rec.lastPoint = point;
    this._emitPointers();
    return true;
  }

  handlePointerUp(e) {
    const id = e?.pointerId ?? 1;
    const point = this.pointFromEvent(e);
    this._release(id);
    if (this._ignored.delete(id)) { this._emitPointers(); return true; }
    const rec = this._pointers.get(id);
    if (!rec) return false;
    if (point) { rec.point = point; rec.lastPoint = point; }
    const now = e?.timeStamp ?? Date.now();
    const move = Math.max(rec.maxMove, dist(rec.downPoint, rec.point));

    switch (this.state) {
      case 'STRETCH': {
        this._endStretch('released', false);
        break;
      }

      case 'ONE': {
        this._pointers.delete(id);
        this._setState('IDLE');
        // Mouse click (not drag) arms click-click; touch tap never arms.
        if (this.mode === 'touch' && rec.type === 'mouse' && !rec.plucking &&
            move <= PLUCK_MOVE_THRESHOLD && now - rec.downTime < CLICK_MAX_MS) {
          this._armedA = { ...rec.point };
          this._setState('ARMED');
          this._setPreview(this._armedA, this._armedA, 'click-click', true);
        }
        break;
      }

      case 'SPENT':
        this._pointers.delete(id);
        this._setState('IDLE');
        break;

      case 'TWO': {
        const others = [...this._pointers.values()].filter((r) => r.id !== id);
        const a = { ...rec.point };
        const b = others.length ? { ...others[0].point } : a;
        this._pointers.delete(id);
        // Leftover finger: SPENT so it can't pluck the string it just made.
        if (others.length) {
          const left = others[0];
          left.role = 'spent';
          left.plucking = false;
          left.spentOrigin = { ...left.point };
          left.downPoint = { ...left.point };
          left.maxMove = 0;
          left.downTime = now;
          this._setState('SPENT');
        } else {
          this._setState('IDLE');
        }
        this._finishCreate(a, b, 'two-touch');
        break;
      }

      case 'SHIFT': {
        const a = { ...rec.downPoint };
        const b = { ...rec.point };
        this._pointers.delete(id);
        this._shiftId = null;
        this._setState('IDLE');
        this._finishCreate(a, b, 'shift-drag');
        break;
      }

      case 'ARMED': {
        this._pointers.delete(id);
        this._armedDownId = null;
        const a = this._armedA;
        this._armedA = null;
        this._setState('IDLE');
        if (a && move <= PLUCK_MOVE_THRESHOLD) {
          this._finishCreate(a, { ...rec.point }, 'click-click');
        } else {
          this._clearPreview();
          this._callbacks.onCancel?.({ reason: 'drag', source: 'click-click' });
        }
        break;
      }

      default:
        this._pointers.delete(id);
        if (this._pointers.size === 0) this._setState('IDLE');
        break;
    }
    this._emitPointers();
    return true;
  }

  handlePointerCancel(e) {
    const id = e?.pointerId ?? 1;
    this._release(id);
    if (this._ignored.delete(id)) { this._emitPointers(); return true; }
    const rec = this._pointers.get(id);
    if (!rec) return false;
    const now = e?.timeStamp ?? Date.now();

    if (this.state === 'STRETCH') {
      this._endStretch('pointercancel', true);
    } else if (this.state === 'TWO') {
      // OS took the gesture: discard preview, no anchor/note/hint (§3.2).
      this._pointers.delete(id);
      this._clearPreview();
      this._callbacks.onCancel?.({ reason: 'pointercancel', source: 'two-touch' });
      const left = [...this._pointers.values()][0];
      if (left) {
        left.role = 'pluck';
        left.plucking = false;
        left.downPoint = { ...left.point };
        left.lastPoint = { ...left.point };
        left.maxMove = 0;
        left.downTime = now;
        this._setState('ONE');
      } else this._setState('IDLE');
    } else if (this.state === 'SHIFT') {
      this._pointers.delete(id);
      this._shiftId = null;
      this._clearPreview();
      this._callbacks.onCancel?.({ reason: 'pointercancel', source: 'shift-drag' });
      this._setState('IDLE');
    } else if (this.state === 'ARMED' && id === this._armedDownId) {
      this._pointers.delete(id);
      this._armedDownId = null;
      this._setPreview(this._armedA, this._armedA, 'click-click', true);
    } else {
      this._pointers.delete(id);
      if (this._pointers.size === 0) this._setState('IDLE');
    }
    this._emitPointers();
    return true;
  }

  /** Esc cancels armed/shift/two-touch preview; other keys ignored. */
  handleKey(e) {
    if (!e || (e.key !== 'Escape' && e.key !== 'Esc')) return false;
    if (this.state === 'ARMED') return this._cancelArmed('escape');
    if (this.state === 'STRETCH') { this._endStretch('escape', true); return true; }
    if (this.state === 'TWO' || this.state === 'SHIFT') {
      this.cancel('escape');
      return true;
    }
    if (this.state === 'ONE') {
      // Stop plucking; pointer ignored until it lifts.
      this._resetPointersToIgnored();
      this._setState('IDLE');
      this._emitPointers();
      return true;
    }
    return false;
  }

  /** Window blur: cancel without anchoring, never leave a stuck preview. */
  handleBlur() {
    if (this.state === 'STRETCH') { this._endStretch('blur', true); return true; }
    if (this.state === 'ARMED') { this._cancelArmed('blur'); return true; }
    if (this.state === 'TWO' || this.state === 'SHIFT') { this.cancel('blur'); return true; }
    if (this.state !== 'IDLE') {
      this._pointers.clear();
      this._ignored.clear();
      this._setState('IDLE');
      this._emitPointers();
      return true;
    }
    return false;
  }

  // --- internals ----------------------------------------------------------

  _endStretch(reason, cancelled, { keepPointers = false } = {}) {
    const st = this._stretch;
    if (!st) return;
    this._stretch = null;
    const rec = this._pointers.get(st.id);
    const point = rec ? { ...rec.point } : null;
    if (!keepPointers) {
      this._pointers.delete(st.id);
      this._setState('IDLE');
    }
    this._callbacks.onStretchEnd?.({
      point, token: st.token, pointerId: st.id, cancelled, reason,
    });
    if (!keepPointers) this._emitPointers();
  }

  _finishCreate(a, b, source) {
    const len = lengthNorm(a, b);
    this._clearPreview();
    if (len >= this.minLengthNorm) {
      this._callbacks.onAnchor?.({ a, b, lengthNorm: len, source });
    } else {
      this._callbacks.onCancel?.({ reason: 'too-short', a, b, lengthNorm: len, source });
    }
  }

  _cancelArmed(reason) {
    if (this.state !== 'ARMED') return false;
    this._armedA = null;
    this._armedDownId = null;
    this._resetPointersToIgnored();
    this._setState('IDLE');
    this._clearPreview();
    this._callbacks.onCancel?.({ reason, source: 'click-click' });
    this._emitPointers();
    return true;
  }

  _cancelPreview(reason) {
    if (!this._preview) return;
    const { source } = this._preview;
    this._clearPreview();
    this._callbacks.onCancel?.({ reason, source });
  }

  _setPreview(a, b, source, armed) {
    this._preview = {
      a: { ...a }, b: { ...b },
      lengthNorm: lengthNorm(a, b),
      source, armed: !!armed,
    };
    this._callbacks.onPreview?.(this.preview);
  }

  _clearPreview() {
    if (!this._preview) return;
    this._preview = null;
    this._callbacks.onPreview?.(null);
  }

  _emitPluckPath(rec, prev, curr) {
    const d = dist(prev, curr);
    if (!(d > 0)) return;
    const segments = Math.max(1, Math.ceil(d / PLUCK_SEGMENT_MAX));
    const velocity = pluckVelocity(rec.speed);
    for (let i = 0; i < segments; i++) {
      const p0 = {
        x: prev.x + ((curr.x - prev.x) * i) / segments,
        y: prev.y + ((curr.y - prev.y) * i) / segments,
      };
      const p1 = {
        x: prev.x + ((curr.x - prev.x) * (i + 1)) / segments,
        y: prev.y + ((curr.y - prev.y) * (i + 1)) / segments,
      };
      this._callbacks.onPluckPath?.({
        prev: p0, curr: p1,
        velocity, speed: rec.speed,
        pointerId: rec.id, pointerType: rec.type,
        segmentIndex: i, segmentCount: segments,
      });
    }
  }

  _emitPointers() {
    if (!this._callbacks.onPointers) return;
    const list = [...this._pointers.values()].map((r) => ({
      pointerId: r.id, pointerType: r.type, point: { ...r.point }, role: r.role,
    }));
    for (const id of this._ignored) {
      list.push({ pointerId: id, pointerType: 'touch', point: null, role: 'ignored' });
    }
    this._callbacks.onPointers(list);
  }

  _setState(next) {
    if (next === this.state) return;
    const prev = this.state;
    this.state = next;
    this._callbacks.onStateChange?.(next, prev);
  }

  _resetPointersToIgnored() {
    for (const id of this._pointers.keys()) this._ignored.add(id);
    this._pointers.clear();
    this._shiftId = null;
    this._armedDownId = null;
  }

  _reset() {
    this._pointers.clear();
    this._ignored.clear();
    this._preview = null;
    this._armedA = null;
    this._armedDownId = null;
    this._shiftId = null;
    this._stretch = null;
    this.state = 'IDLE';
  }

  _capture(id) {
    try { this._el?.setPointerCapture?.(id); } catch { /* synthetic ids */ }
  }
  _release(id) {
    try { this._el?.releasePointerCapture?.(id); } catch { /* not captured */ }
  }
}

/** Convenience: new TouchController(opts).attach(el, callbacks). */
export function attachTouch(el, callbacks, opts = {}) {
  return new TouchController(opts).attach(el, callbacks, opts);
}
