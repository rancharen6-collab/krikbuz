import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "node:http";
import express from "express";
import { WebSocketServer, WebSocket } from "ws";

const here = path.dirname(fileURLToPath(import.meta.url));
const dataDir = path.resolve(process.env.DATA_DIR ?? path.join(here, "data"));
fs.mkdirSync(dataDir, { recursive: true });
const db = new (await import("node:sqlite")).DatabaseSync(path.join(dataDir, "krikbuzz.sqlite"));
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY, email TEXT NOT NULL UNIQUE COLLATE NOCASE,
    name TEXT NOT NULL, password_hash TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'fan',
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS matches (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, home TEXT NOT NULL, away TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'LIVE', venue TEXT NOT NULL, innings INTEGER NOT NULL DEFAULT 1
  );
  CREATE TABLE IF NOT EXISTS balls (
    seq INTEGER PRIMARY KEY AUTOINCREMENT, match_id TEXT NOT NULL REFERENCES matches(id),
    innings INTEGER NOT NULL, over_number INTEGER NOT NULL, ball_number INTEGER NOT NULL,
    batter TEXT NOT NULL, bowler TEXT NOT NULL, runs INTEGER NOT NULL, extras INTEGER NOT NULL DEFAULT 0,
    wicket INTEGER NOT NULL DEFAULT 0, legal INTEGER NOT NULL DEFAULT 1,
    commentary TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE INDEX IF NOT EXISTS balls_match_seq ON balls(match_id, seq);
  CREATE TABLE IF NOT EXISTS predictions (
    id INTEGER PRIMARY KEY, match_id TEXT NOT NULL REFERENCES matches(id),
    user_id INTEGER NOT NULL REFERENCES users(id), innings INTEGER NOT NULL,
    over_number INTEGER NOT NULL, bucket TEXT NOT NULL, points INTEGER NOT NULL DEFAULT 0,
    UNIQUE(match_id, user_id, innings, over_number)
  );
  CREATE TABLE IF NOT EXISTS chat (
    id INTEGER PRIMARY KEY, match_id TEXT NOT NULL REFERENCES matches(id),
    user_id INTEGER NOT NULL REFERENCES users(id), name TEXT NOT NULL, text TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
`);
db.prepare(`INSERT OR IGNORE INTO matches (id,name,home,away,venue) VALUES
 ('demo','India vs Australia · 3rd T20I','India','Australia','Eden Gardens, Kolkata')`).run();

const app = express();

// Allow the deployed Netlify frontend to call this Render API.
const allowedOrigins = new Set([
  process.env.FRONTEND_ORIGIN,
  "http://localhost:5173"
].filter(Boolean));
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin && allowedOrigins.has(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type,Authorization");
  }
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});
app.use(express.json({ limit: "32kb" }));
const server = createServer(app);
const wss = new WebSocketServer({ noServer: true });
const clientsByMatch = new Map();
const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET || JWT_SECRET.length < 32) {
  throw new Error("Set JWT_SECRET to a random value of at least 32 characters in your .env file or deployment environment.");
}
const ADMIN_EMAIL = process.env.ADMIN_EMAIL?.toLowerCase();
const PORT = Number(process.env.PORT ?? 3000);

function b64(value) {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}
function issueToken(user) {
  const head = b64({ alg: "HS256", typ: "JWT" });
  const body = b64({ sub: user.id, role: user.role, exp: Math.floor(Date.now() / 1000) + 60 * 60 * 24 * 7 });
  const sig = crypto.createHmac("sha256", JWT_SECRET).update(`${head}.${body}`).digest("base64url");
  return `${head}.${body}.${sig}`;
}
function verifyToken(token) {
  const [head, body, signature] = (token ?? "").split(".");
  if (!head || !body || !signature) return null;
  const expected = crypto.createHmac("sha256", JWT_SECRET).update(`${head}.${body}`).digest();
  let actual;
  try { actual = Buffer.from(signature, "base64url"); } catch { return null; }
  if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) return null;
  try {
    const claims = JSON.parse(Buffer.from(body, "base64url").toString());
    if (claims.exp < Date.now() / 1000) return null;
    const user = db.prepare("SELECT id,email,name,role FROM users WHERE id=?").get(claims.sub);
    return user ?? null;
  } catch { return null; }
}
function auth(required = true) {
  return (req, res, next) => {
    const user = verifyToken(req.get("authorization")?.replace(/^Bearer\s+/i, ""));
    if (!user && required) return res.status(401).json({ error: "Sign in to continue." });
    req.user = user;
    next();
  };
}
function sendError(res, status, error) {
  return res.status(status).json({ error });
}
function broadcast(matchId, message) {
  const clients = clientsByMatch.get(matchId);
  if (!clients) return;
  const payload = JSON.stringify(message);
  for (const client of clients) {
    if (client.readyState === WebSocket.OPEN) client.send(payload);
  }
}
function legalBallCount(matchId, innings) {
  return db.prepare("SELECT COUNT(*) AS count FROM balls WHERE match_id=? AND innings=? AND legal=1")
    .get(matchId, innings).count;
}
function scorecard(matchId) {
  const match = db.prepare("SELECT * FROM matches WHERE id=?").get(matchId);
  if (!match) return null;
  const innings = db.prepare(`
    SELECT innings, SUM(runs + extras) AS total, SUM(wicket) AS wickets,
    SUM(legal) AS legal_balls FROM balls WHERE match_id=? GROUP BY innings ORDER BY innings
  `).all(matchId);
  const current = innings.find((row) => row.innings === match.innings) ?? {
    innings: match.innings, total: 0, wickets: 0, legal_balls: 0
  };
  const overs = `${Math.floor(current.legal_balls / 6)}.${current.legal_balls % 6}`;
  const runRate = current.legal_balls ? (current.total * 6 / current.legal_balls).toFixed(2) : "0.00";
  return {
    ...match, score: current.total, wickets: current.wickets, legalBalls: current.legal_balls,
    overs, runRate, inningsScorecards: innings.map((row) => ({
      ...row, overs: `${Math.floor(row.legal_balls / 6)}.${row.legal_balls % 6}`
    }))
  };
}
function bucketFor(runs) {
  return runs <= 5 ? "0-5" : runs <= 10 ? "6-10" : "11+";
}
function bucketDistance(a, b) {
  const order = ["0-5", "6-10", "11+"];
  return Math.abs(order.indexOf(a) - order.indexOf(b));
}
function ballCommentary(ball) {
  const detail = ball.wicket ? "Wicket!" :
    ball.runs + ball.extras === 0 ? "No run." :
      `${ball.runs + ball.extras} ${ball.runs + ball.extras === 1 ? "run" : "runs"}.`;
  return `${ball.batter} ${detail}`;
}
async function enhanceCommentary(ball) {
  if (!process.env.LLM_API_KEY || !process.env.LLM_BASE_URL) return;
  try {
    const response = await fetch(`${process.env.LLM_BASE_URL.replace(/\/$/, "")}/chat/completions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${process.env.LLM_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: process.env.LLM_MODEL ?? "gpt-4o-mini",
        messages: [
          { role: "system", content: "Write one short cricket commentary line using only the provided delivery facts. Do not add any facts, numbers, player details, or match context." },
          { role: "user", content: JSON.stringify(ball) }
        ],
        max_tokens: 50, temperature: 0.2
      }),
      signal: AbortSignal.timeout(2500)
    });
    if (!response.ok) return;
    const result = await response.json();
    const commentary = result.choices?.[0]?.message?.content?.trim();
    if (!commentary) return;
    db.prepare("UPDATE balls SET commentary=? WHERE seq=?").run(commentary, ball.seq);
    broadcast(ball.match_id, { type: "commentary", seq: ball.seq, commentary });
  } catch {
    // The already-persisted data-only commentary remains available if the provider is unavailable.
  }
}
function nextBall() {
  const matchId = "demo";
  const match = db.prepare("SELECT * FROM matches WHERE id=?").get(matchId);
  const legal = legalBallCount(matchId, match.innings);
  const overNumber = Math.floor(legal / 6) + 1;
  const ballNumber = legal % 6 + 1;
  const outcome = [0, 1, 1, 2, 4, 0, 1, 6, 0, 2, 1, 0, 4, 1, 0, 3, 1, 0, 2, 1, 0, 4, 1, 0, 1, 2, 0, 1, 6, 0, 1, 0, 2, 1, 4, 0, 1, 3, 0, 1];
  const roll = outcome[(Date.now() / 3000 | 0) % outcome.length];
  const wicket = Math.random() < 0.045 ? 1 : 0;
  const batters = ["R. Sharma", "S. Gill", "V. Kohli", "S. Iyer", "H. Pandya", "R. Jadeja"];
  const ball = {
    match_id: matchId, innings: match.innings, over_number: overNumber, ball_number: ballNumber,
    batter: batters[(Math.floor(legal / 2) + match.innings) % batters.length],
    bowler: match.innings === 1 ? ["P. Cummins", "M. Starc", "A. Zampa"][Math.floor(legal / 6) % 3] : "J. Bumrah",
    runs: roll, extras: 0, wicket, legal: 1
  };
  ball.commentary = ballCommentary(ball);
  const result = db.prepare(`
    INSERT INTO balls (match_id,innings,over_number,ball_number,batter,bowler,runs,extras,wicket,legal,commentary)
    VALUES (@match_id,@innings,@over_number,@ball_number,@batter,@bowler,@runs,@extras,@wicket,@legal,@commentary)
  `).run(ball);
  ball.seq = Number(result.lastInsertRowid);
  broadcast(matchId, { type: "ball", ball, score: scorecard(matchId) });
  void enhanceCommentary(ball);
  if (ball.ball_number === 6) {
    const overBalls = db.prepare(`
      SELECT COALESCE(SUM(runs+extras),0) AS runs FROM balls
      WHERE match_id=? AND innings=? AND over_number=?
    `).get(matchId, ball.innings, ball.over_number);
    const actual = bucketFor(overBalls.runs);
    const pending = db.prepare(`
      SELECT id,bucket FROM predictions WHERE match_id=? AND innings=? AND over_number=?
    `).all(matchId, ball.innings, ball.over_number);
    const update = db.prepare("UPDATE predictions SET points=? WHERE id=?");
    for (const prediction of pending) {
      update.run(prediction.bucket === actual ? 10 : bucketDistance(prediction.bucket, actual) === 1 ? 3 : 0, prediction.id);
    }
    broadcast(matchId, { type: "predictions_scored", innings: ball.innings, over: ball.over_number });
  }
}

app.get("/api/health", (_req, res) => res.json({ status: "ok" }));
app.post("/api/auth/signup", (req, res) => {
  const { email, password, name } = req.body ?? {};
  if (typeof email !== "string" || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
      typeof password !== "string" || password.length < 8 ||
      typeof name !== "string" || !name.trim()) {
    return sendError(res, 400, "Enter a valid email, name, and password with at least 8 characters.");
  }
  const role = ADMIN_EMAIL && email.toLowerCase() === ADMIN_EMAIL ? "admin" : "fan";
  const salt = crypto.randomBytes(16);
  const passwordHash = `${salt.toString("hex")}:${crypto.scryptSync(password, salt, 64).toString("hex")}`;
  try {
    const result = db.prepare("INSERT INTO users(email,name,password_hash,role) VALUES(?,?,?,?)")
      .run(email.trim(), name.trim().slice(0, 60), passwordHash, role);
    const user = { id: Number(result.lastInsertRowid), email: email.trim(), name: name.trim().slice(0, 60), role };
    return res.status(201).json({ token: issueToken(user), user });
  } catch (error) {
    if (String(error.message).includes("UNIQUE")) return sendError(res, 409, "An account with that email already exists.");
    throw error;
  }
});
app.post("/api/auth/login", (req, res) => {
  const { email, password } = req.body ?? {};
  const row = db.prepare("SELECT * FROM users WHERE email=? COLLATE NOCASE").get(email ?? "");
  if (!row || typeof password !== "string") return sendError(res, 401, "Email or password is incorrect.");
  const [saltHex, hashHex] = row.password_hash.split(":");
  const expected = Buffer.from(hashHex, "hex");
  const actual = crypto.scryptSync(password, Buffer.from(saltHex, "hex"), expected.length);
  if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) {
    return sendError(res, 401, "Email or password is incorrect.");
  }
  const user = { id: row.id, email: row.email, name: row.name, role: row.role };
  res.json({ token: issueToken(user), user });
});
app.get("/api/matches", (_req, res) => {
  res.json({ matches: db.prepare("SELECT * FROM matches ORDER BY id").all().map((match) => scorecard(match.id)) });
});
app.get("/api/matches/:id/balls", (req, res) => {
  const since = Number(req.query.since ?? 0);
  if (!Number.isSafeInteger(since) || since < 0) return sendError(res, 400, "since must be a non-negative sequence number.");
  const match = db.prepare("SELECT id FROM matches WHERE id=?").get(req.params.id);
  if (!match) return sendError(res, 404, "Match not found.");
  const balls = db.prepare("SELECT * FROM balls WHERE match_id=? AND seq>? ORDER BY seq").all(req.params.id, since);
  res.json({ balls });
});
app.post("/api/matches/:id/simulate", auth(), (req, res) => {
  if (req.user.role !== "admin") return sendError(res, 403, "Admin access required.");
  if (!db.prepare("SELECT id FROM matches WHERE id=?").get(req.params.id)) return sendError(res, 404, "Match not found.");
  nextBall();
  res.status(201).json({ ball: db.prepare("SELECT * FROM balls WHERE match_id=? ORDER BY seq DESC LIMIT 1").get(req.params.id) });
});
app.post("/api/matches/:id/predictions", auth(), (req, res) => {
  const { innings, over, bucket } = req.body ?? {};
  if (!Number.isInteger(innings) || !Number.isInteger(over) || !["0-5", "6-10", "11+"].includes(bucket)) {
    return sendError(res, 400, "Provide innings, over, and a bucket of 0-5, 6-10, or 11+.");
  }
  const match = db.prepare("SELECT * FROM matches WHERE id=?").get(req.params.id);
  if (!match) return sendError(res, 404, "Match not found.");
  const currentOver = Math.floor(legalBallCount(match.id, innings) / 6) + 1;
  const legalInOver = legalBallCount(match.id, innings) % 6;
  if (innings !== match.innings || over !== currentOver || legalInOver !== 0) {
    return sendError(res, 409, "Predictions lock when an over starts.");
  }
  try {
    db.prepare("INSERT INTO predictions(match_id,user_id,innings,over_number,bucket) VALUES(?,?,?,?,?)")
      .run(match.id, req.user.id, innings, over, bucket);
    const prediction = { userId: req.user.id, innings, over, bucket };
    broadcast(match.id, { type: "prediction", prediction });
    res.status(201).json({ prediction });
  } catch (error) {
    if (String(error.message).includes("UNIQUE")) return sendError(res, 409, "You already predicted this over.");
    throw error;
  }
});
app.get("/api/matches/:id/leaderboard", (req, res) => {
  if (!db.prepare("SELECT id FROM matches WHERE id=?").get(req.params.id)) return sendError(res, 404, "Match not found.");
  const leaderboard = db.prepare(`
    SELECT u.id AS userId,u.name,SUM(p.points) AS points,COUNT(p.id) AS predictions
    FROM users u JOIN predictions p ON p.user_id=u.id WHERE p.match_id=?
    GROUP BY u.id ORDER BY points DESC,predictions DESC,u.name LIMIT 50
  `).all(req.params.id);
  res.json({ leaderboard });
});
const chatTimes = new Map();
const abusivePattern = /\b(?:fuck(?:ing)?|motherfucker|bitch|cunt|slut|whore|kill yourself|rape)\b/i;
app.post("/api/matches/:id/chat", auth(), (req, res) => {
  const text = typeof req.body?.text === "string" ? req.body.text.trim() : "";
  if (!text || text.length > 300) return sendError(res, 400, "Chat messages must be 1–300 characters.");
  if (!db.prepare("SELECT id FROM matches WHERE id=?").get(req.params.id)) return sendError(res, 404, "Match not found.");
  if (abusivePattern.test(text)) return sendError(res, 422, "That message was blocked by chat moderation.");
  const now = Date.now();
  const recent = (chatTimes.get(req.user.id) ?? []).filter((time) => now - time < 10_000);
  if (recent.length >= 5) return sendError(res, 429, "Slow down — you can send 5 messages every 10 seconds.");
  recent.push(now);
  chatTimes.set(req.user.id, recent);
  const result = db.prepare("INSERT INTO chat(match_id,user_id,name,text) VALUES(?,?,?,?)")
    .run(req.params.id, req.user.id, req.user.name, text);
  const message = db.prepare("SELECT id,name,text,created_at AS createdAt FROM chat WHERE id=?").get(Number(result.lastInsertRowid));
  broadcast(req.params.id, { type: "chat", message });
  res.status(201).json({ message });
});
app.get("/api/matches/:id/chat", (_req, res) => {
  const messages = db.prepare("SELECT id,name,text,created_at AS createdAt FROM chat WHERE match_id=? ORDER BY id DESC LIMIT 40")
    .all(_req.params.id).reverse();
  res.json({ messages });
});
app.post("/api/matches/:id/ask", (req, res) => {
  const question = typeof req.body?.question === "string" ? req.body.question.trim() : "";
  if (!question) return sendError(res, 400, "Ask a question about this match.");
  const matchId = req.params.id;
  const match = db.prepare("SELECT * FROM matches WHERE id=?").get(matchId);
  if (!match) return sendError(res, 404, "Match not found.");
  const q = question.toLowerCase();
  let answer;
  if (/top scorer|most runs|highest scorer|scored the most/.test(q)) {
    const row = db.prepare(`
      SELECT batter,SUM(runs) AS runs FROM balls WHERE match_id=? AND innings=?
      GROUP BY batter ORDER BY runs DESC LIMIT 1
    `).get(matchId, match.innings);
    answer = row ? `${row.batter} is the top scorer with ${row.runs} runs.` : "There are no recorded batting stats to answer that yet.";
  } else if (/score|how many runs|wickets|overs|run rate/.test(q)) {
    const score = scorecard(matchId);
    answer = `Current score: ${score.home} ${score.score}/${score.wickets} in ${score.overs} overs (run rate ${score.runRate}).`;
  } else if (/last ball|last delivery|latest ball/.test(q)) {
    const ball = db.prepare("SELECT * FROM balls WHERE match_id=? ORDER BY seq DESC LIMIT 1").get(matchId);
    answer = ball ? `Ball ${ball.over_number}.${ball.ball_number}: ${ball.commentary}` : "No deliveries have been recorded yet.";
  } else if (/who.*playing|teams|playing/.test(q)) {
    answer = `${match.home} are playing ${match.away} at ${match.venue}.`;
  } else {
    answer = "I can only answer questions supported by this match's recorded score, deliveries, and teams.";
  }
  res.json({ answer });
});

app.use(express.static(path.join(here, "dist")));
app.get("*", (_req, res) => res.sendFile(path.join(here, "dist", "index.html")));
server.on("upgrade", (request, socket, head) => {
  const url = new URL(request.url, `http://${request.headers.host}`);
  if (url.pathname !== "/ws") return socket.destroy();
  const matchId = url.searchParams.get("matchId") ?? "demo";
  const since = Number(url.searchParams.get("since") ?? 0);
  if (!db.prepare("SELECT id FROM matches WHERE id=?").get(matchId) || !Number.isSafeInteger(since) || since < 0) {
    socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
    return socket.destroy();
  }
  wss.handleUpgrade(request, socket, head, (ws) => {
    wss.emit("connection", ws, request, matchId, since);
  });
});
wss.on("connection", (ws, _request, matchId, since) => {
  // Replay and registration happen synchronously, so no simulator tick can slip between them.
  const backlog = db.prepare("SELECT * FROM balls WHERE match_id=? AND seq>? ORDER BY seq").all(matchId, since);
  for (const ball of backlog) ws.send(JSON.stringify({ type: "ball", ball, score: scorecard(matchId) }));
  if (!clientsByMatch.has(matchId)) clientsByMatch.set(matchId, new Set());
  clientsByMatch.get(matchId).add(ws);
  ws.on("close", () => clientsByMatch.get(matchId)?.delete(ws));
  ws.on("error", () => clientsByMatch.get(matchId)?.delete(ws));
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`Krikbuzz Live API listening on :${PORT}`);
  setInterval(nextBall, 3000);
});
