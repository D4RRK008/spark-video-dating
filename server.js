// VYBE.TV — 18+ cam-to-cam dating
// Accounts + matchmaking + WebRTC signaling. Video/audio flows peer-to-peer.
process.removeAllListeners('warning'); // hide node:sqlite "experimental" notice
const express = require('express');
const http = require('http');
const path = require('path');
const { Server } = require('socket.io');
const fs = require('fs');
const crypto = require('crypto');
const { db: sqlite, q, transaction, hashPassword, verifyPassword, createSession, userIdForToken, deleteSession } = require('./db');
const ageCheck = require('./agecheck');
const idstore = require('./idstore');
const ALL_CATEGORIES = require('./categories');
const TOKENS = require('./tokens');
const payments = require('./payments');
const INTERESTS = require('./interests');
const GIFTS = require('./gifts');
const push = require('./push');
const legal = require('./legal');

const PORT = process.env.PORT || 3000;
const MIN_AGE = 18;
const COOKIE = 'spark_session';
const SECURE_COOKIE = process.env.NODE_ENV === 'production';
// Auto-suspend pending moderator review when this many different people report someone.
const SUSPEND_AFTER_REPORTS = 3;
const SUSPEND_AFTER_UNDERAGE_REPORTS = 2;

// ---- Categories ----------------------------------------------------------------
const EXPLICIT_ON = process.env.EXPLICIT_CATEGORIES !== 'off';
// Categories live in the database (editable on the Moderation page). Seed any from categories.js that aren't there yet.
ALL_CATEGORIES.forEach((c, i) => q.categorySeed.run(c.id, c.icon, c.name, c.description || '', c.group || 'Other', c.explicit ? 1 : 0, (i + 1) * 10));
let CATEGORIES = [];
function loadCategories() {
  const rows = q.categoriesAll.all().filter(r => !r.hidden);
  const groupOrder = [...new Set(rows.map(r => r.grp))]; // a group sits where its first category is
  CATEGORIES = rows
    .map(r => ({ id: r.id, icon: r.icon, name: r.name, description: r.description, group: r.grp, explicit: !!r.explicit }))
    .filter(c => EXPLICIT_ON || !c.explicit)
    .sort((a, b) => groupOrder.indexOf(a.group) - groupOrder.indexOf(b.group)); // stable: keeps order inside a group
}
loadCategories();

// Themes that can never be a category: illegal in places, banned by card networks and adult processors, and against the Terms.
const BANNED_THEMES = new RegExp('\\b(' + [
  'minors?', 'child(ren)?', 'kids?', 'underage', 'under ?age', 'teens?', 'teenagers?', 'barely', 'jail ?bait', 'school ?girls?', 'school ?boys?',
  'loli', 'lolita', 'shota', 'preteen', 'pre-teen', 'babysitter', 'age[ -]?play', 'ageplay', 'ddlg', 'mdlg', 'abdl', 'cgl', 'diapers?', 'young[ -]?looking', 'petite teen', 'adult babies', '1[0-7]', '18 ?(yo|y/o|years? old)', 'virgin teens?',
  'incest', 'step[ -]?(mom|mum|dad|sis|sister|bro|brother|son|daughter|family|mother|father|parent)s?', 'family', 'daddy[ -]?daughter',
  'rape', 'raped', 'non[ -]?con', 'non[ -]?consent(ual)?', 'forced', 'abduct(ion|ed)?', 'kidnap(ped|ping)?', 'coerced?', 'blackmail',
  'bestiality', 'zoo(philia)?', 'animals?', 'dogs?', 'horses?', 'beasts?',
  'drunk', 'drugged', 'drugs?', 'roofie', 'asleep', 'sleeping', 'unconscious', 'passed out', 'hypno(sis|tized)?',
  'scat', 'poop', 'feces', 'faeces', 'shit', 'vomit', 'puke', 'blood', 'bloody', 'gore', 'snuff', 'necro(philia)?', 'corpse', 'dead', 'killing', 'murder',
].join('|') + ')\\b', 'i');
const SITE = require('./settings');
SITE.init(sqlite, text => BANNED_THEMES.test(text));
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

// ---- Profile photos: checked by the AI, then approved by a moderator before anyone else sees them ----------
const PHOTO_DIR = path.join(DATA_DIR, 'photos');
fs.mkdirSync(PHOTO_DIR, { recursive: true });
const photoFile = (id, pending = false) => path.join(PHOTO_DIR, `${Number(id)}${pending ? '-pending' : ''}.jpg`);
const PHOTO_FLAGS = {
  'looks-under-18': { label: 'AI age guess is under 18', serious: true },
  'not-verified': { label: 'Has not verified their ID yet', serious: false },
  'ai-unavailable': { label: 'AI check did not run', serious: false },
};
const photoTries = new Map(); // userId -> { n, reset }
push.init(DATA_DIR);

// A video call between two matches. It counts as a no-nudity category (like "Just chatting").
const PRIVATE_CALL = { id: 'private', icon: '📞', name: 'Private call', explicit: false };
const CALL_RING_MS = 30e3;
const REPORT_REASONS = ['underage', 'non-consensual', 'explicit-in-sfw', 'harassment', 'scam', 'other'];
const MSG_MAX_PER_HOUR = 200;

// The AI face-match score is only a rough hint, so moderators see a label rather than a number.
const matchLabel = s => s == null ? 'no face found to compare' : s >= 0.6 ? 'likely the same person' : s >= 0.3 ? 'unsure' : 'likely different people';

const app = express();
const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 1e5 });

// Behind Render's (or any) load balancer: use the real client IP for rate limiting.
if (process.env.TRUST_PROXY !== '0') app.set('trust proxy', 1);

// Stripe webhook: needs the raw body to check the signature, so it comes before express.json().
app.post('/api/payments/stripe/webhook', express.raw({ type: '*/*', limit: '256kb' }), (req, res) => {
  if (payments.PROVIDER !== 'stripe') return res.status(404).end();
  if (!payments.verifyStripeSignature(req.body, req.get('stripe-signature'))) return res.status(400).send('Bad signature');
  let event;
  try { event = JSON.parse(req.body.toString('utf8')); } catch { return res.status(400).send('Bad JSON'); }
  try {
    const { credited, order } = payments.handleStripeEvent(event);
    if (credited && order.user_id) {
      live.get(order.user_id)?.socket.emit('balance', q.balance.get(order.user_id).tokens);
      notifyUser(order.user_id, 'balance', q.balance.get(order.user_id).tokens);
    }
    res.json({ received: true });
  } catch (err) {
    console.error('[payments] webhook', err);
    res.status(500).end(); // Stripe retries
  }
});
app.use(express.json({ limit: '10kb' }));

app.get('/healthz', (req, res) => res.send('ok'));

// SITE_BANNER (e.g. on the staging service) shows a strip across the top of every page.
app.get('/api/site', (req, res) => {
  const { text, theme } = SITE.get();
  res.json({ banner: text.banner, supportEmail: legal.settings().email, text: { ...text, rules: SITE.rules() }, theme });
});

// Contact and legal pages (see legal.js for the Render settings they use).
legal.routes(app);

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

const isPremium = u => !!u?.premium_until && new Date(u.premium_until.replace(' ', 'T') + 'Z') > new Date();
function interestsOf(u) {
  try { return JSON.parse(u.interests || '[]').filter(i => INTERESTS.byId(i)); } catch { return []; }
}
const photoUrl = u => (u.photo_version ? `/api/photos/${u.id}?v=${u.photo_version}` : null);

function meJson(u) {
  return {
    id: u.id, email: u.email, name: u.name, age: ageFromDob(u.dob), gender: u.gender, seeking: u.seeking,
    minAge: u.min_age, maxAge: u.max_age, bio: u.bio, status: u.status,
    profileComplete: !!(u.name && u.gender),
    ageCheck: !AGE_CHECK_ON || isExempt(u) ? 'not-required' : u.id_check === 'verified' ? 'passed' : u.age_check,
    idCheck: !ID_CHECK_ON ? 'not-required' : isExempt(u) ? 'exempt' : u.id_check,
    idCheckNote: ['rejected', 'none'].includes(u.id_check) ? (q.latestIdCheck.get(u.id)?.note || null) : null,
    tokens: u.tokens ?? 0,
    interests: interestsOf(u),
    photo: photoUrl(u),
    photoPending: !!u.photo_pending,
    photoNote: u.photo_note || null,
    premium: isPremium(u),
    premiumUntil: isPremium(u) ? u.premium_until : null,
    // Shows the moderation link in the menu. The page itself still needs ADMIN_KEY.
    isAdmin: isExempt(u),
  };
}

function publicProfile(u) {
  return {
    id: u.id, name: u.name, age: ageFromDob(u.dob), gender: u.gender, bio: u.bio,
    photo: photoUrl(u), interests: interestsOf(u), premium: isPremium(u),
  };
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

  if (age < MIN_AGE || age > 120) return res.status(400).json({ error: 'You must be 18 or older to use VYBE.TV.' });
  if (!req.body.agreed) return res.status(400).json({ error: 'You must accept the community rules and the Terms of Service.' });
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
  if (Array.isArray(b.interests)) {
    const picked = [...new Set(b.interests.filter(i => INTERESTS.byId(i)))].slice(0, INTERESTS.MAX);
    q.setInterests.run(JSON.stringify(picked), req.user.id);
  }
  res.json(meJson(q.userById.get(req.user.id)));
});

app.get('/api/stats', requireAuth, (req, res) => res.json({ online: live.size }));

// Choices the app needs to draw its screens.
app.get('/api/options', (req, res) => res.json({ interests: INTERESTS.LIST, maxInterests: INTERESTS.MAX, premium: TOKENS.premium, gifts: GIFTS }));

// Counts for the menu badges.
app.get('/api/summary', requireAuth, (req, res) => {
  res.json({
    unread: q.unreadTotal.get({ id: req.user.id }).n,
    likes: q.likesReceivedCount.get({ id: req.user.id }).n,
    matches: q.matches.all(req.user.id).length,
  });
});

// ---- Profile photo ------------------------------------------------------------------
const PHOTO_MSG = {
  'bad-image': "That photo couldn't be read. Please choose another one.",
  'bad-size': 'Please choose a bigger photo.',
  'no-face': "We couldn't see a face. Choose a clear photo of your face.",
  'many-faces': 'Choose a photo of just you.',
  'too-far': 'Choose a photo where your face is bigger and clearly visible.',
};
app.post('/api/photo', requireAuth, express.raw({ type: 'image/jpeg', limit: '2mb' }), async (req, res) => {
  const u = req.user;
  if (u.status !== 'active') return res.status(403).json({ error: 'Your account is not active.' });
  if (!isJpeg(req.body)) return res.status(400).json({ error: PHOTO_MSG['bad-image'] });
  const now = Date.now();
  const t = photoTries.get(u.id);
  if (t && t.reset > now && t.n >= 10) return res.status(429).json({ error: 'Too many photos. Please try again in an hour.' });
  photoTries.set(u.id, t && t.reset > now ? { n: t.n + 1, reset: t.reset } : { n: 1, reset: now + 3600e3 });

  let r = null;
  try { r = await ageCheck.analyze(req.body); } catch (err) { console.error('[photo] AI check failed', err); }
  if (r && !r.ok) return res.json({ status: 'retry', message: PHOTO_MSG[r.reason] || PHOTO_MSG['bad-image'] });
  const flags = [];
  if (!r) flags.push('ai-unavailable');
  else if (r.age < 18) flags.push('looks-under-18');
  if (!idOk(u)) flags.push('not-verified');
  fs.writeFileSync(photoFile(u.id, true), req.body);
  q.setPhotoPending.run(JSON.stringify(flags), u.id);
  console.log(`[photo] user ${u.id} uploaded a photo for review [${flags.join(', ')}]`);
  res.json({ status: 'pending', me: meJson(q.userById.get(u.id)) });
});
app.delete('/api/photo', requireAuth, (req, res) => {
  fs.rmSync(photoFile(req.user.id), { force: true });
  fs.rmSync(photoFile(req.user.id, true), { force: true });
  q.removePhoto.run(req.user.id);
  res.json(meJson(q.userById.get(req.user.id)));
});
// Your own photo that is waiting for review.
app.get('/api/photo/pending', requireAuth, (req, res) => {
  const f = photoFile(req.user.id, true);
  if (!req.user.photo_pending || !fs.existsSync(f)) return res.sendStatus(404);
  res.set('Cache-Control', 'no-store').type('jpeg').sendFile(f);
});
// Approved photos, for logged-in members only.
app.get('/api/photos/:id', requireAuth, (req, res) => {
  const u = q.userById.get(Number(req.params.id));
  if (!u?.photo_version || u.status === 'banned' || !fs.existsSync(photoFile(u.id))) return res.sendStatus(404);
  res.set('Cache-Control', 'private, max-age=86400').type('jpeg').sendFile(photoFile(u.id));
});

// ---- Matches, likes & messages ------------------------------------------------------
app.get('/api/conversations', requireAuth, (req, res) => {
  const me = req.user.id;
  const list = q.matches.all(me).map(m => {
    const last = q.lastMessage.get({ a: me, b: m.id });
    return {
      ...publicProfile(m), matchedAt: m.matched_at, online: inboxOnline(m.id),
      last: last ? { text: last.body, gift: last.gift, mine: last.from_id === me, at: last.created_at } : null,
      unread: q.unreadFrom.get(me, m.id).n,
    };
  }).sort((x, y) => (y.last?.at || y.matchedAt).localeCompare(x.last?.at || x.matchedAt));
  res.json(list);
});

app.get('/api/messages/:id', requireAuth, (req, res) => {
  const me = req.user.id, other = Number(req.params.id);
  const them = q.userById.get(other);
  if (!them || !q.isMatch.get({ a: me, b: other })) return res.status(404).json({ error: 'This conversation is no longer available.' });
  const before = Number(req.query.before) || Number.MAX_SAFE_INTEGER;
  const rows = q.messagesBetween.all({ a: me, b: other, before }).reverse();
  if (q.markRead.run(me, other).changes) notifyUser(me, 'unread-changed', {});
  res.json({
    partner: { ...publicProfile(them), online: inboxOnline(other) },
    messages: rows.map(m => ({ id: m.id, mine: m.from_id === me, text: m.body, gift: m.gift, at: m.created_at })),
    more: rows.length === 50,
  });
});

app.post('/api/messages/:id', requireAuth, (req, res) => {
  const meU = req.user, other = Number(req.params.id);
  const them = q.userById.get(other);
  if (meU.status !== 'active') return res.status(403).json({ error: 'Your account is not active.' });
  if (!them || them.status !== 'active' || !q.isMatch.get({ a: meU.id, b: other }))
    return res.status(404).json({ error: 'This conversation is no longer available.' });
  const text = clean(req.body.text, 1000);
  if (!text) return res.status(400).json({ error: 'Type a message first.' });
  if (q.recentMessagesFrom.get(meU.id).n >= MSG_MAX_PER_HOUR) return res.status(429).json({ error: "You're sending messages too fast. Take a short break." });
  const { lastInsertRowid } = q.addMessage.run(meU.id, other, text, null);
  const at = new Date().toISOString().slice(0, 19).replace('T', ' ');
  const msg = { id: Number(lastInsertRowid), text, at };
  notifyUser(other, 'message', { ...msg, from: publicProfile(meU) },
    { title: meU.name, body: 'Sent you a message', url: `/?chat=${meU.id}`, tag: `msg-${meU.id}` });
  res.json({ ...msg, mine: true });
});

// Send a gift in a conversation: { giftId }
app.post('/api/messages/:id/gift', requireAuth, (req, res) => {
  const meU = req.user, other = Number(req.params.id);
  const them = q.userById.get(other);
  const gift = giftById(String(req.body.giftId || ''));
  if (meU.status !== 'active') return res.status(403).json({ error: 'Your account is not active.' });
  if (!them || them.status !== 'active' || !q.isMatch.get({ a: meU.id, b: other }))
    return res.status(404).json({ error: 'This conversation is no longer available.' });
  if (!gift) return res.status(400).json({ error: 'That gift is not available.' });
  if (giftTooSoon(meU.id)) return res.status(429).json({ error: 'Slow down a little.' });
  if (!transferGift(meU.id, other, gift)) return res.status(400).json({ error: 'Not enough tokens.', needTokens: true });
  const text = `Sent ${gift.icon} ${gift.name}`;
  const { lastInsertRowid } = q.addMessage.run(meU.id, other, text, gift.id);
  const at = new Date().toISOString().slice(0, 19).replace('T', ' ');
  const msg = { id: Number(lastInsertRowid), text, gift: gift.id, at };
  const balance = q.balance.get(meU.id).tokens;
  live.get(meU.id)?.socket.emit('balance', balance);
  live.get(other)?.socket.emit('balance', q.balance.get(other).tokens);
  notifyUser(other, 'message', { ...msg, from: publicProfile(meU) },
    { title: meU.name, body: `Sent you a gift ${gift.icon}`, url: `/?chat=${meU.id}`, tag: `msg-${meU.id}` });
  console.log(`[gift] user ${meU.id} -> user ${other}: ${gift.id} (${gift.tokens}) in messages`);
  res.json({ ...msg, mine: true, balance });
});

app.post('/api/messages/:id/read', requireAuth, (req, res) => {
  q.markRead.run(req.user.id, Number(req.params.id));
  res.json({ ok: true });
});

// Unmatch: they disappear from your matches and you'll never be paired again.
app.post('/api/matches/:id/unmatch', requireAuth, (req, res) => {
  const other = Number(req.params.id);
  if (!q.userById.get(other) || other === req.user.id) return res.sendStatus(404);
  q.addBlock.run(req.user.id, other);
  res.json({ ok: true });
});

// Report someone you matched with or who liked you (outside a video date).
app.post('/api/users/:id/report', requireAuth, (req, res) => {
  const me = req.user.id, other = Number(req.params.id);
  const known = q.likes.get(me, other) || q.likes.get(other, me);
  if (!q.userById.get(other) || other === me || !known) return res.sendStatus(404);
  reportUser(me, other, req.body.reason, 'messages');
  res.json({ ok: true });
});

// People who liked you that you haven't liked back. Everyone sees the count; Premium sees who.
app.get('/api/likes', requireAuth, (req, res) => {
  const premium = isPremium(req.user);
  const count = q.likesReceivedCount.get({ id: req.user.id }).n;
  res.json({
    count, premium,
    people: premium ? q.likesReceived.all({ id: req.user.id }).map(u => ({ ...publicProfile(u), likedAt: u.liked_at })) : [],
  });
});
app.post('/api/likes/:id', requireAuth, (req, res) => {
  const me = req.user, other = Number(req.params.id);
  if (!isPremium(me)) return res.status(403).json({ error: 'Liking back from this list is a Premium feature.' });
  const them = q.userById.get(other);
  if (!them || them.status !== 'active' || !q.likes.get(other, me.id) || q.blockedEither.get(me.id, other, other, me.id))
    return res.sendStatus(404);
  q.addLike.run(me.id, other);
  notifyUser(other, 'match', publicProfile(me), { title: "It's a match! ♥", body: `You and ${me.name} liked each other`, url: `/?chat=${me.id}`, tag: `match-${me.id}` });
  res.json({ match: publicProfile(them) });
});

// ---- Premium (paid with tokens) -------------------------------------------------------
app.post('/api/premium', requireAuth, (req, res) => {
  const u = req.user;
  if (u.status !== 'active') return res.status(403).json({ error: 'Your account is not active.' });
  const { tokens, days } = TOKENS.premium;
  const ok = transaction(() => {
    if (q.debit.run({ amount: tokens, id: u.id }).changes !== 1) return false;
    q.extendPremium.run(days, u.id);
    q.addLedger.run(u.id, -tokens, 'premium', null, null, `Premium · ${days} days`);
    return true;
  });
  if (!ok) return res.status(400).json({ error: `Premium costs ${tokens} tokens. You need more tokens.`, needTokens: true });
  const fresh = q.userById.get(u.id);
  live.get(u.id)?.socket.emit('balance', fresh.tokens);
  console.log(`[premium] user ${u.id} bought ${days} days`);
  res.json(meJson(fresh));
});

// ---- Notifications ---------------------------------------------------------------------
app.get('/api/push/key', (req, res) => res.json({ key: push.publicKey() }));
app.post('/api/push/subscribe', requireAuth, (req, res) => {
  const { endpoint, keys } = req.body || {};
  const ok = typeof endpoint === 'string' && endpoint.startsWith('https://') && endpoint.length < 1000 &&
    typeof keys?.p256dh === 'string' && keys.p256dh.length < 200 && typeof keys?.auth === 'string' && keys.auth.length < 100;
  if (!ok) return res.status(400).json({ error: 'Bad subscription' });
  q.addPushSub.run(endpoint, req.user.id, keys.p256dh, keys.auth);
  res.json({ ok: true });
});
app.post('/api/push/unsubscribe', requireAuth, (req, res) => {
  q.deletePushSubFor.run(String(req.body?.endpoint || ''), req.user.id);
  res.json({ ok: true });
});
app.post('/api/push/test', requireAuth, async (req, res) => {
  await push.send(req.user.id, { title: 'VYBE.TV', body: 'Notifications are working ✓', url: '/', tag: 'test' });
  res.json({ ok: true });
});

// ---- Tokens & gifts -------------------------------------------------------------
app.get('/api/tokens', requireAuth, (req, res) => {
  res.json({
    balance: req.user.tokens,
    provider: payments.PROVIDER,
    currency: TOKENS.currency,
    packages: payments.packagesFor(isExempt(req.user)),
    history: q.ledger.all(req.user.id),
    giftsReceived: q.giftsReceived.get(req.user.id).n,
  });
});

// The site's public address, for the pages a payment provider sends people back to.
const siteUrl = req => (process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');

app.post('/api/tokens/buy', requireAuth, async (req, res) => {
  if (req.user.status !== 'active') return res.status(403).json({ error: 'Your account is not active.' });
  try {
    const result = await payments.startPurchase(req.user, String(req.body.packageId || ''), siteUrl(req), isExempt(req.user));
    if (result.balance !== undefined) live.get(req.user.id)?.socket.emit('balance', result.balance);
    res.json(result);
  } catch (err) {
    if (!err.status) console.error('[payments]', err);
    res.status(err.status || 500).json({ error: err.status ? err.message : 'Payment failed. Please try again.' });
  }
});

const giftById = id => GIFTS.find(g => g.id === id && !g.hidden); // hidden (removed) gifts can't be sent
const giftLabel = g => `${g.icon} ${g.name}`;

// Send a gift: moves the tokens all-or-nothing. Returns false if the sender can't afford it.
function transferGift(fromId, toId, gift) {
  return transaction(() => {
    if (q.debit.run({ amount: gift.tokens, id: fromId }).changes !== 1) return false;
    q.credit.run(gift.tokens, toId);
    q.addLedger.run(fromId, -gift.tokens, 'gift_sent', toId, null, giftLabel(gift));
    q.addLedger.run(toId, gift.tokens, 'gift_received', fromId, null, giftLabel(gift));
    return true;
  });
}
const giftTimes = new Map(); // userId -> last gift time (flood guard)
function giftTooSoon(userId) {
  const now = Date.now();
  if (now - (giftTimes.get(userId) || 0) < 700) return true;
  giftTimes.set(userId, now);
  return false;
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
  dropInbox(req.user.id);
  POSTS.deleteFilesFor(req.user.id);
  q.deleteUser.run(req.user.id); // cascades to sessions, likes, blocks, messages, age checks, id checks
  deleteReviewPhoto(req.user.id);
  fs.rmSync(photoFile(req.user.id), { force: true });
  fs.rmSync(photoFile(req.user.id, true), { force: true });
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

// Counts for the moderator page's tabs.
app.get('/admin/summary', requireAdmin, (req, res) => {
  res.json({
    idChecks: q.pendingIdChecks.all().length, reports: q.openReportCount.get().n,
    photos: q.pendingPhotoCount.get().n, posts: POSTS.pendingCount(), online: live.size, waiting: queue.length,
  });
});

// Open reports grouped by the person reported, most serious first.
app.get('/admin/reports', requireAdmin, (req, res) => {
  if (req.query.resolved === '1') return res.json({ reports: q.listReports.all(1) });
  res.json({
    online: live.size, waiting: queue.length,
    groups: q.openReportGroups.all().map(g => ({
      user: { id: g.id, name: g.name, email: g.email, status: g.status, photo: g.photo_version ? `/admin/photos/${g.id}/current` : null },
      reports: g.reports, reporters: g.reporters, underage: g.underage, latest: g.latest,
      items: JSON.parse(g.items).sort((a, b) => b.id - a.id),
    })),
  });
});
// Close a person's open reports without action.
app.post('/admin/reports/:userId/dismiss', requireAdmin, (req, res) => {
  q.resolveReportsFor.run(Number(req.params.userId));
  res.json({ ok: true });
});
// For a report made from a conversation: the last messages between the two people.
app.get('/admin/reports/:id/messages', requireAdmin, (req, res) => {
  const r = q.reportById.get(Number(req.params.id));
  if (!r || !r.reporter_id || !r.reported_id) return res.sendStatus(404);
  const rows = q.messagesBetween.all({ a: r.reporter_id, b: r.reported_id, before: Number.MAX_SAFE_INTEGER }).reverse();
  res.json(rows.map(m => ({ from: m.from_id === r.reported_id ? 'reported' : 'reporter', text: m.body, at: m.created_at })));
});

// Users: search and details
const adminUserRow = u => ({
  id: u.id, email: u.email, name: u.name, age: ageFromDob(u.dob), gender: u.gender, status: u.status,
  idCheck: isExempt(u) ? 'exempt' : u.id_check, tokens: u.tokens, joined: u.created_at,
  premium: isPremium(u), premiumUntil: isPremium(u) ? u.premium_until : null,
  photo: u.photo_version ? `/admin/photos/${u.id}/current` : null, reports: u.reports,
});
app.get('/admin/users', requireAdmin, (req, res) => {
  const term = clean(req.query.q, 100);
  const rows = term ? q.searchUsers.all({ like: `%${term}%`, id: Number(term) || -1 }) : q.recentUsers.all();
  res.json(rows.map(adminUserRow));
});
app.get('/admin/users/:id', requireAdmin, (req, res) => {
  const u = q.userById.get(Number(req.params.id));
  if (!u) return res.sendStatus(404);
  res.json({
    ...adminUserRow(u), bio: u.bio, interests: interestsOf(u), online: live.has(u.id) || inboxOnline(u.id),
    photoPending: !!u.photo_pending,
    reportsAgainst: q.reportsAgainst.all(u.id),
    reportsMade: q.reportsMadeBy.get(u.id).n,
    history: q.ledger.all(u.id),
  });
});
// Give (days > 0) or end (days = 0) Premium by hand.
app.post('/admin/users/:id/premium', requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  if (!q.userById.get(id)) return res.sendStatus(404);
  const days = Math.trunc(Number(req.body.days));
  if (!(days >= 0 && days <= 3650)) return res.status(400).json({ error: 'days must be 0 to 3650' });
  if (days === 0) q.endPremium.run(id); else q.extendPremium.run(days, id);
  res.json({ ok: true, premiumUntil: q.userById.get(id).premium_until });
});

// ---- Site settings (Moderation page → Site) ------------------------------------------------
app.get('/admin/settings', requireAdmin, (req, res) => res.json({ ...SITE.get(), fixedRules: SITE.FIXED_RULES, provider: payments.PROVIDER }));
app.put('/admin/settings/:section', requireAdmin, (req, res) => {
  try {
    const value = SITE.save(req.params.section, req.body);
    console.log(`[moderation] site settings: ${req.params.section} updated`);
    res.json({ ok: true, value });
  } catch (e) { res.status(400).json({ error: e.message }); }
});
app.delete('/admin/settings/:section', requireAdmin, (req, res) => {
  try { res.json({ ok: true, value: SITE.reset(req.params.section) }); console.log(`[moderation] site settings: ${req.params.section} reset`); }
  catch (e) { res.status(400).json({ error: e.message }); }
});

// ---- Posts: photos and videos for sale ----------------------------------------------------
const POSTS = require('./posts').setup({
  app, db: sqlite, q, transaction, requireAuth, requireAdmin, idOk, ageOk, publicProfile, reportUser, dataDir: DATA_DIR,
  isBanned: text => BANNED_THEMES.test(text), clean, notifyUser,
});

// ---- Admin helper (Claude) ------------------------------------------------------------------
const assistant = require('./assistant');
const adminCategoryList = () => q.categoriesAll.all().map(r => ({ id: r.id, icon: r.icon, name: r.name, description: r.description, group: r.grp, explicit: !!r.explicit, hidden: !!r.hidden }));
app.get('/admin/assistant', requireAdmin, (req, res) => res.json({ enabled: assistant.enabled() }));
app.post('/admin/assistant', requireAdmin, async (req, res) => {
  const text = String(req.body?.message || '').trim();
  if (!text) return res.status(400).json({ error: 'Type a message.' });
  try {
    const out = await assistant.chat({
      settings: SITE,
      categories: adminCategoryList,
      checkCategory: categoryInput,
      stats: () => ({ inVideoNow: live.size, waitingForMatch: queue.length, liveStreams: streams.size,
        idChecksWaiting: q.pendingIdChecks.all().length, openReports: q.openReportCount.get().n, photosWaiting: q.pendingPhotoCount.get().n, postsWaiting: POSTS.pendingCount() }),
    }, req.body?.conversationId, text);
    res.json(out);
  } catch (e) {
    console.error('[assistant]', e.status || '', e.message);
    const msg = e.status === 503 ? e.message
      : e.status === 401 ? 'The Anthropic API key in Render is not valid.'
      : e.status === 429 ? 'The helper is busy (rate limit). Try again in a minute.'
      : e.status === 400 && /credit|billing/i.test(e.message) ? 'Your Anthropic account is out of credit. Add credit at console.anthropic.com.'
      : 'The helper had a problem. Try again.';
    res.status(e.status === 503 ? 503 : 502).json({ error: msg });
  }
});

// ---- Categories (Moderation page) ----------------------------------------------------------
function categoryInput(body) {
  const icon = String(body.icon ?? '').trim().slice(0, 16);
  const name = clean(body.name, 30);
  const description = clean(body.description, 140);
  const group = clean(body.group, 24) || 'Other';
  let explicit = body.explicit !== false;
  if (/^extreme$/i.test(group)) explicit = true; // Extreme is always 18+ Explicit
  if (!icon) return { error: 'Pick an emoji for the icon.' };
  if (!name) return { error: 'Give it a name.' };
  if (BANNED_THEMES.test(`${name} ${description} ${group}`))
    return { error: "That theme isn't allowed. It's on the off-limits list in the Terms (minors, incest, non-consent, animals, intoxication, scat, blood and similar)." };
  return { icon, name, description, group, explicit };
}
app.get('/admin/categories', requireAdmin, (req, res) => {
  const rows = q.categoriesAll.all();
  res.json({
    categories: rows.map(r => ({ id: r.id, icon: r.icon, name: r.name, description: r.description, group: r.grp, explicit: !!r.explicit, hidden: !!r.hidden, custom: !!r.custom })),
    groups: [...new Set(rows.filter(r => !r.hidden).map(r => r.grp))],
  });
});
app.post('/admin/categories', requireAdmin, (req, res) => {
  const c = categoryInput(req.body);
  if (c.error) return res.status(400).json({ error: c.error });
  if (q.categoriesAll.all().some(r => !r.hidden && r.name.toLowerCase() === c.name.toLowerCase()))
    return res.status(400).json({ error: `There's already a category called ${c.name}.` });
  const base = c.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 24) || 'category';
  let id = base, n = 2;
  while (q.categoryById.get(id) || ['private', 'messages', 'live'].includes(id)) id = `${base}-${n++}`;
  q.categoryInsert.run(id, c.icon, c.name, c.description, c.group, c.explicit ? 1 : 0, q.categoryMaxPos.get().n + 10);
  loadCategories();
  console.log(`[moderation] category ${id} added (${c.group})`);
  res.json({ ok: true, id });
});
app.put('/admin/categories/:id', requireAdmin, (req, res) => {
  const row = q.categoryById.get(req.params.id);
  if (!row) return res.sendStatus(404);
  if (typeof req.body.hidden === 'boolean' && Object.keys(req.body).length === 1) { // restore / remove only
    if (req.body.hidden && CATEGORIES.length <= 1) return res.status(400).json({ error: 'Keep at least one category.' });
    q.categorySetHidden.run(req.body.hidden ? 1 : 0, row.id);
  } else {
    const c = categoryInput(req.body);
    if (c.error) return res.status(400).json({ error: c.error });
    q.categoryUpdate.run(c.icon, c.name, c.description, c.group, c.explicit ? 1 : 0, row.id);
  }
  loadCategories();
  console.log(`[moderation] category ${row.id} updated`);
  res.json({ ok: true });
});
app.delete('/admin/categories/:id', requireAdmin, (req, res) => {
  const row = q.categoryById.get(req.params.id);
  if (!row) return res.sendStatus(404);
  if (!row.hidden && CATEGORIES.length <= 1) return res.status(400).json({ error: 'Keep at least one category.' });
  q.categorySetHidden.run(1, row.id);
  loadCategories();
  // Anyone streaming in it can finish; new video dates and streams can't pick it.
  console.log(`[moderation] category ${row.id} removed`);
  res.json({ ok: true });
});

// Profile photo review
app.get('/admin/photos', requireAdmin, (req, res) => {
  res.json(q.pendingPhotos.all().map(u => ({
    userId: u.id, name: u.name, email: u.email, age: ageFromDob(u.dob), submittedAt: u.photo_submitted_at,
    flags: JSON.parse(u.photo_flags || '[]').map(f => ({ id: f, label: PHOTO_FLAGS[f]?.label || f, serious: !!PHOTO_FLAGS[f]?.serious })),
    pending: `/admin/photos/${u.id}/pending`, current: u.photo_version ? `/admin/photos/${u.id}/current` : null,
  })));
});
app.get('/admin/photos/:id/:which', requireAdmin, (req, res) => {
  if (!['pending', 'current'].includes(req.params.which)) return res.sendStatus(404);
  const f = photoFile(req.params.id, req.params.which === 'pending');
  if (!fs.existsSync(f)) return res.sendStatus(404);
  res.set('Cache-Control', 'no-store').type('jpeg').sendFile(f);
});
// { decision: "approve" } or { decision: "reject", note: "Explicit photos aren't allowed on profiles" }
app.post('/admin/photos/:id', requireAdmin, (req, res) => {
  const u = q.userById.get(Number(req.params.id));
  if (!u) return res.sendStatus(404);
  if (!u.photo_pending) return res.status(409).json({ error: 'No photo waiting for this person.' });
  const decision = req.body.decision;
  if (decision === 'approve') {
    fs.renameSync(photoFile(u.id, true), photoFile(u.id));
    q.approvePhoto.run(Date.now(), u.id);
  } else if (decision === 'reject') {
    fs.rmSync(photoFile(u.id, true), { force: true });
    q.declinePhoto.run(clean(req.body.note, 200) || "Your photo wasn't approved. Use a clear, non-explicit photo of your face.", u.id);
  } else return res.status(400).json({ error: 'decision must be approve or reject' });
  console.log(`[photo] moderator decision for user ${u.id}: ${decision}`);
  res.json({ ok: true, decision });
});
// Take down someone's current profile photo.
app.post('/admin/users/:id/photo/remove', requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  if (!q.userById.get(id)) return res.sendStatus(404);
  fs.rmSync(photoFile(id), { force: true });
  fs.rmSync(photoFile(id, true), { force: true });
  q.removePhoto.run(id);
  q.declinePhoto.run('A moderator removed your photo. Use a clear, non-explicit photo of your face.', id);
  res.json({ ok: true });
});
app.post('/admin/users/:id/status', requireAdmin, (req, res) => {
  const status = req.body.status;
  if (!['active', 'suspended', 'banned'].includes(status)) return res.status(400).json({ error: 'Bad status' });
  const id = Number(req.params.id);
  if (!q.userById.get(id)) return res.sendStatus(404);
  q.setStatus.run(status, id);
  q.resolveReportsFor.run(id);
  if (status !== 'active') { kickUser(id, `Your account has been ${status}.`); dropInbox(id); }
  console.log(`[moderation] user ${id} set to ${status}`);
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
    kickUser(uid, decision === 'underage' ? 'VYBE.TV is for adults only.' : 'Your ID check was not approved.');
    if (decision === 'underage') dropInbox(uid);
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
  else if (decision === 'fail') { q.setAgeCheck.run('failed', id); q.setStatus.run('banned', id); kickUser(id, 'VYBE.TV is for adults only.'); dropInbox(id); }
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

// "Looking for" from the profile: both people must be looking for each other's gender.
const wantsGender = (x, y) => x.seeking === 'everyone' || x.seeking === y.gender;

function compatible(a, b) {
  return a.user.id !== b.user.id && a.category && a.category === b.category &&
    a.lastPartner !== b.user.id && b.lastPartner !== a.user.id &&
    !q.blockedEither.get(a.user.id, b.user.id, b.user.id, a.user.id) &&
    wantsGender(a.user, b.user) && wantsGender(b.user, a.user);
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
  // Random: anyone waiting in the same category who matches your "looking for" (except blocks and the person you just left).
  const candidates = [];
  queue.forEach((id, i) => {
    const other = live.get(id);
    if (other && !other.partner && compatible(entry, other)) candidates.push(i);
  });
  if (!candidates.length) {
    queue.push(entry.user.id);
    entry.socket.emit('searching');
    return;
  }
  const idx = candidates[crypto.randomInt(candidates.length)];
  const other = live.get(queue.splice(idx, 1)[0]);
  pair(other, entry, categoryById(entry.category));
}

// The last few people someone was paired with, so they can still Like them right after leaving.
function rememberPartner(entry, id) {
  entry.recent ||= [];
  entry.recent = [id, ...entry.recent.filter(x => x !== id)].slice(0, 10);
}

// Connect two live people. `initiator` makes the WebRTC offer.
function pair(initiator, answerer, category) {
  initiator.partner = answerer.user.id;
  answerer.partner = initiator.user.id;
  rememberPartner(initiator, answerer.user.id);
  rememberPartner(answerer, initiator.user.id);
  initiator.category = answerer.category = category.id;
  const entry = answerer, other = initiator;
  const alreadyLikedYou = (a, b) => !!q.likes.get(a.user.id, b.user.id);
  // Random video dates are anonymous: only the id (needed to like, gift and report). Calls with a match show the profile.
  const anonymous = category.id !== PRIVATE_CALL.id;
  const who = u => (anonymous ? { id: u.id, anonymous: true } : publicProfile(u));
  other.socket.emit('matched', { partner: who(entry.user), initiator: true, category });
  entry.socket.emit('matched', { partner: who(other.user), initiator: false, category });
  // Likes persist, so a person who liked you before still shows as liking you.
  if (alreadyLikedYou(entry, other)) other.socket.emit('partner-liked');
  if (alreadyLikedYou(other, entry)) entry.socket.emit('partner-liked');
}

// Shared by video-date reports and reports from a conversation.
function reportUser(reporterId, reportedId, reason, category) {
  const r = REPORT_REASONS.includes(reason) ? reason : 'other';
  q.addReport.run(reporterId, reportedId, r, category);
  q.addBlock.run(reporterId, reportedId);
  console.log(`[REPORT] user ${reporterId} reported user ${reportedId} (${r}, ${category})`);
  const total = q.openReporters.get(reportedId).n;
  const underage = q.underageReporters.get(reportedId).n;
  if (total >= SUSPEND_AFTER_REPORTS || underage >= SUSPEND_AFTER_UNDERAGE_REPORTS) {
    q.setStatus.run('suspended', reportedId);
    console.log(`[AUTO-SUSPEND] user ${reportedId}: ${total} reporters, ${underage} underage`);
    kickUser(reportedId, 'Your account is suspended while our team reviews reports.');
    dropInbox(reportedId);
  }
}

function kickUser(userId, message) {
  const entry = userId && live.get(userId);
  if (!entry) return;
  entry.socket.emit('kicked', message);
  entry.socket.disconnect(true);
}

// ---- Inbox: a second, lightweight connection that is open whenever the app is, for messages,
// new matches and incoming calls. Any logged-in active member can connect, even before the ID check.
const inbox = io.of('/inbox');
const inboxSockets = new Map(); // userId -> Set of sockets
const inboxOnline = id => !!inboxSockets.get(id)?.size;

function dropInbox(userId) {
  endLiveFor(userId); // suspended, banned or deleted: stop their stream and their watching first (the sockets share a connection)
  for (const s of inboxSockets.get(userId) || []) s.disconnect(true);
  inboxSockets.delete(userId);
}

// Tell someone something in the app; if no window of theirs is on screen, send a notification instead.
function notifyUser(userId, event, data, pushPayload) {
  const set = inboxSockets.get(userId);
  set?.forEach(s => s.emit(event, data));
  const onScreen = set && [...set].some(s => s.data.visible);
  if (pushPayload && !onScreen) push.send(userId, pushPayload).catch(() => {});
}

inbox.use((socket, next) => {
  const userId = userIdForToken(parseCookies(socket.handshake.headers.cookie)[COOKIE]);
  const user = userId && q.userById.get(userId);
  if (!user) return next(new Error('unauthorized'));
  if (user.status !== 'active') return next(new Error(user.status));
  socket.data.userId = user.id;
  socket.data.visible = socket.handshake.auth?.visible !== false;
  next();
});
inbox.on('connection', socket => {
  const uid = socket.data.userId;
  if (!inboxSockets.has(uid)) inboxSockets.set(uid, new Set());
  inboxSockets.get(uid).add(socket);
  socket.on('visible', v => { socket.data.visible = !!v; });
  socket.on('decline-call', callId => {
    const call = calls.get(String(callId));
    if (call && call.to === uid) endCall(call.id, 'declined');
  });
  // Calls that started ringing before this window opened (e.g. from a notification).
  for (const call of calls.values()) {
    const caller = live.get(call.from);
    if (call.to === uid && caller) socket.emit('incoming-call', { callId: call.id, from: publicProfile(caller.user) });
  }
  socket.on('disconnect', () => {
    const set = inboxSockets.get(uid);
    set?.delete(socket);
    if (set && !set.size) inboxSockets.delete(uid);
  });
});

// ---- Video calls between matches ------------------------------------------------------
const calls = new Map(); // callId -> { id, from, to, timer }

function endCall(callId, reason) {
  const call = calls.get(callId);
  if (!call) return;
  clearTimeout(call.timer);
  calls.delete(callId);
  const caller = live.get(call.from);
  if (caller?.callId === callId) {
    caller.callId = null;
    if (reason !== 'answered') caller.socket.emit('call-ended', reason);
  }
  notifyUser(call.to, 'call-cancelled', { callId, reason });
  if (reason === 'missed' || reason === 'cancelled') {
    const from = q.userById.get(call.from);
    if (from) push.send(call.to, { title: 'Missed video call', body: `${from.name} tried to video call you`, url: `/?chat=${from.id}`, tag: `call-${callId}` }).catch(() => {});
  }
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
    if (existing.callId) endCall(existing.callId, 'cancelled');
    existing.socket.emit('kicked', 'You opened VYBE.TV somewhere else.');
    existing.socket.disconnect(true);
  }
  const entry = { socket, user: q.userById.get(userId), partner: null, lastPartner: null, liked: false, category: null, callId: null };
  live.set(userId, entry);
  let lastMsg = 0;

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
  socket.on('stop', () => { removeFromQueue(userId); endPair(entry); if (entry.callId) endCall(entry.callId, 'cancelled'); });
  socket.on('next', () => { endPair(entry); findMatch(entry); });

  // "Did you like them?" after leaving a video date: like someone you were just paired with.
  // If they like you too it's a match, and you can message and call each other.
  socket.on('rate', data => {
    const other = Number(data?.userId);
    if (!data?.like || !entry.recent?.includes(other)) return;
    q.addLike.run(userId, other);
    if (!q.isMatch.get({ a: userId, b: other })) {
      const p = live.get(other);
      if (p && p.partner === userId) p.socket.emit('partner-liked'); // still together: show "They liked you"
      return;
    }
    const meU = q.userById.get(userId), them = q.userById.get(other);
    if (!them) return;
    console.log(`[match] user ${userId} and user ${other} (after the date)`);
    notifyUser(userId, 'match', publicProfile(them), null);
    notifyUser(other, 'match', publicProfile(meU), { title: "It's a match! ♥", body: `You and ${meU.name} liked each other`, url: `/?chat=${userId}`, tag: `match-${userId}` });
  });

  // call: { userId } rings one of your matches.
  socket.on('call', data => {
    const to = Number(data?.userId);
    const target = q.userById.get(to);
    if (!target || target.status !== 'active' || !q.isMatch.get({ a: userId, b: to }) || !idOk(target) || !ageOk(target))
      return socket.emit('call-ended', 'unavailable');
    removeFromQueue(userId);
    endPair(entry);
    if (entry.callId) endCall(entry.callId, 'cancelled');
    entry.user = q.userById.get(userId);
    const id = crypto.randomUUID();
    calls.set(id, { id, from: userId, to, timer: setTimeout(() => endCall(id, 'missed'), CALL_RING_MS) });
    entry.callId = id;
    entry.category = PRIVATE_CALL.id;
    notifyUser(to, 'incoming-call', { callId: id, from: publicProfile(entry.user) },
      { title: `${entry.user.name} is video calling you`, body: 'Tap to answer', url: `/?answer=${id}`, tag: `call-${id}` });
    // Also notify their other devices even if one window is open: calls are time-sensitive.
    if (inboxOnline(to)) push.send(to, { title: `${entry.user.name} is video calling you`, body: 'Tap to answer', url: `/?answer=${id}`, tag: `call-${id}` }).catch(() => {});
    console.log(`[call] user ${userId} is calling user ${to}`);
    socket.emit('ringing', publicProfile(target));
  });

  // answer: callId, from the person being called.
  socket.on('answer', callId => {
    const call = calls.get(String(callId));
    const caller = call && live.get(call.from);
    if (!call || call.to !== userId || !caller || caller.callId !== call.id) return socket.emit('call-ended', 'gone');
    removeFromQueue(userId);
    endPair(entry);
    if (entry.callId) endCall(entry.callId, 'cancelled');
    endCall(call.id, 'answered');
    entry.user = q.userById.get(userId);
    caller.user = q.userById.get(caller.user.id);
    console.log(`[call] user ${userId} answered user ${caller.user.id}`);
    pair(caller, entry, PRIVATE_CALL);
  });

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

  // gift: { giftId } during a video date, with an ack callback.
  socket.on('gift', (data, ack) => {
    const reply = typeof ack === 'function' ? ack : () => {};
    const p = partnerOf();
    if (!p) return reply({ ok: false, error: "You're not in a video date." });
    const gift = giftById(String(data?.giftId || ''));
    if (!gift) return reply({ ok: false, error: 'That gift is not available.' });
    if (giftTooSoon(userId)) return reply({ ok: false, error: 'Slow down a little.' });
    if (!transferGift(userId, p.user.id, gift)) return reply({ ok: false, error: 'Not enough tokens.', needTokens: true });
    const myBalance = q.balance.get(userId).tokens;
    console.log(`[gift] user ${userId} -> user ${p.user.id}: ${gift.id} (${gift.tokens}) on video`);
    reply({ ok: true, balance: myBalance });
    socket.emit('balance', myBalance);
    p.socket.emit('balance', q.balance.get(p.user.id).tokens);
    const named = p.category === PRIVATE_CALL.id || q.isMatch.get({ a: userId, b: p.user.id });
    p.socket.emit('gift', { from: named ? q.userById.get(userId).name : 'Someone', giftId: gift.id });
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
    const wasCall = entry.category === PRIVATE_CALL.id;
    endPair(entry);
    reportUser(userId, p.user.id, reason, entry.category);
    if (!wasCall) findMatch(entry);
  });

  socket.on('disconnect', () => {
    if (live.get(userId)?.socket !== socket) return; // replaced by a newer connection
    removeFromQueue(userId);
    endPair(entry);
    if (entry.callId) endCall(entry.callId, 'cancelled');
    live.delete(userId);
  });
});

// ---- Live streaming -------------------------------------------------------------------
// One streamer, up to SITE.maxViewers() viewers (Site settings; LIVE_MAX_VIEWERS is the default). Video goes straight from the streamer's browser to each viewer
// (WebRTC, one connection per viewer), so it costs nothing to run but each stream is capped. For big audiences,
// swap this for a streaming service (an SFU such as LiveKit or Cloudflare Calls).
const streams = new Map(); // streamerId -> { id, title, category, startedAt, socket, viewers: Map(socketId -> { socket, userId }), banned: Set }
const liveNs = io.of('/live');
const room = id => `live:${id}`;

function liveSummary(st, forUserId) {
  const u = q.userById.get(st.id);
  return { id: st.id, title: st.title, category: categoryById(st.category), startedAt: st.startedAt,
    viewers: st.viewers.size, maxViewers: SITE.maxViewers(), full: st.viewers.size >= SITE.maxViewers(),
    streamer: u ? publicProfile(u) : null, mine: st.id === forUserId };
}
function endStream(streamerId, reason = 'ended') {
  const st = streams.get(streamerId);
  if (!st) return;
  streams.delete(streamerId);
  liveNs.to(room(streamerId)).emit('stream-ended', reason);
  for (const v of st.viewers.values()) { v.socket.leave(room(streamerId)); v.socket.data.watching = null; }
  st.socket.leave(room(streamerId));
  console.log(`[live] stream ${streamerId} ended (${reason})`);
}
function leaveStream(socket) {
  const id = socket.data.watching;
  if (!id) return;
  socket.data.watching = null;
  socket.leave(room(id));
  const st = streams.get(id);
  if (!st || !st.viewers.delete(socket.id)) return;
  st.socket.emit('viewer-left', { viewer: socket.id });
  liveNs.to(room(id)).emit('viewers', st.viewers.size);
}
function endLiveFor(userId) {
  endStream(userId, 'removed');
  for (const st of streams.values()) {
    for (const v of [...st.viewers.values()]) if (v.userId === userId) { v.socket.emit('stream-ended', 'removed'); leaveStream(v.socket); }
  }
}

app.get('/api/live', requireAuth, (req, res) => {
  const me = req.user.id;
  res.json([...streams.values()]
    .filter(st => st.id === me || !q.blockedEither.get(me, st.id, st.id, me))
    .sort((a, b) => b.viewers.size - a.viewers.size || a.startedAt - b.startedAt)
    .map(st => liveSummary(st, me)));
});

// Same checks as video dating: logged in, active, profile done, ID and age checks passed.
liveNs.use((socket, next) => {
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

liveNs.on('connection', socket => {
  const userId = socket.data.userId;
  const ack = fn => (typeof fn === 'function' ? fn : () => {});
  let lastChat = 0;
  const myStream = () => { const st = streams.get(userId); return st && st.socket === socket ? st : null; };
  // The stream this socket is in, as streamer or viewer.
  const currentRoom = () => (myStream() ? userId : socket.data.watching);

  socket.on('go-live', (data, cb) => {
    const reply = ack(cb);
    const title = clean(data?.title, 60) || 'Live now';
    const category = String(data?.category || '');
    if (!categoryById(category)) return reply({ ok: false, error: 'Pick a category.' });
    if (categoryById(category).explicit && !data?.consent) return reply({ ok: false, error: 'Please confirm the 18+ rules first.' });
    if (streams.has(userId)) endStream(userId, 'restarted'); // e.g. a second tab
    leaveStream(socket);
    streams.set(userId, { id: userId, title, category, startedAt: Date.now(), socket, viewers: new Map(), banned: new Set() });
    socket.join(room(userId));
    console.log(`[live] user ${userId} went live in ${category}`);
    reply({ ok: true, stream: liveSummary(streams.get(userId), userId) });
  });

  socket.on('end-live', () => { if (myStream()) endStream(userId); });

  socket.on('watch', (data, cb) => {
    const reply = ack(cb);
    const id = Number(data?.id);
    const st = streams.get(id);
    if (!st) return reply({ ok: false, error: 'This stream has ended.' });
    if (id === userId) return reply({ ok: false, error: "That's your own stream." });
    if (st.banned.has(userId) || q.blockedEither.get(userId, id, id, userId)) return reply({ ok: false, error: "You can't watch this stream." });
    if (categoryById(st.category)?.explicit && !data?.consent) return reply({ ok: false, error: 'Please confirm the 18+ rules first.' });
    if (st.viewers.size >= SITE.maxViewers()) return reply({ ok: false, error: 'This stream is full right now. Try again soon.' });
    leaveStream(socket);
    st.viewers.set(socket.id, { socket, userId });
    socket.data.watching = id;
    socket.join(room(id));
    const me = q.userById.get(userId);
    st.socket.emit('viewer-joined', { viewer: socket.id, user: { id: userId, name: me.name } });
    liveNs.to(room(id)).emit('viewers', st.viewers.size);
    reply({ ok: true, stream: liveSummary(st, userId) });
  });

  socket.on('leave', () => leaveStream(socket));

  // WebRTC signalling. Streamer -> viewer: { to: viewerSocketId, sdp|candidate }. Viewer -> streamer: { sdp|candidate }.
  socket.on('signal', data => {
    const st = myStream();
    if (st) return st.viewers.get(String(data?.to))?.socket.emit('signal', { sdp: data.sdp, candidate: data.candidate });
    const watching = socket.data.watching && streams.get(socket.data.watching);
    if (watching) watching.socket.emit('signal', { from: socket.id, sdp: data?.sdp, candidate: data?.candidate });
  });

  socket.on('chat', text => {
    const id = currentRoom();
    const now = Date.now();
    if (!id || now - lastChat < 500) return;
    lastChat = now;
    const msg = clean(text, 300);
    if (!msg) return;
    liveNs.to(room(id)).emit('chat', { userId, name: q.userById.get(userId).name, text: msg, streamer: id === userId });
  });

  socket.on('gift', (data, cb) => {
    const reply = ack(cb);
    const id = socket.data.watching;
    const st = id && streams.get(id);
    if (!st) return reply({ ok: false, error: "You're not watching a stream." });
    const gift = giftById(String(data?.giftId || ''));
    if (!gift) return reply({ ok: false, error: 'That gift is not available.' });
    if (giftTooSoon(userId)) return reply({ ok: false, error: 'Slow down a little.' });
    if (!transferGift(userId, id, gift)) return reply({ ok: false, error: 'Not enough tokens.', needTokens: true });
    console.log(`[gift] user ${userId} -> user ${id}: ${gift.id} (${gift.tokens}) on live`);
    const balance = q.balance.get(userId).tokens;
    reply({ ok: true, balance });
    st.socket.emit('balance', q.balance.get(id).tokens);
    liveNs.to(room(id)).emit('gift', { userId, name: q.userById.get(userId).name, giftId: gift.id });
  });

  // Streamer removes a viewer for the rest of this stream.
  socket.on('kick', viewerUserId => {
    const st = myStream();
    if (!st) return;
    const uid = Number(viewerUserId);
    st.banned.add(uid);
    for (const v of [...st.viewers.values()]) if (v.userId === uid) { v.socket.emit('stream-ended', 'kicked'); leaveStream(v.socket); }
  });

  socket.on('report', reason => {
    const id = socket.data.watching;
    if (!id) return;
    leaveStream(socket);
    reportUser(userId, id, reason, 'live');
    socket.emit('stream-ended', 'reported');
  });

  socket.on('disconnect', () => {
    if (myStream()) endStream(userId, 'disconnected');
    leaveStream(socket);
  });
});

server.listen(PORT, () => console.log(`VYBE.TV running on http://localhost:${PORT}`));
