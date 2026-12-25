import React, { useCallback, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import "./styles.css";

// Netlify frontend -> Render backend. In local development, Vite proxies /api and /ws.
const API = (import.meta.env.VITE_API_BASE_URL || "").replace(/\/$/, "") + "/api";
const WS_BASE = (import.meta.env.VITE_WS_URL || "").replace(/\/$/, "") ||
  `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws`;
const demoUser = { name: "Guest", role: "fan" };
function App() {
  const [match, setMatch] = useState(null);
  const [balls, setBalls] = useState([]);
  const [leaderboard, setLeaderboard] = useState([]);
  const [chat, setChat] = useState([]);
  const [user, setUser] = useState(() => JSON.parse(localStorage.getItem("kb-user") || "null"));
  const [token, setToken] = useState(() => localStorage.getItem("kb-token") || "");
  const [connection, setConnection] = useState("connecting");
  const [tab, setTab] = useState("live");
  const [question, setQuestion] = useState("");
  const [answer, setAnswer] = useState("");
  const [chatText, setChatText] = useState("");
  const [authOpen, setAuthOpen] = useState(false);
  const [authMode, setAuthMode] = useState("signup");
  const [notice, setNotice] = useState("");
  const [loading, setLoading] = useState(true);
  const [prediction, setPrediction] = useState("");
  const feedRef = useRef(null);
  const authHeader = token ? { Authorization: `Bearer ${token}` } : {};

  const refresh = useCallback(async () => {
    try {
      const [matchRes, leaderboardRes, chatRes] = await Promise.all([
        fetch(`${API}/matches`), fetch(`${API}/matches/demo/leaderboard`), fetch(`${API}/matches/demo/chat`)
      ]);
      if (!matchRes.ok || !leaderboardRes.ok || !chatRes.ok) throw new Error("Could not load match data.");
      const matchData = await matchRes.json();
      setMatch(matchData.matches.find((item) => item.id === "demo") ?? null);
      setLeaderboard((await leaderboardRes.json()).leaderboard);
      setChat((await chatRes.json()).messages);
    } catch (error) { setNotice(error.message); }
    finally { setLoading(false); }
  }, []);
  useEffect(() => { refresh(); }, [refresh]);

  useEffect(() => {
    let socket;
    let retry;
    let active = true;
    const connect = async () => {
      try {
        const response = await fetch(`${API}/matches/demo/balls?since=0`);
        const data = await response.json();
        if (!active) return;
        setBalls(data.balls);
        const since = data.balls.at(-1)?.seq ?? 0;
        if (!response.ok) throw new Error("Could not load live ball data.");
        socket = new WebSocket(`${WS_BASE}?matchId=demo&since=${since}`);
        socket.onopen = () => setConnection("live");
        socket.onclose = () => {
          setConnection("reconnecting");
          if (active) retry = setTimeout(connect, 1200);
        };
        socket.onerror = () => socket.close();
        socket.onmessage = (event) => {
          const message = JSON.parse(event.data);
          if (message.type === "ball") {
            setBalls((old) => old.some((ball) => ball.seq === message.ball.seq) ? old :
              [...old, message.ball].slice(-40));
            setMatch(message.score);
          } else if (message.type === "commentary") {
            setBalls((old) => old.map((ball) => ball.seq === message.seq ? { ...ball, commentary: message.commentary } : ball));
          } else if (message.type === "chat") {
            setChat((old) => [...old, message.message].slice(-40));
          } else if (message.type === "predictions_scored") {
            fetch(`${API}/matches/demo/leaderboard`).then((r) => r.json()).then((d) => setLeaderboard(d.leaderboard));
          }
        };
      } catch { setConnection("reconnecting"); retry = setTimeout(connect, 1500); }
    };
    connect();
    return () => { active = false; clearTimeout(retry); socket?.close(); };
  }, []);
  useEffect(() => {
    if (feedRef.current) feedRef.current.scrollTop = 0;
  }, [balls.length]);

  async function request(path, options = {}) {
    const response = await fetch(`${API}${path}`, {
      ...options,
      headers: { "Content-Type": "application/json", ...authHeader, ...options.headers },
      body: options.body ? JSON.stringify(options.body) : undefined
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || "Something went wrong.");
    return data;
  }
  async function submitAuth(event) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    try {
      const mode = authMode === "signup" ? "signup" : "login";
      const data = await request(`/auth/${mode}`, {
        method: "POST",
        body: Object.fromEntries(form.entries())
      });
      setToken(data.token); setUser(data.user); setAuthOpen(false);
      localStorage.setItem("kb-token", data.token);
      localStorage.setItem("kb-user", JSON.stringify(data.user));
      setNotice("");
    } catch (error) { setNotice(error.message); }
  }
  async function submitPrediction(bucket) {
    if (!match) return;
    try {
      await request("/matches/demo/predictions", { method: "POST", body: {
        innings: match.innings, over: Math.floor(match.legalBalls / 6) + 1, bucket
      } });
      setPrediction(bucket); setNotice("Prediction locked in.");
    } catch (error) { setNotice(error.message); }
  }
  async function submitChat(event) {
    event.preventDefault();
    if (!chatText.trim()) return;
    try {
      await request("/matches/demo/chat", { method: "POST", body: { text: chatText } });
      setChatText("");
    } catch (error) { setNotice(error.message); }
  }
  async function askMatch(event) {
    event.preventDefault();
    setAnswer("");
    try {
      const data = await request("/matches/demo/ask", { method: "POST", body: { question } });
      setAnswer(data.answer);
    } catch (error) { setAnswer(error.message); }
  }

  const latest = balls.at(-1);
  const recentBalls = [...balls].slice(-18).reverse();
  const currentOver = match ? Math.floor(match.legalBalls / 6) + 1 : 1;
  const overRuns = balls.filter((ball) => ball.innings === match?.innings && ball.over_number === currentOver)
    .reduce((sum, ball) => sum + ball.runs + ball.extras, 0);
  const displayUser = user ?? demoUser;
  if (loading) return <main className="loading" aria-live="polite"><span className="ball-mark">K</span><p>Getting the match ready...</p></main>;

  return <div className="app-shell">
    <header className="topbar">
      <a className="brand" href="#" aria-label="Krikbuzz Live home"><span className="brand-icon">K</span><span>krikbuzz<span className="brand-live">LIVE</span></span></a>
      <div className="top-actions"><span className={`connection ${connection}`}><i />{connection === "live" ? "LIVE" : "RECONNECTING"}</span>
        {user ? <button className="profile" onClick={() => { setToken(""); setUser(null); localStorage.removeItem("kb-token"); localStorage.removeItem("kb-user"); }}> <span>{user.name.slice(0,1).toUpperCase()}</span>{user.name}<small>Sign out</small></button> :
          <button className="sign-in" onClick={() => setAuthOpen(true)}>Sign in <span>↗</span></button>}
      </div>
    </header>
    <main>
      {notice && <div className="notice" role="status">{notice}<button aria-label="Dismiss" onClick={() => setNotice("")}>×</button></div>}
      <section className="hero">
        <div className="hero-meta"><span className="live-pill"><i />MATCH IN PROGRESS</span><span className="series">INDIA TOUR OF AUSTRALIA · 2025</span></div>
        <h1>Cricket, <span>closer.</span></h1>
        <p className="hero-sub">Every ball. Every feeling. All in one place.</p>
      </section>
      {match ? <section className="score-card" aria-label="Live score">
        <div className="match-heading"><span>3RD T20I</span><span>◉ {match.venue}</span></div>
        <div className="score-main">
          <div className="team"><span className="flag india">IN</span><div><strong>{match.home}</strong><small>THE MEN IN BLUE</small></div></div>
          <div className="score"><strong>{match.score}<em>/{match.wickets}</em></strong><span>{match.overs} <i>OVERS</i></span></div>
          <div className="team away"><div><strong>{match.away}</strong><small>THE AUSSIES</small></div><span className="flag aus">AU</span></div>
        </div>
        <div className="score-footer"><span><b>CRR</b> {match.runRate}</span><span className="innings-tag">INDIA · INNINGS {match.innings}</span><span>RUN RATE <b>{match.runRate}</b></span></div>
      </section> : <section className="empty-state">No live match is available right now.</section>}
      <nav className="tabs" aria-label="Match centre sections">
        {["live", "predict", "fans", "ask"].map((item) => <button key={item} className={tab === item ? "active" : ""} onClick={() => setTab(item)}>
          {item === "live" ? "Live" : item === "predict" ? "Predict" : item === "fans" ? "Fan zone" : "Ask AI"}
          {item === "fans" && <span className="live-count">{chat.length}</span>}
        </button>)}
      </nav>
      <section className="content-grid">
        <div className="main-panel">
          {tab === "live" && <div className="panel">
            <div className="section-heading"><div><span className="eyebrow">THE ACTION</span><h2>Ball by ball</h2></div><span className="delivery-count">{balls.length} DELIVERIES</span></div>
            {latest && <div className="now-playing"><div className="now-dot"><span /></div><div><small>JUST HAPPENED · {latest.over_number}.{latest.ball_number} OVERS</small><p>{latest.commentary || `${latest.batter} at the crease.`}</p></div><span className={`runs-chip ${latest.wicket ? "wicket" : ""}`}>{latest.wicket ? "W" : latest.runs + latest.extras}</span></div>}
            <div className="ball-strip" aria-label="Recent deliveries">{recentBalls.map((ball) => <span key={ball.seq} title={`${ball.over_number}.${ball.ball_number}: ${ball.commentary}`} className={`ball-dot ${ball.wicket ? "wicket" : ball.runs + ball.extras >= 4 ? "boundary" : ""}`}>{ball.wicket ? "W" : ball.runs + ball.extras}</span>)}</div>
            <div className="feed-head"><span>OVER {currentOver} · {match?.home?.toUpperCase()}</span><span>LIVE FEED</span></div>
            <div className="delivery-feed" ref={feedRef} aria-live="polite" aria-label="Ball-by-ball commentary">
              {recentBalls.length ? recentBalls.map((ball) => <article key={ball.seq} className="delivery-row"><span className="delivery-over">{ball.over_number}.{ball.ball_number}</span><span className={`delivery-result ${ball.wicket ? "is-wicket" : ""}`}>{ball.wicket ? "W" : ball.runs + ball.extras}</span><div><strong>{ball.batter}</strong><p>{ball.commentary}</p></div><time>{ball.wicket ? "WICKET" : ball.runs + ball.extras ? `${ball.runs + ball.extras} RUN${ball.runs + ball.extras === 1 ? "" : "S"}` : "DOT"}</time></article>) : <p className="muted">Waiting for the first delivery...</p>}
            </div>
          </div>}
          {tab === "predict" && <div className="panel feature-panel"><span className="eyebrow">READ THE GAME</span><h2>Call the over.</h2><p className="muted">How many runs will India score in over {currentOver}?</p><div className="over-progress"><span>OVER {currentOver}</span><div>{Array.from({ length: 6 }, (_, i) => <i key={i} className={i < ((match?.legalBalls ?? 0) % 6) ? "filled" : ""} />)}</div><small>{overRuns} so far</small></div><div className="bucket-options">{["0-5", "6-10", "11+"].map((bucket) => <button key={bucket} onClick={() => submitPrediction(bucket)} disabled={!!prediction || !token} className={prediction === bucket ? "selected" : ""}><strong>{bucket}</strong><span>{bucket === "11+" ? "big over" : bucket === "0-5" ? "building" : "steady"}</span></button>)}</div>{prediction && <p className="success-copy">✓ Your {prediction} prediction is locked in</p>}{!token && <button className="text-link" onClick={() => setAuthOpen(true)}>Sign in to predict →</button>}<div className="how-points"><span>10 pts</span> spot on <span>3 pts</span> one bucket away</div></div>}
          {tab === "fans" && <div className="panel chat-panel"><div className="section-heading"><div><span className="eyebrow">ALL TOGETHER NOW</span><h2>Fan zone <span className="online-tag"><i />live</span></h2></div></div><div className="chat-messages" aria-live="polite">{chat.length ? chat.slice(-30).map((message) => <div className="chat-message" key={message.id}><span className="avatar">{message.name.slice(0, 1).toUpperCase()}</span><div><strong>{message.name}</strong><p>{message.text}</p></div></div>) : <div className="chat-empty"><span>✳</span><p>First one here? Set the tone.</p></div>}</div><form className="chat-form" onSubmit={submitChat}><label className="sr-only" htmlFor="chat-input">Write a fan message</label><input id="chat-input" value={chatText} onChange={(e) => setChatText(e.target.value)} placeholder={token ? "Say something about the match..." : "Sign in to join the conversation"} disabled={!token} maxLength={300} /><button disabled={!token || !chatText.trim()} aria-label="Send message">↑</button></form><small className="chat-rules">Keep it kind. 5 messages per 10 seconds.</small></div>}
          {tab === "ask" && <div className="panel feature-panel ask-panel"><div className="ask-icon">✳</div><span className="eyebrow">MATCH INTELLIGENCE</span><h2>Ask the match.</h2><p className="muted">A little cricket context, grounded in every ball.</p><form className="ask-form" onSubmit={askMatch}><label htmlFor="question" className="sr-only">Ask a question about the match</label><input id="question" value={question} onChange={(e) => setQuestion(e.target.value)} placeholder="Who’s the top scorer?" /><button aria-label="Ask question">↗</button></form>{answer && <div className="answer-card"><span>✳ MATCH ANSWER</span><p>{answer}</p></div>}<div className="suggested-asks"><button onClick={() => setQuestion("Who is the top scorer?")}>Who’s the top scorer? <span>↗</span></button><button onClick={() => setQuestion("What is the current score?")}>What’s the current score? <span>↗</span></button><button onClick={() => setQuestion("What happened on the last ball?")}>What happened last ball? <span>↗</span></button></div><small>Answers use recorded match data only.</small></div>}
        </div>
        <aside className="sidebar">
          <section className="side-card momentum-card"><div className="side-title"><span className="eyebrow">THE MOMENT</span><span className="spark">✳</span></div><h3>It’s a game of<br /><em>little moments.</em></h3><p>{latest?.commentary || "The next ball could change everything."}</p><div className="moment-stats"><div><span>THIS OVER</span><strong>{overRuns}<small> runs</small></strong></div><div><span>RUN RATE</span><strong>{match?.runRate ?? "0.00"}</strong></div></div></section>
          <section className="side-card leaderboard"><div className="side-title"><div><span className="eyebrow">FANS WHO KNOW</span><h3>Leaderboard</h3></div><span className="trophy">♕</span></div>{leaderboard.length ? leaderboard.slice(0, 5).map((item, index) => <div className="leader-row" key={item.userId}><span className={`rank rank-${index + 1}`}>{String(index + 1).padStart(2, "0")}</span><span className="leader-avatar">{item.name.slice(0, 1).toUpperCase()}</span><strong>{item.name}</strong><span className="points">{item.points}<small> pts</small></span></div>) : <p className="no-leaders">Predictions are in. Your name could be here.</p>}</section>
          <section className="side-card match-note"><span className="eyebrow">THE SETUP</span><p><b>{match?.home}</b> meet <b>{match?.away}</b> in Kolkata. A night match, a packed house, and everything still to play for.</p><span className="note-footer">3RD T20I <i>·</i> {match?.venue?.toUpperCase()}</span></section>
        </aside>
      </section>
    </main>
    <footer className="footer"><span>krikbuzz<span className="brand-live">LIVE</span></span><span>Made for the love of the game. <b>✳</b></span></footer>
    {authOpen && <div className="modal-backdrop" role="presentation" onMouseDown={(e) => { if (e.target === e.currentTarget) setAuthOpen(false); }}><section className="auth-modal" role="dialog" aria-modal="true" aria-labelledby="auth-title"><button className="modal-close" aria-label="Close" onClick={() => setAuthOpen(false)}>×</button><span className="eyebrow">YOUR SEAT IS WAITING</span><h2 id="auth-title">{authMode === "signup" ? "Join the fans." : "Welcome back."}</h2><p>Bring your match-day energy.</p><form onSubmit={submitAuth}>{authMode === "signup" && <label>Your name<input name="name" placeholder="How should we call you?" required /></label>}<label>Email<input type="email" name="email" autoComplete="email" placeholder="you@example.com" required /></label><label>Password<input type="password" name="password" autoComplete={authMode === "signup" ? "new-password" : "current-password"} minLength={8} required /></label><button className="auth-submit">{authMode === "signup" ? "Create account" : "Sign in"} <span>↗</span></button></form><button className="text-link switch-auth" onClick={() => setAuthMode(authMode === "signup" ? "login" : "signup")}>{authMode === "signup" ? "Already a fan? Sign in" : "New around here? Create account"}</button></section></div>}
  </div>;
}

createRoot(document.getElementById("root")).render(<React.StrictMode><App /></React.StrictMode>);
