require('dotenv').config();
const express      = require('express');
const session      = require('express-session');
const passport     = require('passport');
const { Strategy } = require('passport-google-oauth20');
const Database     = require('better-sqlite3');
const { WebSocketServer, WebSocket } = require('ws');
const { v4: uuid } = require('uuid');
const path         = require('path');
const http         = require('http');
const url          = require('url');

// ═══════════════════════════════════════════════════════════════
//  DATABASE
// ═══════════════════════════════════════════════════════════════
const db = new Database(path.join(__dirname, 'ircloud.db'));
db.pragma('journal_mode = WAL');
db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    google_id  TEXT    UNIQUE NOT NULL,
    name       TEXT,
    email      TEXT,
    avatar     TEXT
  );
  CREATE TABLE IF NOT EXISTS remotes (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id     INTEGER NOT NULL,
    name        TEXT    NOT NULL,
    device_type TEXT    DEFAULT 'AC',
    api_key     TEXT    UNIQUE NOT NULL,
    created_at  TEXT    DEFAULT (datetime('now')),
    FOREIGN KEY(user_id) REFERENCES users(id)
  );
  CREATE TABLE IF NOT EXISTS buttons (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    remote_id   INTEGER NOT NULL,
    name        TEXT    NOT NULL,
    raw_data    TEXT,
    freq        INTEGER DEFAULT 38,
    captured    INTEGER DEFAULT 0,
    sort_order  INTEGER DEFAULT 0,
    FOREIGN KEY(remote_id) REFERENCES remotes(id)
  );
`);

// Helpers
const Q = {
  saveUser: (gid, name, email, avatar) => {
    db.prepare('INSERT OR IGNORE INTO users (google_id,name,email,avatar) VALUES(?,?,?,?)').run(gid,name,email,avatar);
    db.prepare('UPDATE users SET name=?,email=?,avatar=? WHERE google_id=?').run(name,email,avatar,gid);
    return db.prepare('SELECT * FROM users WHERE google_id=?').get(gid);
  },
  userById:    (id)     => db.prepare('SELECT * FROM users WHERE id=?').get(id),
  remotes:     (uid)    => db.prepare('SELECT * FROM remotes WHERE user_id=? ORDER BY id DESC').all(uid),
  remote:      (id)     => db.prepare('SELECT * FROM remotes WHERE id=?').get(id),
  remoteByKey: (key)    => db.prepare('SELECT * FROM remotes WHERE api_key=?').get(key),
  addRemote:   (uid,n,dt,key) => db.prepare('INSERT INTO remotes(user_id,name,device_type,api_key) VALUES(?,?,?,?)').run(uid,n,dt,key),
  delRemote:   (id,uid) => db.prepare('DELETE FROM remotes WHERE id=? AND user_id=?').run(id,uid),
  buttons:     (rid)    => db.prepare('SELECT * FROM buttons WHERE remote_id=? ORDER BY sort_order,id').all(rid),
  button:      (id)     => db.prepare('SELECT * FROM buttons WHERE id=?').get(id),
  addButton:   (rid,n,o)=> db.prepare('INSERT INTO buttons(remote_id,name,sort_order) VALUES(?,?,?)').run(rid,n,o),
  saveIR:      (raw,freq,id) => db.prepare('UPDATE buttons SET raw_data=?,freq=?,captured=1 WHERE id=?').run(raw,freq,id),
  delButton:   (id)     => db.prepare('DELETE FROM buttons WHERE id=?').run(id),
  delButtons:  (rid)    => db.prepare('DELETE FROM buttons WHERE remote_id=?').run(rid),
};

// ═══════════════════════════════════════════════════════════════
//  EXPRESS + PASSPORT
// ═══════════════════════════════════════════════════════════════
const app    = express();
const server = http.createServer(app);

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));
app.use(session({
  secret: process.env.SESSION_SECRET || 'ircloud-dev-secret',
  resave: false, saveUninitialized: false,
  cookie: { maxAge: 7*24*60*60*1000 }
}));

passport.use(new Strategy({
  clientID:     process.env.GOOGLE_CLIENT_ID,
  clientSecret: process.env.GOOGLE_CLIENT_SECRET,
  callbackURL:  `${process.env.BASE_URL || 'http://localhost:3000'}/auth/google/callback`
}, (_at, _rt, profile, done) => {
  const email  = profile.emails?.[0]?.value || '';
  const avatar = profile.photos?.[0]?.value || '';
  try { done(null, Q.saveUser(profile.id, profile.displayName, email, avatar)); }
  catch(e) { done(e); }
}));
passport.serializeUser((u, done) => done(null, u.id));
passport.deserializeUser((id, done) => done(null, Q.userById(id) || false));

app.use(passport.initialize());
app.use(passport.session());

const auth = (req, res, next) =>
  req.isAuthenticated() ? next() : res.status(401).json({ error: 'Unauthorized' });

// ── In-memory token store for WS auth ─────────────────────────
const wsTokens = new Map(); // token → userId
function mkToken(userId) {
  const t = uuid();
  // invalidate old tokens for this user
  for (const [k,v] of wsTokens) if (v === userId) wsTokens.delete(k);
  wsTokens.set(t, userId);
  return t;
}

// ═══════════════════════════════════════════════════════════════
//  AUTH ROUTES
// ═══════════════════════════════════════════════════════════════
app.get('/auth/google',
  passport.authenticate('google', { scope: ['profile','email'] }));

app.get('/auth/google/callback',
  passport.authenticate('google', { failureRedirect: '/?authError=1' }),
  (req, res) => { req.session.wsToken = mkToken(req.user.id); res.redirect('/'); });

app.get('/auth/logout', (req, res) =>
  req.logout(() => res.redirect('/')));

app.get('/auth/me', (req, res) => {
  if (!req.isAuthenticated()) return res.json({ user: null });
  const tok = req.session.wsToken || mkToken(req.user.id);
  req.session.wsToken = tok;
  const { id, name, email, avatar } = req.user;
  res.json({ user: { id, name, email, avatar }, wsToken: tok });
});

// ═══════════════════════════════════════════════════════════════
//  REST API
// ═══════════════════════════════════════════════════════════════

// — Remotes ——————————————————————————————————————————————————
app.get('/api/remotes', auth, (req, res) => {
  const rows = Q.remotes(req.user.id).map(r => ({
    ...r,
    online: deviceSockets.has(r.api_key),
    readMode: readState.get(r.api_key)?.enabled || false
  }));
  res.json(rows);
});

app.post('/api/remotes', auth, (req, res) => {
  const { name, device_type } = req.body;
  if (!name?.trim()) return res.status(400).json({ error: 'Name required' });
  const api_key = uuid().replace(/-/g,'').toUpperCase().slice(0,24);
  const info = Q.addRemote(req.user.id, name.trim(), device_type || 'AC', api_key);
  res.json({ id: info.lastInsertRowid, user_id: req.user.id, name: name.trim(),
    device_type: device_type||'AC', api_key, online: false });
});

app.delete('/api/remotes/:id', auth, (req, res) => {
  Q.delButtons(req.params.id);
  Q.delRemote(req.params.id, req.user.id);
  res.json({ ok: true });
});

// — Buttons ——————————————————————————————————————————————————
app.get('/api/remotes/:id/buttons', auth, (req, res) => {
  const r = Q.remote(req.params.id);
  if (!r || r.user_id !== req.user.id) return res.status(404).json({ error: 'Not found' });
  res.json(Q.buttons(req.params.id));
});

app.post('/api/remotes/:id/buttons', auth, (req, res) => {
  const r = Q.remote(req.params.id);
  if (!r || r.user_id !== req.user.id) return res.status(403).json({ error: 'Forbidden' });
  const { name, sort_order } = req.body;
  if (!name?.trim()) return res.status(400).json({ error: 'Name required' });
  const info = Q.addButton(req.params.id, name.trim(), sort_order || 0);
  res.json({ id: info.lastInsertRowid, remote_id: Number(req.params.id),
    name: name.trim(), captured: 0, freq: 38 });
});

app.delete('/api/buttons/:id', auth, (req, res) => {
  const btn = Q.button(req.params.id);
  if (!btn) return res.status(404).json({ error: 'Not found' });
  const r = Q.remote(btn.remote_id);
  if (!r || r.user_id !== req.user.id) return res.status(403).json({ error: 'Forbidden' });
  Q.delButton(req.params.id);
  res.json({ ok: true });
});

// ═══════════════════════════════════════════════════════════════
//  WEBSOCKET
// ═══════════════════════════════════════════════════════════════
const wss          = new WebSocketServer({ noServer: true });
const deviceSockets = new Map(); // api_key → WS (NodeMCU)
const roomSockets   = new Map(); // remote_id → Set<WS> (browsers)
const readState     = new Map(); // api_key → { enabled, button_id }

const send = (ws, obj) => {
  if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
};
const broadcast = (remoteId, obj) => {
  roomSockets.get(Number(remoteId))?.forEach(ws => send(ws, obj));
};
const toDevice = (apiKey, obj) => {
  const ws = deviceSockets.get(apiKey);
  if (ws?.readyState === WebSocket.OPEN) { ws.send(JSON.stringify(obj)); return true; }
  return false;
};

wss.on('connection', (ws, req) => {
  const p = new url.URL(req.url, 'http://x').searchParams;
  const type = p.get('type');

  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  //  NODE MCU DEVICE
  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  if (type === 'device') {
    const apiKey = p.get('api_key');
    if (!apiKey) { ws.close(4001, 'No API key'); return; }
    const remote = Q.remoteByKey(apiKey);
    if (!remote) { ws.close(4002, 'Invalid API key'); return; }

    deviceSockets.set(apiKey, ws);
    console.log(`[Device]  ✓ Connected: "${remote.name}" (${apiKey.slice(0,8)}...)`);

    // Tell the device its current read state
    const rs = readState.get(apiKey) || { enabled: false, button_id: null };
    send(ws, { cmd: 'readMode', value: rs.enabled, button_id: rs.button_id });

    // Tell browsers it's online
    broadcast(remote.id, { type: 'deviceStatus', remote_id: remote.id, online: true });

    ws.on('message', raw => {
      try {
        const msg = JSON.parse(raw.toString());

        // IR captured from physical remote
        if (msg.event === 'captured') {
          const { button_id, raw_data, freq } = msg;
          if (!button_id || !raw_data) return;
          Q.saveIR(raw_data, freq || 38, button_id);

          // Disable read mode automatically after one capture
          const rs2 = readState.get(apiKey) || {};
          rs2.enabled   = false;
          rs2.button_id = null;
          readState.set(apiKey, rs2);
          send(ws, { cmd: 'readMode', value: false, button_id: null });

          broadcast(remote.id, { type: 'captured', remote_id: remote.id, button_id, freq: freq || 38 });
          broadcast(remote.id, { type: 'readMode', remote_id: remote.id, value: false, button_id: null });
          console.log(`[Capture] Button ${button_id} → ${remote.name}`);
        }

        if (msg.event === 'ping') send(ws, { cmd: 'pong' });

      } catch(e) { console.error('[Device WS]', e.message); }
    });

    ws.on('close', () => {
      deviceSockets.delete(apiKey);
      broadcast(remote.id, { type: 'deviceStatus', remote_id: remote.id, online: false });
      console.log(`[Device]  ✗ Disconnected: "${remote.name}"`);
    });

    ws.on('error', e => console.error('[Device WS Error]', e.message));
    return;
  }

  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  //  BROWSER CLIENT
  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  if (type === 'browser') {
    const token    = p.get('token');
    const remoteId = Number(p.get('remote_id'));

    // Validate token
    const userId = wsTokens.get(token);
    if (!userId) { ws.close(4003, 'Invalid token'); return; }

    // Validate remote ownership
    const remote = Q.remote(remoteId);
    if (!remote || remote.user_id !== userId) { ws.close(4004, 'Not your remote'); return; }

    if (!roomSockets.has(remoteId)) roomSockets.set(remoteId, new Set());
    roomSockets.get(remoteId).add(ws);
    console.log(`[Browser] ✓ Subscribed to remote ${remoteId}`);

    // Send current state immediately
    const rs = readState.get(remote.api_key) || { enabled: false, button_id: null };
    send(ws, { type: 'readMode', remote_id: remoteId, value: rs.enabled, button_id: rs.button_id });
    send(ws, { type: 'deviceStatus', remote_id: remoteId, online: deviceSockets.has(remote.api_key) });

    ws.on('message', raw => {
      try {
        const msg = JSON.parse(raw.toString());

        // Toggle read mode
        if (msg.action === 'readMode') {
          const rs2 = readState.get(remote.api_key) || {};
          rs2.enabled   = !!msg.value;
          rs2.button_id = msg.value ? rs2.button_id : null;
          readState.set(remote.api_key, rs2);
          toDevice(remote.api_key, { cmd: 'readMode', value: rs2.enabled, button_id: rs2.button_id });
          broadcast(remoteId, { type: 'readMode', remote_id: remoteId, value: rs2.enabled, button_id: rs2.button_id });
        }

        // Select button for capture
        if (msg.action === 'selectButton') {
          const rs2 = readState.get(remote.api_key) || { enabled: true };
          rs2.button_id = msg.button_id;
          rs2.enabled   = true;
          readState.set(remote.api_key, rs2);
          toDevice(remote.api_key, { cmd: 'readMode', value: true, button_id: msg.button_id });
          broadcast(remoteId, { type: 'selected', remote_id: remoteId, button_id: msg.button_id });
        }

        // Trigger: send IR to AC
        if (msg.action === 'send') {
          const btn = Q.button(msg.button_id);
          if (!btn || !btn.captured || !btn.raw_data)
            return send(ws, { type: 'error', msg: 'Button not captured yet' });
          const ok = toDevice(remote.api_key, { cmd: 'send', raw_data: btn.raw_data, freq: btn.freq || 38 });
          broadcast(remoteId, { type: 'sent', remote_id: remoteId, button_id: msg.button_id, ok });
          if (!ok) send(ws, { type: 'error', msg: 'Device offline' });
        }

      } catch(e) { console.error('[Browser WS]', e.message); }
    });

    ws.on('close', () => {
      roomSockets.get(remoteId)?.delete(ws);
      if (roomSockets.get(remoteId)?.size === 0) roomSockets.delete(remoteId);
    });

    ws.on('error', e => console.error('[Browser WS Error]', e.message));
    return;
  }

  ws.close(4000, 'Unknown client type');
});

// HTTP → WS upgrade
server.on('upgrade', (req, socket, head) => {
  if (new url.URL(req.url, 'http://x').pathname === '/ws')
    wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, req));
  else socket.destroy();
});

// ═══════════════════════════════════════════════════════════════
//  START
// ═══════════════════════════════════════════════════════════════
const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`\n🚀  IR Cloud running → http://localhost:${PORT}`);
  console.log(`📡  WebSocket       → ws://localhost:${PORT}/ws`);
  console.log(`\n⚙️   Copy .env.example → .env and fill Google credentials\n`);
});
