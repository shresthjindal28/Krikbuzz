# Architecture

```mermaid
flowchart LR
    Fan[Mobile web client] -->|HTTP JSON| API[Node HTTP API]
    Fan <-->|WebSocket and sequence cursor| Hub[WebSocket hub]
    Clock[2.5-second simulator] --> Engine[Cricket rules]
    API -->|Admin only| Engine
    Engine -->|One write transaction| Store[(SQLite WAL)]
    Engine -->|After commit| Hub
    Hub -->|Ordered replay| Store
    API <-->|Auth, predictions, chat, questions| Store
    Engine -->|After broadcast| Queue[Async commentary queue]
    Queue --> AI[Optional LLM]
    Queue -->|Save verified line| Store
    Queue -->|Commentary update| Hub
    API -->|Moderation and approved Q&A choices| AI
```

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

## Live scoring and reconnection

The cricket reducer updates runs, wickets, strike and legal-ball count. Wides and no-balls add runs without advancing the legal count, and even an extra closes the prediction window for the active over. Every delivery persists the updated score and settles any finished over in a single transaction. When an innings ends mid-over, that over settles on its actual runs. Predictions for unreachable overs are removed. The next innings starts on the following tick.

The client tracks the last applied sequence. On reconnect it sends that cursor. The hub reads committed rows in ordered batches while keeping the socket out of live fan-out. When the replay cursor equals the last committed sequence, the hub queues `ready` and enrolls that socket in live delivery in the same event-loop turn. A delivery committed while replay runs remains in SQLite and is picked up by the next batch. Clients can also query `GET /api/matches/demo/balls?since=...`. The browser refreshes standings, chat and commentary from the snapshot after replay.

## Predictions and moderation

Fans can pick the upcoming over while the current one plays or before the first delivery of the new over arrives. A server-side window check and the SQLite unique key prevent stale writes and duplicates. Exact matches score 10 points, adjacent buckets 3 and the remaining bucket 0. A new demo cycle starts a new leaderboard.

Chat limits each account to five attempts per rolling 10 seconds within the server process. Text is checked for abuse before persistence and broadcast. The local filter still runs if the model is unavailable. Chat is inserted only after moderation returns; the simulator never waits for it.

## AI grounding

- **Commentary** builds two valid lines from the committed delivery. The provider can select an index. Invalid responses and timeouts fall back to an approved line. Commentary updates are saved and sent separately from the ball.
- **Ask** recognizes supported questions and computes answers from stored deliveries. The provider can select an approved wording where there are multiple options. Unsupported intents receive a refusal.
- **Moderation** combines a local abuse filter with an optional model classification. Message text is treated as untrusted input. Rate-limit accounting happens before the provider call.

## At 100,000 fans

The fan-out loop, socket memory and network egress would become bottlenecks on one Node process. A burst of reconnects would also load the replay database. Move the simulator to a single worker, store deliveries in Postgres, and publish committed sequences through a transactional outbox. Use Redis pub/sub to fan out to multiple gateways, and retain ordered replay from the database or a stream that supports cursor reads. Put rate limits in shared storage, reuse each serialized event across connections, and cache recent replay batches. Track time from commit to socket send, replay depth, buffered bytes and reconnect rate.

For this project, one process keeps the write ordering simple. SQLite survives restarts on a mounted volume. The current deployment plan includes one instance and can briefly disconnect clients on restart or replacement.
