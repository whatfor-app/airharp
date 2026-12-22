# AirHarp

A harp made of light, in your browser. Pinch both hands in front of the
camera, pull apart, let go — a glowing string anchors in the air and
sounds its note. Sweep a fingertip through it to pluck. No app store,
no signup, camera never leaves your device.

👉 **Play it now:** https://whatfor-app.github.io/airharp/ — iPhone, Android, desktop. One link, no install needed.

**AirHarp build 2026-12-22.5**

## How to play

1. Tap **Start** and allow the camera (or tap **Preset harp — no camera**).
2. **Pinch both hands** (thumb to index finger), **pull apart**, **let go** — the string stays.
3. **Pluck** by sweeping a fingertip through a string; sweep across many for a glissando.
4. **Stretch** a string: pinch it in the middle with one hand — it grabs instantly — and pull. It bends like a rubber band and the **live pitch rises as you stretch**; let go and it snaps back with a pluck at that pitch. Holding still never deletes it.
5. Pinch near a string's end and drag to move/re-tune it; pinch-hold an **end** still (~1s) to remove that string (or use Undo/Clear); hold an open palm still to damp all sound.

More, under **More**: scale (Major pent / Minor pent / Hirajoshi),
instrument (Harp / Koto / Soft piano), theme (Video green / Sunset /
Ice), skeleton style, drone, touch mode, demo, flip camera, record,
Beauty mode (hides all controls for clean clips).

No camera? Touch plays fully: two touches = two pinches, drag through
strings to pluck, drag a string itself to stretch it. On desktop,
click-click or Shift-drag makes a string.

## Hosting (GitHub Pages)

AirHarp is a static site — vanilla JS ES modules, no build step.

1. Create a GitHub repo and push this folder's contents to it
   (`index.html` at the repo root, or in `/docs`).
2. Repo **Settings → Pages → Build and deployment**: source
   *Deploy from a branch*, branch `main`, folder `/ (root)` (or `/docs`).
3. Open the published `https://<user>.github.io/<repo>/` URL on the phone.
4. Optional install: iPhone Safari **Share → Add to Home Screen**;
   Android Chrome **menu → Install app**.

HTTPS is required for camera, recording and the service worker —
GitHub Pages provides it. For local testing, `python3 -m http.server`
on `localhost` also counts as a secure context.

First load downloads the hand-tracking model + WASM (~11.5 MB on the
wire: 7.8 MB model + 3.5 MB gzipped WASM + glue) from a CDN. The
download starts in the background behind the Start screen ("Preparing
hands…") unless your browser reports data-saver / a very slow
connection, and tapping Start joins it rather than restarting it. The
service worker caches the app shell and the pinned model files, so
later loads are fast and can work offline (best-effort — iOS may
evict caches).

## Browser support (honest)

| Browser | Camera + hands | Touch/demo | Record |
|---|---|---|---|
| iPhone Safari (iOS 16.4+) | Yes — main target | Yes | Yes, MP4 |
| iPhone Safari (older iOS 14.5–16.3) | Mostly; slower CPU tracking, GPU may fall back | Yes | Yes, MP4 |
| Android Chrome (recent) | Yes | Yes | Yes, MP4/WebM |
| Desktop Chrome / Edge | Yes (webcam) | Yes (mouse) | Yes |
| Desktop Safari | Yes (webcam) | Yes (mouse) | Where MediaRecorder + canvas capture exist; otherwise the app says so |
| Firefox | Best-effort; tracking may be slow | Yes | Where supported; honest fallback message |
| In-app browsers (Instagram, etc.) | Often blocked by the host app | Yes — demo/touch is the escape | Often unavailable |

Every capability is feature-detected at runtime, not assumed from this
table: if the camera is denied, the model fails to load, or recording
is unsupported, AirHarp falls back to touch/demo with a plain message
instead of a dead end.

## Privacy

- Camera frames are processed **on your device** (MediaPipe
  HandLandmarker in the browser). No video, image, audio or landmark
  data is uploaded by AirHarp; there is no account and no AirHarp server.
- One honest caveat: MediaPipe's Tasks APIs send **performance /
  utilisation metrics to Google** (per Google's MediaPipe privacy
  notice). That's metrics about the model runtime, not your camera
  input — but it does mean "camera stays on device" is not the same as
  "zero network after load". The first load also fetches the model and
  WASM from public CDNs (jsDelivr / Google storage).
- Recordings are made locally and stay on the device until you share
  or save them yourself. The microphone is never requested.

## Known limits

- Hand tracking needs decent light and both hands in frame; very fast
  movement, hands crossing, or hands at the frame edge can drop a pinch.
- Two pinches must start close together in time to create a string
  (that's how the app tells "create" apart from "grab/stretch one
  string"). If nothing happens, release and pinch both hands together.
- Up to 12 strings at once; the oldest fades out when you add more.
- Recording is capped at 60 seconds; on some browsers the clip is
  silent (the app warns you) or recording is unavailable (use your
  device's screen recorder).
- Sound needs a tap first (browser autoplay rules) and respects the
  iPhone silent switch in some configurations.
- Performance adapts automatically (resolution, glow, sparkles,
  tracking stride) on slower devices; sound never degrades.

## For developers

- `js/main.js` is the integrator; every other `js/*.js` module is
  dependency-light and unit-tested in Node: `node --test tests/*.test.mjs`
- QA params: `?demo=1` auto-start demo (no camera), `?preset=fan`
  auto touch + preset, `?debug=1` fps/tier/hands overlay.
- Specs and research live in `ACCEPTANCE.md`, `TESTCASES.md` and
  `research/`.
