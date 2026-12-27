import { createApp } from './server.mjs'

if (!process.env.TURSO_DATABASE_URL || !process.env.TURSO_AUTH_TOKEN) {
  throw new Error('The simulator daemon requires TURSO_DATABASE_URL and TURSO_AUTH_TOKEN.')
}
const app = await createApp({ env: { ...process.env, VERCEL: '1' } })
console.log('Krikbuzz simulator worker started.')
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => { void app.close().then(() => process.exit(0)) })
}
