# Architecture

```mermaid
flowchart LR
    Client[Mobile browser] -->|HTML, CSS, JS| Static[Vercel static output]
    Client <-->|REST and WebSocket| API[Node Function]
    Worker[Vercel simulator daemon] -->|Delivery every 2.5s| Engine[Shared cricket reducer]
    API -->|Admin simulation| Engine
    Engine -->|State, ball, settlement and event in one transaction| DB[(Turso libSQL)]
    API <-->|Read API data and handle writes| DB
    DB -->|Ball replay and committed events| API
    Engine -->|Commit notification| Redis[Optional Redis pub/sub]
    Redis -->|Wake gateways| API
    Worker -->|Commentary after the delivery commits| AI[LLM provider]
    Worker -->|Verified commentary event| DB
    API -->|Moderation and approved Q&A choices| AI
```

Local development and the Render Blueprint run the same API, WebSocket hub and simulator together with a SQLite file. Vercel runs the API and socket hub in Functions and keeps the simulator running independently in a single production Daemon. Both parts use Turso because function and daemon filesystems are temporary. The public API and WebSocket paths are identical in both configurations.

## Data model

| Table | Record and invariant |
| --- | --- |
| `users` | Unique normalized email, scrypt password and server-assigned role |
| `sessions` | Hashed bearer-token lookup, user ID and expiry |
| `match_state` | Current simulation state and innings totals |
| `balls` | Global integer sequence, cycle, innings, over, delivery data, score snapshot and nullable commentary |
| `predictions` | One row per fan, cycle, innings and over. Points remain null before settlement |
| `chats` | Moderated text, sender and creation time |
| `highlights` | Three computed notes per completed innings |
| `live_events` | Ordered short-lived outbox for deliveries, commentary, standings, highlights and chat |
| `chat_attempts` | Recent send attempts for the shared rolling rate limit |
| `push_subscriptions` | Browser endpoints and keys for wicket alerts |

## Live scoring and reconnection

The cricket reducer updates runs, wickets, strike and legal-ball count. Wides and no-balls add runs without advancing the legal count. An extra still closes the prediction window for that over. Each delivery transaction writes the updated score, delivery, any settled predictions and the live event. A worker cadence check inside the write transaction prevents two overlapping workers from advancing the same tick during a redeploy. When an innings ends mid-over, that over settles on its actual runs. The next innings starts on the following tick.

A reconnecting browser sends its last applied sequence. The socket server captures a recent-event cursor and replays newer balls from the permanent ball table in order. Once caught up, it sends `ready` and switches to the shared event stream. The initial event cursor predates replay, and the socket discards any ball it has applied already. This covers balls committed during the handoff. A sequence gap detected in the live stream forces a reconnect and replay. The browser refreshes standings, chat and recent commentary from the snapshot after replay.

A commit wakes the local gateway and publishes a notification to Redis when configured. Each gateway reads the ordered outbox once for its active sockets. It also polls every 180 ms to cover lost notifications. The outbox is pruned periodically. Ball history remains available for replay.

## Predictions and moderation

Fans can pick the upcoming over while the current one plays or before the first delivery of the new over arrives. The prediction window check and insert run in one database transaction, and the unique key prevents duplicate picks. Exact matches score 10 points, adjacent buckets score 3 and the remaining bucket scores 0. Each demo cycle starts a new leaderboard.

The database records up to five chat attempts per account per rolling 10 seconds across instances. Text is checked for abuse before persistence and broadcast. The local filter runs before the provider call. The simulator continues while moderation runs.

## AI grounding

- **Commentary** builds two valid lines from the committed delivery. The provider can select an index. Invalid responses and timeouts fall back to an approved line. The worker saves and emits commentary separately from the ball.
- **Ask** recognizes supported questions and computes answers from stored deliveries. The provider can select an approved wording where there are multiple options. Unsupported intents receive a refusal.
- **Innings recap** saves three scorecard facts immediately. The model can reorder them after the delivery commits.
- **Moderation** combines a local abuse filter with optional model classification. Rate-limit accounting happens before the provider call.

## At 100,000 fans

The fan-out loop, socket memory, and network egress become bottlenecks. A burst of reconnects also loads the replay database. The current Redis notifications still cause one database read per active gateway. At higher traffic, publish the committed payloads from the outbox, keep replay durable, and cache recent replay batches. Track commit-to-client latency, replay depth, socket buffer size and reconnect rate.

A Function connection can close at its invocation deadline, so the browser reconnects with its cursor. The Daemon runs independently of visitor traffic and uses a separate Vercel compute allowance.
