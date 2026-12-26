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

## Deploy

Use one long-running Node or Docker instance with WebSocket upgrades, TLS, and persistent storage. Set `DB_PATH` to a file on the mounted volume. Keep the process running for the whole evaluation period.

The included [Render Blueprint](https://render.com/deploy?repo=https://github.com/shresthjindal28/Krikbuzz) specifies a **paid** Starter web service and a 2 GB persistent disk. Enter your own AI and admin settings in the provider dashboard. Confirm current service and disk charges before deploying. A temporary instance with an ephemeral filesystem loses match history and accounts after a restart. [Render persistent disks](https://render.com/docs/disks)

After deployment, open the public URL in an incognito window and verify that the match advances, signup works, and the experience recovers after reconnecting. Test the exact live URL before entering it in the competition form.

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
> Node.js, SQLite and WebSockets commit every delivery before broadcast and replay missed balls in sequence.<br>
> Next I’d split the simulator from the socket gateways and share events through Postgres and Redis.
