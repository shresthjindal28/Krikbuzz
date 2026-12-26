import { createServer } from 'node:http'
import { DatabaseSync } from 'node:sqlite'
import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto'
import { promisify } from 'node:util'
import { mkdirSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { WebSocket, WebSocketServer } from 'ws'
import { applyDelivery, buckets, newMatch, nextPosition, overBucket, oversPerInnings, predictionPoints, randomDelivery, teams } from './cricket.mjs'
import { createAI, intentPatterns, supportedQuestion } from './ai.mjs'

const scryptAsync = promisify(scrypt)
const digest = (token) => createHash('sha256').update(token).digest('hex')
const day = 24 * 60 * 60 * 1000
const assets = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/sw.js': ['sw.js', 'text/javascript; charset=utf-8'],
  '/manifest.webmanifest': ['manifest.webmanifest', 'application/manifest+json'],
  '/icon.svg': ['icon.svg', 'image/svg+xml'],
}
class HTTPError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

async function hashPassword(password, salt = randomBytes(16).toString('hex')) {
  const hash = await scryptAsync(password, salt, 64)
  return `${salt}:${hash.toString('hex')}`
}

async function passwordMatches(password, stored) {
  const [salt] = stored.split(':')
  return timingSafeEqual(Buffer.from(stored), Buffer.from(await hashPassword(password, salt)))
}

async function readJSON(request) {
  if (Number(request.headers['content-length']) > 8192) throw new HTTPError(413, 'Request is too large.')
  const chunks = []
  let size = 0
  for await (const chunk of request) {
    size += chunk.length
    if (size > 8192) throw new HTTPError(413, 'Request is too large.')
    chunks.push(chunk)
  }
  let data
  try { data = JSON.parse(Buffer.concat(chunks).toString()) } catch { throw new HTTPError(400, 'Send a valid JSON body.') }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new HTTPError(400, 'Send a JSON object.')
  return data
}

function string(value, label, max) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max) {
    throw new HTTPError(400, `${label} must be between 1 and ${max} characters.`)
  }
  return value.trim()
}

function sequence(value) {
  const seq = value === null ? 0 : Number(value)
  if (!Number.isSafeInteger(seq) || seq < 0 || (value !== null && !/^\d+$/.test(value))) {
    throw new HTTPError(400, 'since must be a non-negative integer.')
  }
  return seq
}

const staticFiles = Object.fromEntries(Object.entries(assets).map(([path, [file, type]]) => [
  path, { type, content: readFileSync(new URL(`./public/${file}`, import.meta.url)) },
]))

export async function createApp({
  env = process.env, dbPath = env.DB_PATH || './data/krikbuzz.sqlite',
  simulator = true, ai = createAI(env), now = Date.now,
} = {}) {
  if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true })
  const db = new DatabaseSync(dbPath)
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY, email TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
      password TEXT NOT NULL, role TEXT NOT NULL CHECK(role IN ('fan','admin'))
    );
    CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), expires INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS match_state (id TEXT PRIMARY KEY, state TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS balls (
      seq INTEGER PRIMARY KEY, cycle INTEGER NOT NULL, innings INTEGER NOT NULL, over INTEGER NOT NULL,
      data TEXT NOT NULL, commentary TEXT, commentary_source TEXT
    );
    CREATE INDEX IF NOT EXISTS balls_cycle ON balls(cycle, innings, over);
    CREATE TABLE IF NOT EXISTS predictions (
      user_id INTEGER NOT NULL REFERENCES users(id), cycle INTEGER NOT NULL, innings INTEGER NOT NULL,
      over INTEGER NOT NULL, bucket TEXT NOT NULL, points INTEGER,
      PRIMARY KEY (user_id, cycle, innings, over)
    );
    CREATE INDEX IF NOT EXISTS predictions_over ON predictions(cycle, innings, over);
    CREATE TABLE IF NOT EXISTS chats (
      id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), text TEXT NOT NULL, created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS highlights (cycle INTEGER, innings INTEGER, data TEXT NOT NULL, PRIMARY KEY (cycle, innings));
  `)
  db.prepare('INSERT OR IGNORE INTO match_state VALUES (?, ?)').run('demo', JSON.stringify(newMatch(1)))
  if (env.ADMIN_EMAIL && env.ADMIN_PASSWORD) {
    const email = env.ADMIN_EMAIL.trim().toLowerCase()
    if (env.ADMIN_PASSWORD.length < 12) throw new Error('ADMIN_PASSWORD must have at least 12 characters.')
    const existing = db.prepare('SELECT role FROM users WHERE email = ?').get(email)
    if (existing && existing.role !== 'admin') throw new Error('ADMIN_EMAIL is already registered to a fan.')
    if (!existing) db.prepare('INSERT INTO users(email,name,password,role) VALUES (?,?,?,?)')
      .run(email, 'Match Admin', await hashPassword(env.ADMIN_PASSWORD), 'admin')
  }
  const dummyPassword = await hashPassword(randomBytes(16).toString('hex'))
  let state = JSON.parse(db.prepare("SELECT state FROM match_state WHERE id = 'demo'").get().state)
  let lastSeq = db.prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM balls').get().seq
  let closed = false
  const hub = new WebSocketServer({ noServer: true, maxPayload: 1024, perMessageDeflate: false })
  const chatAttempts = new Map()
  const authAttempts = new Map()
  const askAttempts = new Map()
  function rateLimit(map, key, maximum, window) {
    const cutoff = now() - window
    const recent = (map.get(key) || []).filter((at) => at > cutoff)
    if (recent.length >= maximum) throw new HTTPError(429, 'Too many requests. Try again in a moment.')
    recent.push(now())
    map.set(key, recent)
  }
  const cleanup = setInterval(() => {
    for (const [map, window] of [[chatAttempts, 10000], [authAttempts, 60000], [askAttempts, 10000]]) {
      for (const [key, times] of map) if (times.at(-1) <= now() - window) map.delete(key)
    }
    db.prepare('DELETE FROM sessions WHERE expires <= ?').run(now())
  }, 60000).unref()
  const publicUser = ({ id, email, name, role }) => ({ id, email, name, role })
  function issueSession(user) {
    const token = randomBytes(32).toString('hex')
    db.prepare('INSERT INTO sessions VALUES (?, ?, ?)').run(digest(token), user.id, now() + 7 * day)
    return { token, user: publicUser(user) }
  }
  function authenticate(req, required = true) {
    const token = /^Bearer ([a-f0-9]{64})$/i.exec(req.headers.authorization || '')?.[1]
    const user = token && db.prepare('SELECT u.id, u.email, u.name, u.role FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = ? AND s.expires > ?')
      .get(digest(token), now())
    if (!user && required) throw new HTTPError(401, 'Sign in to continue.')
    return user || null
  }
  function pack(row) {
    return { ...JSON.parse(row.data), commentary: row.commentary ?? null, commentarySource: row.commentary_source ?? null }
  }
  const listRecent = db.prepare('SELECT data, commentary, commentary_source FROM balls ORDER BY seq DESC LIMIT ?')
  const replayBatch = db.prepare('SELECT seq, data, commentary, commentary_source FROM balls WHERE seq > ? ORDER BY seq LIMIT 128')
  const listAfter = db.prepare('SELECT data, commentary, commentary_source FROM balls WHERE seq > ? ORDER BY seq')
  const chatSelect = 'SELECT c.id, c.text, c.created_at AS createdAt, u.name, u.role FROM chats c JOIN users u ON u.id = c.user_id'
  const getChats = () => db.prepare(`${chatSelect} ORDER BY c.id DESC LIMIT 50`).all().reverse()
  function leaderboard() {
    return db.prepare(`
      SELECT u.id AS userId, u.name, COALESCE(SUM(p.points), 0) AS points,
             SUM(CASE WHEN p.points = 10 THEN 1 ELSE 0 END) AS correct,
             COUNT(p.points) AS scored
      FROM predictions p JOIN users u ON u.id = p.user_id
      WHERE p.cycle = ? GROUP BY u.id ORDER BY points DESC, correct DESC, u.id LIMIT 50
    `).all(state.cycle).map((entry, index) => ({ rank: index + 1, ...entry }))
  }
  function predictionWindow(forState = state) {
    const prediction = nextPosition(forState)
    // After play starts, offer the upcoming over if the innings has room for it.
    if (!prediction.open && prediction.over < oversPerInnings) {
      prediction.over++
      prediction.open = true
    }
    return prediction
  }
  function currentMatch() {
    const latest = listRecent.get(1)
    return {
      id: 'demo', name: 'India vs Australia', status: 'live', teams,
      oversPerInnings, cycle: state.cycle, innings: state.innings, target: state.target,
      inningsScores: state.inningsScores, lastBall: latest ? pack(latest) : null,
      lastSeq, prediction: predictionWindow(), complete: state.complete,
    }
  }
  function broadcast(event) {
    const payload = JSON.stringify(event)
    for (const socket of hub.clients) {
      if (socket.readyState !== WebSocket.OPEN || socket.replaying) continue
      if (socket.bufferedAmount > 1024 * 1024) socket.terminate()
      else socket.send(payload)
    }
  }
  function summarize(ball) {
    const rows = db.prepare('SELECT data FROM balls WHERE cycle = ? AND innings = ? ORDER BY seq').all(ball.cycle, ball.innings)
      .map((row) => JSON.parse(row.data))
    const batter = topScorer(rows)
    const highlights = [
      `${ball.team} finished on ${ball.score.runs}/${ball.score.wickets} in ${ball.score.overs} overs.`,
      batter ? `${batter.name} led the innings with ${batter.runs} runs.` : 'No batter scored a run.',
      `The innings featured ${rows.filter((item) => item.batterRuns === 4).length} fours and ${rows.filter((item) => item.batterRuns === 6).length} sixes.`,
    ]
    db.prepare('INSERT INTO highlights VALUES (?, ?, ?)').run(ball.cycle, ball.innings, JSON.stringify(highlights))
    return { type: 'summary', cycle: ball.cycle, innings: ball.innings, highlights }
  }
  const commentaryJobs = []
  let runningCommentary = 0
  function queueCommentary(ball) {
    commentaryJobs.push(ball)
    drainCommentary()
  }
  function drainCommentary() {
    while (!closed && runningCommentary < 3 && commentaryJobs.length) {
      const ball = commentaryJobs.shift()
      runningCommentary++
      void Promise.resolve().then(() => ai.commentary(ball)).then(({ text, source }) => {
        if (closed) return
        db.prepare('UPDATE balls SET commentary = ?, commentary_source = ? WHERE seq = ?').run(text, source, ball.seq)
        broadcast({ type: 'commentary', seq: ball.seq, text, source })
      }).catch((error) => console.error('Commentary job:', error.message)).finally(() => {
        runningCommentary--
        drainCommentary()
      })
    }
  }
  for (const row of db.prepare('SELECT data FROM balls WHERE commentary IS NULL ORDER BY seq').all()) {
    queueCommentary(JSON.parse(row.data))
  }
  function advance(outcome = randomDelivery()) {
    const { state: updated, ball, settledRuns } = applyDelivery(state, outcome, lastSeq + 1, now())
    const newCycle = updated.cycle !== state.cycle
    ball.prediction = predictionWindow(updated)
    let summary
    db.exec('BEGIN IMMEDIATE')
    try {
      db.prepare('INSERT INTO balls(seq,cycle,innings,over,data) VALUES (?,?,?,?,?)')
        .run(ball.seq, ball.cycle, ball.innings, ball.over, JSON.stringify(ball))
      db.prepare("UPDATE match_state SET state = ? WHERE id = 'demo'").run(JSON.stringify(updated))
      if (settledRuns !== null) {
        const actual = overBucket(settledRuns)
        const update = db.prepare('UPDATE predictions SET points = ? WHERE cycle = ? AND innings = ? AND over = ? AND bucket = ?')
        for (const bucket of buckets) update.run(predictionPoints(bucket, actual), ball.cycle, ball.innings, ball.over, bucket)
      }
      if (ball.inningsEnded) {
        // A chase or all-out can make a future over unreachable.
        db.prepare('DELETE FROM predictions WHERE cycle = ? AND innings = ? AND over > ? AND points IS NULL')
          .run(ball.cycle, ball.innings, ball.over)
        summary = summarize(ball)
      }
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
    state = updated
    lastSeq = ball.seq
    broadcast(ball)
    if (settledRuns !== null || newCycle) broadcast({ type: 'leaderboard', leaderboard: leaderboard() })
    if (summary) broadcast(summary)
    queueCommentary(ball)
    return ball
  }

  function topScorer(balls) {
    const totals = new Map()
    for (const ball of balls) totals.set(ball.batter, (totals.get(ball.batter) || 0) + ball.batterRuns)
    const sorted = [...totals].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    if (!sorted.length) return null
    return { name: sorted.filter(([, runs]) => runs === sorted[0][1]).map(([name]) => name).join(' and '), runs: sorted[0][1] }
  }
  const unanswered = 'The stored match data cannot answer that question. Ask about the score, top scorer, run rate, target, wickets, boundaries, last ball or result.'
  async function answer(question) {
    if (!supportedQuestion(question)) return unanswered
    const supported = Object.entries(intentPatterns).filter(([, rule]) => rule.test(question)).map(([intent]) => intent)
    if (supported.length !== 1) return unanswered
    const [intent] = supported
    const balls = db.prepare('SELECT data FROM balls WHERE cycle = ? ORDER BY seq').all(state.cycle)
      .map((row) => JSON.parse(row.data))
    const last = balls.at(-1)
    const chaseTarget = state.target
    if (!last) return 'No deliveries have been recorded in this match yet.'
    const current = balls.filter((ball) => ball.innings === last.innings)
    const scope = /first innings|innings 1/i.test(question) ? balls.filter((ball) => ball.innings === 1)
      : /second innings|innings 2/i.test(question) ? balls.filter((ball) => ball.innings === 2)
      : /this innings|current innings/i.test(question) ? current : balls
    const scoped = scope.at(-1)
    if (!scoped) return 'No deliveries have been recorded in that innings yet.'
    let replies
    switch (intent) {
      case 'top-scorer': {
        const { name, runs } = topScorer(scope)
        replies = [`${name} ${name.includes(' and ') ? 'lead' : 'leads'} with ${runs} runs.`, `Top scorer by recorded batting runs: ${name} (${runs}).`]
        break
      }
      case 'run-rate':
        replies = [`${scoped.team} are scoring at ${scoped.score.runRate} runs per over.`, `The recorded run rate for ${scoped.team} is ${scoped.score.runRate}.`]
        break
      case 'target':
        if (chaseTarget === null) replies = ['The first innings is still in progress, so there is no chase target yet.']
        else {
          const chaseRuns = last.innings === 2 ? last.score.runs : 0
          replies = [`Australia’s target is ${chaseTarget}. They need ${Math.max(0, chaseTarget - chaseRuns)} more runs.`,
            `The chase is for ${chaseTarget}. Australia have ${chaseRuns} runs.`]
        }
        break
      case 'last-ball':
        replies = [`At ${scoped.delivery}, ${scoped.bowler} bowled to ${scoped.batter}: ${scoped.wicket ? 'wicket' : scoped.kind === 'wide' ? 'wide' : scoped.kind === 'no-ball' ? 'no-ball' : `${scoped.runs} run(s)`}.`]
        break
      case 'boundaries': {
        const fours = scope.filter((ball) => ball.batterRuns === 4).length
        const sixes = scope.filter((ball) => ball.batterRuns === 6).length
        replies = [`The recorded deliveries contain ${fours} fours and ${sixes} sixes.`]
        break
      }
      case 'wickets':
        replies = [`${scope.filter((ball) => ball.wicket).length} wickets have fallen in the recorded deliveries${scope === balls ? ' this match' : ' for that innings'}.`]
        break
      case 'result':
        replies = [last.result ? `${last.result}.` : 'The match is still in progress.']
        break
      case 'score':
        replies = [`${scoped.team} are ${scoped.score.runs}/${scoped.score.wickets} after ${scoped.score.overs} overs.`]
        break
    }
    const options = replies.map((_, index) => String(index))
    // Let the model choose among verified answers. It cannot supply prose or a statistic.
    if (replies.length === 1 || !ai.answer) return replies[0]
    const choice = await ai.answer(question, replies, options)
    return replies[options.includes(choice) ? Number(choice) : 0]
  }

  async function route(req, url) {
    const path = url.pathname
    if (req.method === 'GET' && path === '/api/health') return { status: 'ok' }
    if (req.method === 'POST' && (path === '/api/auth/signup' || path === '/api/auth/login')) {
      const ip = env.TRUST_PROXY === 'true' ? req.headers['x-forwarded-for']?.split(',').at(-1)?.trim() : null
      rateLimit(authAttempts, ip || req.socket.remoteAddress, 20, 60000)
      const body = await readJSON(req)
      const email = string(body.email, 'Email', 254).toLowerCase()
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new HTTPError(400, 'Enter a valid email address.')
      if (typeof body.password !== 'string' || body.password.length > 128 || body.password.length < 1) {
        throw new HTTPError(400, 'Enter a password between 1 and 128 characters.')
      }
      if (path.endsWith('signup')) {
        const name = string(body.name, 'Name', 40)
        if (body.password.length < 8) throw new HTTPError(400, 'Use at least 8 characters for your password.')
        const password = await hashPassword(body.password)
        const user = db.prepare("INSERT INTO users(email,name,password,role) VALUES (?,?,?,'fan') ON CONFLICT(email) DO NOTHING RETURNING id,email,name,role").get(email, name, password)
        if (!user) throw new HTTPError(409, 'This email already has an account.')
        return issueSession(user)
      }
      const user = db.prepare('SELECT * FROM users WHERE email = ?').get(email)
      const valid = await passwordMatches(body.password, user?.password || dummyPassword)
      if (!user || !valid) throw new HTTPError(401, 'Email or password is incorrect.')
      return issueSession(user)
    }
    if (req.method === 'POST' && path === '/api/auth/logout') {
      authenticate(req)
      db.prepare('DELETE FROM sessions WHERE token = ?').run(digest(req.headers.authorization.slice(7)))
      return { status: 'ok' }
    }
    if (req.method === 'GET' && path === '/api/matches') return { matches: [currentMatch()] }
    const match = /^\/api\/matches\/([^/]+)\/([^/]+)$/.exec(path)
    if (!match || match[1] !== 'demo') throw new HTTPError(404, 'Endpoint or match not found.')
    const action = match[2]
    if (req.method === 'GET') {
      if (action === 'balls') return { balls: [...listAfter.iterate(sequence(url.searchParams.get('since')))].map(pack) }
      if (action === 'leaderboard') return { leaderboard: leaderboard() }
      if (action === 'chat') return { messages: getChats() }
      if (action === 'snapshot') {
        const user = authenticate(req, false)
        const current = currentMatch()
        const prediction = current.prediction
        const ownPrediction = user && db.prepare('SELECT bucket FROM predictions WHERE user_id = ? AND cycle = ? AND innings = ? AND over = ?')
          .get(user.id, prediction.cycle, prediction.innings, prediction.over)?.bucket
        return {
          match: current, balls: listRecent.all(60).reverse().map(pack), messages: getChats(),
          leaderboard: leaderboard(), ownPrediction: ownPrediction || null,
          summaries: db.prepare('SELECT innings, data FROM highlights WHERE cycle = ? ORDER BY innings').all(state.cycle)
            .map((row) => ({ innings: row.innings, highlights: JSON.parse(row.data) })),
        }
      }
    }
    if (req.method === 'POST') {
      if (action === 'predictions') {
        const user = authenticate(req)
        const body = await readJSON(req)
        const { innings, over, bucket } = body
        if (![1, 2].includes(innings) || !Number.isInteger(over) || over < 1 || over > oversPerInnings || !buckets.includes(bucket)) {
          throw new HTTPError(400, 'Supply valid innings, over and bucket values.')
        }
        const target = currentMatch().prediction
        if (body.cycle !== undefined && body.cycle !== target.cycle) {
          throw new HTTPError(409, 'The match has moved on. Refresh your pick.')
        }
        if (!target.open || innings !== target.innings || over !== target.over) {
          throw new HTTPError(409, 'That prediction window is closed.')
        }
        const result = db.prepare('INSERT OR IGNORE INTO predictions(user_id,cycle,innings,over,bucket) VALUES (?,?,?,?,?)')
          .run(user.id, target.cycle, innings, over, bucket)
        if (!result.changes) throw new HTTPError(409, 'You already predicted this over.')
        return { prediction: { cycle: target.cycle, innings, over, bucket } }
      }
      if (action === 'chat') {
        const user = authenticate(req)
        const text = string((await readJSON(req)).text, 'Message', 280)
        rateLimit(chatAttempts, user.id, 5, 10000)
        if (!(await ai.moderation(text))) throw new HTTPError(422, 'That message didn’t pass moderation.')
        const result = db.prepare('INSERT INTO chats(user_id,text,created_at) VALUES (?,?,?)').run(user.id, text, now())
        const message = db.prepare(`${chatSelect} WHERE c.id = ?`).get(result.lastInsertRowid)
        broadcast({ type: 'chat', message })
        return { message }
      }
      if (action === 'ask') {
        const ip = req.socket.remoteAddress
        rateLimit(askAttempts, authenticate(req, false)?.id || ip, 12, 10000)
        return { answer: await answer(string((await readJSON(req)).question, 'Question', 240)) }
      }
      if (action === 'simulate') {
        if (authenticate(req).role !== 'admin') throw new HTTPError(403, 'Administrator access required.')
        return { ball: advance() }
      }
    }
    throw new HTTPError(404, 'Endpoint not found.')
  }
  const server = createServer(async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader('Content-Security-Policy', "default-src 'self'; connect-src 'self' ws: wss:; img-src 'self' data:; style-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'")
    try {
      const url = new URL(req.url, 'http://localhost')
      const asset = Object.hasOwn(staticFiles, url.pathname) && staticFiles[url.pathname]
      if (asset && (req.method === 'GET' || req.method === 'HEAD')) {
        res.writeHead(200, { 'Content-Type': asset.type, 'Cache-Control': 'no-cache' })
        res.end(req.method === 'HEAD' ? undefined : asset.content)
        return
      }
      const data = await route(req, url)
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
      res.end(JSON.stringify(data))
    } catch (error) {
      const status = error.status || 500
      if (status === 500) console.error(error)
      if (!res.headersSent && !res.destroyed) {
        res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
        res.end(JSON.stringify({ error: status === 500 ? 'Something went wrong.' : error.message }))
      }
    }
  })
  server.on('upgrade', (req, socket, head) => {
    let since
    try {
      const url = new URL(req.url, 'http://localhost')
      if (url.pathname !== '/ws' || url.searchParams.get('matchId') !== 'demo') throw new Error('Unknown match')
      since = sequence(url.searchParams.get('since'))
      if (since > lastSeq) throw new Error('Invalid cursor')
    } catch {
      socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
      return
    }
    hub.handleUpgrade(req, socket, head, (client) => {
      client.on('error', () => client.terminate())
      client.alive = true
      client.on('pong', () => { client.alive = true })
      client.replaying = true
      let cursor = since
      function replay() {
        if (client.readyState !== WebSocket.OPEN) return
        if (client.bufferedAmount > 512 * 1024) {
          setTimeout(replay, 25).unref()
          return
        }
        for (const row of replayBatch.all(cursor)) {
          client.send(JSON.stringify(pack(row)))
          cursor = row.seq
        }
        if (cursor < lastSeq) {
          setImmediate(replay)
          return
        }
        // The ready marker and switch to live mode happen in the same event-loop turn.
        client.send(JSON.stringify({ type: 'ready', lastSeq: cursor }))
        client.replaying = false
      }
      replay()
    })
  })
  const heartbeat = setInterval(() => {
    for (const socket of hub.clients) {
      if (!socket.alive) socket.terminate()
      else {
        socket.alive = false
        socket.ping()
      }
    }
  }, 25000).unref()
  const tick = () => {
    try { advance() } catch (error) { console.error('Simulator:', error.message) }
  }
  const timer = simulator ? setInterval(tick, 2500).unref() : null
  if (simulator && !lastSeq) tick()
  return {
    server, advance,
    close() {
      closed = true
      clearInterval(timer)
      clearInterval(heartbeat)
      clearInterval(cleanup)
      for (const socket of hub.clients) socket.terminate()
      hub.close()
      const stopped = new Promise((done) => server.close(done))
      return stopped.finally(() => db.close())
    },
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const app = await createApp()
  const port = Number(process.env.PORT || 3000)
  app.server.listen(port, '0.0.0.0', () => console.log(`Krikbuzz Live listening on :${port}`))
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => { void app.close().then(() => process.exit(0)) })
  }
}
