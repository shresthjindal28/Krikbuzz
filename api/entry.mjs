import { createServer } from 'node:http'
import { createApp } from '../server.mjs'

let app
function getApp() {
  return app ??= createApp({ env: { ...process.env, VERCEL: '1' }, simulator: false }).catch((error) => {
    app = undefined
    throw error
  })
}

function restorePath(req, upgrade = false) {
  const url = new URL(req.url, 'http://localhost')
  if (upgrade) url.pathname = '/ws'
  else if (url.pathname === '/api/entry') {
    const route = url.searchParams.get('__krikbuzz_route') || ''
    url.pathname = /^[a-z0-9/-]+$/.test(route) ? `/api/${route}` : '/api/entry'
  }
  url.searchParams.delete('__krikbuzz_route')
  req.url = url.pathname + url.search
}

const server = createServer((req, res) => {
  restorePath(req)
  void getApp().then(({ server }) => server.emit('request', req, res)).catch((error) => {
    console.error('Krikbuzz initialization:', error.code || error.message)
    res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
    res.end(JSON.stringify({ error: 'The live database is unavailable. Try again shortly.' }))
  })
})
server.on('upgrade', (req, socket, head) => {
  restorePath(req, true)
  socket.on('error', () => socket.destroy())
  void getApp().then(({ server }) => {
    if (!socket.destroyed) server.emit('upgrade', req, socket, head)
  }).catch(() => {
    if (!socket.destroyed) socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n')
  })
})

export default server
