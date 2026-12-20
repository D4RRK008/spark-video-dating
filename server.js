// Spark — 18+ cam-to-cam dating
// Accounts + matchmaking + WebRTC signaling. Video/audio flows peer-to-peer.
process.removeAllListeners('warning'); // hide node:sqlite "experimental" notice
const express = require('express');
const http = require('http');
const path = require('path');
const { Server } = require('socket.io');
const { q, hashPassword, verifyPassword, createSession, userIdForToken, deleteSession } = require('./db');

const PORT = process.env.PORT || 3000;
const MIN_AGE = 18;
const COOKIE = 'spark_session';
const SECURE_COOKIE = process.env.NODE_ENV === 'production';
// Auto-suspend pending moderator review when this many different people report someone.
const SUSPEND_AFTER_REPORTS = 3;
const SUSPEND_AFTER_UNDERAGE_REPORTS = 2;

const app = express();
const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 1e5 });

// Behind Render's (or any) load balancer: use the real client IP for rate limiting.
if (process.env.TRUST_PROXY !== '0') app.set('trust proxy', 1);
app.use(express.json({ limit: '10kb' }));

app.get('/healthz', (req, res) => res.send('ok'));

// SITE_BANNER (e.g. on the staging service) shows a strip across the top of every page.
app.get('/api/site', (req, res) => res.json({ banner: process.env.SITE_BANNER || '' }));

// WebRTC servers. Set TURN_URL / TURN_USERNAME / TURN_CREDENTIAL so calls connect on strict networks.
app.get('/api/ice', (req, res) => {
  const iceServers = [{ urls: process.env.STUN_URL || 'stun:stun.l.google.com:19302' }];
  if (process.env.TURN_URL) {
    iceServers.push({
      urls: process.env.TURN_URL.split(',').map(s => s.trim()),
      username: process.env.TURN_USERNAME, credential: process.env.TURN_CREDENTIAL,
    });
  }
  res.json({ iceServers });
});
app.use(express.static(path.join(__dirname, 'public')));

// ---- Helpers ----------------------------------------------------------------
const GENDERS = ['man', 'woman', 'nonbinary'];
const SEEKING = ['man', 'woman', 'nonbinary', 'everyone'];
const clean = (s, n) => String(s ?? '').replace(/[<>]/g, '').trim().slice(0, n);

function ageFromDob(dob) {
  const d = new Date(dob);
  if (Number.isNaN(d.getTime())) return -1;
  const now = new Date();
  let age = now.getFullYear() - d.getFullYear();
  const m = now.getMonth() - d.getMonth();
  if (m < 0 || (m === 0 && now.getDate() < d.getDate())) age--;
  return age;
}

function parseCookies(header = '') {
  return Object.fromEntries(header.split(';').map(c => c.trim().split('=')).filter(p => p[0])
    .map(([k, ...v]) => [k, decodeURIComponent(v.join('='))]));
}

function setSessionCookie(res, token) {
  res.cookie(COOKIE, token, { httpOnly: true, sameSite: 'lax', secure: SECURE_COOKIE, maxAge: 30 * 864e5 });
}

function meJson(u) {
  return {
    id: u.id, email: u.email, name: u.name, age: ageFromDob(u.dob), gender: u.gender, seeking: u.seeking,
    minAge: u.min_age, maxAge: u.max_age, bio: u.bio, status: u.status,
    profileComplete: !!(u.name && u.gender),
  };
}

function publicProfile(u) {
  return { id: u.id, name: u.name, age: ageFromDob(u.dob), gender: u.gender, bio: u.bio };
}

// Small in-memory rate limiter for login/signup (per IP).
const attempts = new Map();
function rateLimited(ip, max = 10, windowMs = 15 * 60e3) {
  const now = Date.now();
  const a = attempts.get(ip);
  if (!a || a.reset < now) { attempts.set(ip, { n: 1, reset: now + windowMs }); return false; }
  return ++a.n > max;
}

function requireAuth(req, res, next) {
  const token = parseCookies(req.headers.cookie)[COOKIE];
  const userId = userIdForToken(token);
  const user = userId && q.userById.get(userId);
  if (!user || user.status === 'banned') return res.status(401).json({ error: 'Please log in.' });
  req.user = user;
  req.token = token;
  next();
}

// ---- Account API ------------------------------------------------------------
app.post('/api/signup', (req, res) => {
  if (rateLimited(req.ip)) return res.status(429).json({ error: 'Too many attempts. Try again later.' });
  const email = clean(req.body.email, 254).toLowerCase();
  const password = String(req.body.password ?? '');
  const dob = clean(req.body.dob, 10);
  const age = ageFromDob(dob);

  if (age < MIN_AGE || age > 120) return res.status(400).json({ error: 'You must be 18 or older to use Spark.' });
  if (!req.body.agreed) return res.status(400).json({ error: 'You must accept the community rules.' });
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: 'Please enter a valid email.' });
  if (password.length < 8 || password.length > 200) return res.status(400).json({ error: 'Password must be at least 8 characters.' });
  if (q.userByEmail.get(email)) return res.status(409).json({ error: 'An account with that email already exists.' });

  const { lastInsertRowid } = q.createUser.run(email, hashPassword(password), dob);
  setSessionCookie(res, createSession(Number(lastInsertRowid)));
  res.json(meJson(q.userById.get(lastInsertRowid)));
});

app.post('/api/login', (req, res) => {
  if (rateLimited(req.ip)) return res.status(429).json({ error: 'Too many attempts. Try again later.' });
  const user = q.userByEmail.get(clean(req.body.email, 254).toLowerCase());
  if (!user || !verifyPassword(String(req.body.password ?? ''), user.pass_hash))
    return res.status(401).json({ error: 'Wrong email or password.' });
  if (user.status === 'banned') return res.status(403).json({ error: 'This account has been banned.' });
  setSessionCookie(res, createSession(user.id));
  res.json(meJson(user));
});

app.post('/api/logout', (req, res) => {
  deleteSession(parseCookies(req.headers.cookie)[COOKIE]);
  res.clearCookie(COOKIE);
  res.json({ ok: true });
});

app.get('/api/me', requireAuth, (req, res) => res.json(meJson(req.user)));

app.put('/api/profile', requireAuth, (req, res) => {
  const b = req.body;
  const name = clean(b.name, 30);
  const gender = GENDERS.includes(b.gender) ? b.gender : null;
  const seeking = SEEKING.includes(b.seeking) ? b.seeking : null;
  if (!name) return res.status(400).json({ error: 'Please enter a display name.' });
  if (!gender || !seeking) return res.status(400).json({ error: 'Please choose who you are and who you are looking for.' });
  const minAge = Math.max(MIN_AGE, Math.min(120, parseInt(b.minAge, 10) || MIN_AGE));
  const maxAge = Math.max(minAge, Math.min(120, parseInt(b.maxAge, 10) || 99));
  q.updateProfile.run(name, gender, seeking, minAge, maxAge, clean(b.bio, 160), req.user.id);
  res.json(meJson(q.userById.get(req.user.id)));
});

app.get('/api/matches', requireAuth, (req, res) => {
  res.json(q.matches.all(req.user.id).map(m => ({ ...publicProfile(m), matchedAt: m.matched_at })));
});

app.delete('/api/account', requireAuth, (req, res) => {
  if (!verifyPassword(String(req.body.password ?? ''), req.user.pass_hash))
    return res.status(401).json({ error: 'Wrong password.' });
  kickUser(req.user.id, 'Your account was deleted.');
  q.deleteUser.run(req.user.id); // cascades to sessions, likes, blocks
  res.clearCookie(COOKIE);
  res.json({ ok: true });
});

// ---- Moderation API (set ADMIN_KEY; send it as the x-admin-key header) -------
function requireAdmin(req, res, next) {
  if (!process.env.ADMIN_KEY || req.get('x-admin-key') !== process.env.ADMIN_KEY) return res.sendStatus(403);
  next();
}
app.get('/admin/reports', requireAdmin, (req, res) => {
  res.json({ online: live.size, waiting: queue.length, reports: q.listReports.all(req.query.resolved === '1' ? 1 : 0) });
});
app.post('/admin/users/:id/status', requireAdmin, (req, res) => {
  const status = req.body.status;
  if (!['active', 'suspended', 'banned'].includes(status)) return res.status(400).json({ error: 'Bad status' });
  const id = Number(req.params.id);
  if (!q.userById.get(id)) return res.sendStatus(404);
  q.setStatus.run(status, id);
  q.resolveReportsFor.run(id);
  if (status !== 'active') kickUser(id, `Your account has been ${status}.`);
  res.json({ ok: true, id, status });
});

// ---- Live matchmaking --------------------------------------------------------
const live = new Map(); // userId -> { socket, user, partner (userId), lastPartner, liked }
const queue = [];       // userIds waiting

function removeFromQueue(id) {
  const i = queue.indexOf(id);
  if (i !== -1) queue.splice(i, 1);
}

function wants(x, y) {
  const yAge = ageFromDob(y.dob);
  return (x.seeking === 'everyone' || x.seeking === y.gender) && yAge >= x.min_age && yAge <= x.max_age;
}

function compatible(a, b) {
  return a.user.id !== b.user.id &&
    a.lastPartner !== b.user.id && b.lastPartner !== a.user.id &&
    !q.blockedEither.get(a.user.id, b.user.id, b.user.id, a.user.id) &&
    wants(a.user, b.user) && wants(b.user, a.user);
}

function endPair(entry, notifyPartner = true) {
  if (!entry?.partner) return;
  const partner = live.get(entry.partner);
  entry.lastPartner = entry.partner;
  entry.partner = null;
  entry.liked = false;
  if (partner) {
    partner.lastPartner = entry.user.id;
    partner.partner = null;
    partner.liked = false;
    if (notifyPartner) partner.socket.emit('partner-left');
  }
}

function findMatch(entry) {
  removeFromQueue(entry.user.id);
  entry.user = q.userById.get(entry.user.id); // pick up profile edits
  if (!entry.user || entry.user.status !== 'active') return kickUser(entry.user?.id, 'Your account is not active.');
  const idx = queue.findIndex(id => {
    const other = live.get(id);
    return other && !other.partner && compatible(entry, other);
  });
  if (idx === -1) {
    queue.push(entry.user.id);
    entry.socket.emit('searching');
    return;
  }
  const other = live.get(queue.splice(idx, 1)[0]);
  entry.partner = other.user.id;
  other.partner = entry.user.id;
  const alreadyLikedYou = (a, b) => !!q.likes.get(a.user.id, b.user.id);
  other.socket.emit('matched', { partner: publicProfile(entry.user), initiator: true });
  entry.socket.emit('matched', { partner: publicProfile(other.user), initiator: false });
  // Likes persist, so a person who liked you before still shows as liking you.
  if (alreadyLikedYou(entry, other)) other.socket.emit('partner-liked');
  if (alreadyLikedYou(other, entry)) entry.socket.emit('partner-liked');
}

function kickUser(userId, message) {
  const entry = userId && live.get(userId);
  if (!entry) return;
  entry.socket.emit('kicked', message);
  entry.socket.disconnect(true);
}

// Authenticate sockets with the same session cookie as the HTTP API.
io.use((socket, next) => {
  const userId = userIdForToken(parseCookies(socket.handshake.headers.cookie)[COOKIE]);
  const user = userId && q.userById.get(userId);
  if (!user) return next(new Error('unauthorized'));
  if (user.status !== 'active') return next(new Error(user.status));
  if (!user.name || !user.gender) return next(new Error('profile-incomplete'));
  socket.data.userId = user.id;
  next();
});

io.on('connection', socket => {
  const userId = socket.data.userId;
  // One live connection per account: a newer tab replaces the older one.
  const existing = live.get(userId);
  if (existing) {
    removeFromQueue(userId);
    endPair(existing);
    existing.socket.emit('kicked', 'You opened Spark somewhere else.');
    existing.socket.disconnect(true);
  }
  const entry = { socket, user: q.userById.get(userId), partner: null, lastPartner: null, liked: false };
  live.set(userId, entry);
  let lastMsg = 0;

  const partnerOf = () => entry.partner && live.get(entry.partner);

  socket.on('find', () => { if (!entry.partner) findMatch(entry); });
  socket.on('stop', () => { removeFromQueue(userId); endPair(entry); });
  socket.on('next', () => { endPair(entry); findMatch(entry); });

  socket.on('signal', data => partnerOf()?.socket.emit('signal', data));
  socket.on('camera', on => partnerOf()?.socket.emit('partner-camera', !!on));

  socket.on('chat', text => {
    const p = partnerOf();
    const now = Date.now();
    if (!p || now - lastMsg < 300) return; // simple flood guard
    lastMsg = now;
    const msg = clean(text, 500);
    if (msg) p.socket.emit('chat', msg);
  });

  socket.on('like', () => {
    const p = partnerOf();
    if (!p) return;
    q.addLike.run(userId, p.user.id);
    p.socket.emit('partner-liked');
    if (q.likes.get(p.user.id, userId)) {
      socket.emit('mutual', publicProfile(p.user));
      p.socket.emit('mutual', publicProfile(entry.user));
    }
  });

  socket.on('report', reason => {
    const p = partnerOf();
    if (!p) return;
    const r = ['underage', 'non-consensual', 'harassment', 'scam', 'other'].includes(reason) ? reason : 'other';
    q.addReport.run(userId, p.user.id, r);
    q.addBlock.run(userId, p.user.id);
    console.log(`[REPORT] user ${userId} reported user ${p.user.id} (${r})`);
    endPair(entry);
    findMatch(entry);

    const total = q.openReporters.get(p.user.id).n;
    const underage = q.underageReporters.get(p.user.id).n;
    if (total >= SUSPEND_AFTER_REPORTS || underage >= SUSPEND_AFTER_UNDERAGE_REPORTS) {
      q.setStatus.run('suspended', p.user.id);
      console.log(`[AUTO-SUSPEND] user ${p.user.id}: ${total} reporters, ${underage} underage`);
      kickUser(p.user.id, 'Your account is suspended while our team reviews reports.');
    }
  });

  socket.on('disconnect', () => {
    if (live.get(userId)?.socket !== socket) return; // replaced by a newer connection
    removeFromQueue(userId);
    endPair(entry);
    live.delete(userId);
  });
});

server.listen(PORT, () => console.log(`Spark running on http://localhost:${PORT}`));
