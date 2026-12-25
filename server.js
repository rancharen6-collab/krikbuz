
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

const db = new (await import("node:sqlite")).DatabaseSync(
  path.join(dataDir, "krikbuzz.sqlite")
);

db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;

  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY,
    email TEXT NOT NULL UNIQUE COLLATE NOCASE,
    name TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'fan',
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS matches (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    home TEXT NOT NULL,
    away TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'LIVE',
    venue TEXT NOT NULL,
    innings INTEGER NOT NULL DEFAULT 1
  );

  CREATE TABLE IF NOT EXISTS balls (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    match_id TEXT NOT NULL REFERENCES matches(id),
    innings INTEGER NOT NULL,
    over_number INTEGER NOT NULL,
    ball_number INTEGER NOT NULL,
    batter TEXT NOT NULL,
    bowler TEXT NOT NULL,
    runs INTEGER NOT NULL,
    extras INTEGER NOT NULL DEFAULT 0,
    wicket INTEGER NOT NULL DEFAULT 0,
    legal INTEGER NOT NULL DEFAULT 1,
    commentary TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  CREATE INDEX IF NOT EXISTS balls_match_seq
  ON balls(match_id, seq);

  CREATE TABLE IF NOT EXISTS predictions (
    id INTEGER PRIMARY KEY,
    match_id TEXT NOT NULL REFERENCES matches(id),
    user_id INTEGER NOT NULL REFERENCES users(id),
    innings INTEGER NOT NULL,
    over_number INTEGER NOT NULL,
    bucket TEXT NOT NULL,
    points INTEGER NOT NULL DEFAULT 0,
    UNIQUE(match_id, user_id, innings, over_number)
  );

  CREATE TABLE IF NOT EXISTS chat (
    id INTEGER PRIMARY KEY,
    match_id TEXT NOT NULL REFERENCES matches(id),
    user_id INTEGER NOT NULL REFERENCES users(id),
    name TEXT NOT NULL,
    text TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
`);

db.prepare(`
  INSERT OR IGNORE INTO matches
  (id,name,home,away,venue)
  VALUES
  ('demo','Live Cricket Match','Team A','Team B','Cricket Ground')
`).run();

const app = express();
const server = createServer(app);
const wss = new WebSocketServer({ noServer: true });
const clientsByMatch = new Map();

const JWT_SECRET = process.env.JWT_SECRET;
const ADMIN_EMAIL = process.env.ADMIN_EMAIL?.toLowerCase();
const PORT = Number(process.env.PORT ?? 3000);
const CRICKET_API_KEY = process.env.CRICKET_API_KEY;

if (!JWT_SECRET || JWT_SECRET.length < 32) {
  throw new Error("JWT_SECRET must contain at least 32 characters.");
}

if (!CRICKET_API_KEY) {
  console.warn("CRICKET_API_KEY is missing. Live scores are unavailable.");
}

// --------------------------------------------------
// CORS
// --------------------------------------------------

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
    res.setHeader(
      "Access-Control-Allow-Headers",
      "Content-Type,Authorization"
    );
  }

  if (req.method === "OPTIONS") {
    return res.sendStatus(204);
  }

  next();
});

app.use(express.json({ limit: "32kb" }));

// --------------------------------------------------
// JWT AUTHENTICATION
// --------------------------------------------------

function b64(value) {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

function issueToken(user) {
  const head = b64({ alg: "HS256", typ: "JWT" });

  const body = b64({
    sub: user.id,
    role: user.role,
    exp: Math.floor(Date.now() / 1000) + 60 * 60 * 24 * 7
  });

  const signature = crypto
    .createHmac("sha256", JWT_SECRET)
    .update(`${head}.${body}`)
    .digest("base64url");

  return `${head}.${body}.${signature}`;
}

function verifyToken(token) {
  const [head, body, signature] = (token ?? "").split(".");

  if (!head || !body || !signature) return null;

  const expected = crypto
    .createHmac("sha256", JWT_SECRET)
    .update(`${head}.${body}`)
    .digest();

  let actual;

  try {
    actual = Buffer.from(signature, "base64url");
  } catch {
    return null;
  }

  if (
    actual.length !== expected.length ||
    !crypto.timingSafeEqual(actual, expected)
  ) {
    return null;
  }

  try {
    const claims = JSON.parse(
      Buffer.from(body, "base64url").toString()
    );

    if (claims.exp < Date.now() / 1000) return null;

    return db.prepare(
      "SELECT id,email,name,role FROM users WHERE id=?"
    ).get(claims.sub) ?? null;
  } catch {
    return null;
  }
}

function auth(required = true) {
  return (req, res, next) => {
    const token = req.get("authorization")
      ?.replace(/^Bearer\s+/i, "");

    const user = verifyToken(token);

    if (!user && required) {
      return res.status(401).json({
        error: "Sign in to continue."
      });
    }

    req.user = user;
    next();
  };
}

function sendError(res, status, error) {
  return res.status(status).json({ error });
}

// --------------------------------------------------
// WEBSOCKET
// --------------------------------------------------

function broadcast(matchId, message) {
  const clients = clientsByMatch.get(matchId);

  if (!clients) return;

  const payload = JSON.stringify(message);

  for (const client of clients) {
    if (client.readyState === WebSocket.OPEN) {
      client.send(payload);
    }
  }
}

// --------------------------------------------------
// CRICKETDATA API
// --------------------------------------------------

// One API request every 30 minutes.
// The cache prevents every visitor from consuming API calls.

const CACHE_TIME = 30 * 60 * 1000;

let liveMatches = [];
let selectedLiveMatch = null;
let lastApiUpdate = 0;
let apiError = null;
let apiRefreshing = false;

function normalizeMatch(match) {
  const teams = Array.isArray(match.teams) ? match.teams : [];
  const scores = Array.isArray(match.score) ? match.score : [];

  const latest = scores.length ? scores[scores.length - 1] : null;

  const firstTeam = teams[0] ?? "Team A";
  const secondTeam = teams[1] ?? "Team B";

  const inningsScores = scores.map((item) => ({
    innings: item.inning ?? "",
    score: Number(item.r ?? 0),
    wickets: Number(item.w ?? 0),
    overs: String(item.o ?? "0")
  }));

  const current = latest ?? {};

  const overs = String(current.o ?? "0");
  const overValue = Number(overs);
  const legalBalls =
    Math.floor(overValue) * 6 +
    Math.round((overValue % 1) * 10);

  const total = Number(current.r ?? 0);
  const wickets = Number(current.w ?? 0);

  const runRate = legalBalls > 0
    ? (total * 6 / legalBalls).toFixed(2)
    : "0.00";

  return {
    id: "demo",
    providerId: match.id,
    name: match.name ?? `${firstTeam} vs ${secondTeam}`,
    home: firstTeam,
    away: secondTeam,
    status: match.status ?? "Live score unavailable",
    venue: match.venue ?? "Venue unavailable",
    matchType: match.matchType ?? "",
    date: match.date ?? "",
    score: total,
    wickets,
    overs,
    legalBalls,
    runRate,
    innings: scores.length || 1,
    inningsScorecards: inningsScores,
    providerScores: scores,
    fantasyEnabled: Boolean(match.fantasyEnabled)
  };
}

async function refreshLiveScores(force = false) {
  if (!CRICKET_API_KEY || apiRefreshing) return;

  if (!force && Date.now() - lastApiUpdate < CACHE_TIME) {
    return;
  }

  apiRefreshing = true;

  try {
    const url = new URL(
      "https://api.cricapi.com/v1/currentMatches"
    );

    url.searchParams.set("apikey", CRICKET_API_KEY);
    url.searchParams.set("offset", "0");

    const response = await fetch(url, {
      signal: AbortSignal.timeout(15000)
    });

    if (!response.ok) {
      throw new Error(`CricketData HTTP error: ${response.status}`);
    }

    const result = await response.json();

    if (result.status !== "success") {
      throw new Error(
        result.reason ?? result.message ?? "CricketData API failed."
      );
    }

    const data = Array.isArray(result.data) ? result.data : [];

    liveMatches = data;

    // Prefer a match with an available score.
    const selected = data.find(
      (match) => Array.isArray(match.score) && match.score.length > 0
    ) ?? data[0] ?? null;

    selectedLiveMatch = selected
      ? normalizeMatch(selected)
      : null;

    lastApiUpdate = Date.now();
    apiError = null;

    if (selectedLiveMatch) {
      db.prepare(`
        UPDATE matches
        SET name=?,home=?,away=?,status=?,venue=?,innings=?
        WHERE id='demo'
      `).run(
        selectedLiveMatch.name,
        selectedLiveMatch.home,
        selectedLiveMatch.away,
        selectedLiveMatch.status,
        selectedLiveMatch.venue,
        selectedLiveMatch.innings
      );
    }

    console.log(
      "CricketData updated.",
      "Matches:",
      data.length,
      "API hits today:",
      result.info?.hitsToday ?? "unknown",
      "API limit:",
      result.info?.hitsLimit ?? "unknown"
    );

    broadcast("demo", {
      type: "score_update",
      match: selectedLiveMatch,
      matches: liveMatches
    });

  } catch (error) {
    apiError = error.message;
    console.error("CricketData error:", error.message);
  } finally {
    apiRefreshing = false;
  }
}

// --------------------------------------------------
// SCORECARD
// --------------------------------------------------

function scorecard(matchId) {
  const match = db.prepare(
    "SELECT * FROM matches WHERE id=?"
  ).get(matchId);

  if (!match) return null;

  if (matchId === "demo" && selectedLiveMatch) {
    return {
      ...match,
      ...selectedLiveMatch,
      lastUpdated: lastApiUpdate
    };
  }

  return {
    ...match,
    score: 0,
    wickets: 0,
    legalBalls: 0,
    overs: "0.0",
    runRate: "0.00",
    inningsScorecards: []
  };
}

// --------------------------------------------------
// HEALTH
// --------------------------------------------------

app.get("/api/health", (_req, res) => {
  res.json({
    status: "ok",
    cricketApiConfigured: Boolean(CRICKET_API_KEY),
    lastApiUpdate,
    apiError
  });
});

// --------------------------------------------------
// AUTH SIGNUP
// --------------------------------------------------

app.post("/api/auth/signup", (req, res) => {
  const { email, password, name } = req.body ?? {};

  if (
    typeof email !== "string" ||
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
    typeof password !== "string" ||
    password.length < 8 ||
    typeof name !== "string" ||
    !name.trim()
  ) {
    return sendError(
      res,
      400,
      "Enter a valid email, name, and password with at least 8 characters."
    );
  }

  const role =
    ADMIN_EMAIL && email.toLowerCase() === ADMIN_EMAIL
      ? "admin"
      : "fan";

  const salt = crypto.randomBytes(16);

  const passwordHash =
    `${salt.toString("hex")}:` +
    crypto.scryptSync(password, salt, 64).toString("hex");

  try {
    const result = db.prepare(`
      INSERT INTO users(email,name,password_hash,role)
      VALUES(?,?,?,?)
    `).run(
      email.trim(),
      name.trim().slice(0, 60),
      passwordHash,
      role
    );

    const user = {
      id: Number(result.lastInsertRowid),
      email: email.trim(),
      name: name.trim().slice(0, 60),
      role
    };

    res.status(201).json({
      token: issueToken(user),
      user
    });

  } catch (error) {
    if (String(error.message).includes("UNIQUE")) {
      return sendError(
        res,
        409,
        "An account with that email already exists."
      );
    }

    throw error;
  }
});

// --------------------------------------------------
// AUTH LOGIN
// --------------------------------------------------

app.post("/api/auth/login", (req, res) => {
  const { email, password } = req.body ?? {};

  const row = db.prepare(
    "SELECT * FROM users WHERE email=? COLLATE NOCASE"
  ).get(email ?? "");

  if (!row || typeof password !== "string") {
    return sendError(
      res,
      401,
      "Email or password is incorrect."
    );
  }

  const [saltHex, hashHex] = row.password_hash.split(":");
  const expected = Buffer.from(hashHex, "hex");

  const actual = crypto.scryptSync(
    password,
    Buffer.from(saltHex, "hex"),
    expected.length
  );

  if (
    actual.length !== expected.length ||
    !crypto.timingSafeEqual(actual, expected)
  ) {
    return sendError(
      res,
      401,
      "Email or password is incorrect."
    );
  }

  const user = {
    id: row.id,
    email: row.email,
    name: row.name,
    role: row.role
  };

  res.json({
    token: issueToken(user),
    user
  });
});

// --------------------------------------------------
// MATCHES
// --------------------------------------------------

app.get("/api/matches", async (_req, res) => {
  await refreshLiveScores();

  const match = scorecard("demo");

  res.json({
    matches: match ? [match] : [],
    lastUpdated: lastApiUpdate,
    apiError
  });
});

app.get("/api/live/matches", async (_req, res) => {
  await refreshLiveScores();

  res.json({
    matches: liveMatches,
    selectedMatch: selectedLiveMatch,
    lastUpdated: lastApiUpdate,
    apiError
  });
});

// --------------------------------------------------
// BALL FEED
// --------------------------------------------------

// CurrentMatches provides score summaries, not a guaranteed
// delivery-by-delivery feed. Do not return old fake deliveries.

app.get("/api/matches/:id/balls", (req, res) => {
  if (!db.prepare(
    "SELECT id FROM matches WHERE id=?"
  ).get(req.params.id)) {
    return sendError(res, 404, "Match not found.");
  }

  res.json({
    balls: [],
    message: "Ball-by-ball data is not available from the current score endpoint."
  });
});

// --------------------------------------------------
// SIMULATOR DISABLED
// --------------------------------------------------

app.post("/api/matches/:id/simulate", auth(), (req, res) => {
  if (req.user.role !== "admin") {
    return sendError(res, 403, "Admin access required.");
  }

  return sendError(
    res,
    410,
    "Fake match simulation is disabled. Real score data comes from CricketData."
  );
});

// --------------------------------------------------
// PREDICTIONS
// --------------------------------------------------

app.post("/api/matches/:id/predictions", auth(), (req, res) => {
  const { innings, over, bucket } = req.body ?? {};

  if (
    !Number.isInteger(innings) ||
    !Number.isInteger(over) ||
    !["0-5", "6-10", "11+"].includes(bucket)
  ) {
    return sendError(
      res,
      400,
      "Provide innings, over, and a bucket of 0-5, 6-10, or 11+."
    );
  }

  const match = db.prepare(
    "SELECT * FROM matches WHERE id=?"
  ).get(req.params.id);

  if (!match) {
    return sendError(res, 404, "Match not found.");
  }

  if (!selectedLiveMatch) {
    return sendError(
      res,
      503,
      "Live match data is not available."
    );
  }

  const currentInnings = selectedLiveMatch.innings;
  const currentOvers = Number(selectedLiveMatch.overs);
  const currentOver = Math.floor(currentOvers) + 1;
  const isOverStart = currentOvers % 1 === 0;

  if (
    innings !== currentInnings ||
    over !== currentOver ||
    !isOverStart
  ) {
    return sendError(
      res,
      409,
      "Predictions are accepted only at the start of an over."
    );
  }

  try {
    db.prepare(`
      INSERT INTO predictions
      (match_id,user_id,innings,over_number,bucket)
      VALUES(?,?,?,?,?)
    `).run(
      match.id,
      req.user.id,
      innings,
      over,
      bucket
    );

    const prediction = {
      userId: req.user.id,
      innings,
      over,
      bucket
    };

    broadcast(match.id, {
      type: "prediction",
      prediction
    });

    res.status(201).json({ prediction });

  } catch (error) {
    if (String(error.message).includes("UNIQUE")) {
      return sendError(
        res,
        409,
        "You already predicted this over."
      );
    }

    throw error;
  }
});

// --------------------------------------------------
// LEADERBOARD
// --------------------------------------------------

app.get("/api/matches/:id/leaderboard", (req, res) => {
  if (!db.prepare(
    "SELECT id FROM matches WHERE id=?"
  ).get(req.params.id)) {
    return sendError(res, 404, "Match not found.");
  }

  const leaderboard = db.prepare(`
    SELECT
      u.id AS userId,
      u.name,
      SUM(p.points) AS points,
      COUNT(p.id) AS predictions
    FROM users u
    JOIN predictions p ON p.user_id=u.id
    WHERE p.match_id=?
    GROUP BY u.id
    ORDER BY points DESC,predictions DESC,u.name
    LIMIT 50
  `).all(req.params.id);

  res.json({ leaderboard });
});

// --------------------------------------------------
// CHAT
// --------------------------------------------------

const chatTimes = new Map();

const abusivePattern =
  /\b(?:fuck(?:ing)?|motherfucker|bitch|cunt|slut|whore|kill yourself|rape)\b/i;

app.post("/api/matches/:id/chat", auth(), (req, res) => {
  const messageText =
    typeof req.body?.text === "string"
      ? req.body.text.trim()
      : "";

  if (!messageText || messageText.length > 300) {
    return sendError(
      res,
      400,
      "Chat messages must be 1–300 characters."
    );
  }

  if (!db.prepare(
    "SELECT id FROM matches WHERE id=?"
  ).get(req.params.id)) {
    return sendError(res, 404, "Match not found.");
  }

  if (abusivePattern.test(messageText)) {
    return sendError(
      res,
      422,
      "That message was blocked by chat moderation."
    );
  }

  const now = Date.now();

  const recent = (chatTimes.get(req.user.id) ?? [])
    .filter((time) => now - time < 10000);

  if (recent.length >= 5) {
    return sendError(
      res,
      429,
      "Slow down — you can send 5 messages every 10 seconds."
    );
  }

  recent.push(now);
  chatTimes.set(req.user.id, recent);

  const result = db.prepare(`
    INSERT INTO chat(match_id,user_id,name,text)
    VALUES(?,?,?,?)
  `).run(
    req.params.id,
    req.user.id,
    req.user.name,
    messageText
  );

  const message = db.prepare(`
    SELECT id,name,text,created_at AS createdAt
    FROM chat WHERE id=?
  `).get(Number(result.lastInsertRowid));

  broadcast(req.params.id, {
    type: "chat",
    message
  });

  res.status(201).json({ message });
});

app.get("/api/matches/:id/chat", (req, res) => {
  const messages = db.prepare(`
    SELECT id,name,text,created_at AS createdAt
    FROM chat
    WHERE match_id=?
    ORDER BY id DESC
    LIMIT 40
  `).all(req.params.id).reverse();

  res.json({ messages });
});

// --------------------------------------------------
// ASK MATCH
// --------------------------------------------------

app.post("/api/matches/:id/ask", async (req, res) => {
  const question =
    typeof req.body?.question === "string"
      ? req.body.question.trim()
      : "";

  if (!question) {
    return sendError(
      res,
      400,
      "Ask a question about this match."
    );
  }

  if (req.params.id !== "demo") {
    return sendError(res, 404, "Match not found.");
  }

  await refreshLiveScores();

  if (!selectedLiveMatch) {
    return res.json({
      answer: "Live match information is currently unavailable."
    });
  }

  const q = question.toLowerCase();
  const match = selectedLiveMatch;

  let answer;

  if (/score|how many runs|wickets|overs|run rate/.test(q)) {
    answer =
      `Current score: ${match.home} ${match.score}/${match.wickets} ` +
      `in ${match.overs} overs. Run rate: ${match.runRate}.`;

  } else if (/who.*playing|teams|playing/.test(q)) {
    answer =
      `${match.home} are playing ${match.away} at ${match.venue}.`;

  } else {
    answer =
      "I can answer questions about the current score and teams. " +
      "Detailed player and ball-by-ball statistics are not available from this endpoint.";
  }

  res.json({ answer });
});

// --------------------------------------------------
// STATIC FRONTEND
// --------------------------------------------------

app.use(express.static(path.join(here, "dist")));

app.get("*", (_req, res) => {
  res.sendFile(path.join(here, "dist", "index.html"));
});

// --------------------------------------------------
// WEBSOCKET CONNECTION
// --------------------------------------------------

server.on("upgrade", (request, socket, head) => {
  const url = new URL(
    request.url,
    `http://${request.headers.host}`
  );

  if (url.pathname !== "/ws") {
    return socket.destroy();
  }

  const matchId =
    url.searchParams.get("matchId") ?? "demo";

  if (!db.prepare(
    "SELECT id FROM matches WHERE id=?"
  ).get(matchId)) {
    socket.write(
      "HTTP/1.1 400 Bad Request\r\n\r\n"
    );
    return socket.destroy();
  }

  wss.handleUpgrade(
    request,
    socket,
    head,
    (ws) => {
      wss.emit("connection", ws, request, matchId);
    }
  );
});

wss.on("connection", (ws, _request, matchId) => {
  if (!clientsByMatch.has(matchId)) {
    clientsByMatch.set(matchId, new Set());
  }

  clientsByMatch.get(matchId).add(ws);

  if (matchId === "demo") {
    ws.send(JSON.stringify({
      type: "score_update",
      match: selectedLiveMatch
    }));
  }

  ws.on("close", () => {
    clientsByMatch.get(matchId)?.delete(ws);
  });

  ws.on("error", () => {
    clientsByMatch.get(matchId)?.delete(ws);
  });
});

// --------------------------------------------------
// START SERVER
// --------------------------------------------------

server.listen(PORT, "0.0.0.0", () => {
  console.log(`Krikbuzz Live API listening on :${PORT}`);

  // Initial API request.
  void refreshLiveScores(true);

  // One cached refresh every 30 minutes.
  const refreshTimer = setInterval(() => {
    void refreshLiveScores(true);
  }, CACHE_TIME);

  refreshTimer.unref();
});
