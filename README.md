# Krikbuzz Live

A real-time cricket match centre with live WebSocket scoreboards, race-safe ball replay, over-by-over predictions, live leaderboard rankings, moderated fan chat, grounded Ask the Match intelligence, PWA offline support, and continuous demo match simulation.

> **Runtime Note:** This AI Studio deployment executes as a single Node.js v22 + Express + native `ws` + persistent relational SQLite (`node:sqlite`, WAL mode, foreign keys, unique constraints) + in-process Redis-compatible pub/sub/lock/rate-limiter server on port `3000`. Python 3.12 / FastAPI / PostgreSQL / Redis are not installed in this container runtime. All API contracts, database constraints, WebSocket replay guarantees, JWT + bcrypt auth, AI grounding, moderation, and simulator continuity are implemented identically in TypeScript (`server/`).

## Architecture Diagram

```text
+-------------------------------------------------------------------+
|                     React 19 + Vite + PWA Client                  |
|  Match Centre | Predictions | Leaderboard | Chat | Ask | Admin    |
|  (Offline Scorecard Cache + Workbox SW + Wicket Notifications)    |
+-------------------+---------------------------+-------------------+
                    | HTTPS REST /api/*         | WS /ws?matchId=demo&since=N
                    v                           v
+-------------------------------------------------------------------+
|               Express + Native WebSocket Server (server.ts)       |
|  JWT Auth (bcrypt) | Zod Validation | Rate Limiter (5 / 10s)      |
|  Exact API Router  | Race-Safe Replay Broker | Ping/Pong Cleanup  |
+---------+---------------------+-----------------------+-----------+
          |                     |                       |
          v                     v                       v
+-----------------+   +-------------------+   +---------------------+
| Relational DB   |   | Pub/Sub + Lock    |   | AI Provider Layer   |
| (SQLite WAL /   |   | (Redis-interface  |   | Gemini (default) /  |
| Postgres schema)|   |  swap for cluster)|   | Groq / Deterministic|
| Unique seq &    |   | Distributed sim   |   | Fallback            |
| unique preds    |   | lock + sliding    |   | Commentary | Ask    |
|                 |   | window rate limit |   | Moderation | Summary|
+-----------------+   +-------------------+   +---------------------+
          ^
          | 1 ball / 2.5s (independent of visitors)
+---------+---------+
| Match Simulator   |
| demo match cycle  |
+-------------------+
```

## Database Schema

All tables enforce foreign keys, indexes, and critical uniqueness constraints (`server/db.ts`):

- **`users`**: `id`, `name`, `email` (UNIQUE), `password_hash` (bcrypt), `role` (`'fan' | 'admin'`), `created_at`
- **`matches`**: `id`, `name`, `team_a`, `team_b`, `status`, `current_innings`, `total_runs`, `wickets`, `legal_balls`, `target`, `extras_total`, `cycle_number`, `innings_one_score`, `result_summary`, `created_at`, `updated_at`
- **`balls`**: `id`, `match_id`, `seq`, `cycle_number`, `innings`, `over_number`, `ball_number`, `batsman`, `bowler`, `runs_batter`, `extras`, `extra_type`, `total_runs`, `wicket`, `wicket_type`, `is_legal`, `commentary`, `commentary_source`, `score_snapshot`, `overs_snapshot`, `run_rate_snapshot`, `created_at`
  - **Constraint**: `UNIQUE (match_id, seq)`
  - **Indexes**: `(match_id, seq)`, `(match_id, cycle_number, innings, over_number)`
- **`predictions`**: `id`, `user_id`, `match_id`, `cycle_number`, `innings`, `over_number`, `bucket` (`'0-5' | '6-10' | '11+'`), `points`, `actual_runs`, `actual_bucket`, `status` (`'pending' | 'scored'`), `created_at`
  - **Constraint**: `UNIQUE (user_id, match_id, cycle_number, innings, over_number)`
- **`chat_messages`**: `id`, `user_id`, `match_id`, `text`, `moderation_status` (`'approved' | 'flagged' | 'blocked'`), `moderation_reason`, `created_at`
- **`match_events`**: `id`, `match_id`, `cycle_number`, `event_type`, `event_data`, `created_at`

## API Contract

| Method | Endpoint | Auth | Description |
| :--- | :--- | :--- | :--- |
| `GET` | `/api/health` | Public | Returns `{"status":"ok"}` |
| `POST` | `/api/auth/signup` | Public | Creates a `fan` account, returns `{token, user}` |
| `POST` | `/api/auth/login` | Public | Verifies credentials, returns `{token, user}` |
| `GET` | `/api/auth/me` | Bearer JWT | Returns current user + prediction stats + rank |
| `GET` | `/api/auth/admin-status` | Public | Indicates whether initial admin exists |
| `GET` | `/api/matches` | Public | Lists matches including `demo` |
| `GET` | `/api/matches/:id` | Public | Full scoreboard, batting/bowling cards, recent balls, summaries |
| `GET` | `/api/matches/:id/balls?since=0` | Public | Returns `{"balls":[...]}` strictly ordered `seq > since` |
| `GET` | `/api/matches/:id/predictions` | Bearer JWT | User prediction history + next open over lock info |
| `POST` | `/api/matches/:id/predictions` | Bearer JWT | Submits `{innings, over, bucket}`; rejects started overs & duplicates (`409`) |
| `GET` | `/api/matches/:id/leaderboard` | Public | Live rankings with rank change deltas |
| `GET` | `/api/matches/:id/chat` | Public | Recent approved fan chat messages |
| `POST` | `/api/matches/:id/chat` | Bearer JWT | Moderated (`422` if blocked) + rate limited 5 msgs / 10s (`429`) |
| `POST` | `/api/matches/:id/ask` | Public | Grounded Ask the Match Q&A returning `{answer, grounded, intent, source}` |
| `POST` | `/api/matches/:id/simulate` | Admin JWT | Manual ball step or `start`/`pause`/`resume`/`reset_cycle` |
| `GET` | `/api/matches/:id/admin` | Admin JWT | Simulator status, connected WS clients, counts, recent events |
| `GET` | `/api/climate/status` | Public | Live anonymous Amazon S3 connectivity & `ListObjectsV2` check |
| `GET` | `/api/climate/dataset` | Public | CSIRO CAFE60 dataset metadata, attribution & live top-level S3 prefixes |
| `GET` | `/api/climate/objects` | Public | Paginated anonymous S3 object catalog (`limit`, `prefix`, `delimiter`, `continuationToken`, `refresh`) |

## WebSocket Race-Safe Replay Protocol

Endpoint: `WS /ws?matchId=demo&since=0`

1. **Subscribe first**: Connection registers in the active pool in `replaying` phase and subscribes to `match:{matchId}` pub/sub, buffering all arriving live events.
2. **Snapshot boundary**: Queries persisted balls from DB where `seq > since` up to `MAX(seq)` in ascending order.
3. **Ordered replay**: Streams replayed balls sequentially, tracking every emitted sequence number in a per-connection `sentSeqs` set and `lastSentSeq` cursor.
4. **Deduplicated flush**: Sorts buffered live events ascending by `seq` and emits only entries where `seq > lastSentSeq` and not already in `sentSeqs`.
5. **Live streaming**: Transitions to `live` phase with 20-second ping/pong heartbeat cleanup.

## AI Grounding & Safety

- **AI Commentary (`server/ai.ts`)**: Receives **only** the single delivery's outcome (delivery number, runs, extras, wicket status/type). Runs asynchronously after the ball is persisted and broadcast so AI latency never blocks the live scoreboard.
- **Ask the Match (`server/matchQueries.ts`)**: Maps natural-language questions to fixed, validated, parameterized SQL queries. The model only formats verified JSON facts and never generates or executes SQL. Out-of-scope questions explicitly return that stored match data does not contain enough information.
- **Chat Moderation**: Deterministic safety rules run before optional AI classification. Blocked messages return HTTP `422` and are never broadcast. Legitimate cricket banter is allowed.
- **Provider Abstraction**: Supports `GEMINI_API_KEY` (`@google/genai` `ai.interactions.create` with `gemini-helium`), optional `GROQ_API_KEY`, and deterministic fallbacks when unavailable.

## Admin Setup

- **Environment variables** (recommended for production): set `ADMIN_EMAIL`, `ADMIN_PASSWORD`, and `ADMIN_NAME` in the server environment (see `.env.example`). Ordinary `/api/auth/signup` registrations always receive `role: "fan"`.
- The admin account is created only from these environment variables.

## Local Setup & Testing

```bash
# Install dependencies
npm install

# Run full-stack dev server (port 3000) with continuous demo simulator
npm run dev

# Build production frontend bundle
npm run build

# Typecheck
npm run lint

# Run automated unit, API, auth, prediction, moderation, AI grounding & WS replay tests
npm test

# Run 50-client concurrent WebSocket load test
npm run loadtest

# Run live anonymous Amazon S3 connectivity test (CAFE60 bucket, no credentials required)
npm run test:climate-live
```

## AWS CloudWatch Logs Integration

Structured JSON logs are buffered, sanitized for secrets, and shipped in batches to AWS CloudWatch Logs by `server/cloudwatch.ts` using `@aws-sdk/client-cloudwatch-logs`.

### Environment Variables

Set these server-side environment variables (never prefix with `VITE_`):

- `AWS_ACCESS_KEY_ID` — IAM access key ID
- `AWS_SECRET_ACCESS_KEY` — IAM secret access key
- `AWS_REGION` — AWS region (e.g. `ap-south-1`, `us-east-1`)
- `AWS_LOG_GROUP` — Target CloudWatch log group name (e.g. `/krikbuzz-live/prod`)

If any variable is missing or credentials are invalid, the app logs a clear warning locally and continues running normally with console logging (WebSockets, SQLite, simulator, and APIs remain unaffected).

### Logged Events

- **Server lifecycle**: `server_started`, `server_shutdown_started`, `server_unhandled_error`, `server_fatal_startup_error`, `process_unhandled_rejection`, `process_uncaught_exception`, `db_initialized`
- **API & security**: `api_error_response` (4xx/5xx status, method, path, duration — no request bodies or auth headers), `cors_origin_denied`, `auth_signup`, `auth_login_success`, `auth_login_failed`, `chat_rate_limited`, `chat_message_blocked`
- **Match & realtime runtime**: `ws_connected`, `ws_replay_error`, `simulator_started`, `simulator_stopped`, `match_cycle_started`, `over_predictions_scored`, `innings_ended`, `prediction_created`, `ask_match_query`, `admin_simulator_action`, `simulator_step_error`, `commentary_generation_error`, `innings_summary_error`

### Required IAM Permissions

Attach a least-privilege policy to your dedicated IAM user/role:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": [
        "logs:CreateLogGroup",
        "logs:CreateLogStream",
        "logs:PutLogEvents",
        "logs:DescribeLogStreams"
      ],
      "Resource": "arn:aws:logs:<AWS_REGION>:<AWS_ACCOUNT_ID>:log-group:<AWS_LOG_GROUP>:*"
    }
  ]
}
```

If `logs:CreateLogGroup` is omitted because you pre-created the log group, the logger logs a one-time warning and continues creating streams and sending events.

## Amazon S3 Integration — Krikbuzz Climate Insights (CAFE60 Reanalysis)

Krikbuzz Live includes **Krikbuzz Climate Insights**, which reads real object metadata directly from the publicly accessible **CAFE60 Reanalysis** dataset hosted by **CSIRO** on Amazon S3 Open Data—using anonymous HTTPS requests with **no AWS account, IAM user, or access keys required**.

- **AWS Service & Operation**: Amazon S3 REST API `ListObjectsV2` (`GET https://cafe60-reanalysis-dataset-aws-open-data.s3.ap-southeast-2.amazonaws.com/?list-type=2...`)
- **Bucket**: `cafe60-reanalysis-dataset-aws-open-data`
- **Region**: `ap-southeast-2`
- **Bucket ARN**: `arn:aws:s3:::cafe60-reanalysis-dataset-aws-open-data`
- **S3 URI**: `s3://cafe60-reanalysis-dataset-aws-open-data/`
- **Anonymous AWS CLI equivalent**: `aws s3 ls --no-sign-request s3://cafe60-reanalysis-dataset-aws-open-data/`
- **Official Dataset**: <https://registry.opendata.aws/csiro-cafe60/>
- **Documentation**: <https://data.csiro.au/dap/ws/v2/collections/49803/support/4029>
- **Licence**: Creative Commons Attribution-ShareAlike 4.0 International (`CC BY-SA 4.0`)

### How It Works

1. The backend module `server/climate.ts` issues strictly anonymous `GET` requests to the pinned `cafe60-reanalysis-dataset-aws-open-data.s3.ap-southeast-2.amazonaws.com` endpoint (no arbitrary URL fetching / open proxy).
2. Query parameters (`limit` 1–100, relative `prefix`, `delimiter="/"`, `continuationToken`) are validated server-side; invalid parameters return HTTP `400`.
3. XML `ListBucketResult` responses are bounded to `2 MB`, parsed safely with request timeouts (`8s`), and cached in memory (`5 min` for object listings, `60s` for status checks, `10s` for failures) with explicit `?refresh=1` bypass.
4. When filenames match CAFE60's convention (`<variable>.<domain>.<frequency>.CAFE60.<YYYYMMDD>-<YYYYMMDD>.nc`), coverage dates, variable, domain, and frequency are extracted from the key itself—never fabricated.
5. The React view `src/components/ClimateInsightsView.tsx` displays live S3 status, verified dataset metadata, top-level S3 prefixes (`atmos_hybrid/`, `atmos_isobaric/`, `ice/`, `land/`, `ocean/`, `ocean_bgc/`, `ocean_force/`, `ocean_scalar/`), paginated object listings, loading/empty/error/retry states, and direct S3 links.

### Attribution, Ownership & Limitations

- **Ownership transparency**: Krikbuzz Live consumes a publicly accessible Amazon S3 Open Data bucket hosted and managed by CSIRO; this application does not own, administer, or write to the bucket.
- **No binary downloads on the server**: CAFE60 consists of large scientific NetCDF (`.nc`) files (from ~1 MB to ~1.9+ GB per file). The backend only retrieves lightweight XML catalog metadata via `ListObjectsV2` and never downloads or parses multi-gigabyte NetCDF binaries into server memory.
- **Historical climate data only**: CAFE60 is a historical climate reanalysis dataset (published coverage: 1960 to present; updated roughly six-monthly). It is **not** a live weather API and is never presented as current weather or match-day conditions at any cricket venue.
- **No extra AWS services required**: Aside from the optional CloudWatch Logs integration documented above (which degrades gracefully when AWS keys are absent), this Climate Insights feature requires zero environment variables and zero AWS credentials.

## Deploying to Render

1. Create a **Web Service** on Render pointing to this repository.
2. **Runtime**: Node `22` (set `NODE_VERSION=22` if needed).
3. **Build Command**: `npm install && npm run build`
4. **Start Command**: `NODE_ENV=production npm start`
5. **Environment Variables**:
   - `NODE_ENV=production`
   - `PORT=3000` (or let Render inject `PORT`; the server respects `process.env.PORT`)
   - `APP_URL=https://<your-render-service>.onrender.com`
   - `ALLOWED_ORIGINS=https://<your-render-service>.onrender.com`
   - `JWT_SECRET=<strong-random-secret>`
   - `GEMINI_API_KEY=<optional-gemini-key>`
   - `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_REGION`, `AWS_LOG_GROUP`
   - Optional: `ADMIN_EMAIL`, `ADMIN_PASSWORD`, `ADMIN_NAME`, `DATABASE_PATH` (use a Render Persistent Disk path like `/var/data/krikbuzz.db` if you want SQLite persistence across restarts).

## Scaling to 100,000 Concurrent Fans

1. **Multi-node WebSocket fan-out**: Swap the `EventBusAdapter` in `server/pubsub.ts` to Redis Pub/Sub (`ioredis`) or Redis Streams behind an L7 load balancer supporting WebSockets (Cloud Run / NGINX / Envoy).
2. **Primary database**: Migrate the SQL schema in `server/db.ts` directly to managed PostgreSQL with connection pooling (PgBouncer) and read replicas for `/api/matches/:id/balls?since=...` replay bursts.
3. **Single simulator leader**: Run the simulator in a dedicated worker process holding a Redis distributed lease (`SET sim-lock:demo owner NX PX 12000`) so horizontal API scaling never produces duplicate balls.
4. **CDN & Edge caching**: Serve the PWA static shell via CDN and micro-cache `GET /api/matches/demo` for 1s at the edge while pushing real-time deltas over WebSockets.
