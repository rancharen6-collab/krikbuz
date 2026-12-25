# Krikbuzz Live

A mobile-first cricket match centre with a live scoreboard, replayable ball feed, fan predictions, chat, leaderboard, and match-grounded Q&A.

## Run locally

Requires Node.js 22.13 or newer (`node:sqlite` is used for persistent storage).

```sh
npm install
```

Copy `.env.example` to `.env` and replace the `JWT_SECRET` placeholder with a unique random secret of at least 32 characters. Keep `.env` private; Git ignores it. Generate a secret in Windows PowerShell with:

```powershell
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

Start the API and frontend in separate terminals:

```sh
npm start
```

```sh
npm run dev
```

Vite serves the client at `http://localhost:5173` and proxies `/api` and `/ws` to the API. To run the production build:

```sh
npm run build
npm start
```

The API serves the built client from port 3000. SQLite is stored in `data/krikbuzz.sqlite`; set `DATA_DIR` to persist it elsewhere.

## API and realtime

- `GET /api/health` returns `{ "status": "ok" }`.
- `POST /api/auth/signup` and `/api/auth/login` return a bearer token and user. Passwords use scrypt. New accounts are fans; set `ADMIN_EMAIL` before signup to provision that address as admin. The server requires `JWT_SECRET` to be a random value of at least 32 characters in every environment.
- `GET /api/matches` returns scorecards. `GET /api/matches/:id/balls?since=<seq>` returns all later deliveries in ascending sequence.
- `ws://host/ws?matchId=demo&since=<seq>` replays all missed balls before registering the connection for live deliveries.
- Authenticated fans can submit one prediction per over before its first ball, and send chat messages. Moderation rejects abusive messages with HTTP 422; chat is limited to 5 messages per user per 10 seconds.
- `POST /api/matches/:id/simulate` requires an admin bearer token.
- Ask Match reads the stored teams, score, batter totals, and latest delivery. Questions without a supported stored answer receive a refusal rather than a guessed statistic.

The demo match continuously records one legal delivery every three seconds. Score, wickets, overs, and run rate are calculated from stored deliveries. Commentary is immediately available from delivery facts; an optional OpenAI-compatible chat-completions provider can refine it asynchronously with `LLM_BASE_URL`, `LLM_API_KEY`, and `LLM_MODEL`. Provider failure never delays the feed.

## Scale notes

The included hub is single-process. For multi-instance fan-out, publish sequenced ball and chat events through Redis pub/sub, and use shared durable storage (Postgres is a natural next step). At 100,000 concurrent fans, the first constraints will be connection memory and per-process fan-out; horizontally scaled WebSocket gateways, Redis/Kafka distribution, backpressure, and load testing are needed. Durable seq-based replay remains the recovery path.

## Tests

```sh
npm test
npm run build
```
