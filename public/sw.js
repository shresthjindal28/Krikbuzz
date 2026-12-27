const shell = 'krikbuzz-shell-v2'
const files = ['/', '/style.css', '/app.js', '/icon.svg', '/manifest.webmanifest']

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(shell)
      await cache.addAll(files)
      await self.skipWaiting()
    })(),
  )
})

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys()
      const stale = keys.filter((key) => key.startsWith('krikbuzz-shell-') && key !== shell)
      await Promise.all(stale.map((key) => caches.delete(key)))
      await self.clients.claim()
    })(),
  )
})

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url)
  if (event.request.method !== 'GET' || url.origin !== self.location.origin || !files.includes(url.pathname))
    return

  event.respondWith(
    (async () => {
      try {
        return await fetch(event.request)
      } catch {
        return (await caches.match(url.pathname)) || Response.error()
      }
    })(),
  )
})

self.addEventListener('push', (event) => {
  if (!event.data) return
  const { title, body, seq } = event.data.json()
  event.waitUntil(
    self.registration.showNotification(title, { body, tag: `wicket-${seq}`, icon: '/icon.svg' }),
  )
})

self.addEventListener('notificationclick', (event) => {
  event.notification.close()
  event.waitUntil(self.clients.openWindow('/'))
})
