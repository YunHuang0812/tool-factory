// 離線快取：工具畫面本身可離線打開（連線仍需要網路）
const CACHE = 'remote-show-v42';
const FILES = [
  './', './index.html', './style.css?v=42', './app.js?v=42', './manifest.webmanifest', './icon.svg', './icon-512.png', './bg-tile.svg',
  '../../shared/vendor/peerjs.min.js', '../../shared/vendor/pdf.min.js', '../../shared/vendor/pdf.worker.min.js', '../../shared/vendor/qrcode.js'
];
self.addEventListener('install', (e) => e.waitUntil(caches.open(CACHE).then((c) => c.addAll(FILES)).then(() => self.skipWaiting())));
self.addEventListener('activate', (e) => e.waitUntil(
  caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim())
));
// 網路優先，斷線時用快取
self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET') return;
  e.respondWith(fetch(e.request, { cache: 'no-cache' }).then((r) => {
    const copy = r.clone();
    caches.open(CACHE).then((c) => c.put(e.request, copy));
    return r;
  }).catch(() => caches.match(e.request)));
});
