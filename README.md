# Krikbuzz Live

Follow a six-over India–Australia demo, pick the runs in the next over and chat while it plays. The simulator bowls roughly every 2.5 seconds. After the chase, a fresh match starts with the next delivery number.

## Run locally

Requires Node.js 22.13 or newer.

```sh
npm ci
cp -n .env.example .env
npm start
```

Open [localhost:3000](http://localhost:3000). The score and match questions are public. Create a fan account in the interface to post in the chat or save predictions.

### Local test logins

| Role | Email | Password | Setup |
| --- | --- | --- | --- |
| Fan | `fan@example.test` | `test-fan-password` | Register in the local UI or through the signup endpoint |
| Admin | `admin@example.test` | `test-admin-long-password` | Set `ADMIN_EMAIL` and `ADMIN_PASSWORD` in the local `.env` before starting |

Use these credentials for local testing. For deployment, set your own admin email and password in the hosting dashboard. Startup creates the admin if that email is available.

### Environment

Set `AI_API_KEY` for Groq, or set `AI_BASE_URL` and `AI_MODEL` to use another OpenAI-compatible provider. The app falls back to scorecard commentary, scorecard answers and a local abuse filter when the provider is unavailable. All server settings are listed in [.env.example](.env.example).

### Tests

```sh
npm test
```

The suite checks auth, scoring, prediction locks, chat moderation, persistence, the 2.5-second simulator, and ordered replay to 50 simultaneous local WebSocket clients. It also checks two gateways sharing a database, the model response rules, and wicket push with a test sender.

To include a real Redis broker in the two-gateway test, start Redis locally and run:

```sh
TEST_REDIS_URL=redis://127.0.0.1:6379 npm test
```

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
4. Check the account’s daemon compute quota for the evaluation period. [Vercel Daemon limits](https://vercel.com/docs/daemons/limits)

The browser frontend can load when database configuration is missing. In that case the backend responds with HTTP 503 and the UI shows its retry state. The daemon starts only after opt-in on a production deployment. If you use a preview database, use separate credentials and run a simulator independently when needed.

### Deploy the single-process version

Run the app on one long-running Node or Docker instance with WebSocket upgrades, TLS, and persistent storage. Set `DB_PATH` to a SQLite file on its persistent volume. The included [Render Blueprint](https://render.com/deploy?repo=https://github.com/shresthjindal28/Krikbuzz) specifies a paid Starter web service and a 2 GB persistent disk. Enter your own AI and admin settings in the provider dashboard. [Render persistent disks](https://render.com/docs/disks)

### Redis and wicket alerts

For two long-running gateways, point both at the same database and set the same `REDIS_URL` on both. Run the simulator on one process and set `SIMULATOR=false` on the other. For a same-machine test, both processes can use the same SQLite file with different `PORT` values. Across hosts, use a shared Turso database. Redis tells gateways when to read the committed events. Gateways also poll the event table and replay missed deliveries by sequence.

To enable wicket alerts, generate VAPID keys with `npx web-push generate-vapid-keys`. Set `PUSH_PUBLIC_KEY`, `PUSH_PRIVATE_KEY`, and `PUSH_SUBJECT` (a contact address such as `mailto:alerts@example.com`) on the server and simulator. On HTTPS or localhost, fans can opt in with **Wicket alerts** when their browser supports it. Voice input appears when the browser provides speech recognition. The offline scorecard shows the last saved score after a successful visit.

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

## AI usage log

- Codex generated and revised the initial implementation, interface, automated tests and documentation.
- Runtime AI chooses a commentary line or scorecard answer, orders the three innings highlights and classifies chat messages for moderation. The app renders its own verified match facts.
- Contract tests exercise model-dependent logic with mock responses. Measure latency on the final public URL before submitting.

See [ARCHITECTURE.md](ARCHITECTURE.md) for the data model and walkthrough topics.

## Submission text draft

> Krikbuzz Live streams a looping India–Australia match with ball-by-ball scoring, fan predictions, chat, and scorecard Q&A.<br>
> Node.js and WebSockets replay committed deliveries from SQLite locally or Turso on Vercel.<br>
> Redis can wake multiple socket gateways. Missed deliveries still come from the database.
