// AirHarp service worker — build 2026-12-22.5
// App shell: stale-while-revalidate. Pinned MediaPipe CDN/model: cache-first
// (allowlist only). First load still needs network (~11.5 MB on the wire:
// model 7.82 MB + WASM 3.50 MB gz + glue/bundle ~0.13 MB gz, measured
// 2026-12-22); the page also warms this runtime cache after load because
// the SW does not control the very first page. After that, repeat visits
// are cache-first / offline if the cache survives (best-effort on iOS).
// VERSION + '-runtime' must equal MP_RUNTIME_CACHE in js/tracking.js.
const VERSION = 'airharp-2026-12-22.5-mp1.5.0';
const SHELL_CACHE = `${VERSION}-shell`;
const RUNTIME_CACHE = `${VERSION}-runtime`;

const SHELL = [
  './', './index.html', './css/app.css', './manifest.webmanifest',
  './js/main.js', './js/ui.js', './js/audio.js', './js/gesture.js', './js/strings.js',
  './js/interaction.js', './js/tracking.js', './js/render.js', './js/presets.js',
  './js/touch.js', './js/demo.js', './js/palm.js', './js/recorder.js', './js/perf.js',
  './icons/icon-192.png', './icons/icon-512.png',
  './icons/icon-maskable-512.png', './icons/apple-touch-icon.png',
];

// Exact pinned paths only (TECH.md): bundle+WASM @1.5.0, model float16/1.
const RUNTIME_ALLOW = [
  /^https:\/\/cdn\.jsdelivr\.net\/npm\/@mediapipe\/tasks-vision@1\.5\.0\//,
  /^https:\/\/unpkg\.com\/@mediapipe\/tasks-vision@1\.5\.0\//,
  /^https:\/\/storage\.googleapis\.com\/mediapipe-models\/hand_landmarker\//,
];
const isRuntime = (url) => RUNTIME_ALLOW.some((re) => re.test(url.href));

self.addEventListener('install', (e) => {
  e.waitUntil((async () => {
    const cache = await caches.open(SHELL_CACHE);
    // Individually, so one not-yet-built module can't fail the whole install.
    await Promise.allSettled(SHELL.map((u) => cache.add(u)));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys
      .filter((k) => k.startsWith('airharp-') && k !== SHELL_CACHE && k !== RUNTIME_CACHE)
      .map((k) => caches.delete(k)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (e) => {
  const { request } = e;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);

  if (isRuntime(url)) {
    e.respondWith((async () => {
      const cache = await caches.open(RUNTIME_CACHE);
      const hit = await cache.match(request);
      if (hit) return hit;
      const res = await fetch(request);
      if (res.ok) {
        // Keep the SW alive until the put lands (page may close / the
        // 7.8 MB model put is not instant); response itself not delayed
        // beyond the fetch that already completed.
        const put = cache.put(request, res.clone()).catch(() => {});
        try { e.waitUntil(put); } catch { /* event already settled */ }
      }
      return res;
    })());
    return;
  }

  if (url.origin !== self.location.origin) return; // other cross-origin: network, uncached

  e.respondWith((async () => {
    const cache = await caches.open(SHELL_CACHE);
    const hit = await cache.match(request, { ignoreSearch: true });
    const network = fetch(request).then((res) => {
      if (res.ok) cache.put(request, res.clone());
      return res;
    }).catch(() => null);
    if (hit) { e.waitUntil(network); return hit; }
    const res = await network;
    if (res) return res;
    if (request.mode === 'navigate') {
      const index = await cache.match('./index.html');
      if (index) return index;
    }
    return new Response('Offline', { status: 503, statusText: 'Offline' });
  })());
});
