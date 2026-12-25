import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createServer } from "node:net";
import { WebSocket } from "ws";

async function freePort() {
  const socket = createServer();
  await new Promise((resolve) => socket.listen(0, "127.0.0.1", resolve));
  const { port } = socket.address();
  await new Promise((resolve) => socket.close(resolve));
  return port;
}

test("API auth, prediction, chat moderation, simulator, and WebSocket replay", { timeout: 20_000 }, async () => {
  const dataDir = await mkdtemp(`${tmpdir()}/krikbuzz-test-`);
  const port = await freePort();
  const child = spawn(process.execPath, ["server.js"], {
    cwd: new URL("..", import.meta.url),
    env: {
      ...process.env, PORT: String(port), DATA_DIR: dataDir,
      JWT_SECRET: "test-secret-long-enough-for-validation",
      ADMIN_EMAIL: "admin@example.com"
    },
    stdio: "ignore"
  });
  const base = `http://127.0.0.1:${port}`;
  const auth = async (url, body, token) => fetch(`${base}${url}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body)
  });
  try {
    let healthy = false;
    for (let i = 0; i < 80; i++) {
      try {
        const response = await fetch(`${base}/api/health`);
        if (response.ok) { healthy = true; break; }
      } catch { /* wait for the service to listen */ }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(healthy, true, "server should start");
    assert.deepEqual(await (await fetch(`${base}/api/health`)).json(), { status: "ok" });

    const signup = await auth("/api/auth/signup", {
      email: "fan@example.com", password: "good-password", name: "A Fan"
    });
    assert.equal(signup.status, 201);
    const fan = await signup.json();
    assert.equal(fan.user.role, "fan");
    assert.equal((await auth("/api/auth/signup", {
      email: "fan@example.com", password: "good-password", name: "A Fan"
    })).status, 409);

    const prediction = await auth("/api/matches/demo/predictions", {
      innings: 1, over: 1, bucket: "6-10"
    }, fan.token);
    assert.equal(prediction.status, 201);
    assert.equal((await auth("/api/matches/demo/predictions", {
      innings: 1, over: 1, bucket: "11+"
    }, fan.token)).status, 409);

    assert.equal((await auth("/api/matches/demo/chat", { text: "You are a fucking idiot" }, fan.token)).status, 422);
    for (let i = 0; i < 5; i++) {
      assert.equal((await auth("/api/matches/demo/chat", { text: `Go India ${i}` }, fan.token)).status, 201);
    }
    assert.equal((await auth("/api/matches/demo/chat", { text: "One more" }, fan.token)).status, 429);

    const adminResponse = await auth("/api/auth/signup", {
      email: "admin@example.com", password: "another-good-password", name: "Admin"
    });
    assert.equal(adminResponse.status, 201);
    const admin = await adminResponse.json();
    assert.equal(admin.user.role, "admin");
    assert.equal((await auth("/api/matches/demo/simulate", {}, fan.token)).status, 403);
    assert.equal((await auth("/api/matches/demo/simulate", {}, admin.token)).status, 201);

    const balls = (await (await fetch(`${base}/api/matches/demo/balls?since=0`)).json()).balls;
    assert.ok(balls.length >= 1);
    assert.ok(balls.every((ball, index) => index === 0 || ball.seq > balls[index - 1].seq));
    const score = (await (await fetch(`${base}/api/matches`)).json()).matches[0];
    assert.equal(score.legalBalls, balls.length);
    assert.equal(score.innings, 1);
    assert.ok(Array.isArray(score.inningsScorecards));
    assert.equal(score.overs, `${Math.floor(balls.length / 6)}.${balls.length % 6}`);

    const replayed = await new Promise((resolve, reject) => {
      const socket = new WebSocket(`ws://127.0.0.1:${port}/ws?matchId=demo&since=0`);
      const messages = [];
      const timeout = setTimeout(() => reject(new Error("WebSocket replay timed out")), 3000);
      socket.on("message", (data) => {
        messages.push(JSON.parse(data.toString()));
        if (messages.length >= balls.length) {
          clearTimeout(timeout);
          socket.close();
          resolve(messages);
        }
      });
      socket.on("error", reject);
    });
    assert.equal(replayed.length, balls.length);
    assert.ok(replayed.every((message) => message.type === "ball"));
    assert.deepEqual(replayed.map((message) => message.ball.seq), balls.map((ball) => ball.seq));

    const answer = await (await fetch(`${base}/api/matches/demo/ask`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ question: "Who is the top scorer?" })
    })).json();
    assert.match(answer.answer, /top scorer with \d+ runs|no recorded batting stats/);
    const refusal = await (await fetch(`${base}/api/matches/demo/ask`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ question: "What is the weather tomorrow?" })
    })).json();
    assert.match(refusal.answer, /only answer questions supported/);
  } finally {
    child.kill("SIGTERM");
    await new Promise((resolve) => child.once("exit", resolve));
    await rm(dataDir, { recursive: true, force: true });
  }
});
