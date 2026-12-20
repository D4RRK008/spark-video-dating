// QuickFlirt — 18+ cam-to-cam dating
// Accounts + matchmaking + WebRTC signaling. Video/audio flows peer-to-peer.
process.removeAllListeners('warning'); // hide node:sqlite "experimental" notice
const express = require('express');
const http = require('http');
const path = require('path');
const { Server } = require('socket.io');
const fs = require('fs');
const { q, transaction, hashPassword, verifyPassword, createSession, userIdForToken, deleteSession } = require('./db');
const ageCheck = require('./agecheck');
const ALL_CATEGORIES = require('./categories');
const TOKENS = require('./tokens');
const payments = require('./payments');

const PORT = process.env.PORT || 3000;
const MIN_AGE = 18;
const COOKIE = 'spark_session';
const SECURE_COOKIE = process.env.NODE_ENV === 'production';
// Auto-suspend pending moderator review when this many different people report someone.
const SUSPEND_AFTER_REPORTS = 3;
const SUSPEND_AFTER_UNDERAGE_REPORTS = 2;

// ---- Categories ----------------------------------------------------------------
const EXPLICIT_ON = process.env.EXPLICIT_CATEGORIES !== 'off';
const CATEGORIES = ALL_CATEGORIES.filter(c => EXPLICIT_ON || !c.explicit);
const categoryById = id => CATEGORIES.find(c => c.id === id);

// ---- AI face age check (AGE_CHECK=off to disable) ----------------------------
const AGE_CHECK_ON = process.env.AGE_CHECK !== 'off';
// Faces estimated at this age or older pass automatically. Everyone else goes to a moderator.
// Estimates are typically off by several years, hence the buffer above 18.
const AGE_PASS_AT = Number(process.env.AGE_CHECK_PASS_AT) || 25;
// Estimates below this are flagged straight to a moderator with no retries.
const AGE_FLAG_BELOW = Number(process.env.AGE_CHECK_FLAG_BELOW) || 16;
const AGE_MAX_TRIES = 3;           // scored attempts per 24h before it goes to a moderator
const MIN_REAL = 0.3, MIN_LIVE = 0.5; // anti-spoofing signals (weak; used only to route to review)
const DATA_DIR = path.dirname(process.env.DB_PATH || path.join(__dirname, 'spark.db'));
const REVIEW_DIR = path.join(DATA_DIR, 'age-review');
fs.mkdirSync(REVIEW_DIR, { recursive: true });
const reviewPhoto = id => path.join(REVIEW_DIR, `${Number(id)}.jpg`);
const deleteReviewPhoto = id => fs.rm(reviewPhoto(id), { force: true }, () => {});
if (AGE_CHECK_ON) ageCheck.load().catch(err => console.error('[age-check] failed to load models', err));
const ageOk = u => !AGE_CHECK_ON || u.age_check === 'passed';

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
    ageCheck: AGE_CHECK_ON ? u.age_check : 'not-required',
    tokens: u.tokens ?? 0,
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

  if (age < MIN_AGE || age > 120) return res.status(400).json({ error: 'You must be 18 or older to use QuickFlirt.' });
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

app.get('/api/stats', requireAuth, (req, res) => res.json({ online: live.size }));

// ---- Tokens & tip menus ---------------------------------------------------------
app.get('/api/tokens', requireAuth, (req, res) => {
  res.json({
    balance: req.user.tokens,
    provider: payments.PROVIDER,
    currency: TOKENS.currency,
    packages: TOKENS.packages,
    history: q.ledger.all(req.user.id),
    menu: q.tipMenu.all(req.user.id).map(i => ({ ...i, explicit: !!i.explicit })),
    limits: { maxMenuItems: TOKENS.maxMenuItems, maxItemTokens: TOKENS.maxItemTokens, minTip: TOKENS.minTip, maxTip: TOKENS.maxTip },
  });
});

app.post('/api/tokens/buy', requireAuth, (req, res) => {
  if (req.user.status !== 'active') return res.status(403).json({ error: 'Your account is not active.' });
  try {
    const result = payments.startPurchase(req.user, String(req.body.packageId || ''));
    if (result.balance !== undefined) live.get(req.user.id)?.socket.emit('balance', result.balance);
    res.json(result);
  } catch (err) {
    if (!err.status) console.error('[payments]', err);
    res.status(err.status || 500).json({ error: err.status ? err.message : 'Payment failed. Please try again.' });
  }
});

app.put('/api/tip-menu', requireAuth, (req, res) => {
  const items = Array.isArray(req.body.items) ? req.body.items : null;
  if (!items) return res.status(400).json({ error: 'items must be a list' });
  if (items.length > TOKENS.maxMenuItems) return res.status(400).json({ error: `Up to ${TOKENS.maxMenuItems} items.` });
  const clean_ = [];
  for (const it of items) {
    const label = clean(it?.label, 60);
    const tokens = Math.floor(Number(it?.tokens));
    if (!label) return res.status(400).json({ error: 'Every item needs a description.' });
    if (!(tokens >= 1 && tokens <= TOKENS.maxItemTokens)) return res.status(400).json({ error: `Prices must be 1 to ${TOKENS.maxItemTokens} tokens.` });
    clean_.push({ label, tokens, explicit: it.explicit ? 1 : 0 });
  }
  transaction(() => {
    q.clearTipMenu.run(req.user.id);
    clean_.forEach((it, i) => q.addTipItem.run(req.user.id, it.label, it.tokens, it.explicit, i));
  });
  res.json({ menu: q.tipMenu.all(req.user.id).map(i => ({ ...i, explicit: !!i.explicit })) });
});

// What a partner sees: explicit items only in 18+ Explicit categories.
function visibleTipMenu(userId, categoryId) {
  const explicitOk = !!categoryById(categoryId)?.explicit;
  return q.tipMenu.all(userId).filter(i => explicitOk || !i.explicit).map(({ id, label, tokens }) => ({ id, label, tokens }));
}

// Move tokens from one person to another, all-or-nothing. Returns false if the sender can't afford it.
function transferTip(fromId, toId, amount, note) {
  return transaction(() => {
    if (q.debit.run({ amount, id: fromId }).changes !== 1) return false;
    q.credit.run(amount, toId);
    q.addLedger.run(fromId, -amount, 'tip_sent', toId, null, note);
    q.addLedger.run(toId, amount, 'tip_received', fromId, null, note);
    return true;
  });
}

app.get('/api/categories', requireAuth, (req, res) => {
  const counts = {};
  for (const e of live.values()) if (e.category) counts[e.category] = (counts[e.category] || 0) + 1;
  res.json(CATEGORIES.map(c => ({ ...c, online: counts[c.id] || 0 })));
});

app.get('/api/matches', requireAuth, (req, res) => {
  res.json(q.matches.all(req.user.id).map(m => ({ ...publicProfile(m), matchedAt: m.matched_at })));
});

// Selfie in, decision out. Only the raw JPEG from the live camera is accepted.
const AGE_MSG = {
  'bad-image': 'That photo could not be read. Please try again.',
  'bad-size': 'That photo could not be read. Please try again.',
  'no-face': "We couldn't see a face. Face the camera in good light and try again.",
  'many-faces': 'Only you should be in the photo. Please try again.',
  'too-far': 'Move a little closer so your face fills more of the frame.',
};
app.post('/api/age-check', requireAuth, express.raw({ type: 'image/jpeg', limit: '600kb' }), async (req, res) => {
  const u = req.user;
  if (!AGE_CHECK_ON || u.age_check === 'passed') return res.json({ status: 'passed' });
  if (u.age_check === 'review') return res.json({ status: 'review' });
  if (u.age_check === 'failed') return res.json({ status: 'failed' });
  if (!Buffer.isBuffer(req.body) || req.body.length < 1000) return res.status(400).json({ error: 'No photo received.' });
  if (q.recentAllChecks.get(u.id).n >= 20) return res.status(429).json({ error: 'Too many attempts. Try again later.' });

  let r;
  try {
    r = await ageCheck.analyze(req.body);
  } catch (err) {
    console.error('[age-check] analysis failed', err);
    return res.status(503).json({ error: 'Age check is unavailable right now. Please try again in a minute.' });
  }
  if (!r.ok) {
    q.logAgeCheck.run(u.id, 'unusable', null, null, null, r.reason);
    return res.json({ status: 'retry', message: AGE_MSG[r.reason] || AGE_MSG['bad-image'] });
  }

  const spoofy = (r.real !== null && r.real < MIN_REAL) || (r.live !== null && r.live < MIN_LIVE);
  const scored = q.recentScoredChecks.get({ id: u.id }).n + 1;
  let outcome;
  if (r.age < AGE_FLAG_BELOW) outcome = 'flagged';
  else if (r.age >= AGE_PASS_AT && !spoofy) outcome = 'passed';
  else if (scored >= AGE_MAX_TRIES) outcome = 'review';
  else outcome = 'retry';
  q.logAgeCheck.run(u.id, outcome, r.age, r.real, r.live, spoofy ? 'spoof-signal' : null);
  console.log(`[age-check] user ${u.id}: ${outcome} (estimate ${r.age.toFixed(1)}, real ${r.real?.toFixed(2)}, live ${r.live?.toFixed(2)})`);

  if (outcome === 'passed') {
    q.setAgeCheck.run('passed', u.id);
    return res.json({ status: 'passed' });
  }
  if (outcome === 'flagged' || outcome === 'review') {
    // Keep this one selfie for the moderator; it is deleted as soon as they decide.
    fs.writeFileSync(reviewPhoto(u.id), req.body);
    q.setAgeCheck.run('review', u.id);
    return res.json({ status: 'review' });
  }
  return res.json({
    status: 'retry', triesLeft: AGE_MAX_TRIES - scored,
    message: spoofy
      ? 'Please use your live camera (not a photo of a photo) and try again.'
      : "We couldn't confirm your age from that photo. Try again facing the camera in good, even light, without a hat or sunglasses.",
  });
});

app.delete('/api/account', requireAuth, (req, res) => {
  if (!verifyPassword(String(req.body.password ?? ''), req.user.pass_hash))
    return res.status(401).json({ error: 'Wrong password.' });
  kickUser(req.user.id, 'Your account was deleted.');
  q.deleteUser.run(req.user.id); // cascades to sessions, likes, blocks, age checks
  deleteReviewPhoto(req.user.id);
  res.clearCookie(COOKIE);
  res.json({ ok: true });
});

// ---- Moderation API (set ADMIN_KEY; send it as the x-admin-key header) -------
function requireAdmin(req, res, next) {
  if (!process.env.ADMIN_KEY || req.get('x-admin-key') !== process.env.ADMIN_KEY) return res.sendStatus(403);
  next();
}
app.get('/admin/orders', requireAdmin, (req, res) => res.json(q.recentOrders.all()));
// Add or remove tokens by hand, e.g. for a refund or goodwill: { amount: 50, note: "refund" }
app.post('/admin/users/:id/tokens', requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  const amount = Math.trunc(Number(req.body.amount));
  if (!q.userById.get(id)) return res.sendStatus(404);
  if (!amount) return res.status(400).json({ error: 'amount must be a non-zero whole number' });
  const ok = transaction(() => {
    if (amount < 0 && q.debit.run({ amount: -amount, id }).changes !== 1) return false;
    if (amount > 0) q.credit.run(amount, id);
    q.addLedger.run(id, amount, 'adjustment', null, null, clean(req.body.note, 100) || 'Adjustment by support');
    return true;
  });
  if (!ok) return res.status(400).json({ error: 'Not enough tokens to remove' });
  const balance = q.balance.get(id).tokens;
  live.get(id)?.socket.emit('balance', balance);
  res.json({ ok: true, balance });
});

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

// Age-check review queue: people the AI couldn't confidently clear.
app.get('/admin/age-checks', requireAdmin, (req, res) => {
  res.json(q.ageReviewQueue.all().map(r => ({
    id: r.id, name: r.name, email: r.email, statedAge: ageFromDob(r.dob), since: r.age_checked_at,
    checks: JSON.parse(r.checks || '[]'), photo: `/admin/age-checks/${r.id}/photo`,
  })));
});
app.get('/admin/age-checks/:id/photo', requireAdmin, (req, res) => {
  const file = reviewPhoto(req.params.id);
  if (!fs.existsSync(file)) return res.sendStatus(404);
  res.set('Cache-Control', 'no-store').type('jpeg').sendFile(file);
});
// decision: "pass" (they can use video), "retry" (let them take a new selfie), "fail" (bans the account)
app.post('/admin/age-checks/:id', requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  const decision = req.body.decision;
  if (!q.userById.get(id)) return res.sendStatus(404);
  if (decision === 'pass') q.setAgeCheck.run('passed', id);
  else if (decision === 'retry') { q.setAgeCheck.run('none', id); q.logAgeCheck.run(id, 'moderator-reset', null, null, null, null); }
  else if (decision === 'fail') { q.setAgeCheck.run('failed', id); q.setStatus.run('banned', id); kickUser(id, 'QuickFlirt is for adults only.'); }
  else return res.status(400).json({ error: 'decision must be pass, retry or fail' });
  deleteReviewPhoto(id);
  console.log(`[age-check] moderator decision for user ${id}: ${decision}`);
  res.json({ ok: true, id, decision });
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
  return a.user.id !== b.user.id && a.category && a.category === b.category &&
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
  if (!ageOk(entry.user)) return kickUser(entry.user.id, 'Please complete the age check first.');
  if (!categoryById(entry.category)) return entry.socket.emit('pick-category');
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
  const category = categoryById(entry.category);
  other.socket.emit('matched', { partner: publicProfile(entry.user), initiator: true, category, tipMenu: visibleTipMenu(entry.user.id, category.id) });
  entry.socket.emit('matched', { partner: publicProfile(other.user), initiator: false, category, tipMenu: visibleTipMenu(other.user.id, category.id) });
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
  if (!ageOk(user)) return next(new Error('age-check'));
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
    existing.socket.emit('kicked', 'You opened QuickFlirt somewhere else.');
    existing.socket.disconnect(true);
  }
  const entry = { socket, user: q.userById.get(userId), partner: null, lastPartner: null, liked: false, category: null };
  live.set(userId, entry);
  let lastMsg = 0;
  let lastTip = 0;

  const partnerOf = () => entry.partner && live.get(entry.partner);

  // find: { category, explicitConsent } picks a category (explicit ones need consent); omitted keeps the current one.
  socket.on('find', opts => {
    if (opts && typeof opts === 'object' && 'category' in opts) {
      const c = categoryById(opts.category);
      if (!c) return socket.emit('pick-category');
      if (c.explicit && opts.explicitConsent !== true) return socket.emit('pick-category');
      if (entry.category !== c.id) {
        removeFromQueue(userId);
        endPair(entry);
        entry.category = c.id;
      }
    }
    if (!entry.partner) findMatch(entry);
  });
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

  // tip: { itemId } for a tip-menu item, or { amount } for a custom tip
  socket.on('tip', (data, ack) => {
    const reply = typeof ack === 'function' ? ack : () => {};
    const p = partnerOf();
    if (!p) return reply({ ok: false, error: "You're not in a video date." });
    const now = Date.now();
    if (now - lastTip < 800) return reply({ ok: false, error: 'Slow down a little.' });
    lastTip = now;

    let amount, label = null;
    if (data?.itemId != null) {
      const item = q.tipItem.get(Number(data.itemId), p.user.id);
      if (!item || (item.explicit && !categoryById(entry.category)?.explicit)) return reply({ ok: false, error: 'That item is not available.' });
      amount = item.tokens;
      label = item.label;
    } else {
      amount = Math.floor(Number(data?.amount));
      if (!(amount >= TOKENS.minTip && amount <= TOKENS.maxTip))
        return reply({ ok: false, error: `Tips must be ${TOKENS.minTip} to ${TOKENS.maxTip} tokens.` });
    }
    const me = q.userById.get(userId);
    const note = label ? `Tip menu: ${label}` : 'Tip';
    if (!transferTip(userId, p.user.id, amount, note)) return reply({ ok: false, error: 'Not enough tokens.', needTokens: true });

    const myBalance = q.balance.get(userId).tokens;
    const theirBalance = q.balance.get(p.user.id).tokens;
    console.log(`[tip] user ${userId} -> user ${p.user.id}: ${amount}${label ? ` (${label})` : ''}`);
    reply({ ok: true, balance: myBalance });
    socket.emit('balance', myBalance);
    p.socket.emit('balance', theirBalance);
    p.socket.emit('tipped', { from: me.name, amount, label });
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
    const r = ['underage', 'non-consensual', 'explicit-in-sfw', 'harassment', 'scam', 'other'].includes(reason) ? reason : 'other';
    q.addReport.run(userId, p.user.id, r, entry.category);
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

server.listen(PORT, () => console.log(`QuickFlirt running on http://localhost:${PORT}`));
