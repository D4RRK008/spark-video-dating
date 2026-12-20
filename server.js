// QuickFlirt — 18+ cam-to-cam dating
// Accounts + matchmaking + WebRTC signaling. Video/audio flows peer-to-peer.
process.removeAllListeners('warning'); // hide node:sqlite "experimental" notice
const express = require('express');
const http = require('http');
const path = require('path');
const { Server } = require('socket.io');
const fs = require('fs');
const crypto = require('crypto');
const { q, transaction, hashPassword, verifyPassword, createSession, userIdForToken, deleteSession } = require('./db');
const ageCheck = require('./agecheck');
const idstore = require('./idstore');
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

// ---- ID verification (ID_CHECK=off to disable) ----------------------------------
// Everyone uploads a photo of a government ID plus a live selfie; a moderator approves it.
// Accounts whose email is listed in ID_CHECK_EXEMPT_EMAILS (comma-separated, set in Render, never in code)
// skip both the ID check and the AI age check, e.g. the owner's own account.
const ID_CHECK_ON = process.env.ID_CHECK !== 'off';
const EXEMPT_EMAILS = new Set((process.env.ID_CHECK_EXEMPT_EMAILS || '').split(',').map(e => e.trim().toLowerCase()).filter(Boolean));
const isExempt = u => !!u?.email && EXEMPT_EMAILS.has(u.email.toLowerCase());
idstore.init(DATA_DIR);
const idOk = u => !ID_CHECK_ON || u.id_check === 'verified' || isExempt(u);
const ageOk = u => !AGE_CHECK_ON || u.age_check === 'passed' || u.id_check === 'verified' || isExempt(u);
// Automatic triage. Nothing here approves anyone: obviously unusable photos are sent back for a retake,
// and the rest go to a moderator with flags, the most serious first.
const ID_FLAGS = {
  'looks-under-18': { label: 'AI age guess is under 18', priority: 100 },
  'id-reused':      { label: 'Same ID photo was used by another account', priority: 80 },
  'faces-differ':   { label: 'Faces on the ID and selfie look different', priority: 50 },
  'possible-spoof': { label: 'Selfie may be a photo of a photo or a screen', priority: 40 },
  'looks-young':    { label: 'AI age guess is under 23: check the date of birth carefully', priority: 30 },
  'many-attempts':  { label: 'Has submitted several times', priority: 20 },
  'ai-unavailable': { label: 'AI checks did not run', priority: 10 },
};
const ID_MAX_PER_DAY = 3;
const ID_MAX_TOTAL = 5;
const retakeTries = new Map(); // userId -> { n, reset }: limits photos sent back for a retake

// The AI face-match score is only a rough hint, so moderators see a label rather than a number.
const matchLabel = s => s == null ? 'no face found to compare' : s >= 0.6 ? 'likely the same person' : s >= 0.3 ? 'unsure' : 'likely different people';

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
    ageCheck: !AGE_CHECK_ON || isExempt(u) ? 'not-required' : u.id_check === 'verified' ? 'passed' : u.age_check,
    idCheck: !ID_CHECK_ON ? 'not-required' : isExempt(u) ? 'exempt' : u.id_check,
    idCheckNote: ['rejected', 'none'].includes(u.id_check) ? (q.latestIdCheck.get(u.id)?.note || null) : null,
    tokens: u.tokens ?? 0,
    // Shows the moderation link in the menu. The page itself still needs ADMIN_KEY.
    isAdmin: isExempt(u),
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

// ID check submission. Body: 4-byte big-endian length of the ID photo, the ID photo (JPEG), then the selfie (JPEG).
const isJpeg = b => b.length > 1000 && b[0] === 0xff && b[1] === 0xd8;
app.post('/api/id-check', requireAuth, express.raw({ type: 'application/octet-stream', limit: '6mb' }), async (req, res) => {
  const u = req.user;
  if (!ID_CHECK_ON || idOk(u)) return res.json({ status: 'verified' });
  if (u.id_check === 'pending') return res.json({ status: 'pending' });
  if (u.id_check === 'rejected') return res.status(403).json({ error: 'Your ID check was not approved.' });
  if (q.recentIdChecks.get(u.id).n >= ID_MAX_PER_DAY) return res.status(429).json({ error: 'Too many attempts today. Please try again tomorrow.' });

  const total = q.totalIdChecks.get(u.id).n;
  if (total >= ID_MAX_TOTAL) return res.status(403).json({ error: "You've reached the maximum number of ID attempts. Please contact support." });
  const now = Date.now();
  const rt = retakeTries.get(u.id);
  if (rt && rt.reset > now && rt.n >= 10) return res.status(429).json({ error: 'Too many attempts. Please try again in an hour.' });

  const body = req.body;
  if (!Buffer.isBuffer(body) || body.length < 8) return res.status(400).json({ error: 'No photos received.' });
  const docLen = body.readUInt32BE(0);
  const doc = body.subarray(4, 4 + docLen);
  const selfie = body.subarray(4 + docLen);
  if (docLen > body.length - 4 || !isJpeg(doc)) return res.status(400).json({ error: 'The ID photo could not be read. Please try again.' });
  if (!isJpeg(selfie)) return res.status(400).json({ error: 'The selfie could not be read. Please try again.' });

  let ai = null;
  try {
    ai = await ageCheck.compareIdToSelfie(doc, selfie);
  } catch (err) {
    console.error('[id-check] AI checks failed', err);
  }

  // 1. Obviously unusable photos: send back for a retake (no moderator needed, doesn't use up an attempt).
  const retake = message => {
    const cur = retakeTries.get(u.id);
    retakeTries.set(u.id, cur && cur.reset > now ? { n: cur.n + 1, reset: cur.reset } : { n: 1, reset: now + 3600e3 });
    console.log(`[id-check] user ${u.id}: sent back for retake (${message})`);
    return res.json({ status: 'retry', message });
  };
  if (ai) {
    if (!ai.docOk || Math.max(ai.docWidth, ai.docHeight) < 600)
      return retake('The ID photo is too small or blurry. Retake it closer, with the whole ID filling the frame.');
    if (ai.docFaces === 0)
      return retake("We couldn't see the photo on your ID. Retake it flat, in good light, with the whole ID in the frame.");
    if (!ai.selfieOk || ai.selfieFaces === 0)
      return retake("We couldn't see your face in the selfie. Please retake it in good light.");
    if (ai.selfieFaces > 1) return retake('Only you should be in the selfie. Please retake it.');
    if (ai.selfieFaceSize < 0.2) return retake('Move closer so your face fills more of the selfie.');
  }

  // 2. Flags for the moderator.
  const docHash = crypto.createHash('sha256').update(doc).digest('hex');
  const flags = [];
  if (!ai) flags.push('ai-unavailable');
  else {
    if (ai.selfieAge != null && ai.selfieAge < 18) flags.push('looks-under-18');
    else if (ai.selfieAge != null && ai.selfieAge < 23) flags.push('looks-young');
    if (ai.similarity != null && ai.similarity < 0.3) flags.push('faces-differ');
    if ((ai.selfieReal != null && ai.selfieReal < 0.3) || (ai.selfieLive != null && ai.selfieLive < 0.5)) flags.push('possible-spoof');
  }
  if (q.docHashUsedByOthers.get(docHash, u.id).n > 0) flags.push('id-reused');
  if (total >= 2) flags.push('many-attempts');
  const priority = flags.reduce((sum, f) => sum + ID_FLAGS[f].priority, 0);

  const { lastInsertRowid } = q.addIdCheck.run(u.id, ai?.similarity ?? null, ai?.selfieAge ?? null, ai?.docFaces ?? null,
    JSON.stringify(flags), priority, docHash);
  const checkId = Number(lastInsertRowid);
  idstore.save(checkId, 'document', doc);
  idstore.save(checkId, 'selfie', selfie);
  q.setIdCheck.run('pending', u.id);
  console.log(`[id-check] user ${u.id} submitted check ${checkId}: flags [${flags.join(', ')}]`);
  res.json({ status: 'pending' });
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
  const pendingId = q.latestIdCheck.get(req.user.id);
  if (pendingId) idstore.remove(pendingId.id);
  q.deleteUser.run(req.user.id); // cascades to sessions, likes, blocks, age checks, id checks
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

// ID-check review queue
app.get('/admin/id-checks', requireAdmin, (req, res) => {
  res.json(q.pendingIdChecks.all().map(c => ({
    id: c.id, userId: c.user_id, name: c.name, email: c.email, statedDob: c.dob, statedAge: ageFromDob(c.dob),
    submittedAt: c.submitted_at,
    priority: c.priority,
    flags: JSON.parse(c.flags || '[]').map(f => ({ id: f, label: ID_FLAGS[f]?.label || f, serious: (ID_FLAGS[f]?.priority || 0) >= 50 })),
    ai: {
      faceMatch: matchLabel(c.face_match),
      faceMatchScore: c.face_match == null ? null : Math.round(c.face_match * 100) / 100,
      selfieAgeEstimate: c.selfie_age == null ? null : Math.round(c.selfie_age),
      facesOnId: c.doc_faces,
    },
    document: `/admin/id-checks/${c.id}/document`, selfie: `/admin/id-checks/${c.id}/selfie`,
  })));
});
app.get('/admin/id-checks/:id/:kind', requireAdmin, (req, res) => {
  if (!['document', 'selfie'].includes(req.params.kind)) return res.sendStatus(404);
  const img = idstore.load(req.params.id, req.params.kind);
  if (!img) return res.sendStatus(404);
  res.set('Cache-Control', 'no-store').type('jpeg').send(img);
});
// { decision: "approve", dob: "1990-05-01", docType: "passport" } - dob as printed on the ID
// { decision: "retry", note: "Photo too blurry" }   - they can submit again
// { decision: "reject", note: "..." }                - they can't use video
// { decision: "underage" }                           - the ID shows they are under 18: bans the account
app.post('/admin/id-checks/:id', requireAdmin, (req, res) => {
  const check = q.idCheckById.get(Number(req.params.id));
  if (!check) return res.sendStatus(404);
  if (check.status !== 'pending') return res.status(409).json({ error: `Already ${check.status}` });
  const { decision } = req.body;
  const note = clean(req.body.note, 200) || null;
  const docType = clean(req.body.docType, 30) || null;
  const uid = check.user_id;
  if (decision === 'approve') {
    const dob = clean(req.body.dob, 10);
    const age = ageFromDob(dob);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dob) || age < 0) return res.status(400).json({ error: 'Enter the date of birth from the ID as YYYY-MM-DD.' });
    if (age < MIN_AGE) return res.status(400).json({ error: 'That date of birth is under 18. Use the "underage" decision.' });
    transaction(() => {
      q.reviewIdCheck.run('approved', docType, note, check.id);
      q.setIdVerified.run(dob, uid);
    });
  } else if (decision === 'retry') {
    q.reviewIdCheck.run('retry', docType, note || 'Please submit clearer photos.', check.id);
    q.setIdCheck.run('none', uid);
  } else if (decision === 'reject' || decision === 'underage') {
    transaction(() => {
      q.reviewIdCheck.run('rejected', docType, decision === 'underage' ? 'underage' : note, check.id);
      q.setIdCheck.run('rejected', uid);
      if (decision === 'underage') { q.setStatus.run('banned', uid); q.setAgeCheck.run('failed', uid); }
    });
    kickUser(uid, decision === 'underage' ? 'QuickFlirt is for adults only.' : 'Your ID check was not approved.');
  } else {
    return res.status(400).json({ error: 'decision must be approve, retry, reject or underage' });
  }
  idstore.remove(check.id); // photos are never kept after a decision
  console.log(`[id-check] check ${check.id} for user ${uid}: ${decision}`);
  res.json({ ok: true, decision });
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
  if (!idOk(entry.user)) return kickUser(entry.user.id, 'Please complete the ID check first.');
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
  if (!idOk(user)) return next(new Error('id-check'));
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
