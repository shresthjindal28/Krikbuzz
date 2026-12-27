import { createServer } from 'node:http'
import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto'
import { promisify } from 'node:util'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { WebSocket, WebSocketServer } from 'ws'
import {
  applyDelivery,
  buckets,
  newMatch,
  nextPosition,
  overBucket,
  oversPerInnings,
  predictionPoints,
  randomDelivery,
  teams,
} from './cricket.mjs'
import { createAI, intentPatterns, supportedQuestion } from './ai.mjs'
import { openDatabase } from './database.mjs'
import { connectMatchEvents } from './redis-events.mjs'
import { createWicketPush, pushEndpoint, pushSubscription } from './wicket-push.mjs'

const scryptAsync = promisify(scrypt)
const digest = (token) => createHash('sha256').update(token).digest('hex')
const day = 24 * 60 * 60 * 1000
const deliveryInterval = 2500
const plural = (count, noun) => `${count} ${noun}${count === 1 ? '' : 's'}`
const minimumPasswordLength = 8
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
  try {
    data = JSON.parse(Buffer.concat(chunks).toString())
  } catch {
    throw new HTTPError(400, 'Send a valid JSON body.')
  }
  if (!data || typeof data !== 'object' || Array.isArray(data))
    throw new HTTPError(400, 'Send a JSON object.')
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

export async function createApp({
  env = process.env,
  dbPath = env.DB_PATH || './data/krikbuzz.sqlite',
  simulator = env.SIMULATOR !== 'false',
  ai = createAI(env),
  now = Date.now,
  wicketPush = createWicketPush(env),
} = {}) {
  const db = await openDatabase(env, dbPath)
  const staticFiles = env.VERCEL
    ? {}
    : Object.fromEntries(
        Object.entries(assets).map(([path, [file, type]]) => [
          path,
          { type, content: readFileSync(new URL(`./public/${file}`, import.meta.url)) },
        ]),
      )
  try {
    await db.schema(`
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
      CREATE TABLE IF NOT EXISTS live_events (id INTEGER PRIMARY KEY AUTOINCREMENT, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS push_subscriptions (endpoint TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS chat_attempts (user_id INTEGER NOT NULL, at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS chat_attempts_user ON chat_attempts(user_id, at);
    `)
    await db.run('INSERT OR IGNORE INTO match_state VALUES (?, ?)', 'demo', JSON.stringify(newMatch(1)))
    if (env.ADMIN_EMAIL && env.ADMIN_PASSWORD) {
      const email = env.ADMIN_EMAIL.trim().toLowerCase()
      if (env.ADMIN_PASSWORD.length < minimumPasswordLength) {
        throw new Error(`ADMIN_PASSWORD must have at least ${minimumPasswordLength} characters.`)
      }
      const findAccount = () => db.get('SELECT role FROM users WHERE email = ?', email)
      if (!(await findAccount())) {
        const password = await hashPassword(env.ADMIN_PASSWORD)
        await db.run(
          "INSERT INTO users(email,name,password,role) VALUES (?,?,?,'admin') ON CONFLICT(email) DO NOTHING",
          email,
          'Match Admin',
          password,
        )
      }
      if ((await findAccount()).role !== 'admin')
        throw new Error('ADMIN_EMAIL is already registered to a fan.')
    }
  } catch (error) {
    await db.close()
    throw error
  }
  const dummyPassword = await hashPassword(randomBytes(16).toString('hex'))
  let closed = false
  const hub = new WebSocketServer({ noServer: true, maxPayload: 1024, perMessageDeflate: false })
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
    for (const [map, window] of [
      [authAttempts, 60000],
      [askAttempts, 10000],
    ]) {
      for (const [key, times] of map) if (times.at(-1) <= now() - window) map.delete(key)
    }
    if (!simulator) return
    void db.run('DELETE FROM sessions WHERE expires <= ?', now()).catch(logError)
    void db.run('DELETE FROM chat_attempts WHERE at <= ?', now() - 10000).catch(logError)
  }, 60000).unref()
  const publicUser = ({ id, email, name, role }) => ({ id, email, name, role })
  async function issueSession(user) {
    const token = randomBytes(32).toString('hex')
    await db.run('INSERT INTO sessions VALUES (?, ?, ?)', digest(token), user.id, now() + 7 * day)
    return { token, user: publicUser(user) }
  }
  async function authenticate(req, required = true) {
    const token = /^Bearer ([a-f0-9]{64})$/i.exec(req.headers.authorization || '')?.[1]
    const user =
      token &&
      (await db.get(
        'SELECT u.id, u.email, u.name, u.role FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = ? AND s.expires > ?',
        digest(token),
        now(),
      ))
    if (!user && required) throw new HTTPError(401, 'Sign in to continue.')
    return user || null
  }
  function pack(row) {
    return {
      ...JSON.parse(row.data),
      commentary: row.commentary ?? null,
      commentarySource: row.commentary_source ?? null,
    }
  }
  const listRecent = 'SELECT data, commentary, commentary_source FROM balls ORDER BY seq DESC LIMIT ?'
  const listAfter = 'SELECT seq, data, commentary, commentary_source FROM balls WHERE seq > ? ORDER BY seq'
  const chatSelect =
    'SELECT c.id, c.text, c.created_at AS createdAt, u.name, u.role FROM chats c JOIN users u ON u.id = c.user_id'
  const getChats = async (connection = db) =>
    (await connection.all(`${chatSelect} ORDER BY c.id DESC LIMIT 50`)).reverse()
  const currentState = async (connection = db) =>
    JSON.parse((await connection.get("SELECT state FROM match_state WHERE id = 'demo'")).state)
  async function leaderboard(cycle, connection = db) {
    return (
      await connection.all(
        `
      SELECT u.id AS userId, u.name, COALESCE(SUM(p.points), 0) AS points,
             SUM(CASE WHEN p.points = 10 THEN 1 ELSE 0 END) AS correct,
             COUNT(p.points) AS scored
      FROM predictions p JOIN users u ON u.id = p.user_id
      WHERE p.cycle = ? GROUP BY u.id ORDER BY points DESC, correct DESC, u.id LIMIT 50
    `,
        cycle,
      )
    ).map((entry, index) => ({ rank: index + 1, ...entry }))
  }
  function predictionWindow(state) {
    const prediction = nextPosition(state)
    if (!prediction.open && prediction.over < oversPerInnings) {
      prediction.over++
      prediction.open = true
    }
    return prediction
  }
  function matchData(state, latest) {
    return {
      id: 'demo',
      name: 'India vs Australia',
      status: 'live',
      teams,
      oversPerInnings,
      cycle: state.cycle,
      innings: state.innings,
      target: state.target,
      inningsScores: state.inningsScores,
      lastBall: latest,
      lastSeq: latest?.seq ?? 0,
      prediction: predictionWindow(state),
      complete: state.complete,
    }
  }

  function logError(error) {
    if (!closed) console.error(error.message)
  }
  function send(socket, payload) {
    if (socket.readyState !== WebSocket.OPEN) return
    if (socket.bufferedAmount > 1024 * 1024) socket.terminate()
    else socket.send(payload)
  }
  async function storeEvents(connection, events) {
    for (const event of events)
      await connection.run('INSERT INTO live_events(data) VALUES (?)', JSON.stringify(event))
  }
  let redis
  function announceCommit() {
    void pollEvents()
    if (redis) void redis.publish().catch(logError)
  }
  let polling = false
  async function pollEvents() {
    const active = [...hub.clients].filter(
      (socket) => !socket.replaying && socket.readyState === WebSocket.OPEN,
    )
    if (polling || !active.length) return
    polling = true
    try {
      const cursor = Math.min(...active.map((socket) => socket.eventCursor))
      const events = await db.all(
        'SELECT id, data FROM live_events WHERE id > ? ORDER BY id LIMIT 128',
        cursor,
      )
      for (const event of events) {
        const data = JSON.parse(event.data)
        for (const socket of active) {
          if (event.id <= socket.eventCursor) continue
          socket.eventCursor = event.id
          if (data.type === 'ball') {
            if (data.seq <= socket.seq) continue
            if (data.seq !== socket.seq + 1) {
              socket.close(1012, 'Replay required')
              continue
            }
            socket.seq = data.seq
          }
          send(socket, event.data)
        }
      }
    } catch (error) {
      logError(error)
    } finally {
      polling = false
    }
  }
  if (env.REDIS_URL) {
    try {
      redis = await connectMatchEvents(env.REDIS_URL, pollEvents, logError)
    } catch (error) {
      logError(error)
    }
  }
  // Keep reading the outbox if a gateway misses a Redis message.
  const poller = setInterval(pollEvents, 180).unref()

  async function notifyWicket(ball) {
    const rows = await db.all('SELECT endpoint, data FROM push_subscriptions ORDER BY endpoint')
    for (let offset = 0; offset < rows.length && !closed; offset += 20) {
      const batch = rows.slice(offset, offset + 20)
      await Promise.all(
        batch.map(async ({ endpoint, data }) => {
          try {
            await wicketPush.send(JSON.parse(data), ball)
          } catch (error) {
            if (error.statusCode === 404 || error.statusCode === 410) {
              await db.run('DELETE FROM push_subscriptions WHERE endpoint = ? AND data = ?', endpoint, data)
            } else {
              logError(new Error(`Wicket notification failed (${error.statusCode || 'network error'}).`))
            }
          }
        }),
      )
    }
  }

  async function orderHighlights(event) {
    const order = await ai.summary(event.highlights)
    if (!order || order.join(',') === '0,1,2' || closed) return
    const update = { ...event, highlights: order.map((index) => event.highlights[index]) }
    await db.transaction(async (tx) => {
      await tx.run(
        'UPDATE highlights SET data = ? WHERE cycle = ? AND innings = ?',
        JSON.stringify(update.highlights),
        event.cycle,
        event.innings,
      )
      await storeEvents(tx, [update])
    })
    announceCommit()
  }

  async function summarize(connection, ball) {
    const rows = (
      await connection.all(
        'SELECT data FROM balls WHERE cycle = ? AND innings = ? ORDER BY seq',
        ball.cycle,
        ball.innings,
      )
    ).map((row) => JSON.parse(row.data))
    const batter = topScorer(rows)
    const fours = rows.filter((item) => item.batterRuns === 4).length
    const sixes = rows.filter((item) => item.batterRuns === 6).length
    const highlights = [
      `${ball.team} finished on ${ball.score.runs}/${ball.score.wickets} in ${ball.score.overs} overs.`,
      batter?.runs
        ? `${batter.name} led the innings with ${plural(batter.runs, 'run')}.`
        : 'No batter scored a run.',
      `${plural(fours, 'four')} and ${sixes} ${sixes === 1 ? 'six' : 'sixes'} in the innings.`,
    ]
    await connection.run(
      'INSERT INTO highlights VALUES (?, ?, ?)',
      ball.cycle,
      ball.innings,
      JSON.stringify(highlights),
    )
    return { type: 'summary', cycle: ball.cycle, innings: ball.innings, highlights }
  }
  const commentaryJobs = []
  const pendingCommentary = new Set()
  let runningCommentary = 0
  function queueCommentary(ball) {
    if (pendingCommentary.has(ball.seq)) return
    pendingCommentary.add(ball.seq)
    commentaryJobs.push(ball)
    drainCommentary()
  }
  function drainCommentary() {
    while (!closed && runningCommentary < 3 && commentaryJobs.length) {
      const ball = commentaryJobs.shift()
      runningCommentary++
      void Promise.resolve()
        .then(() => ai.commentary(ball))
        .then(async ({ text, source }) => {
          if (closed) return
          const event = { type: 'commentary', seq: ball.seq, text, source }
          await db.transaction(async (tx) => {
            const result = await tx.run(
              'UPDATE balls SET commentary = ?, commentary_source = ? WHERE seq = ? AND commentary IS NULL',
              text,
              source,
              ball.seq,
            )
            if (result.changes) await storeEvents(tx, [event])
          })
          announceCommit()
        })
        .catch(logError)
        .finally(() => {
          runningCommentary--
          pendingCommentary.delete(ball.seq)
          drainCommentary()
        })
    }
  }
  if (simulator || !db.remote) {
    for (const row of await db.all('SELECT data FROM balls WHERE commentary IS NULL ORDER BY seq'))
      queueCommentary(JSON.parse(row.data))
  }
  async function advance(outcome = randomDelivery(), automatic = false) {
    const events = await db.transaction(async (tx) => {
      const state = await currentState(tx)
      const previous = await tx.get('SELECT seq, data FROM balls ORDER BY seq DESC LIMIT 1')
      const timestamp = now()
      // Old and new workers can briefly overlap during deployment.
      if (automatic && previous && timestamp - JSON.parse(previous.data).createdAt < 2300) return []
      const {
        state: updated,
        ball,
        settledRuns,
      } = applyDelivery(state, outcome, (previous?.seq || 0) + 1, timestamp)
      ball.prediction = predictionWindow(updated)
      const changes = [ball]
      await tx.run(
        'INSERT INTO balls(seq,cycle,innings,over,data) VALUES (?,?,?,?,?)',
        ball.seq,
        ball.cycle,
        ball.innings,
        ball.over,
        JSON.stringify(ball),
      )
      await tx.run("UPDATE match_state SET state = ? WHERE id = 'demo'", JSON.stringify(updated))
      if (settledRuns !== null) {
        const actual = overBucket(settledRuns)
        const points = buckets.map((bucket) => predictionPoints(bucket, actual))
        await tx.run(
          'UPDATE predictions SET points = CASE bucket WHEN ? THEN ? WHEN ? THEN ? WHEN ? THEN ? END WHERE cycle = ? AND innings = ? AND over = ?',
          buckets[0],
          points[0],
          buckets[1],
          points[1],
          buckets[2],
          points[2],
          ball.cycle,
          ball.innings,
          ball.over,
        )
      }
      if (ball.inningsEnded) {
        await tx.run(
          'DELETE FROM predictions WHERE cycle = ? AND innings = ? AND over > ? AND points IS NULL',
          ball.cycle,
          ball.innings,
          ball.over,
        )
        changes.push(await summarize(tx, ball))
      }
      if (settledRuns !== null || updated.cycle !== state.cycle)
        changes.push({ type: 'leaderboard', leaderboard: await leaderboard(updated.cycle, tx) })
      await storeEvents(tx, changes)
      if (ball.seq % 120 === 0) {
        await tx.run('DELETE FROM live_events WHERE id <= (SELECT MAX(id) - 3000 FROM live_events)')
      }
      return changes
    })
    if (!events.length) return null
    announceCommit()
    const [ball] = events
    const summary = events.find((event) => event.type === 'summary')
    if (summary && ai.summary) void orderHighlights(summary).catch(logError)
    if (ball.wicket && wicketPush) void notifyWicket(ball).catch(logError)
    if (!db.remote || simulator) queueCommentary(ball)
    return ball
  }

  function topScorer(balls) {
    const totals = new Map()
    for (const ball of balls) totals.set(ball.batter, (totals.get(ball.batter) || 0) + ball.batterRuns)
    const sorted = [...totals].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    if (!sorted.length) return null
    return {
      name: sorted
        .filter(([, runs]) => runs === sorted[0][1])
        .map(([name]) => name)
        .join(' and '),
      runs: sorted[0][1],
    }
  }
  const unanswered =
    'I cannot answer that from this scorecard. Try the score, top scorer, run rate, target, wickets, boundaries, last ball or result.'
  async function answer(question) {
    if (!supportedQuestion(question)) return unanswered
    const supported = Object.entries(intentPatterns)
      .filter(([, rule]) => rule.test(question))
      .map(([intent]) => intent)
    if (supported.length !== 1) return unanswered
    const [intent] = supported
    const { balls, chaseTarget } = await db.transaction(async (tx) => {
      const state = await currentState(tx)
      const rows = await tx.all('SELECT data FROM balls WHERE cycle = ? ORDER BY seq', state.cycle)
      return { balls: rows.map((row) => JSON.parse(row.data)), chaseTarget: state.target }
    }, 'read')
    const last = balls.at(-1)
    if (!last) return 'No deliveries have been recorded in this match yet.'
    const current = balls.filter((ball) => ball.innings === last.innings)
    const firstInnings = /first innings|innings 1|\b(?:India|Indian|IND)\b/i.test(question)
    const secondInnings = /second innings|innings 2|\b(?:Australia|Australian|AUS)\b/i.test(question)
    let scope = balls
    if (firstInnings !== secondInnings) {
      scope = balls.filter((ball) => ball.innings === (firstInnings ? 1 : 2))
    } else if (/this innings|current innings/i.test(question)) {
      scope = current
    }
    const scoped = intent === 'target' || intent === 'result' ? last : scope.at(-1)
    if (!scoped) return 'No deliveries have been recorded in that innings yet.'
    let replies
    switch (intent) {
      case 'top-scorer': {
        const { name, runs } = topScorer(scope)
        replies = [
          `${name} ${name.includes(' and ') ? 'lead' : 'leads'} with ${runs} runs.`,
          `Top scorer by recorded batting runs: ${name} (${runs}).`,
        ]
        break
      }
      case 'run-rate':
        replies = [
          `${scoped.team} are scoring at ${scoped.score.runRate} runs per over.`,
          `${scoped.team} are going at ${scoped.score.runRate} an over.`,
        ]
        break
      case 'target':
        if (chaseTarget === null)
          replies = ['The first innings is still in progress, so there is no chase target yet.']
        else {
          const chaseRuns = last.innings === 2 ? last.score.runs : 0
          replies = [
            `Australia’s target is ${chaseTarget}. They need ${Math.max(0, chaseTarget - chaseRuns)} more runs.`,
            `The chase is for ${chaseTarget}. Australia have ${chaseRuns} runs.`,
          ]
        }
        break
      case 'last-ball':
        replies = [
          `At ${scoped.delivery}, ${scoped.bowler} bowled to ${scoped.batter}: ${scoped.wicket ? 'wicket' : scoped.kind === 'wide' ? 'wide' : scoped.kind === 'no-ball' ? 'no-ball' : `${scoped.runs} ${scoped.runs === 1 ? 'run' : 'runs'}`}.`,
        ]
        break
      case 'boundaries': {
        const fours = scope.filter((ball) => ball.batterRuns === 4).length
        const sixes = scope.filter((ball) => ball.batterRuns === 6).length
        replies = [`${fours} fours and ${sixes} sixes so far.`]
        break
      }
      case 'wickets':
        replies = [
          `${scope.filter((ball) => ball.wicket).length} wickets have fallen in the recorded deliveries${scope === balls ? ' this match' : ' for that innings'}.`,
        ]
        break
      case 'result':
        replies = [last.result ? `${last.result}.` : 'The match is still in progress.']
        break
      case 'score':
        replies = [
          `${scoped.team} are ${scoped.score.runs}/${scoped.score.wickets} after ${scoped.score.overs} overs.`,
        ]
        break
    }
    if (replies.length === 1 || !ai.answer) return replies[0]
    const options = replies.map((_, index) => String(index))
    const choice = await ai.answer(question, replies, options)
    return replies[options.includes(choice) ? Number(choice) : 0]
  }

  async function route(req, url) {
    const path = url.pathname
    if (req.method === 'GET' && path === '/api/health') {
      await db.get('SELECT 1')
      return { status: 'ok' }
    }
    if (path === '/api/push' && req.method === 'GET') return { publicKey: wicketPush?.publicKey ?? null }
    if (path === '/api/push' && req.method === 'POST' && wicketPush) {
      rateLimit(authAttempts, req.socket.remoteAddress, 20, 60000)
      const body = await readJSON(req)
      if (body.unsubscribe) {
        const endpoint = pushEndpoint(body.endpoint)
        if (!endpoint) throw new HTTPError(400, 'Invalid push endpoint.')
        await db.run('DELETE FROM push_subscriptions WHERE endpoint = ?', endpoint)
      } else {
        const subscription = pushSubscription(body)
        if (!subscription) throw new HTTPError(400, 'Invalid push subscription.')
        await db.run(
          'INSERT OR REPLACE INTO push_subscriptions VALUES (?, ?)',
          subscription.endpoint,
          JSON.stringify(subscription),
        )
      }
      return { status: 'ok' }
    }
    if (req.method === 'POST' && (path === '/api/auth/signup' || path === '/api/auth/login')) {
      const ip = env.VERCEL
        ? req.headers['x-vercel-forwarded-for']
        : env.TRUST_PROXY === 'true'
          ? req.headers['x-forwarded-for']?.split(',').at(-1)?.trim()
          : null
      rateLimit(authAttempts, ip || req.socket.remoteAddress, 20, 60000)
      const body = await readJSON(req)
      const email = string(body.email, 'Email', 254).toLowerCase()
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new HTTPError(400, 'Enter a valid email address.')
      if (typeof body.password !== 'string' || body.password.length > 128 || body.password.length < 1) {
        throw new HTTPError(400, 'Enter a password between 1 and 128 characters.')
      }
      if (path.endsWith('signup')) {
        const name = string(body.name, 'Name', 40)
        if (body.password.length < minimumPasswordLength) {
          throw new HTTPError(400, `Use at least ${minimumPasswordLength} characters for your password.`)
        }
        const password = await hashPassword(body.password)
        const user = await db.get(
          "INSERT INTO users(email,name,password,role) VALUES (?,?,?,'fan') ON CONFLICT(email) DO NOTHING RETURNING id,email,name,role",
          email,
          name,
          password,
        )
        if (!user) throw new HTTPError(409, 'This email already has an account.')
        return issueSession(user)
      }
      const user = await db.get('SELECT * FROM users WHERE email = ?', email)
      const valid = await passwordMatches(body.password, user?.password || dummyPassword)
      if (!user || !valid) throw new HTTPError(401, 'Email or password is incorrect.')
      return issueSession(user)
    }
    if (req.method === 'POST' && path === '/api/auth/logout') {
      await authenticate(req)
      await db.run('DELETE FROM sessions WHERE token = ?', digest(req.headers.authorization.slice(7)))
      return { status: 'ok' }
    }
    if (req.method === 'GET' && path === '/api/matches') {
      return db.transaction(async (tx) => {
        const state = await currentState(tx)
        const latest = await tx.get(listRecent, 1)
        return { matches: [matchData(state, latest ? pack(latest) : null)] }
      }, 'read')
    }
    const match = /^\/api\/matches\/([^/]+)\/([^/]+)$/.exec(path)
    if (!match || match[1] !== 'demo') throw new HTTPError(404, 'Endpoint or match not found.')
    const action = match[2]
    if (req.method === 'GET') {
      if (action === 'balls')
        return { balls: (await db.all(listAfter, sequence(url.searchParams.get('since')))).map(pack) }
      if (action === 'leaderboard') return { leaderboard: await leaderboard((await currentState()).cycle) }
      if (action === 'chat') return { messages: await getChats() }
      if (action === 'snapshot') {
        const user = await authenticate(req, false)
        return db.transaction(async (tx) => {
          const state = await currentState(tx)
          const balls = (await tx.all(listRecent, 60)).reverse().map(pack)
          const current = matchData(state, balls.at(-1) || null)
          const prediction = current.prediction
          const ownPrediction =
            user &&
            (
              await tx.get(
                'SELECT bucket FROM predictions WHERE user_id = ? AND cycle = ? AND innings = ? AND over = ?',
                user.id,
                prediction.cycle,
                prediction.innings,
                prediction.over,
              )
            )?.bucket
          return {
            match: current,
            balls,
            messages: await getChats(tx),
            leaderboard: await leaderboard(state.cycle, tx),
            ownPrediction: ownPrediction || null,
            summaries: (
              await tx.all(
                'SELECT innings, data FROM highlights WHERE cycle = ? ORDER BY innings',
                state.cycle,
              )
            ).map((row) => ({ innings: row.innings, highlights: JSON.parse(row.data) })),
          }
        }, 'read')
      }
    }
    if (req.method === 'POST') {
      if (action === 'predictions') {
        const user = await authenticate(req)
        const body = await readJSON(req)
        const { innings, over, bucket } = body
        if (
          ![1, 2].includes(innings) ||
          !Number.isInteger(over) ||
          over < 1 ||
          over > oversPerInnings ||
          !buckets.includes(bucket)
        ) {
          throw new HTTPError(400, 'Choose an innings, over and runs bucket.')
        }
        return db.transaction(async (tx) => {
          const target = predictionWindow(await currentState(tx))
          if (body.cycle !== undefined && body.cycle !== target.cycle) {
            throw new HTTPError(409, 'The match has moved on. Refresh your pick.')
          }
          if (!target.open || innings !== target.innings || over !== target.over) {
            throw new HTTPError(409, 'That prediction window is closed.')
          }
          const result = await tx.run(
            'INSERT OR IGNORE INTO predictions(user_id,cycle,innings,over,bucket) VALUES (?,?,?,?,?)',
            user.id,
            target.cycle,
            innings,
            over,
            bucket,
          )
          if (!result.changes) throw new HTTPError(409, 'You already predicted this over.')
          return { prediction: { cycle: target.cycle, innings, over, bucket } }
        })
      }
      if (action === 'chat') {
        const user = await authenticate(req)
        const text = string((await readJSON(req)).text, 'Message', 280)
        await db.transaction(async (tx) => {
          const timestamp = now()
          const attempt = await tx.run(
            `
            INSERT INTO chat_attempts(user_id, at)
            SELECT ?, ? WHERE (SELECT COUNT(*) FROM chat_attempts WHERE user_id = ? AND at > ?) < 5
          `,
            user.id,
            timestamp,
            user.id,
            timestamp - 10000,
          )
          if (!attempt.changes) throw new HTTPError(429, 'Too many requests. Try again in a moment.')
        })
        if (!(await ai.moderation(text))) throw new HTTPError(422, 'That message didn’t pass moderation.')
        const event = await db.transaction(async (tx) => {
          const result = await tx.run(
            'INSERT INTO chats(user_id,text,created_at) VALUES (?,?,?)',
            user.id,
            text,
            now(),
          )
          const message = await tx.get(`${chatSelect} WHERE c.id = ?`, result.lastInsertRowid)
          const event = { type: 'chat', message }
          await storeEvents(tx, [event])
          return event
        })
        announceCommit()
        return { message: event.message }
      }
      if (action === 'ask') {
        const ip = (env.VERCEL && req.headers['x-vercel-forwarded-for']) || req.socket.remoteAddress
        rateLimit(askAttempts, (await authenticate(req, false))?.id || ip, 12, 10000)
        return { answer: await answer(string((await readJSON(req)).question, 'Question', 240)) }
      }
      if (action === 'simulate') {
        if ((await authenticate(req)).role !== 'admin')
          throw new HTTPError(403, 'Administrator access required.')
        return { ball: await advance() }
      }
    }
    throw new HTTPError(404, 'Endpoint not found.')
  }
  const server = createServer(async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; connect-src 'self' ws: wss:; img-src 'self' data:; style-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
    )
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
        res.writeHead(status, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
        })
        res.end(JSON.stringify({ error: status === 500 ? 'Something went wrong.' : error.message }))
      }
    }
  })
  server.on('upgrade', (req, socket, head) => {
    void (async () => {
      const url = new URL(req.url, 'http://localhost')
      if (url.pathname !== '/ws' || url.searchParams.get('matchId') !== 'demo')
        throw new HTTPError(400, 'Unknown match')
      const since = sequence(url.searchParams.get('since'))
      const { seq, eventId } = await db.get(`
        SELECT (SELECT COALESCE(MAX(seq), 0) FROM balls) AS seq,
               (SELECT COALESCE(MAX(id), 0) FROM live_events) AS eventId
      `)
      if (since > seq) throw new HTTPError(400, 'Invalid cursor')
      if (socket.destroyed || closed) return
      hub.handleUpgrade(req, socket, head, (client) => {
        client.on('error', () => client.terminate())
        client.alive = true
        client.on('pong', () => {
          client.alive = true
        })
        client.replaying = true
        client.seq = since
        client.eventCursor = eventId
        void (async () => {
          while (client.readyState === WebSocket.OPEN) {
            if (client.bufferedAmount > 512 * 1024) {
              await new Promise((resolve) => setTimeout(resolve, 25))
              continue
            }
            const rows = await db.all(`${listAfter} LIMIT 128`, client.seq)
            if (!rows.length) {
              // Each live-event cursor starts before the replay. The poller skips any balls already sent.
              send(client, JSON.stringify({ type: 'ready', lastSeq: client.seq }))
              client.replaying = false
              void pollEvents()
              return
            }
            for (const row of rows) {
              send(client, JSON.stringify(pack(row)))
              client.seq = row.seq
            }
          }
        })().catch((error) => {
          logError(error)
          client.terminate()
        })
      })
    })().catch((error) => {
      if (error.status !== 400) logError(error)
      const status = error.status === 400 ? '400 Bad Request' : '503 Service Unavailable'
      if (!socket.destroyed) socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`)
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
  let timer
  let job
  function tick() {
    if (closed) return
    let lastDeliveryTime
    job = advance(undefined, true)
      .then(async (ball) => {
        const latest = ball ?? (await db.get(listRecent, 1).then((row) => row && pack(row)))
        lastDeliveryTime = latest?.createdAt
        if (closed || !db.remote) return
        const unfinished = await db.all(
          'SELECT data FROM balls WHERE commentary IS NULL ORDER BY seq DESC LIMIT 12',
        )
        for (const row of unfinished.reverse()) queueCommentary(JSON.parse(row.data))
      })
      .catch(logError)
      .finally(() => {
        if (closed) return
        const elapsed = Math.max(0, now() - (lastDeliveryTime ?? now()))
        timer = setTimeout(tick, Math.max(25, deliveryInterval - elapsed))
      })
  }
  if (simulator) tick()
  return {
    server,
    advance,
    async close() {
      closed = true
      clearTimeout(timer)
      clearInterval(poller)
      clearInterval(heartbeat)
      clearInterval(cleanup)
      for (const socket of hub.clients) socket.terminate()
      hub.close()
      await new Promise((done) => server.close(done))
      await job
      redis?.close()
      await db.close()
    },
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const app = await createApp()
  const port = Number(process.env.PORT || 3000)
  app.server.listen(port, '0.0.0.0', () => console.log(`Krikbuzz Live listening on :${port}`))
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => {
      void app.close().then(() => process.exit(0))
    })
  }
}
