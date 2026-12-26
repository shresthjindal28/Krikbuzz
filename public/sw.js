const shell = 'krikbuzz-shell-v1'
const files = ['/', '/style.css', '/app.js', '/icon.svg', '/manifest.webmanifest']
self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(shell).then((cache) => cache.addAll(files)).then(() => self.skipWaiting()))
})
self.addEventListener('activate', (event) => {
  event.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((key) => key.startsWith('krikbuzz-shell-') && key !== shell).map((key) => caches.delete(key)))).then(() => self.clients.claim()))
})
self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url)
  if (event.request.method !== 'GET' || url.origin !== self.location.origin || !files.includes(url.pathname)) return
  event.respondWith(fetch(event.request).catch(() => caches.match(url.pathname).then((cached) => cached || Response.error())))
})
