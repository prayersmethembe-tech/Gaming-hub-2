'use strict';
// Gaming Hub: one file, no npm packages. Needs Node 22.13 or newer.
const http = require('http'), crypto = require('crypto'), { DatabaseSync } = require('node:sqlite');
const PORT = +process.env.PORT || 3000, OWNER_NUM = process.env.OWNER_ECOCASH || '077 000 0000';
const SITE = process.env.SITE_NAME || 'Amazon Gaming Hub';
const MIN_DEP = 200, MIN_WD = 500, FEE = 10, XP_DAILY = 50, XP_CASUAL = 20; // cents / percent / xp
const PLANS = { Small: [500, 500], Silver: [1200, 1500], Gold: [2200, 3000], Beast: [3500, 5500] }; // [price cents, xp]
const GAMES = ['eFootball', 'PES', 'FIFA', 'FC', 'Subway Surfers', 'CPM 2'];

const db = new DatabaseSync(process.env.DB || 'hub.db');
db.exec(`
PRAGMA journal_mode=WAL;
CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT);
CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY, email TEXT UNIQUE, name TEXT, game_id TEXT DEFAULT '', pass TEXT,
  role TEXT DEFAULT 'player', bal INTEGER DEFAULT 0, win INTEGER DEFAULT 0, xp INTEGER DEFAULT 0, plan TEXT DEFAULT 'Free',
  terms_at TEXT, xp_day TEXT DEFAULT '', banned INTEGER DEFAULT 0, ts TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS tx(id INTEGER PRIMARY KEY, uid INTEGER, type TEXT, amt INTEGER, fee INTEGER DEFAULT 0, ref TEXT,
  status TEXT DEFAULT 'done', note TEXT DEFAULT '', ts TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE UNIQUE INDEX IF NOT EXISTS dep_ref ON tx(ref) WHERE type='deposit';
CREATE TABLE IF NOT EXISTS tour(id INTEGER PRIMARY KEY, title TEXT, game TEXT, fee INTEGER, max INTEGER, p1 INTEGER, p2 INTEGER,
  status TEXT DEFAULT 'open', ts TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS entry(tid INTEGER, uid INTEGER, PRIMARY KEY(tid, uid));
CREATE TABLE IF NOT EXISTS match(id INTEGER PRIMARY KEY, tid INTEGER, rnd INTEGER, a INTEGER, b INTEGER, ra TEXT, rb TEXT,
  win INTEGER, status TEXT DEFAULT 'open', game TEXT, ts TEXT DEFAULT CURRENT_TIMESTAMP);
`);
const q = (s, ...a) => db.prepare(s).all(...a), one = (s, ...a) => db.prepare(s).get(...a), run = (s, ...a) => db.prepare(s).run(...a);
const atomic = f => { db.exec('BEGIN IMMEDIATE'); try { const r = f(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; } };
class E extends Error { constructor(m, c = 400) { super(m); this.c = c; } }
const bad = (m, c) => { throw new E(m, c); };

// ---------- security ----------
let SECRET = process.env.SECRET || (one("SELECT v FROM meta WHERE k='secret'") || {}).v;
if (!SECRET) { SECRET = crypto.randomBytes(32).toString('hex'); run("INSERT INTO meta VALUES('secret',?)", SECRET); }
const hash = (p, s = crypto.randomBytes(16).toString('hex')) => s + ':' + crypto.scryptSync(p, s, 32).toString('hex');
const check = (p, h) => { const [s, x] = h.split(':'), y = crypto.scryptSync(p, s, 32).toString('hex'); return crypto.timingSafeEqual(Buffer.from(x), Buffer.from(y)); };
const mac = p => crypto.createHmac('sha256', SECRET).update(p).digest('base64url');
const sign = id => { const p = Buffer.from(JSON.stringify({ id, e: Date.now() + 7 * 864e5 })).toString('base64url'); return p + '.' + mac(p); };
const verify = t => { try { const [p, s] = t.split('.'), g = mac(p); if (s.length !== g.length || !crypto.timingSafeEqual(Buffer.from(s), Buffer.from(g))) return null; const d = JSON.parse(Buffer.from(p, 'base64url')); return d.e > Date.now() ? d.id : null; } catch (e) { return null; } };
const hits = new Map();
const limit = (k, n) => { const now = Date.now(), h = (hits.get(k) || []).filter(t => now - t < 9e5); if (h.length >= n) bad('Too many tries. Wait 15 minutes.', 429); h.push(now); hits.set(k, h); };

if (process.env.OWNER_EMAIL && process.env.OWNER_PASSWORD && !one('SELECT 1 FROM users WHERE role=?', 'owner'))
  run("INSERT INTO users(email,name,pass,role) VALUES(?,?,?,'owner')", process.env.OWNER_EMAIL.toLowerCase(), 'Owner', hash(process.env.OWNER_PASSWORD));
if (!one('SELECT 1 FROM users WHERE role=?', 'owner')) console.warn('No owner yet. Set OWNER_EMAIL and OWNER_PASSWORD and restart.');

// ---------- helpers ----------
const cents = v => { const n = Math.round(Number(v) * 100); if (!Number.isFinite(n) || n <= 0) bad('Enter a valid amount'); return n; };
const int = (v, lo, hi) => { const n = Number(v); if (!Number.isInteger(n) || n < lo || n > hi) bad('Invalid number'); return n; };
const addTx = (uid, type, amt, extra = {}) => run('INSERT INTO tx(uid,type,amt,fee,ref,status,note) VALUES(?,?,?,?,?,?,?)', uid, type, amt, extra.fee || 0, extra.ref || null, extra.status || 'done', extra.note || '');
const spend = (uid, c) => { const u = one('SELECT bal,win FROM users WHERE id=?', uid); if (u.bal + u.win < c) bad('Not enough balance. Deposit first.'); const fb = Math.min(u.bal, c); run('UPDATE users SET bal=bal-?, win=win-? WHERE id=?', fb, c - fb, uid); };
const pay = (uid, c, note) => { run('UPDATE users SET win=win+? WHERE id=?', c, uid); addTx(uid, 'prize', c, { note }); };
const shuffle = a => { for (let i = a.length - 1; i > 0; i--) { const j = crypto.randomInt(i + 1); [a[i], a[j]] = [a[j], a[i]]; } return a; };

function startTour(t) {
  const ids = shuffle(q('SELECT uid FROM entry WHERE tid=?', t.id).map(r => r.uid));
  for (let i = 0; i < ids.length; i += 2) run('INSERT INTO match(tid,rnd,a,b,game) VALUES(?,1,?,?,?)', t.id, ids[i], ids[i + 1], t.game);
  run("UPDATE tour SET status='running' WHERE id=?", t.id);
}
function finish(m, winner) {
  run("UPDATE match SET win=?, status='done' WHERE id=?", winner, m.id);
  if (!m.tid) return run('UPDATE users SET xp=xp+? WHERE id=?', XP_CASUAL * 2, winner);
  if (one("SELECT COUNT(*) n FROM match WHERE tid=? AND rnd=? AND status!='done'", m.tid, m.rnd).n) return;
  const ms = q('SELECT * FROM match WHERE tid=? AND rnd=? ORDER BY id', m.tid, m.rnd), t = one('SELECT * FROM tour WHERE id=?', m.tid);
  if (ms.length === 1) {
    pay(winner, t.p1, t.title + ' 1st place'); pay(winner === ms[0].a ? ms[0].b : ms[0].a, t.p2, t.title + ' 2nd place');
    return run("UPDATE tour SET status='done' WHERE id=?", t.id);
  }
  const w = ms.map(x => x.win);
  for (let i = 0; i < w.length; i += 2) run('INSERT INTO match(tid,rnd,a,b,game) VALUES(?,?,?,?,?)', t.id, m.rnd + 1, w[i], w[i + 1], t.game);
}
const pub = u => ({ id: u.id, email: u.email, name: u.name, game_id: u.game_id, role: u.role, bal: u.bal, win: u.win, xp: u.xp, plan: u.plan, terms: !!u.terms_at });

// ---------- routes ----------
const routes = [];
const R = (m, p, auth, f) => routes.push([m, new RegExp('^' + p + '$'), auth, f]); // auth: 0 none, 'n' user, 1 user+terms, 2 owner

R('POST', '/api/register', 0, ({ b, ip }) => {
  limit('r' + ip, 10);
  const email = String(b.email || '').trim().toLowerCase(), name = String(b.name || '').trim();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) bad('Enter a valid email');
  if (name.length < 2 || name.length > 20) bad('Gamer name must be 2 to 20 characters');
  if (String(b.pass || '').length < 8) bad('Password must be at least 8 characters');
  if (one('SELECT 1 FROM users WHERE email=?', email)) bad('That email already has an account');
  const r = run('INSERT INTO users(email,name,pass) VALUES(?,?,?)', email, name, hash(b.pass));
  return { token: sign(Number(r.lastInsertRowid)) };
});
R('POST', '/api/login', 0, ({ b, ip }) => {
  const email = String(b.email || '').trim().toLowerCase(); limit('l' + ip + email, 10);
  const u = one('SELECT * FROM users WHERE email=?', email);
  if (!u || !check(String(b.pass || ''), u.pass)) bad('Wrong email or password', 401);
  if (u.banned) bad('This account is banned', 403);
  return { token: sign(u.id) };
});
R('POST', '/api/terms', 'n', ({ u, b }) => {
  if (b.age18 !== true) bad('You must confirm you are 18 or older');
  run("UPDATE users SET terms_at=datetime('now') WHERE id=?", u.id); return {};
});
R('POST', '/api/profile', 1, ({ u, b }) => { run('UPDATE users SET game_id=? WHERE id=?', String(b.game_id || '').trim().slice(0, 40), u.id); return {}; });
R('POST', '/api/xp/claim', 1, ({ u }) => {
  const d = new Date().toISOString().slice(0, 10); if (u.xp_day === d) bad('Already claimed today. Come back tomorrow!');
  run('UPDATE users SET xp=xp+?, xp_day=? WHERE id=?', XP_DAILY, d, u.id); return {};
});
R('POST', '/api/deposit', 1, ({ u, b }) => {
  const amt = cents(b.amount), ref = String(b.ref || '').trim().toUpperCase();
  if (amt < MIN_DEP) bad('Minimum deposit is $' + MIN_DEP / 100);
  if (!/^[A-Z0-9.\-]{4,30}$/.test(ref)) bad('Enter the EcoCash reference code from your SMS');
  if (one("SELECT COUNT(*) n FROM tx WHERE uid=? AND type='deposit' AND status='pending'", u.id).n >= 5) bad('Too many pending deposits');
  if (one("SELECT 1 FROM tx WHERE type='deposit' AND ref=?", ref)) bad('That reference code was already used');
  addTx(u.id, 'deposit', amt, { ref, status: 'pending' }); return {};
});
R('POST', '/api/withdraw', 1, ({ u, b }) => atomic(() => {
  const amt = cents(b.amount), num = String(b.number || '').replace(/[\s-]/g, '');
  if (amt < MIN_WD) bad('Minimum withdrawal is $' + MIN_WD / 100);
  if (!/^\+?\d{9,15}$/.test(num)) bad('Enter your EcoCash number');
  if (one('SELECT win FROM users WHERE id=?', u.id).win < amt) bad('You can only withdraw from your winnings');
  run('UPDATE users SET win=win-? WHERE id=?', amt, u.id);
  addTx(u.id, 'withdraw', amt, { ref: num, fee: Math.round(amt * FEE / 100), status: 'pending' }); return {};
}));
R('POST', '/api/premium', 1, ({ u, b }) => atomic(() => {
  const p = PLANS[b.plan]; if (!p) bad('Unknown plan');
  spend(u.id, p[0]); run('UPDATE users SET xp=xp+?, plan=? WHERE id=?', p[1], b.plan, u.id);
  addTx(u.id, 'premium', p[0], { note: b.plan }); return {};
}));
R('POST', '/api/join/(\\d+)', 1, ({ u, p }) => atomic(() => {
  const t = one('SELECT * FROM tour WHERE id=?', p[0]); if (!t || t.status !== 'open') bad('This cup is not open');
  if (one('SELECT 1 FROM entry WHERE tid=? AND uid=?', t.id, u.id)) bad('You already joined');
  if (one('SELECT COUNT(*) n FROM entry WHERE tid=?', t.id).n >= t.max) bad('Cup is full');
  spend(u.id, t.fee); run('INSERT INTO entry VALUES(?,?)', t.id, u.id); addTx(u.id, 'entry', t.fee, { note: t.title });
  if (one('SELECT COUNT(*) n FROM entry WHERE tid=?', t.id).n === t.max) startTour(t); return {};
}));
R('POST', '/api/report/(\\d+)', 1, ({ u, b, p }) => atomic(() => {
  const m = one('SELECT * FROM match WHERE id=?', p[0]); if (!m || m.status !== 'open' || (m.a !== u.id && m.b !== u.id)) bad('Match not available');
  const me = int(b.me, 0, 99), op = int(b.opp, 0, 99), col = m.a === u.id ? 'ra' : 'rb';
  if (m[col]) bad('You already reported this match');
  run('UPDATE match SET ' + col + '=? WHERE id=?', JSON.stringify([me, op]), m.id);
  const x = one('SELECT * FROM match WHERE id=?', m.id); if (!x.ra || !x.rb) return { msg: 'Waiting for your opponent to report' };
  const A = JSON.parse(x.ra), B = JSON.parse(x.rb);
  if (A[0] !== B[1] || A[1] !== B[0]) { run("UPDATE match SET status='dispute' WHERE id=?", m.id); return { msg: 'Scores do not match. The owner will decide.' }; }
  if (A[0] === A[1]) { run('UPDATE match SET ra=NULL, rb=NULL WHERE id=?', m.id); return { msg: 'Draws are not allowed. Replay and report again.' }; }
  finish(x, A[0] > A[1] ? x.a : x.b); return { msg: 'Result confirmed' };
}));
R('POST', '/api/casual', 1, ({ u, b }) => atomic(() => {
  if (!GAMES.includes(b.game)) bad('Pick a game');
  if (u.xp < XP_CASUAL) bad('You need ' + XP_CASUAL + ' XP. Claim free XP or buy a plan.');
  run('UPDATE users SET xp=xp-? WHERE id=?', XP_CASUAL, u.id); run("INSERT INTO match(tid,rnd,a,status,game) VALUES(NULL,0,?,'wait',?)", u.id, b.game); return {};
}));
R('POST', '/api/casual/(\\d+)/accept', 1, ({ u, p }) => atomic(() => {
  const m = one("SELECT * FROM match WHERE id=? AND status='wait'", p[0]); if (!m || m.a === u.id) bad('Challenge not available');
  if (one('SELECT xp FROM users WHERE id=?', u.id).xp < XP_CASUAL) bad('You need ' + XP_CASUAL + ' XP');
  run('UPDATE users SET xp=xp-? WHERE id=?', XP_CASUAL, u.id); run("UPDATE match SET b=?, status='open' WHERE id=?", u.id, m.id); return {};
}));
R('POST', '/api/casual/(\\d+)/cancel', 1, ({ u, p }) => atomic(() => {
  const m = one("SELECT * FROM match WHERE id=? AND status='wait' AND a=?", p[0], u.id); if (!m) bad('Not available');
  run('UPDATE users SET xp=xp+? WHERE id=?', XP_CASUAL, u.id); run('DELETE FROM match WHERE id=?', m.id); return {};
}));
R('GET', '/api/state', 'n', ({ u }) => {
  const tours = q("SELECT * FROM tour WHERE status IN ('open','running') OR ts>datetime('now','-3 day') ORDER BY id DESC LIMIT 20").map(t => ({
    ...t, count: one('SELECT COUNT(*) n FROM entry WHERE tid=?', t.id).n, joined: !!one('SELECT 1 FROM entry WHERE tid=? AND uid=?', t.id, u.id) }));
  const matches = q(`SELECT m.*, ua.name an, ua.game_id ag, ub.name bn, ub.game_id bg, t.title FROM match m
    LEFT JOIN users ua ON ua.id=m.a LEFT JOIN users ub ON ub.id=m.b LEFT JOIN tour t ON t.id=m.tid
    WHERE (m.a=? OR m.b=?) AND m.status IN ('open','dispute','wait')`, u.id, u.id).map(m => {
    const mine = m.a === u.id; return { id: m.id, title: m.title || 'Casual match', game: m.game, status: m.status, opp: mine ? m.bn : m.an, oppId: mine ? m.bg : m.ag, done: !!(mine ? m.ra : m.rb) };
  });
  const open = q("SELECT m.id, m.game, u.name FROM match m JOIN users u ON u.id=m.a WHERE m.status='wait' AND m.a!=? ORDER BY m.id DESC LIMIT 10", u.id);
  return { user: pub(u), tours, matches, open, txs: q('SELECT type,amt,fee,status,note,ts FROM tx WHERE uid=? ORDER BY id DESC LIMIT 25', u.id),
    cfg: { owner: OWNER_NUM, games: GAMES, plans: PLANS, minDep: MIN_DEP, minWd: MIN_WD, fee: FEE, xpDaily: XP_DAILY, xpCasual: XP_CASUAL, site: SITE } };
});
// owner
R('GET', '/api/admin', 2, () => ({
  txs: q("SELECT t.id,t.type,t.amt,t.fee,t.ref,t.ts,u.email,u.name FROM tx t JOIN users u ON u.id=t.uid WHERE t.status='pending' ORDER BY t.id"),
  disputes: q(`SELECT m.id,m.ra,m.rb,ua.name an,ub.name bn,m.a,m.b FROM match m JOIN users ua ON ua.id=m.a JOIN users ub ON ub.id=m.b WHERE m.status='dispute'`) }));
R('POST', '/api/admin/tx/(\\d+)', 2, ({ b, p }) => atomic(() => {
  const t = one("SELECT * FROM tx WHERE id=? AND status='pending'", p[0]); if (!t) bad('Already handled');
  if (t.type === 'deposit' && b.action === 'approve') { run('UPDATE users SET bal=bal+? WHERE id=?', t.amt, t.uid); run("UPDATE tx SET status='done' WHERE id=?", t.id); }
  else if (t.type === 'withdraw' && b.action === 'paid') run("UPDATE tx SET status='done' WHERE id=?", t.id);
  else if (b.action === 'reject') { if (t.type === 'withdraw') run('UPDATE users SET win=win+? WHERE id=?', t.amt, t.uid); run("UPDATE tx SET status='rejected' WHERE id=?", t.id); }
  else bad('Bad action'); return {};
}));
R('POST', '/api/admin/tour', 2, ({ b }) => {
  const fee = cents(b.fee), max = int(b.max, 4, 16), p1 = cents(b.first), p2 = cents(b.second);
  if (![4, 8, 16].includes(max)) bad('Players must be 4, 8 or 16');
  if (fee * max < p1 + p2) bad('Prizes are bigger than the pool. Raise the fee or lower the prizes.');
  run('INSERT INTO tour(title,game,fee,max,p1,p2) VALUES(?,?,?,?,?,?)', String(b.title || 'Cup').slice(0, 60), GAMES.includes(b.game) ? b.game : 'eFootball', fee, max, p1, p2); return {};
});
R('POST', '/api/admin/tour/(\\d+)/cancel', 2, ({ p }) => atomic(() => {
  const t = one("SELECT * FROM tour WHERE id=? AND status='open'", p[0]); if (!t) bad('Only open cups can be cancelled');
  for (const e of q('SELECT uid FROM entry WHERE tid=?', t.id)) { run('UPDATE users SET bal=bal+? WHERE id=?', t.fee, e.uid); addTx(e.uid, 'refund', t.fee, { note: t.title }); }
  run("UPDATE tour SET status='cancelled' WHERE id=?", t.id); return {};
}));
R('POST', '/api/admin/match/(\\d+)', 2, ({ b, p }) => atomic(() => {
  const m = one("SELECT * FROM match WHERE id=? AND status='dispute'", p[0]); if (!m || ![m.a, m.b].includes(b.winner)) bad('Bad request'); finish(m, b.winner); return {};
}));
R('POST', '/api/admin/ban', 2, ({ b }) => { run("UPDATE users SET banned=1 WHERE email=? AND role!='owner'", String(b.email || '').toLowerCase()); return {}; });

// ---------- server ----------
const RULES = '<h3>1. Who can play</h3><ul><li>You must be 18 or older.</li><li>One account per person with true details.</li><li>Underage or duplicate accounts are banned and winnings are lost.</li></ul>' +
  '<h3>2. Deposits</h3><ul><li>Send EcoCash to the owner number, then enter the amount and EcoCash reference code.</li><li>Minimum deposit $' + MIN_DEP / 100 + '.</li><li>Money is added only after the owner sees it in their own EcoCash. Fake or reused codes mean a permanent ban.</li><li>Entry fees are not refunded once a cup starts. If a cup is cancelled you get your fee back.</li></ul>' +
  '<h3>3. Withdrawals</h3><ul><li>Minimum withdrawal $' + MIN_WD / 100 + ', from winnings only.</li><li>A ' + FEE + '% fee is taken from every withdrawal. Withdraw $10 and you get $9.</li><li>Sent to your EcoCash number, usually within 24 hours. We may ask you to prove who you are.</li></ul>' +
  '<h3>4. Fair play</h3><ul><li>No cheating, hacks or fake scores.</li><li>Both players report the score. If they differ, the owner decides and the decision is final.</li><li>Draws are replayed.</li></ul>' +
  '<h3>5. Play responsibly</h3><ul><li>Only play with money you can afford to lose. Winning is never guaranteed.</li></ul>';

const PAGE = require('fs').readFileSync(require('path').join(__dirname, 'page.html'), 'utf8').replace('{{SITE}}', SITE).replace('{{RULES}}', RULES);

http.createServer((req, res) => {
  const send = (c, body, type = 'application/json') => { res.writeHead(c, { 'Content-Type': type + '; charset=utf-8', 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Cache-Control': 'no-store' }); res.end(body); };
  const path = req.url.split('?')[0];
  if (req.method === 'GET' && path === '/') return send(200, PAGE, 'text/html');
  const r = routes.find(x => x[0] === req.method && x[1].test(path));
  if (!r) return send(404, '{"error":"Not found"}');
  let raw = '';
  req.on('data', c => { raw += c; if (raw.length > 1e4) req.destroy(); });
  req.on('end', () => {
    try {
      const ctx = { b: raw ? JSON.parse(raw) : {}, p: r[1].exec(path).slice(1).map(Number), ip: req.socket.remoteAddress };
      if (r[2]) {
        const id = verify((req.headers.authorization || '').slice(7)); ctx.u = id && one('SELECT * FROM users WHERE id=?', id);
        if (!ctx.u || ctx.u.banned) bad('Please log in', 401);
        if (r[2] !== 'n' && !ctx.u.terms_at) bad('Accept the terms first', 403);
        if (r[2] === 2 && ctx.u.role !== 'owner') bad('Owner only', 403);
      }
      send(200, JSON.stringify(r[3](ctx)));
    } catch (e) { if (!(e instanceof E)) console.error(e); send(e.c || 500, JSON.stringify({ error: e instanceof E ? e.message : e instanceof SyntaxError ? 'Bad request' : 'Server error' })); }
  });
}).listen(PORT, () => console.log(SITE + ' running on http://localhost:' + PORT));
