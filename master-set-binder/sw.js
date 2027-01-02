// Master Set Binder – offline support for the installed web app. The app publishes this file next to index.html.
// The app itself: from the network when online (a new version shows up right away), the saved copy offline.
// Card pictures and fonts: saved the first time they load, so binders and set lists have pictures offline too.
// Prices, TCGdex and GitHub requests are not touched: the app keeps its own data in the browser.
const SHELL = 'msb-shell-v1';
const MEDIA = 'msb-media-v1';
const MEDIA_MAX = 2500;
const SHELL_FILES = ['./', './manifest.webmanifest', './icon-192.png', './icon-512.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(SHELL).then((c) => c.addAll(SHELL_FILES)).catch(() => {}).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((k) => k !== SHELL && k !== MEDIA).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

const base = new URL('./', self.location).href;
async function shell(req) {
  const nav = req.mode === 'navigate';
  const key = nav ? base : req;
  try {
    const res = await fetch(req);
    if (res.ok) { const copy = res.clone(); caches.open(SHELL).then((c) => c.put(key, copy)); }
    return res;
  } catch (e) {
    const hit = await caches.match(key, { ignoreSearch: true });
    if (hit) return hit;
    throw e;
  }
}
let puts = 0;
async function media(req) {
  const c = await caches.open(MEDIA);
  const hit = await c.match(req.url);
  if (hit) return hit;
  // asked for with CORS, so the browser stores the real size instead of a padded opaque response
  let res;
  try { res = await fetch(req.url, { mode: 'cors', credentials: 'omit' }); } catch (e) { return fetch(req); }
  if (res.ok) {
    c.put(req.url, res.clone());
    if (++puts % 50 === 0) c.keys().then((keys) => Promise.all(keys.slice(0, Math.max(0, keys.length - MEDIA_MAX)).map((k) => c.delete(k))));
  }
  return res;
}
self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.searchParams.has('sig')) return; // pictures the scanner only measures: not kept
  if (req.mode === 'navigate' || (url.href.indexOf(base) === 0 && /\.(webmanifest|png|html)$/.test(url.pathname))) { e.respondWith(shell(req)); return; }
  if (url.hostname === 'assets.tcgdex.net' || url.hostname === 'fonts.gstatic.com' || url.hostname === 'fonts.googleapis.com') e.respondWith(media(req));
});
