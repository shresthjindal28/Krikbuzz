const $ = (id) => document.getElementById(id)
const matchPath = '/api/matches/demo'
const flags = { IND: '🇮🇳', AUS: '🇦🇺' }
const read = (key, fallback = null) => {
  try {
    return JSON.parse(localStorage.getItem(key)) ?? fallback
  } catch {
    return fallback
  }
}
function save(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value))
  } catch {
    /* Storage may be disabled. */
  }
}
let session = read('krikbuzz-account')
const snapshot = read('krikbuzz-score')
let match = snapshot?.match
const balls = new Map((snapshot?.balls || []).map((ball) => [ball.seq, ball]))
let summaries = snapshot?.summaries || []
let latestSeq = match?.lastSeq || 0
const displayedMessages = new Set()
let chosen = null
let ownPick = null
let pickBusy = false
let socket
let reconnect
let attempts = 0
let connection = false
let signup = false
let initialized = false

function node(tag, name, value) {
  const element = document.createElement(tag)
  if (name) element.className = name
  if (value !== undefined) element.textContent = value
  return element
}
async function api(url, { body, auth = true } = {}) {
  const headers = {}
  if (auth && session?.token) headers.Authorization = `Bearer ${session.token}`
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  const response = await fetch(url, {
    method: body === undefined ? 'GET' : 'POST',
    headers,
    body: JSON.stringify(body),
    cache: 'no-store',
  })
  const data = await response.json()
  if (!response.ok)
    throw Object.assign(new Error(data.error || 'Request failed.'), { status: response.status })
  return data
}
function expireSession(error) {
  if (error.status === 401 && session) {
    session = null
    ownPick = null
    save('krikbuzz-account', null)
    renderAccount()
    renderPick()
  }
}

function setConnection(ready, message) {
  connection = ready
  const el = $('connection')
  el.dataset.state = ready ? 'live' : 'weak'
  el.replaceChildren(node('i'), document.createTextNode(ready ? ' Live' : ' Reconnecting'))
  const note = $('network-note')
  note.textContent = ready
    ? ''
    : message || (match ? 'Showing the last score while we reconnect.' : 'Trying to reach the match server…')
  note.hidden = ready
  if (!match && !ready)
    $('feed-list').replaceChildren(node('p', 'empty', 'The feed will load when we reconnect.'))
}

function deliveryLabel(ball) {
  if (ball.wicket) return ['W', 'wicket', 'Wicket']
  if (ball.kind === 'wide') return ['Wd', 'extra', 'Wide']
  if (ball.kind === 'no-ball') return ['Nb', 'extra', 'No-ball']
  return [
    ball.runs ? String(ball.runs) : '•',
    ball.runs >= 4 ? 'boundary' : '',
    `${ball.runs} ${ball.runs === 1 ? 'run' : 'runs'}`,
  ]
}
function recent() {
  return [...balls.values()].sort((first, second) => first.seq - second.seq)
}
function retainScore() {
  for (const ball of recent().slice(0, -60)) balls.delete(ball.seq)
  save('krikbuzz-score', { match, balls: recent(), summaries })
}

function renderScore() {
  if (!match) return
  const latest = match.lastBall
  const primary = match.teams[(latest?.innings || 1) - 1]
  const secondary = match.teams.find((team) => team.code !== primary.code)
  for (const [prefix, team] of [
    ['active', primary],
    ['other', secondary],
  ]) {
    $(`${prefix}-code`).textContent = team.code
    $(`${prefix}-name`).textContent = team.name
    $(`${prefix}-flag`).textContent = flags[team.code]
  }
  $('score').textContent = latest ? `${latest.score.runs}/${latest.score.wickets}` : '0/0'
  $('overs').textContent = `${latest?.score.overs || '0.0'} overs`
  $('run-rate').textContent = latest?.score.runRate || '0.00'
  $('match-status').textContent = latest?.result ? 'MATCH COMPLETE' : 'LIVE MATCH'
  const other = match.inningsScores?.find((item) => item.team === secondary.code)
  $('other-score').textContent = other ? `${other.runs}/${other.wickets}` : 'Yet to bat'
  $('match-situation').textContent =
    latest?.result ||
    (latest?.target
      ? `Australia need ${Math.max(0, latest.target - latest.score.runs)} from ${Math.max(0, match.oversPerInnings * 6 - latest.score.legalBalls)} balls`
      : latest?.inningsEnded
        ? `Innings break · Australia need ${latest.score.runs + 1} to win`
        : 'India batting first')
  $('innings-label').textContent = `Innings ${latest?.innings || 1}`
  $('over-number').textContent = latest ? `Over ${latest.over}` : 'Over 1'
  const overBalls = recent().filter(
    (ball) =>
      latest && ball.cycle === latest.cycle && ball.innings === latest.innings && ball.over === latest.over,
  )
  $('deliveries').replaceChildren(
    ...(overBalls.length
      ? overBalls.map((ball) => {
          const [label, color, title] = deliveryLabel(ball)
          const chip = node('span', `delivery ${color}`, label)
          chip.setAttribute('aria-label', title)
          chip.title = title
          return chip
        })
      : [node('span', 'muted', 'No deliveries yet')]),
  )
  $('over-total').textContent = overBalls.length
    ? `${overBalls.reduce((total, ball) => total + ball.runs, 0)} runs`
    : ''
}

function feedRow(ball) {
  const [label, color, description] = deliveryLabel(ball)
  const row = node('article', 'feed-row')
  row.dataset.seq = ball.seq
  const chip = node('span', `event-ball ${color}`, label)
  chip.setAttribute('aria-hidden', 'true')
  const content = node('div')
  content.append(
    node('strong', '', `${ball.bowler} to ${ball.batter} · ${description}`),
    node(
      'p',
      '',
      ball.commentary ||
        `${ball.team} ${ball.score.runs}/${ball.score.wickets} after ${ball.score.overs} overs.`,
    ),
  )
  row.append(node('span', 'ball-time', ball.delivery), chip, content)
  return row
}
function renderFeed() {
  const rows = recent().slice(-20).reverse().map(feedRow)
  $('feed-list').replaceChildren(
    ...(rows.length ? rows : [node('p', 'empty', 'Waiting for the first ball.')]),
  )
}

function renderSummaries() {
  $('summaries').hidden = !summaries.length
  $('summary-list').replaceChildren(
    ...summaries.map((summary) => {
      const group = node('div')
      const items = node('ul')
      items.append(...summary.highlights.map((item) => node('li', '', item)))
      group.append(node('strong', '', `Innings ${summary.innings}`), items)
      return group
    }),
  )
}

function renderLeaders(entries) {
  if (!entries?.length) {
    $('leader-list').replaceChildren(node('p', 'empty', 'Standings appear after fans make picks.'))
    return
  }
  const table = node('table', 'standings')
  const header = table.createTHead().insertRow()
  for (const name of ['Rank', 'Fan', 'Points']) {
    const cell = node('th', '', name)
    cell.scope = 'col'
    header.append(cell)
  }
  const body = table.createTBody()
  for (const entry of entries) {
    const row = body.insertRow()
    for (const value of [entry.rank, entry.name, entry.points]) row.insertCell().textContent = value
  }
  $('leader-list').replaceChildren(table)
}

function addChat(message) {
  if (displayedMessages.has(message.id)) return
  const list = $('chat-list')
  const atBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 25
  list.querySelector('.empty')?.remove()
  const row = node('article', 'chat-row')
  row.dataset.id = message.id
  const date = new Date(message.createdAt)
  const time = node('time', '', date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }))
  time.dateTime = date.toISOString()
  row.append(node('strong', '', message.name), time, node('p', '', message.text))
  const after = [...list.children].find((item) => Number(item.dataset.id) > message.id)
  list.insertBefore(row, after || null)
  displayedMessages.add(message.id)
  while (list.children.length > 50) {
    displayedMessages.delete(Number(list.firstChild.dataset.id))
    list.firstChild.remove()
  }
  if (atBottom) list.scrollTop = list.scrollHeight
}

function samePrediction(first, second) {
  return (
    first &&
    second &&
    first.cycle === second.cycle &&
    first.innings === second.innings &&
    first.over === second.over
  )
}
function setPrediction(prediction) {
  if (!samePrediction(match.prediction, prediction)) {
    chosen = null
    ownPick = null
    $('pick-status').textContent = ''
  }
  match.prediction = prediction
}
function renderPick() {
  const prediction = match?.prediction
  const button = $('submit-pick')
  const locked = !prediction?.open || !!ownPick
  $('pick-context').textContent = prediction?.open
    ? `Runs in innings ${prediction.innings}, over ${prediction.over}`
    : 'Picks are closed for this over.'
  button.disabled = locked || pickBusy || !chosen
  button.textContent = ownPick ? `Picked ${ownPick} runs` : pickBusy ? 'Saving…' : 'Save pick'
  document.querySelectorAll('[data-bucket]').forEach((bucket) => {
    bucket.disabled = locked || pickBusy
    bucket.setAttribute('aria-pressed', String((ownPick || chosen) === bucket.dataset.bucket))
  })
}

function applySnapshot(data, fresh = false, sameAccount = true) {
  if (!match || fresh || data.match.lastSeq >= latestSeq) {
    if (match && !samePrediction(match.prediction, data.match.prediction)) chosen = null
    match = data.match
    latestSeq = match.lastSeq
    if (sameAccount) ownPick = data.ownPrediction
    if (fresh) balls.clear()
    summaries = data.summaries
    renderLeaders(data.leaderboard)
  }
  for (const ball of data.balls) {
    if (ball.seq <= latestSeq || fresh) {
      balls.set(ball.seq, {
        ...balls.get(ball.seq),
        ...ball,
        commentary: ball.commentary || balls.get(ball.seq)?.commentary,
      })
    }
  }
  if (!data.messages.length && !displayedMessages.size)
    $('chat-list').replaceChildren(node('p', 'empty', 'No messages yet.'))
  data.messages.forEach(addChat)
  renderScore()
  renderFeed()
  renderPick()
  renderSummaries()
  retainScore()
}

function handleEvent(event) {
  if (event.type === 'ball') {
    if (event.seq <= latestSeq) return
    if (event.seq !== latestSeq + 1) {
      socket?.close()
      return
    }
    if (event.cycle !== match.cycle) {
      match.inningsScores = []
      summaries = []
      renderSummaries()
    }
    if (event.inningsEnded)
      match.inningsScores = [...match.inningsScores, { team: event.team, ...event.score }]
    match = { ...match, lastBall: event, lastSeq: event.seq, cycle: event.cycle, complete: !!event.result }
    if (event.prediction) setPrediction(event.prediction)
    latestSeq = event.seq
    balls.set(event.seq, event)
    retainScore()
    renderScore()
    const feed = $('feed-list')
    const scrolled = feed.scrollTop
    const before = feed.scrollHeight
    feed.querySelector('.empty')?.remove()
    const row = feedRow(event)
    feed.prepend(row)
    if (scrolled > 8) feed.scrollTop = Math.max(scrolled, scrolled + feed.scrollHeight - before)
    while (feed.children.length > 20) feed.lastElementChild.remove()
    renderPick()
  } else if (event.type === 'commentary') {
    const ball = balls.get(event.seq)
    if (ball) {
      ball.commentary = event.text
      ball.commentarySource = event.source
      const line = $('feed-list').querySelector(`[data-seq="${event.seq}"] p`)
      if (line) line.textContent = event.text
      retainScore()
    }
  } else if (event.type === 'chat') {
    addChat(event.message)
  } else if (event.type === 'leaderboard') {
    renderLeaders(event.leaderboard)
  } else if (event.type === 'summary' && event.cycle === match.cycle) {
    summaries = [...summaries.filter((item) => item.innings !== event.innings), event].sort(
      (a, b) => a.innings - b.innings,
    )
    renderSummaries()
    retainScore()
  }
}

async function refresh(fresh = false) {
  const token = session?.token
  const data = await api(`${matchPath}/snapshot`)
  applySnapshot(data, fresh, token === session?.token)
}

function scheduleConnect() {
  clearTimeout(reconnect)
  reconnect = setTimeout(start, Math.min(7000, 500 * 2 ** attempts++))
}
function connect() {
  const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:'
  const ws = new WebSocket(`${protocol}//${location.host}/ws?matchId=demo&since=${latestSeq}`)
  socket = ws
  let receivedReady = false
  const watchdog = setTimeout(() => ws.close(), 10000)
  ws.onmessage = ({ data }) => {
    if (socket !== ws) return
    const event = JSON.parse(data)
    if (event.type === 'ready') {
      receivedReady = true
      clearTimeout(watchdog)
      attempts = 0
      setConnection(true)
      void refresh().catch(() => {})
    } else handleEvent(event)
  }
  ws.onclose = () => {
    clearTimeout(watchdog)
    if (socket !== ws) return
    socket = null
    if (!receivedReady && attempts >= 2) initialized = false
    setConnection(false)
    scheduleConnect()
  }
}
let starting = false
async function start() {
  if (socket || starting) return
  starting = true
  try {
    if (!initialized) {
      await refresh(true)
      initialized = true
    }
    connect()
  } catch {
    setConnection(false)
    scheduleConnect()
  } finally {
    starting = false
  }
}

function renderAccount() {
  $('account').textContent = session?.user.name || 'Sign in'
}
function authMode(create = false) {
  signup = create
  const signedIn = !!session
  $('auth-title').textContent = signedIn ? session.user.name : create ? 'Create an account' : 'Sign in'
  $('auth-form').hidden = signedIn
  $('sign-out').hidden = !signedIn
  $('name-field').hidden = !create
  $('name').required = create
  $('password').autocomplete = create ? 'new-password' : 'current-password'
  $('password').minLength = create ? 8 : 1
  $('auth-submit').textContent = create ? 'Create account' : 'Sign in'
  $('auth-switch').hidden = signedIn
  $('auth-switch').textContent = create ? 'Already have an account? Sign in' : 'Create an account'
  $('auth-status').textContent = ''
}
function openAuth() {
  authMode()
  $('auth-dialog').showModal()
}
$('account').addEventListener('click', openAuth)
$('close-auth').addEventListener('click', () => $('auth-dialog').close())
$('auth-switch').addEventListener('click', () => authMode(!signup))
$('sign-out').addEventListener('click', () => {
  void api('/api/auth/logout', { body: {} }).catch(() => {})
  session = null
  ownPick = null
  chosen = null
  save('krikbuzz-account', null)
  $('auth-dialog').close()
  renderAccount()
  renderPick()
})
$('auth-form').addEventListener('submit', async (event) => {
  event.preventDefault()
  const submit = $('auth-submit')
  submit.disabled = true
  $('auth-status').textContent = signup ? 'Creating your account…' : 'Signing in…'
  try {
    session = await api(`/api/auth/${signup ? 'signup' : 'login'}`, {
      body: { name: $('name').value, email: $('email').value, password: $('password').value },
      auth: false,
    })
    save('krikbuzz-account', session)
    $('auth-form').reset()
    $('auth-dialog').close()
    renderAccount()
    void refresh().catch(() => {})
  } catch (error) {
    $('auth-status').textContent = error.message
  } finally {
    submit.disabled = false
  }
})
document.querySelectorAll('[data-bucket]').forEach((bucket) =>
  bucket.addEventListener('click', () => {
    chosen = bucket.dataset.bucket
    $('pick-status').textContent = ''
    renderPick()
  }),
)
$('submit-pick').addEventListener('click', async () => {
  if (!session) return openAuth()
  if (!match?.prediction.open || !chosen) return
  const prediction = { ...match.prediction, bucket: chosen }
  pickBusy = true
  renderPick()
  try {
    await api(`${matchPath}/predictions`, { body: prediction })
    if (samePrediction(prediction, match.prediction)) {
      ownPick = prediction.bucket
      $('pick-status').textContent = 'Prediction saved.'
    }
  } catch (error) {
    expireSession(error)
    $('pick-status').textContent = error.message
    if (error.status === 409) void refresh().catch(() => {})
  } finally {
    pickBusy = false
    renderPick()
  }
})

$('chat-form').addEventListener('submit', async (event) => {
  event.preventDefault()
  if (!session) return openAuth()
  const input = $('chat-input')
  const send = event.submitter
  send.disabled = true
  $('chat-status').textContent = 'Sending…'
  try {
    const { message } = await api(`${matchPath}/chat`, { body: { text: input.value } })
    addChat(message)
    input.value = ''
    $('chat-status').textContent = ''
  } catch (error) {
    expireSession(error)
    $('chat-status').textContent = error.message
  } finally {
    send.disabled = false
  }
})

let askId = 0
async function ask(question) {
  const id = ++askId
  const answer = $('ask-answer')
  answer.hidden = false
  answer.textContent = 'Checking the scorecard…'
  try {
    const data = await api(`${matchPath}/ask`, { body: { question } })
    if (id === askId) answer.textContent = data.answer
  } catch (error) {
    if (id === askId) answer.textContent = error.message
  }
}
$('ask-form').addEventListener('submit', (event) => {
  event.preventDefault()
  void ask($('ask-input').value)
})
document.querySelectorAll('[data-question]').forEach((button) =>
  button.addEventListener('click', () => {
    $('ask-input').value = button.dataset.question
    void ask(button.dataset.question)
  }),
)

const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition
if (SpeechRecognition) {
  const voice = $('voice')
  voice.hidden = false
  voice.addEventListener('click', () => {
    const recognition = new SpeechRecognition()
    recognition.lang = 'en-IN'
    voice.disabled = true
    voice.textContent = 'Listening…'
    recognition.onresult = (event) => {
      $('ask-input').value = event.results[0][0].transcript
      void ask($('ask-input').value)
    }
    recognition.onerror = () => {
      $('ask-answer').hidden = false
      $('ask-answer').textContent = 'Voice input is unavailable. You can type your question.'
    }
    recognition.onend = () => {
      voice.disabled = false
      voice.textContent = 'Use microphone'
    }
    try {
      recognition.start()
    } catch {
      recognition.onerror()
      recognition.onend()
    }
  })
}

window.addEventListener('online', () => {
  clearTimeout(reconnect)
  void start()
})
window.addEventListener('offline', () => {
  if (connection) setConnection(false, 'Offline. Showing the last available score.')
  socket?.close()
})

async function setupWicketAlerts(registration) {
  if (!('PushManager' in window) || !('Notification' in window)) return
  const { publicKey } = await api('/api/push', { auth: false })
  if (!publicKey) return

  const button = $('wicket-alerts')
  const status = $('alert-status')
  let subscription = await registration.pushManager.getSubscription()
  button.setAttribute('aria-pressed', String(Boolean(subscription)))
  button.hidden = false

  button.addEventListener('click', async () => {
    button.disabled = true
    status.textContent = ''
    try {
      if (subscription) {
        await api('/api/push', { body: { unsubscribe: true, endpoint: subscription.endpoint }, auth: false })
        await subscription.unsubscribe()
        subscription = null
        status.textContent = 'Wicket alerts are off.'
      } else {
        if ((await Notification.requestPermission()) !== 'granted') {
          status.textContent = 'Allow notifications in your browser to get wicket alerts.'
          return
        }
        const pending = await registration.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: publicKey,
        })
        try {
          await api('/api/push', { body: pending.toJSON(), auth: false })
          subscription = pending
        } catch (error) {
          await pending.unsubscribe()
          throw error
        }
        status.textContent = 'Wicket alerts are on.'
      }
    } catch {
      status.textContent = 'Could not change wicket alerts. Try again.'
    } finally {
      button.setAttribute('aria-pressed', String(Boolean(subscription)))
      button.disabled = false
    }
  })
}

if ('serviceWorker' in navigator) {
  void navigator.serviceWorker
    .register('/sw.js')
    .then(() => navigator.serviceWorker.ready)
    .then(setupWicketAlerts)
    .catch(() => {})
}
renderAccount()
renderPick()
if (match) {
  renderScore()
  renderFeed()
  renderSummaries()
}
void start()
