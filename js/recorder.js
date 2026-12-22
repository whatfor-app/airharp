// AirHarp recorder — canvas + harp-audio MediaRecorder, no microphone.
//
// Pure helpers (mime ladder, geometry, naming, share probe) run in Node.
// The Recorder class takes injected dependencies (render callback, audio
// stream getter, canvas/MediaRecorder factories, clock/timers) so the whole
// ladder/caps/stop logic is unit-testable with fakes. No DOM at import time.
//
// Spec: research/piece-record.md. UI (framing sheet, countdown numerals,
// review sheet) lives in the app layer; this module owns the record canvas,
// stream assembly, recorder, chunks, caps and timers. Countdown is driven
// through UI callbacks (onCountdown) — the app renders numerals.

/* ------------------------------------------------------------------ */
/* Constants + exact copy (piece-record §2, §9)                        */
/* ------------------------------------------------------------------ */

export const RECORD = Object.freeze({
  maxDurationMs: 60_000,
  maxBytes: 45 * 1024 * 1024,
  countdownStepMs: 700, // 3 numerals ≈ 2.1 s total
  countdownSteps: 3,
  timesliceMs: 500,
  minDurationMs: 300, // shorter than this = didn't save properly
  vertical: Object.freeze({ w: 720, h: 1280, videoBps: 3_500_000 }),
  verticalLow: Object.freeze({ w: 540, h: 960, videoBps: 2_200_000 }),
  full: Object.freeze({ longEdge: 1280, videoBps: 4_000_000 }),
  audioBps: 128_000,
  fps: 30,
});

/** Exact user-facing strings from piece-record §9 (+ §6.3/§7 notes). */
export const RECORD_COPY = Object.freeze({
  unsupportedTitle: "Recording isn't available in this browser",
  unsupportedBody:
    "You can still play — and your device's built-in screen recorder will capture AirHarp with sound.",
  unsupportedButton: 'Keep playing',
  insecure:
    'Recording needs a secure (HTTPS) connection. Open AirHarp over HTTPS to record.',
  ladderExhausted:
    "Recording couldn't start on this device. Playing still works — try your device's screen recorder to capture a clip.",
  silentClip:
    "This browser can't capture AirHarp's sound — the clip will be silent.",
  muted: "You're muted — this clip will be silent.",
  audioInterrupted:
    "Sound is paused right now, so recording didn't start. Tap the screen, then try again.",
  backgrounded:
    'Recording stopped when AirHarp went to the background — your clip is below.',
  emptyClip: "That clip didn't save properly. Try recording again.",
  partialSaved: 'Recording hit a snag — saved what we had.',
  shareFailed: "Sharing didn't work here — use Save instead.",
  iosDownload:
    'Saves to Files → Downloads. To put it in Photos, open it there and tap Share → Save Video.',
  durationLimit: 'Stopped at the 1-minute limit.',
  sizeLimit: 'Stopped — clip reached the size limit.',
  clipOnDevice: 'Clip is only on this device until you share or save it.',
});

/** Error carrying honest, ready-to-show copy. Never a raw DOMException. */
export class RecorderError extends Error {
  constructor(code, copy, detail) {
    super(copy);
    this.name = 'RecorderError';
    this.code = code; // 'insecure'|'no-recorder'|'no-capture'|'ladder'|'empty'|'audio'
    this.copy = copy;
    if (code === 'no-recorder' || code === 'no-capture') {
      this.title = RECORD_COPY.unsupportedTitle;
      this.body = RECORD_COPY.unsupportedBody;
      this.button = RECORD_COPY.unsupportedButton;
    }
    if (detail !== undefined) this.detail = detail;
  }
}

/* ------------------------------------------------------------------ */
/* Pure helpers                                                        */
/* ------------------------------------------------------------------ */

/** Ordered mime candidates, MP4 first on every platform (§6.1). */
export function mimeCandidates(hasAudio) {
  return hasAudio
    ? [
        'video/mp4;codecs=avc1.640028,mp4a.40.2',
        'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
        'video/mp4',
        'video/webm;codecs=vp8,opus',
        'video/webm;codecs=vp9,opus',
        'video/webm;codecs=h264,opus',
        'video/webm',
      ]
    : [
        'video/mp4;codecs=avc1.640028',
        'video/mp4;codecs=avc1.42E01E',
        'video/mp4',
        'video/webm;codecs=vp8',
        'video/webm;codecs=vp9',
        'video/webm',
      ];
}

/** First supported candidate, or null. A throwing probe counts as false. */
export function pickMimeType(hasAudio, isSupported) {
  if (typeof isSupported !== 'function') return null;
  for (const mime of mimeCandidates(hasAudio)) {
    let ok = false;
    try { ok = Boolean(isSupported(mime)); } catch { ok = false; }
    if (ok) return mime;
  }
  return null;
}

/**
 * Extension for an actual recorded mimeType (§6.2/§10.1).
 * Unknown/empty -> null (caller decides the honest fallback).
 */
export function extForMime(mime) {
  const m = String(mime || '').toLowerCase();
  if (!m) return null;
  if (m.includes('mp4')) return 'mp4';
  if (m.includes('quicktime') || m.includes('mov')) return 'mov';
  if (m.includes('webm') || m.includes('matroska')) return 'webm';
  return null;
}

/** airharp-YYYYMMDD-HHmmss.ext in local time; seq 1 -> "-2", etc. (§10.1) */
export function makeFilename(date, ext, seq = 0) {
  const d = date instanceof Date ? date : new Date(date);
  const p = (n) => String(n).padStart(2, '0');
  const base =
    `airharp-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}` +
    `-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
  const cleanExt = String(ext || 'mp4').replace(/^\./, '');
  return `${base}${seq ? '-' + (seq + 1) : ''}.${cleanExt}`;
}

/**
 * Normalised centred crop rect of stage space for a target aspect (§4.2).
 * Single source of truth for guide overlay + record renderer.
 */
export function cropRect(stageAspect, targetAspect) {
  const A = Number(stageAspect);
  const T = Number(targetAspect);
  if (!Number.isFinite(A) || !Number.isFinite(T) || A <= 0 || T <= 0) {
    return { x: 0, y: 0, w: 1, h: 1 };
  }
  if (A > T) {
    const w = T / A;
    return { x: (1 - w) / 2, y: 0, w, h: 1 };
  }
  const h = A / T;
  return { x: 0, y: (1 - h) / 2, w: 1, h };
}

/** Full-frame record size: stage aspect, long edge capped, both dims even. */
export function fullFrameSize(stageW, stageH, longEdge = RECORD.full.longEdge) {
  const w = Number(stageW);
  const h = Number(stageH);
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) {
    return { w: 1280, h: 720 };
  }
  const scale = Math.min(1, longEdge / Math.max(w, h));
  const even = (v) => Math.max(2, Math.round(v / 2) * 2);
  return { w: even(w * scale), h: even(h * scale) };
}

/** Record-canvas size + bitrate for a format choice. */
export function recordSize(format, stageW, stageH, low = false) {
  if (format === 'full') {
    const { w, h } = fullFrameSize(stageW, stageH);
    return { w, h, videoBps: RECORD.full.videoBps };
  }
  const v = low ? RECORD.verticalLow : RECORD.vertical;
  return { w: v.w, h: v.h, videoBps: v.videoBps };
}

/** Default format: vertical in portrait, full in landscape/desktop (D2). */
export function defaultFormat(stageW, stageH) {
  return Number(stageH) >= Number(stageW) ? 'vertical' : 'full';
}

/**
 * Can this exact file be shared? (§10.2 — probe the real file, not a dummy.)
 * `nav` defaults to the global navigator when present.
 */
export function canShareFile(file, nav) {
  const n = nav !== undefined ? nav : globalThis.navigator;
  try {
    return Boolean(
      n &&
        typeof n.share === 'function' &&
        typeof n.canShare === 'function' &&
        n.canShare({ files: [file] }),
    );
  } catch {
    return false;
  }
}

/**
 * Share a prepared file. MUST be called synchronously inside the tap
 * handler (no await before it) so user activation survives on iOS.
 * Payload is {files} only. User-cancel (AbortError) is silent.
 * @returns {Promise<{ok:boolean, cancelled?:boolean, copy?:string}>}
 */
export function shareFile(file, nav) {
  const n = nav !== undefined ? nav : globalThis.navigator;
  if (!n || typeof n.share !== 'function') {
    return Promise.resolve({ ok: false, copy: RECORD_COPY.shareFailed });
  }
  let result;
  try {
    result = n.share({ files: [file] }); // synchronous call, on purpose
  } catch {
    return Promise.resolve({ ok: false, copy: RECORD_COPY.shareFailed });
  }
  return Promise.resolve(result).then(
    () => ({ ok: true }),
    (err) =>
      err && err.name === 'AbortError'
        ? { ok: false, cancelled: true }
        : { ok: false, copy: RECORD_COPY.shareFailed },
  );
}

/**
 * Download/save a file via a temporary anchor (§10.4). Dependencies are
 * injectable for tests. Object URL is revoked late (early revoke can
 * cancel the download on some engines).
 */
export function downloadFile(file, deps = {}) {
  const doc = deps.document !== undefined ? deps.document : globalThis.document;
  const urlApi = deps.URL !== undefined ? deps.URL : globalThis.URL;
  const schedule =
    deps.setTimeout || ((fn, ms) => globalThis.setTimeout(fn, ms));
  if (!doc || !urlApi || typeof urlApi.createObjectURL !== 'function') {
    return { ok: false, copy: RECORD_COPY.shareFailed };
  }
  const url = urlApi.createObjectURL(file);
  const a = doc.createElement('a');
  a.href = url;
  a.download = file && file.name ? file.name : 'airharp.mp4';
  if (doc.body && typeof doc.body.append === 'function') doc.body.append(a);
  else if (doc.body && typeof doc.body.appendChild === 'function') doc.body.appendChild(a);
  a.click();
  if (typeof a.remove === 'function') a.remove();
  schedule(() => {
    try { urlApi.revokeObjectURL(url); } catch { /* already gone */ }
  }, 60_000);
  return { ok: true, url, filename: a.download };
}

/** "0:07" elapsed label for the REC pill / review meta. */
export function formatElapsed(ms) {
  const total = Math.max(0, Math.floor(Number(ms || 0) / 1000));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

/** "9.8 MB" size label. */
export function formatBytes(bytes) {
  const b = Math.max(0, Number(bytes || 0));
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
  return `${(b / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * Capability preflight (§8). Feature-detect only, never UA-sniff.
 * Env is injectable: {isSecureContext, MediaRecorder, createCanvas, document}.
 * @returns {{ok:boolean, code:'ok'|'insecure'|'no-recorder'|'no-capture',
 *            title?:string, body?:string, button?:string, copy?:string}}
 */
export function recordingSupport(env = {}) {
  const isSecure =
    env.isSecureContext !== undefined
      ? env.isSecureContext
      : globalThis.isSecureContext;
  // Only an explicit false is insecure; Node/tests have no flag at all.
  if (isSecure === false) {
    return { ok: false, code: 'insecure', copy: RECORD_COPY.insecure };
  }
  const MR = env.MediaRecorder !== undefined ? env.MediaRecorder : globalThis.MediaRecorder;
  if (typeof MR !== 'function') {
    return {
      ok: false,
      code: 'no-recorder',
      title: RECORD_COPY.unsupportedTitle,
      body: RECORD_COPY.unsupportedBody,
      button: RECORD_COPY.unsupportedButton,
      copy: RECORD_COPY.unsupportedBody,
    };
  }
  let probe = null;
  try {
    if (typeof env.createCanvas === 'function') probe = env.createCanvas();
    else {
      const doc = env.document !== undefined ? env.document : globalThis.document;
      if (doc && typeof doc.createElement === 'function') probe = doc.createElement('canvas');
    }
  } catch { probe = null; }
  if (!probe || typeof probe.captureStream !== 'function') {
    return {
      ok: false,
      code: 'no-capture',
      title: RECORD_COPY.unsupportedTitle,
      body: RECORD_COPY.unsupportedBody,
      button: RECORD_COPY.unsupportedButton,
      copy: RECORD_COPY.unsupportedBody,
    };
  }
  return { ok: true, code: 'ok' };
}

/* ------------------------------------------------------------------ */
/* Recorder                                                            */
/* ------------------------------------------------------------------ */

/**
 * States: idle -> framing (armed) -> countdown -> recording -> stopping
 * -> review -> idle, plus error (detail.copy is ready to show).
 *
 * @param {object} deps
 * @param {(ctx,w,h,opts)=>void} deps.renderRecordFrame
 *        Draws the scene into the record canvas. opts = {crop, skeleton,
 *        labels, cleanClip, format}. Also accepted as renderFrame/render.
 * @param {()=>MediaStream|null} [deps.getAudioStream] post-limiter harp
 *        stream (audioEngine.getRecordStream). Never stopped by us.
 * @param {()=>boolean} [deps.isMuted]
 * @param {(state:string, detail:object)=>void} [deps.onState]
 * @param {(n:number)=>void} [deps.onCountdown] 3,2,1 then 0 at start;
 *        the UI renders numerals / vibrates / announces.
 * @param {()=>HTMLCanvasElement} [deps.createCanvas]
 * @param {Function} [deps.MediaRecorder] constructor (fake in tests)
 * @param {Function} [deps.MediaStream] constructor (fake in tests)
 * @param {Function} [deps.File] constructor (fake in tests)
 * @param {object} [deps.document] [deps.navigator] [deps.URL]
 * @param {()=>number} [deps.now] ms clock
 * @param {Function} [deps.setTimeout] [deps.clearTimeout]
 * @param {number} [deps.maxDurationMs] [deps.maxBytes] [deps.fps]
 * @param {number} [deps.minDurationMs] [deps.countdownStepMs]
 */
export class Recorder {
  constructor(deps = {}) {
    this._render =
      deps.renderRecordFrame || deps.renderFrame || deps.render || null;
    this._getAudioStream = deps.getAudioStream || (() => null);
    this._isMuted = deps.isMuted || (() => false);
    this._onState = deps.onState || (() => {});
    this._onCountdown = deps.onCountdown || null;
    this._createCanvas = deps.createCanvas || null;
    this._MediaRecorder =
      deps.MediaRecorder !== undefined ? deps.MediaRecorder : globalThis.MediaRecorder;
    this._MediaStream =
      deps.MediaStream !== undefined ? deps.MediaStream : globalThis.MediaStream;
    this._File = deps.File !== undefined ? deps.File : globalThis.File;
    this._document = deps.document !== undefined ? deps.document : globalThis.document;
    this._navigator = deps.navigator !== undefined ? deps.navigator : globalThis.navigator;
    this._URL = deps.URL !== undefined ? deps.URL : globalThis.URL;
    this._now = deps.now || (() => Date.now());
    this._setTimeout = deps.setTimeout || ((fn, ms) => globalThis.setTimeout(fn, ms));
    this._clearTimeout =
      deps.clearTimeout || ((id) => globalThis.clearTimeout(id));

    this._maxDurationMs = deps.maxDurationMs ?? RECORD.maxDurationMs;
    this._maxBytes = deps.maxBytes ?? RECORD.maxBytes;
    this._minDurationMs = deps.minDurationMs ?? RECORD.minDurationMs;
    this._countdownStepMs = deps.countdownStepMs ?? RECORD.countdownStepMs;
    this._fps = deps.fps ?? RECORD.fps;

    this.state = 'idle';
    this._sessionId = 0; // generation token: stale callbacks check this
    this._canvas = null;
    this._ctx = null;
    this._recorder = null;
    this._canvasTrack = null;
    this._chunks = [];
    this._bytes = 0;
    this._startedAt = 0;
    this._lastDrawAt = -Infinity;
    this._timers = new Set();
    this._stopPromise = null;
    this._stopResolve = null;
    this._countdownResolve = null;
    this._result = null;
    this._lastFilenameBase = '';
    this._filenameSeq = 0;

    // Armed-session settings (set in arm()).
    this.format = 'vertical';
    this.cleanClip = true;
    this.width = RECORD.vertical.w;
    this.height = RECORD.vertical.h;
    this._videoBps = RECORD.vertical.videoBps;
    this._stageAspect = 9 / 16;
    this.crop = { x: 0, y: 0, w: 1, h: 1 };
    this.silentClip = false; // no audio track could be captured
    this.actualMime = '';
  }

  get isRecording() { return this.state === 'recording'; }
  get result() { return this._result; }
  get elapsedMs() {
    return this.state === 'recording' || this.state === 'stopping'
      ? Math.max(0, this._now() - this._startedAt)
      : 0;
  }
  get bytes() { return this._bytes; }

  /** Muted-master warning for the framing sheet, or null. */
  get mutedWarning() {
    try { return this._isMuted() ? RECORD_COPY.muted : null; } catch { return null; }
  }
  /** Silent-clip warning for the framing sheet, or null. */
  get silentWarning() {
    return this.silentClip ? RECORD_COPY.silentClip : null;
  }

  _emit(state, detail = {}) {
    this.state = state;
    try { this._onState(state, detail); } catch { /* UI errors must not kill recording */ }
  }

  /** Preflight only (§8) — call at Record tap, before showing framing. */
  preflight() {
    return recordingSupport({
      isSecureContext:
        typeof globalThis.isSecureContext === 'boolean'
          ? globalThis.isSecureContext
          : undefined,
      MediaRecorder: this._MediaRecorder,
      createCanvas: this._createCanvas || undefined,
      document: this._document,
    });
  }

  _ensureCanvas() {
    if (this._canvas) return this._canvas;
    let canvas = null;
    if (this._createCanvas) canvas = this._createCanvas();
    else if (this._document && typeof this._document.createElement === 'function') {
      canvas = this._document.createElement('canvas');
    }
    if (!canvas) {
      throw new RecorderError('no-capture', RECORD_COPY.unsupportedBody);
    }
    // In-DOM but invisible (§3.2): display:none / detached capture is flaky.
    try {
      if (canvas.style) {
        canvas.style.position = 'fixed';
        canvas.style.left = '0';
        canvas.style.top = '0';
        canvas.style.width = '2px';
        canvas.style.height = '2px';
        canvas.style.opacity = '0';
        canvas.style.pointerEvents = 'none';
      }
      if (typeof canvas.setAttribute === 'function') canvas.setAttribute('aria-hidden', 'true');
      const body = this._document && this._document.body;
      if (body && !canvas.parentNode) {
        if (typeof body.append === 'function') body.append(canvas);
        else if (typeof body.appendChild === 'function') body.appendChild(canvas);
      }
    } catch { /* styling is best-effort; capture is what matters */ }
    this._canvas = canvas;
    this._ctx = typeof canvas.getContext === 'function' ? canvas.getContext('2d') : null;
    return canvas;
  }

  /**
   * Arm: size the record canvas, build stream + recorder via the
   * construction ladder (§6.2), draw one test frame. Failure throws a
   * RecorderError with honest copy BEFORE any countdown.
   * @param {{format?:'vertical'|'full', cleanClip?:boolean,
   *          stageW?:number, stageH?:number, low?:boolean, fps?:number}} opts
   * @returns {{format,width,height,crop,silentClip,mutedWarning,silentWarning,mimeType}}
   */
  arm(opts = {}) {
    this._teardownStream(); // drop any previous armed recorder/track
    this._sessionId++;
    const session = this._sessionId;

    const support = this.preflight();
    if (!support.ok) {
      const err = new RecorderError(support.code, support.copy || RECORD_COPY.unsupportedBody);
      this._emit('error', { error: err, copy: err.copy, title: err.title, body: err.body });
      throw err;
    }

    const stageW = opts.stageW > 0 ? opts.stageW : 720;
    const stageH = opts.stageH > 0 ? opts.stageH : 1280;
    this.format = opts.format === 'full' || opts.format === 'vertical'
      ? opts.format
      : defaultFormat(stageW, stageH);
    this.cleanClip = opts.cleanClip !== false;
    this._stageAspect = stageW / stageH;
    const size = recordSize(this.format, stageW, stageH, Boolean(opts.low));
    this.width = size.w;
    this.height = size.h;
    this._videoBps = size.videoBps;
    if (opts.fps > 0) this._fps = opts.fps;
    this.crop =
      this.format === 'vertical'
        ? cropRect(this._stageAspect, 9 / 16)
        : { x: 0, y: 0, w: 1, h: 1 };

    const canvas = this._ensureCanvas();
    canvas.width = this.width; // sized at arm time, never mid-recording
    canvas.height = this.height;

    let built;
    try {
      built = this._buildRecorder(canvas);
    } catch (err) {
      const recErr =
        err instanceof RecorderError
          ? err
          : new RecorderError('ladder', RECORD_COPY.ladderExhausted, err);
      this._emit('error', { error: recErr, copy: recErr.copy });
      throw recErr;
    }
    if (session !== this._sessionId) return this._armInfo(); // superseded
    this._recorder = built.recorder;
    this._canvasTrack = built.canvasTrack;
    this.silentClip = built.silentClip;
    this.actualMime = built.actualMime;
    this._chunks = [];
    this._bytes = 0;
    this._result = null;
    this._stopPromise = null;

    this._drawFrame(true); // test frame so framing preview / first frame exists
    this._emit('framing', this._armInfo());
    return this._armInfo();
  }

  _armInfo() {
    return {
      format: this.format,
      width: this.width,
      height: this.height,
      crop: { ...this.crop },
      silentClip: this.silentClip,
      mutedWarning: this.mutedWarning,
      silentWarning: this.silentWarning,
      mimeType: this.actualMime,
    };
  }

  /**
   * Construction ladder (§6.2): supported candidates with bitrates ->
   * no mime + bitrates -> no mime, no bitrates -> video-only rungs.
   */
  _buildRecorder(canvas) {
    const MR = this._MediaRecorder;
    if (typeof canvas.captureStream !== 'function') {
      throw new RecorderError('no-capture', RECORD_COPY.unsupportedBody);
    }
    const canvasStream = canvas.captureStream(this._fps);
    const videoTracks =
      typeof canvasStream.getVideoTracks === 'function'
        ? canvasStream.getVideoTracks()
        : canvasStream.getTracks
          ? canvasStream.getTracks()
          : [];
    if (!videoTracks.length) {
      throw new RecorderError('no-capture', RECORD_COPY.unsupportedBody);
    }
    const canvasTrack = videoTracks[0];

    let audioTrack = null;
    try {
      const audioStream = this._getAudioStream();
      if (audioStream && typeof audioStream.getAudioTracks === 'function') {
        audioTrack = audioStream.getAudioTracks()[0] || null;
      }
    } catch { audioTrack = null; }

    const isSupported =
      typeof MR.isTypeSupported === 'function'
        ? (mime) => MR.isTypeSupported(mime)
        : null;

    const attempts = [];
    const addRungs = (tracks, hasAudio) => {
      if (isSupported) {
        for (const mime of mimeCandidates(hasAudio)) {
          let ok = false;
          try { ok = Boolean(isSupported(mime)); } catch { ok = false; }
          if (ok) attempts.push({ tracks, hasAudio, mime, bitrates: true });
        }
      }
      attempts.push({ tracks, hasAudio, mime: null, bitrates: true });
      attempts.push({ tracks, hasAudio, mime: null, bitrates: false });
    };
    if (audioTrack) addRungs([canvasTrack, audioTrack], true);
    addRungs([canvasTrack], false); // video-only fallback (or primary if no audio)

    let lastError = null;
    for (const attempt of attempts) {
      try {
        const stream = this._makeStream(attempt.tracks);
        const options = {};
        if (attempt.mime) options.mimeType = attempt.mime;
        if (attempt.bitrates) {
          options.videoBitsPerSecond = this._videoBps;
          if (attempt.hasAudio) options.audioBitsPerSecond = RECORD.audioBps;
        }
        const recorder = new MR(stream, options);
        return {
          recorder,
          canvasTrack,
          silentClip: !attempt.hasAudio,
          actualMime: recorder.mimeType || attempt.mime || '',
        };
      } catch (err) {
        lastError = err; // isTypeSupported can lie; keep climbing down
      }
    }
    try { canvasTrack.stop(); } catch { /* noop */ }
    throw new RecorderError('ladder', RECORD_COPY.ladderExhausted, lastError);
  }

  _makeStream(tracks) {
    if (typeof this._MediaStream === 'function') {
      try { return new this._MediaStream(tracks); } catch { /* fall through */ }
    }
    // Minimal stand-in (tests / exotic engines): recorder only needs tracks.
    return {
      getTracks: () => [...tracks],
      getVideoTracks: () => tracks.filter((t) => t.kind === 'video'),
      getAudioTracks: () => tracks.filter((t) => t.kind === 'audio'),
    };
  }

  /**
   * Draw one record frame via the app's render callback. Throttled to the
   * capture fps; call from the main rAF loop during countdown/recording.
   * @returns {boolean} whether a frame was drawn
   */
  drawFrame(nowMs) {
    if (this.state !== 'framing' && this.state !== 'countdown' && this.state !== 'recording') {
      return false;
    }
    return this._drawFrame(false, nowMs);
  }

  _drawFrame(force, nowMs) {
    const now = nowMs !== undefined ? nowMs : this._now();
    if (!force && now - this._lastDrawAt < 1000 / this._fps) return false;
    this._lastDrawAt = now;
    if (this._render && this._ctx) {
      this._render(this._ctx, this.width, this.height, {
        crop: { ...this.crop },
        skeleton: !this.cleanClip,
        labels: !this.cleanClip,
        cleanClip: this.cleanClip,
        format: this.format,
      });
    } else if (this._ctx && typeof this._ctx.fillRect === 'function') {
      this._ctx.fillStyle = '#000';
      this._ctx.fillRect(0, 0, this.width, this.height);
    }
    return true;
  }

  /** Recompute crop on resize/rotation. Canvas size never changes mid-record. */
  updateStage(stageW, stageH) {
    if (!(stageW > 0) || !(stageH > 0)) return this.crop;
    this._stageAspect = stageW / stageH;
    this.crop =
      this.format === 'vertical'
        ? cropRect(this._stageAspect, 9 / 16)
        : { x: 0, y: 0, w: 1, h: 1 };
    return this.crop;
  }

  /**
   * 3-2-1 countdown through UI callbacks, then start recording.
   * onCountdown(n) fires for 3,2,1 and 0 (recording). Cancel with
   * cancelCountdown(). Resolves true if recording started.
   */
  startWithCountdown(onCountdown) {
    if (this.state !== 'framing' || !this._recorder) return Promise.resolve(false);
    const cb = onCountdown || this._onCountdown || (() => {});
    const session = this._sessionId;
    this._emit('countdown', this._armInfo());
    return new Promise((resolve) => {
      this._countdownResolve = resolve;
      let n = RECORD.countdownSteps;
      const step = () => {
        if (session !== this._sessionId || this.state !== 'countdown') {
          this._countdownResolve = null;
          resolve(false);
          return;
        }
        if (n === 0) {
          this._countdownResolve = null;
          try { cb(0); } catch { /* UI */ }
          resolve(this._beginRecording());
          return;
        }
        try { cb(n); } catch { /* UI */ }
        this._drawFrame(true);
        n--;
        this._later(step, this._countdownStepMs);
      };
      step();
    });
  }

  /** Abort countdown, back to framing, recorder stays armed. */
  cancelCountdown() {
    if (this.state !== 'countdown') return false;
    this._sessionId++; // invalidate pending countdown steps
    this._clearTimers();
    if (this._countdownResolve) { this._countdownResolve(false); this._countdownResolve = null; }
    // Re-arm token: keep the built recorder usable for a fresh Start.
    this._emit('framing', this._armInfo());
    return true;
  }

  /** Start immediately (no countdown). From framing only. */
  start() {
    if (this.state !== 'framing' || !this._recorder) return false;
    return this._beginRecording();
  }

  _beginRecording() {
    const recorder = this._recorder;
    if (!recorder) return false;
    const session = this._sessionId;
    this._chunks = [];
    this._bytes = 0;
    this._stopPromise = null;
    this._stopReason = null;
    this._errorNote = null;

    recorder.ondataavailable = (event) => {
      if (session !== this._sessionId) return;
      const data = event && event.data;
      if (data && data.size > 0) {
        this._chunks.push(data);
        this._bytes += data.size;
        if (this._bytes >= this._maxBytes && this.state === 'recording') {
          this.stop('size');
        }
      }
    };
    recorder.onerror = () => {
      if (session !== this._sessionId) return;
      this._errorNote = RECORD_COPY.partialSaved;
      if (this.state === 'recording') this.stop('error');
    };
    recorder.onstop = () => {
      if (session !== this._sessionId) return;
      this._finishStop();
    };

    this._drawFrame(true); // first frame before start: never opens black
    try {
      recorder.start(RECORD.timesliceMs);
    } catch (err) {
      const recErr = new RecorderError('ladder', RECORD_COPY.ladderExhausted, err);
      this._emit('error', { error: recErr, copy: recErr.copy });
      this._teardownStream();
      return false;
    }
    this._startedAt = this._now();
    this._emit('recording', { ...this._armInfo(), startedAt: this._startedAt });
    // Duration backstop (rAF tick() is the primary check while visible).
    this._later(() => {
      if (session === this._sessionId && this.state === 'recording') this.stop('duration');
    }, this._maxDurationMs);
    return true;
  }

  /**
   * Per-frame housekeeping from the app rAF loop: draw (throttled) and
   * enforce the duration cap even if timers are throttled.
   */
  tick(nowMs) {
    const now = nowMs !== undefined ? nowMs : this._now();
    if (this.state === 'recording' && now - this._startedAt >= this._maxDurationMs) {
      this.stop('duration');
      return;
    }
    this.drawFrame(now);
  }

  /**
   * Stop recording. Idempotent: double-stop / stop-when-idle is a no-op
   * returning the same promise. Resolves the clip result, or null when
   * the clip didn't save (error state carries the copy).
   * reason: 'user'|'duration'|'size'|'error'|'background'
   */
  stop(reason = 'user') {
    if (this.state === 'stopping' && this._stopPromise) return this._stopPromise;
    if (this.state !== 'recording' || !this._recorder) {
      return Promise.resolve(this.state === 'review' ? this._result : null);
    }
    this._stopReason = reason;
    this._clearTimers();
    this._emit('stopping', { reason, elapsedMs: this.elapsedMs, bytes: this._bytes });
    this._stopPromise = new Promise((resolve) => { this._stopResolve = resolve; });
    try {
      this._recorder.stop(); // final dataavailable + onstop follow
    } catch {
      this._finishStop();
    }
    return this._stopPromise;
  }

  _finishStop() {
    const resolve = this._stopResolve;
    this._stopResolve = null;
    const durationMs = Math.max(0, this._now() - this._startedAt);
    const reason = this._stopReason || 'user';
    const mimeType =
      (this._recorder && this._recorder.mimeType) || this.actualMime || '';
    const chunks = this._chunks;
    const bytes = this._bytes;
    this._teardownStream();

    const tooShort = durationMs < this._minDurationMs && reason !== 'size';
    if (!bytes || tooShort) {
      const err = new RecorderError('empty', RECORD_COPY.emptyClip);
      this._result = null;
      this._emit('error', { error: err, copy: err.copy, reason, durationMs, bytes });
      if (resolve) resolve(null);
      return;
    }

    // Extension from what was actually recorded, never the request (D5).
    let ext = extForMime(mimeType);
    let blobType = mimeType;
    if (!ext) {
      ext = 'mp4';
      if (!blobType) blobType = 'video/mp4';
    }
    const blob = new Blob(chunks, blobType ? { type: blobType } : undefined);
    const filename = this._nextFilename(ext);
    let file = null;
    if (typeof this._File === 'function') {
      try { file = new this._File([blob], filename, { type: blob.type }); } catch { file = null; }
    }
    if (!file) {
      // File-less fallback: blob with a name, enough for download helpers.
      file = blob;
      try { file.name = filename; } catch { /* frozen blob */ }
    }

    const note =
      reason === 'duration'
        ? RECORD_COPY.durationLimit
        : reason === 'size'
          ? RECORD_COPY.sizeLimit
          : reason === 'background'
            ? RECORD_COPY.backgrounded
            : reason === 'error'
              ? this._errorNote || RECORD_COPY.partialSaved
              : null;

    this._result = {
      blob,
      file,
      filename,
      mimeType: blob.type || mimeType,
      ext,
      durationMs,
      bytes: blob.size,
      reason,
      note,
      silentClip: this.silentClip,
      format: this.format,
      width: this.width,
      height: this.height,
      meta: `${ext.toUpperCase()} · ${formatElapsed(durationMs)} · ${formatBytes(blob.size)}`,
    };
    this._emit('review', { result: this._result, note });
    if (resolve) resolve(this._result);
  }

  _nextFilename(ext) {
    const now = new Date(this._now());
    const probe = makeFilename(now, ext, 0);
    const base = probe.slice(0, probe.lastIndexOf('.'));
    if (base === this._lastFilenameBase) this._filenameSeq++;
    else {
      this._lastFilenameBase = base;
      this._filenameSeq = 0;
    }
    return makeFilename(now, ext, this._filenameSeq);
  }

  /**
   * Backgrounding (§1): countdown cancels to idle; recording stops and
   * saves to review with the background note. Returns the stop promise
   * or null.
   */
  handleVisibility(hidden) {
    if (!hidden) return null;
    if (this.state === 'countdown') {
      this._sessionId++;
      this._clearTimers();
      if (this._countdownResolve) { this._countdownResolve(false); this._countdownResolve = null; }
      this._teardownStream();
      this._emit('idle', { reason: 'background' });
      return null;
    }
    if (this.state === 'recording') return this.stop('background');
    return null;
  }

  /** Discard the review clip / disarm, back to idle. Revokes nothing here:
   *  the app owns preview object URLs. */
  discard() {
    this._sessionId++;
    this._clearTimers();
    if (this._countdownResolve) { this._countdownResolve(false); this._countdownResolve = null; }
    this._teardownStream();
    this._result = null;
    this._chunks = [];
    this._bytes = 0;
    this._emit('idle', {});
  }

  /** Full teardown. Canvas element is removed; audio track is NEVER stopped. */
  dispose() {
    this.discard();
    if (this._canvas && typeof this._canvas.remove === 'function') {
      try { this._canvas.remove(); } catch { /* noop */ }
    }
    this._canvas = null;
    this._ctx = null;
  }

  _teardownStream() {
    if (this._recorder) {
      try {
        this._recorder.ondataavailable = null;
        this._recorder.onstop = null;
        this._recorder.onerror = null;
      } catch { /* noop */ }
      this._recorder = null;
    }
    if (this._canvasTrack) {
      // Only the canvas track: the audio track is the shared persistent
      // MediaStreamDestination — stopping it kills recording audio (§6.3).
      try { this._canvasTrack.stop(); } catch { /* noop */ }
      this._canvasTrack = null;
    }
  }

  _later(fn, ms) {
    const id = this._setTimeout(() => {
      this._timers.delete(id);
      fn();
    }, ms);
    this._timers.add(id);
    return id;
  }

  _clearTimers() {
    for (const id of this._timers) {
      try { this._clearTimeout(id); } catch { /* noop */ }
    }
    this._timers.clear();
  }

  /* --- share / save (review sheet) --- */

  /** True when the review clip can go through the share sheet. */
  canShare(result = this._result) {
    return Boolean(result && canShareFile(result.file, this._navigator));
  }

  /**
   * Share the review clip. Call synchronously from the tap handler.
   * @returns {Promise<{ok:boolean, cancelled?:boolean, copy?:string}>}
   */
  share(result = this._result) {
    if (!result) return Promise.resolve({ ok: false, copy: RECORD_COPY.shareFailed });
    return shareFile(result.file, this._navigator);
  }

  /** Save/download the review clip. */
  save(result = this._result) {
    if (!result) return { ok: false, copy: RECORD_COPY.shareFailed };
    return downloadFile(result.file, {
      document: this._document,
      URL: this._URL,
      setTimeout: this._setTimeout,
    });
  }
}

export { Recorder as AirHarpRecorder };
export default Recorder;
