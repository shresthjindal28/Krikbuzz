export const teams = [
  {
    code: 'IND',
    name: 'India',
    color: '#ff9345',
    players: [
      'Yashasvi Jaiswal',
      'Shubman Gill',
      'Suryakumar Yadav',
      'Sanju Samson',
      'Hardik Pandya',
      'Rinku Singh',
      'Axar Patel',
      'Washington Sundar',
      'Kuldeep Yadav',
      'Arshdeep Singh',
      'Jasprit Bumrah',
    ],
  },
  {
    code: 'AUS',
    name: 'Australia',
    color: '#f4ca57',
    players: [
      'Travis Head',
      'Mitchell Marsh',
      'Glenn Maxwell',
      'Josh Inglis',
      'Tim David',
      'Marcus Stoinis',
      'Cameron Green',
      'Pat Cummins',
      'Mitchell Starc',
      'Adam Zampa',
      'Josh Hazlewood',
    ],
  },
]
export const oversPerInnings = 6
export const buckets = ['0-5', '6-10', '11+']
export const overBucket = (runs) => (runs <= 5 ? '0-5' : runs <= 10 ? '6-10' : '11+')
export function predictionPoints(predicted, actual) {
  const distance = Math.abs(buckets.indexOf(predicted) - buckets.indexOf(actual))
  return distance === 0 ? 10 : distance === 1 ? 3 : 0
}
export const overs = (legal) => `${Math.floor(legal / 6)}.${legal % 6}`
export const runRate = (runs, legal) => (legal ? ((runs * 6) / legal).toFixed(2) : '0.00')

export function newMatch(cycle) {
  return {
    cycle,
    innings: 1,
    runs: 0,
    wickets: 0,
    legal: 0,
    overRuns: 0,
    overStarted: false,
    striker: 0,
    partner: 1,
    nextBatter: 2,
    target: null,
    complete: false,
    inningsScores: [],
  }
}

export function nextPosition(state) {
  if (state.complete) return { cycle: state.cycle + 1, innings: 1, over: 1, open: true }
  return {
    cycle: state.cycle,
    innings: state.innings,
    over: Math.floor(state.legal / 6) + 1,
    open: !state.overStarted,
  }
}

export function applyDelivery(previous, outcome, seq, time) {
  const state = previous.complete ? newMatch(previous.cycle + 1) : { ...previous }
  const position = nextPosition(state)
  const team = teams[state.innings - 1]
  const batter = team.players[state.striker]
  const bowler = teams[2 - state.innings].players[10 - ((position.over - 1) % 5)]
  const { kind, runs } = outcome
  const legal = kind !== 'wide' && kind !== 'no-ball'
  const wicket = kind === 'wicket'
  const batterRuns = kind === 'no-ball' ? runs - 1 : legal ? runs : 0
  state.runs += runs
  state.overRuns += runs
  state.overStarted = true
  if (legal) state.legal++
  if (wicket) {
    state.wickets++
    if (state.nextBatter < team.players.length) state.striker = state.nextBatter++
  } else if (batterRuns % 2) {
    const striker = state.striker
    state.striker = state.partner
    state.partner = striker
  }
  const overEnded = legal && state.legal % 6 === 0
  const inningsEnded =
    state.wickets === 10 ||
    state.legal === oversPerInnings * 6 ||
    (state.target !== null && state.runs >= state.target)
  const score = {
    runs: state.runs,
    wickets: state.wickets,
    legalBalls: state.legal,
    overs: overs(state.legal),
    runRate: runRate(state.runs, state.legal),
  }
  const ball = {
    type: 'ball',
    matchId: 'demo',
    seq,
    cycle: state.cycle,
    innings: state.innings,
    over: position.over,
    delivery: `${position.over - 1}.${previous.complete ? 1 : (previous.legal % 6) + 1}`,
    kind,
    runs,
    batterRuns,
    legal,
    wicket,
    batter,
    bowler,
    team: team.code,
    score,
    target: state.target,
    overEnded,
    inningsEnded,
    createdAt: time,
  }
  const settledRuns = overEnded || inningsEnded ? state.overRuns : null
  if (overEnded) {
    const striker = state.striker
    state.striker = state.partner
    state.partner = striker
    state.overRuns = 0
    state.overStarted = false
  }
  if (inningsEnded) {
    state.inningsScores = [...state.inningsScores, { team: team.code, ...score }]
    if (state.innings === 1) {
      Object.assign(state, {
        innings: 2,
        target: state.runs + 1,
        runs: 0,
        wickets: 0,
        legal: 0,
        overRuns: 0,
        overStarted: false,
        striker: 0,
        partner: 1,
        nextBatter: 2,
      })
    } else {
      state.complete = true
      const first = state.inningsScores[0]
      if (state.runs === first.runs) ball.result = 'Match tied'
      else if (state.runs > first.runs) ball.result = `Australia won by ${10 - state.wickets} wickets`
      else ball.result = `India won by ${first.runs - state.runs} runs`
    }
  }
  return { state, ball, settledRuns }
}

export function randomDelivery(random = Math.random) {
  const pick = random()
  if (pick < 0.045) return { kind: 'wide', runs: 1 }
  if (pick < 0.065) return { kind: 'no-ball', runs: 1 }
  if (pick < 0.12) return { kind: 'wicket', runs: 0 }
  const runs = pick < 0.35 ? 0 : pick < 0.67 ? 1 : pick < 0.79 ? 2 : pick < 0.82 ? 3 : pick < 0.94 ? 4 : 6
  return { kind: 'runs', runs }
}
