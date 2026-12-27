# Krikbuzz Live

A mobile-first cricket match centre for a simulated India–Australia exhibition. The demo starts automatically, sends a delivery every 2.5 seconds, and starts a new match after a chase finishes. The delivery sequence keeps increasing across cycles and restarts.

## Run locally

Requires Node.js 22.13 or newer.

```sh
npm ci
cp .env.example .env
npm start
```

Open [localhost:3000](http://localhost:3000). The score and match questions are public. Create a fan account in the interface to post in the chat or save predictions.

### Local test logins

| Role | Email | Password | Setup |
| --- | --- | --- | --- |
| Fan | `fan@example.test` | `test-fan-password` | Register in the local UI or through the signup endpoint |
| Admin | `admin@example.test` | `test-admin-long-password` | Set `ADMIN_EMAIL` and `ADMIN_PASSWORD` in the local `.env` before starting |

These are intentionally public **local test credentials**. Configure a different admin email and a private password on the hosted instance. The admin is created at startup if that email is unregistered. The example values above are also used in the isolated test databases.

### Environment

[.env.example](.env.example) lists settings. Set `AI_API_KEY` in the server environment to enable provider-backed moderation and language selection. The default targets Groq's OpenAI-compatible API. Override `AI_BASE_URL` and `AI_MODEL` for another compatible provider. With a missing or unavailable model, the app uses scorecard commentary, deterministic answers, and a local abuse filter. The local moderation rules have narrower coverage than the provider.

### Tests

```sh
npm test
```

The tests cover the REST contract, role enforcement, sequence and scoring, predictions, chat moderation and rate limits, stored-data grounding, SQLite restart recovery, and WebSocket delivery to 50 concurrent clients. The fan-out test uses a local listener. Measure hosted latency separately after deployment.

## Deploy on Vercel

Import this repository at its root. The included `vercel.mjs` deploys `public/` and routes `/api/*` and `/ws` to a Node Function. Enable Fluid compute if the project has it disabled.

1. Create a **Turso libSQL database**, ideally near the Vercel Function and daemon in Washington, D.C. Connect it through the Vercel Marketplace or add its connection details below. The app creates its tables on startup. [Turso Marketplace integration](https://vercel.com/marketplace/tursocloud/database)
2. Add these variables in **Settings → Environment Variables → Production**. Keep credentials in the dashboard.

   | Variable | Value |
   | --- | --- |
   | `TURSO_DATABASE_URL` | Your Turso database URL |
   | `TURSO_AUTH_TOKEN` | A database token with read and write access |
   | `KRIKBUZZ_ENABLE_DAEMON` | `1` to build and start the production simulator |
   | `ADMIN_EMAIL`, `ADMIN_PASSWORD` | Your private admin credentials. The initial password must be at least 8 characters |
   | `AI_API_KEY` | Your runtime AI provider key |
   | `AI_BASE_URL`, `AI_MODEL` | Optional provider overrides |

3. Redeploy Production. Open **Daemons → simulator** and check that one instance is running. Test the public Vercel URL in an incognito window. `/api/health` should return `{"status":"ok"}` and the scoreboard should advance roughly every 2.5 seconds. Open a second tab to verify chat and live updates.
4. Check the account's compute quota through the end of the evaluation. Vercel Hobby's daemon allowance is 420 GB-hours per month across the team, about 17.5 days for a single 1 GiB instance. An unattended month-long evaluation needs enough capacity beyond that allowance. [Vercel Daemon limits](https://vercel.com/docs/daemons/limits)

The browser frontend can load when database configuration is missing. In that case the backend responds with HTTP 503 and the UI shows its retry state. The daemon starts only after opt-in on a production deployment. If you use a preview database, use separate credentials and run a simulator independently when needed.

### Deploy the single-process version

Run the app on one long-running Node or Docker instance with WebSocket upgrades, TLS, and persistent storage. Set `DB_PATH` to a SQLite file on its persistent volume. The included [Render Blueprint](https://render.com/deploy?repo=https://github.com/shresthjindal28/Krikbuzz) specifies a paid Starter web service and a 2 GB persistent disk. Enter your own AI and admin settings in the provider dashboard. [Render persistent disks](https://render.com/docs/disks)

## API

| Method | Path | Access |
| --- | --- | --- |
| GET | `/api/health` | Public |
| POST | `/api/auth/signup`, `/api/auth/login` | Public |
| POST | `/api/auth/logout` | Bearer token |
| GET | `/api/matches` | Public |
| GET | `/api/matches/demo/balls?since=0` | Public, ascending sequence |
| GET | `/api/matches/demo/snapshot` | Public with optional bearer token for your saved pick |
| GET | `/api/matches/demo/leaderboard` | Public |
| POST | `/api/matches/demo/predictions` | Bearer token |
| GET | `/api/matches/demo/chat` | Public |
| POST | `/api/matches/demo/chat` | Bearer token |
| POST | `/api/matches/demo/ask` | Public |
| POST | `/api/matches/demo/simulate` | Admin |
| WS | `/ws?matchId=demo&since=0` | Public replay and event stream |

A prediction uses `{innings,over,bucket}`. Overs are 1-based and valid buckets are `0-5`, `6-10`, and `11+`. Clients may include a `cycle` to guard against a stale pick across demo loops. Chat uses `{text}` and Ask uses `{question}`. Abuse returns 422 and sending too quickly returns 429.

## Feature status

- M1–M4 implemented and covered by local contract tests.
- M5 realtime chat, rate limits, and a provider moderation option with local fallback.
- M6 async per-ball commentary and bounded scorecard Q&A. A provider credential enables AI selections. All possible numeric answers come from the match database.
- M7 mobile layout, keyboard navigation, live connection feedback, and form error states.
- Three computed highlights per completed innings.
- Offline scorecard after a successful online visit, and voice input on browsers with Speech Recognition.
- Redis multi-instance fan-out and push notifications remain future work.

## AI usage log

- Codex generated and revised the initial implementation, interface, automated tests and documentation.
- Runtime AI optionally picks an approved commentary line and an approved answer, and classifies chat messages for moderation. It receives ball facts or verified answer options for the first two tasks. The app never renders statistics from free-form model text.
- Contract tests exercise model-dependent logic with mock responses. A configured provider still needs hosted verification.

See [ARCHITECTURE.md](ARCHITECTURE.md) for the data model and walkthrough topics.

## Submission text draft

> Krikbuzz Live streams a looping India–Australia match with ball-by-ball scoring, fan predictions, chat, and scorecard Q&A.<br>
> Node.js and WebSockets replay committed deliveries from SQLite locally or Turso on Vercel.<br>
> Next I’d split the simulator from the socket gateways and share events through Postgres and Redis.
