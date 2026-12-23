// SQLite storage (Node's built-in node:sqlite) + password and session helpers.
const { DatabaseSync } = require('node:sqlite');
const crypto = require('crypto');
const path = require('path');

const fs = require('fs');

const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'spark.db');
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
const db = new DatabaseSync(DB_PATH);
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;

  CREATE TABLE IF NOT EXISTS users (
    id          INTEGER PRIMARY KEY,
    email       TEXT NOT NULL UNIQUE COLLATE NOCASE,
    pass_hash   TEXT NOT NULL,
    dob         TEXT NOT NULL,
    name        TEXT NOT NULL DEFAULT '',
    gender      TEXT,
    seeking     TEXT NOT NULL DEFAULT 'everyone',
    min_age     INTEGER NOT NULL DEFAULT 18,
    max_age     INTEGER NOT NULL DEFAULT 99,
    bio         TEXT NOT NULL DEFAULT '',
    status      TEXT NOT NULL DEFAULT 'active',  -- active | suspended | banned
    created_at  TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS sessions (
    token_hash  TEXT PRIMARY KEY,
    user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at  INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS blocks (
    blocker_id  INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    blocked_id  INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at  TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (blocker_id, blocked_id)
  );
  CREATE TABLE IF NOT EXISTS likes (
    liker_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    liked_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at  TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (liker_id, liked_id)
  );
  CREATE TABLE IF NOT EXISTS reports (
    id          INTEGER PRIMARY KEY,
    reporter_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    reported_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    reason      TEXT NOT NULL,
    created_at  TEXT NOT NULL DEFAULT (datetime('now')),
    resolved    INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS idx_reports_reported ON reports(reported_id, resolved);
  CREATE TABLE IF NOT EXISTS age_checks (
    id          INTEGER PRIMARY KEY,
    user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at  TEXT NOT NULL DEFAULT (datetime('now')),
    outcome     TEXT NOT NULL,             -- passed | retry | review | flagged | unusable
    estimate    REAL,
    real_score  REAL,
    live_score  REAL,
    detail      TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_age_checks_user ON age_checks(user_id, created_at);
`);

// Migrations for databases created before a column existed.
const userColumns = new Set(db.prepare('PRAGMA table_info(users)').all().map(c => c.name));
const reportColumns = new Set(db.prepare('PRAGMA table_info(reports)').all().map(c => c.name));
if (!reportColumns.has('category')) db.exec('ALTER TABLE reports ADD COLUMN category TEXT');
if (!userColumns.has('age_check')) {
  // none | passed | review | failed
  db.exec(`ALTER TABLE users ADD COLUMN age_check TEXT NOT NULL DEFAULT 'none'`);
  db.exec(`ALTER TABLE users ADD COLUMN age_checked_at TEXT`);
}
if (!userColumns.has('id_check')) {
  // none | pending | verified | rejected
  db.exec(`ALTER TABLE users ADD COLUMN id_check TEXT NOT NULL DEFAULT 'none'`);
  db.exec(`ALTER TABLE users ADD COLUMN id_verified_at TEXT`);
}
if (!userColumns.has('tokens')) {
  db.exec(`ALTER TABLE users ADD COLUMN tokens INTEGER NOT NULL DEFAULT 0 CHECK (tokens >= 0)`);
}

db.exec(`
  -- Every change to a token balance, so balances can always be audited.
  CREATE TABLE IF NOT EXISTS token_ledger (
    id          INTEGER PRIMARY KEY,
    user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    amount      INTEGER NOT NULL,          -- + credit, - debit
    kind        TEXT NOT NULL,             -- purchase | gift_sent | gift_received | premium | adjustment (old: tip_sent | tip_received)
    other_user  INTEGER,                   -- the other side of a tip
    order_id    INTEGER,
    note        TEXT,
    created_at  TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_ledger_user ON token_ledger(user_id, id);
  CREATE TABLE IF NOT EXISTS token_orders (
    id           INTEGER PRIMARY KEY,
    user_id      INTEGER REFERENCES users(id) ON DELETE SET NULL,
    package_id   TEXT NOT NULL,
    tokens       INTEGER NOT NULL,
    price_cents  INTEGER NOT NULL,
    currency     TEXT NOT NULL,
    provider     TEXT NOT NULL,
    provider_ref TEXT,
    status       TEXT NOT NULL DEFAULT 'pending',  -- pending | paid | failed
    created_at   TEXT NOT NULL DEFAULT (datetime('now')),
    paid_at      TEXT
  );
  -- ID verification submissions. The photos themselves are stored encrypted on disk and deleted after review.
  CREATE TABLE IF NOT EXISTS id_checks (
    id            INTEGER PRIMARY KEY,
    user_id       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    status        TEXT NOT NULL DEFAULT 'pending',   -- pending | approved | rejected | retry
    submitted_at  TEXT NOT NULL DEFAULT (datetime('now')),
    reviewed_at   TEXT,
    doc_type      TEXT,
    face_match    REAL,
    selfie_age    REAL,
    doc_faces     INTEGER,
    note          TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_id_checks_user ON id_checks(user_id, id);
  CREATE TABLE IF NOT EXISTS tip_menu (
    id        INTEGER PRIMARY KEY,
    user_id   INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    label     TEXT NOT NULL,
    tokens    INTEGER NOT NULL,
    explicit  INTEGER NOT NULL DEFAULT 0,  -- only shown in 18+ Explicit categories
    position  INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS idx_tip_menu_user ON tip_menu(user_id, position);
`);

// ID-check triage columns (added after the first version)
const idCheckColumns = new Set(db.prepare('PRAGMA table_info(id_checks)').all().map(c => c.name));
if (!idCheckColumns.has('flags')) {
  db.exec(`ALTER TABLE id_checks ADD COLUMN flags TEXT NOT NULL DEFAULT '[]'`); // JSON list of flag ids
  db.exec(`ALTER TABLE id_checks ADD COLUMN priority INTEGER NOT NULL DEFAULT 0`);
  db.exec(`ALTER TABLE id_checks ADD COLUMN doc_hash TEXT`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_id_checks_hash ON id_checks(doc_hash)`);
}

// Profile photos, interests and Premium (added later)
if (!userColumns.has('interests')) {
  db.exec(`ALTER TABLE users ADD COLUMN interests TEXT NOT NULL DEFAULT '[]'`);   // JSON list of interest ids
  db.exec(`ALTER TABLE users ADD COLUMN premium_until TEXT`);                      // UTC 'YYYY-MM-DD HH:MM:SS'
  db.exec(`ALTER TABLE users ADD COLUMN photo_version INTEGER`);                   // approved photo; null = none
  db.exec(`ALTER TABLE users ADD COLUMN photo_pending INTEGER NOT NULL DEFAULT 0`); // a new photo waits for review
  db.exec(`ALTER TABLE users ADD COLUMN photo_flags TEXT NOT NULL DEFAULT '[]'`);
  db.exec(`ALTER TABLE users ADD COLUMN photo_submitted_at TEXT`);
  db.exec(`ALTER TABLE users ADD COLUMN photo_note TEXT`);                         // why the last photo was declined
}

db.exec(`
  -- Messages between matches. A gift message has gift set to a gift id (see gifts.js).
  CREATE TABLE IF NOT EXISTS messages (
    id          INTEGER PRIMARY KEY,
    from_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    to_id       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    body        TEXT NOT NULL,
    created_at  TEXT NOT NULL DEFAULT (datetime('now')),
    read_at     TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_messages_pair ON messages(from_id, to_id, id);
  CREATE INDEX IF NOT EXISTS idx_messages_unread ON messages(to_id, read_at);
  -- Browser push subscriptions (one per device).
  CREATE TABLE IF NOT EXISTS push_subscriptions (
    endpoint    TEXT PRIMARY KEY,
    user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    p256dh      TEXT NOT NULL,
    auth        TEXT NOT NULL,
    created_at  TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_push_user ON push_subscriptions(user_id);
`);

// Gifts in messages (added later). The old tip_menu table is no longer used but is left in place.
const messageColumns = new Set(db.prepare('PRAGMA table_info(messages)').all().map(c => c.name));
if (!messageColumns.has('gift')) db.exec('ALTER TABLE messages ADD COLUMN gift TEXT');

// Video and live categories, editable from the Moderation page. Seeded from categories.js; removed ones stay
// as hidden = 1 so they don't come back on the next start.
db.exec(`
  CREATE TABLE IF NOT EXISTS categories (
    id          TEXT PRIMARY KEY,
    icon        TEXT NOT NULL,
    name        TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    grp         TEXT NOT NULL DEFAULT 'Other',
    explicit    INTEGER NOT NULL DEFAULT 1,
    position    INTEGER NOT NULL DEFAULT 0,
    hidden      INTEGER NOT NULL DEFAULT 0,
    custom      INTEGER NOT NULL DEFAULT 0,
    updated_at  TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);

// Runs fn inside a transaction: all of it happens, or none of it does.
function transaction(fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

// ---- Passwords (scrypt) ------------------------------------------------------
function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(pw, salt, 64);
  return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`;
}
function verifyPassword(pw, stored) {
  const [, saltHex, hashHex] = String(stored).split('$');
  if (!saltHex || !hashHex) return false;
  const expected = Buffer.from(hashHex, 'hex');
  const actual = crypto.scryptSync(pw, Buffer.from(saltHex, 'hex'), expected.length);
  return crypto.timingSafeEqual(expected, actual);
}

// ---- Sessions (only a SHA-256 of the token is stored) ------------------------
const SESSION_DAYS = 30;
const sha = t => crypto.createHash('sha256').update(t).digest('hex');

function createSession(userId) {
  const token = crypto.randomBytes(32).toString('base64url');
  db.prepare('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)')
    .run(sha(token), userId, Date.now() + SESSION_DAYS * 864e5);
  return token;
}
function userIdForToken(token) {
  if (!token) return null;
  const row = db.prepare('SELECT user_id, expires_at FROM sessions WHERE token_hash = ?').get(sha(token));
  if (!row) return null;
  if (row.expires_at < Date.now()) { deleteSession(token); return null; }
  return row.user_id;
}
function deleteSession(token) {
  if (token) db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha(token));
}
db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(Date.now());

// ---- Queries ----------------------------------------------------------------
const q = {
  // categories
  categoriesAll:     db.prepare('SELECT * FROM categories ORDER BY position, rowid'),
  categoryById:      db.prepare('SELECT * FROM categories WHERE id = ?'),
  categorySeed:      db.prepare('INSERT OR IGNORE INTO categories (id, icon, name, description, grp, explicit, position) VALUES (?, ?, ?, ?, ?, ?, ?)'),
  categoryInsert:    db.prepare('INSERT INTO categories (id, icon, name, description, grp, explicit, position, custom) VALUES (?, ?, ?, ?, ?, ?, ?, 1)'),
  categoryUpdate:    db.prepare(`UPDATE categories SET icon = ?, name = ?, description = ?, grp = ?, explicit = ?, updated_at = datetime('now') WHERE id = ?`),
  categorySetHidden: db.prepare(`UPDATE categories SET hidden = ?, updated_at = datetime('now') WHERE id = ?`),
  categoryMaxPos:    db.prepare('SELECT COALESCE(MAX(position), 0) AS n FROM categories'),

  // ID checks
  setIdCheck:   db.prepare(`UPDATE users SET id_check = ? WHERE id = ?`),
  setIdVerified: db.prepare(`UPDATE users SET id_check = 'verified', id_verified_at = datetime('now'), dob = ?, age_check = 'passed' WHERE id = ?`),
  addIdCheck:   db.prepare('INSERT INTO id_checks (user_id, face_match, selfie_age, doc_faces, flags, priority, doc_hash) VALUES (?, ?, ?, ?, ?, ?, ?)'),
  totalIdChecks: db.prepare('SELECT COUNT(*) AS n FROM id_checks WHERE user_id = ?'),
  docHashUsedByOthers: db.prepare('SELECT COUNT(DISTINCT user_id) AS n FROM id_checks WHERE doc_hash = ? AND user_id != ?'),
  idCheckById:  db.prepare('SELECT * FROM id_checks WHERE id = ?'),
  latestIdCheck: db.prepare('SELECT * FROM id_checks WHERE user_id = ? ORDER BY id DESC LIMIT 1'),
  recentIdChecks: db.prepare(`SELECT COUNT(*) AS n FROM id_checks WHERE user_id = ? AND submitted_at > datetime('now', '-1 day')`),
  reviewIdCheck: db.prepare(`UPDATE id_checks SET status = ?, reviewed_at = datetime('now'), doc_type = ?, note = ? WHERE id = ? AND status = 'pending'`),
  pendingIdChecks: db.prepare(`
    SELECT c.*, u.name, u.email, u.dob FROM id_checks c JOIN users u ON u.id = c.user_id
    WHERE c.status = 'pending' ORDER BY c.priority DESC, c.submitted_at`),

  // tokens
  credit:       db.prepare('UPDATE users SET tokens = tokens + ? WHERE id = ?'),
  debit:        db.prepare('UPDATE users SET tokens = tokens - :amount WHERE id = :id AND tokens >= :amount'),
  balance:      db.prepare('SELECT tokens FROM users WHERE id = ?'),
  addLedger:    db.prepare('INSERT INTO token_ledger (user_id, amount, kind, other_user, order_id, note) VALUES (?, ?, ?, ?, ?, ?)'),
  ledger: db.prepare(`SELECT l.amount, l.kind, l.note, l.created_at, u.name AS other_name
    FROM token_ledger l LEFT JOIN users u ON u.id = l.other_user WHERE l.user_id = ? ORDER BY l.id DESC LIMIT 30`),
  createOrder:  db.prepare('INSERT INTO token_orders (user_id, package_id, tokens, price_cents, currency, provider) VALUES (?, ?, ?, ?, ?, ?)'),
  orderById:    db.prepare('SELECT * FROM token_orders WHERE id = ?'),
  markOrderPaid: db.prepare(`UPDATE token_orders SET status = 'paid', provider_ref = ?, paid_at = datetime('now') WHERE id = ? AND status = 'pending'`),
  setOrderRef:  db.prepare(`UPDATE token_orders SET provider_ref = ? WHERE id = ? AND status = 'pending'`),
  markOrderFailed: db.prepare(`UPDATE token_orders SET status = 'failed' WHERE id = ? AND status = 'pending'`),
  recentOrders: db.prepare(`SELECT o.*, u.email FROM token_orders o LEFT JOIN users u ON u.id = o.user_id ORDER BY o.id DESC LIMIT 200`),
  giftsReceived: db.prepare(`SELECT COUNT(*) AS n FROM token_ledger WHERE user_id = ? AND kind = 'gift_received'`),

  userByEmail:  db.prepare('SELECT * FROM users WHERE email = ?'),
  userById:     db.prepare('SELECT * FROM users WHERE id = ?'),
  createUser:   db.prepare('INSERT INTO users (email, pass_hash, dob) VALUES (?, ?, ?)'),
  updateProfile: db.prepare(`UPDATE users SET name = ?, gender = ?, seeking = ?, min_age = ?, max_age = ?, bio = ? WHERE id = ?`),
  deleteUser:   db.prepare('DELETE FROM users WHERE id = ?'),
  setStatus:    db.prepare('UPDATE users SET status = ? WHERE id = ?'),
  blockedEither: db.prepare(`SELECT 1 FROM blocks WHERE (blocker_id = ? AND blocked_id = ?) OR (blocker_id = ? AND blocked_id = ?)`),
  addBlock:     db.prepare('INSERT OR IGNORE INTO blocks (blocker_id, blocked_id) VALUES (?, ?)'),
  addLike:      db.prepare('INSERT OR IGNORE INTO likes (liker_id, liked_id) VALUES (?, ?)'),
  likes:        db.prepare('SELECT 1 FROM likes WHERE liker_id = ? AND liked_id = ?'),
  matches: db.prepare(`
    SELECT u.id, u.name, u.dob, u.gender, u.bio, u.interests, u.photo_version, u.premium_until,
      MAX(a.created_at, b.created_at) AS matched_at
    FROM likes a
    JOIN likes b ON b.liker_id = a.liked_id AND b.liked_id = a.liker_id
    JOIN users u ON u.id = a.liked_id
    WHERE a.liker_id = ? AND u.status = 'active'
      AND NOT EXISTS (SELECT 1 FROM blocks k WHERE (k.blocker_id = a.liker_id AND k.blocked_id = u.id)
                                               OR (k.blocker_id = u.id AND k.blocked_id = a.liker_id))
    ORDER BY matched_at DESC`),
  addReport:    db.prepare('INSERT INTO reports (reporter_id, reported_id, reason, category) VALUES (?, ?, ?, ?)'),
  openReporters: db.prepare(`SELECT COUNT(DISTINCT reporter_id) AS n FROM reports WHERE reported_id = ? AND resolved = 0`),
  underageReporters: db.prepare(`SELECT COUNT(DISTINCT reporter_id) AS n FROM reports WHERE reported_id = ? AND resolved = 0 AND reason = 'underage'`),
  listReports: db.prepare(`
    SELECT r.*, u.name AS reported_name, u.email AS reported_email, u.status AS reported_status
    FROM reports r LEFT JOIN users u ON u.id = r.reported_id
    WHERE r.resolved = ? ORDER BY r.created_at DESC LIMIT 500`),
  resolveReportsFor: db.prepare('UPDATE reports SET resolved = 1 WHERE reported_id = ?'),
  reportById:   db.prepare('SELECT * FROM reports WHERE id = ?'),
  reportsAgainst: db.prepare(`
    SELECT r.*, u.name AS reporter_name FROM reports r LEFT JOIN users u ON u.id = r.reporter_id
    WHERE r.reported_id = ? ORDER BY r.id DESC LIMIT 100`),
  reportsMadeBy: db.prepare('SELECT COUNT(*) AS n FROM reports WHERE reporter_id = ?'),
  // Open reports, one row per reported person, most serious first.
  openReportGroups: db.prepare(`
    SELECT u.id, u.name, u.email, u.status, u.photo_version,
      COUNT(*) AS reports, COUNT(DISTINCT r.reporter_id) AS reporters,
      SUM(r.reason = 'underage') AS underage, MAX(r.created_at) AS latest,
      json_group_array(json_object('id', r.id, 'reason', r.reason, 'category', r.category, 'at', r.created_at,
        'reporter', (SELECT name FROM users WHERE id = r.reporter_id), 'reporterId', r.reporter_id)) AS items
    FROM reports r JOIN users u ON u.id = r.reported_id
    WHERE r.resolved = 0
    GROUP BY u.id ORDER BY underage DESC, reporters DESC, latest DESC LIMIT 200`),
  openReportCount: db.prepare('SELECT COUNT(DISTINCT reported_id) AS n FROM reports WHERE resolved = 0'),

  // admin user search
  searchUsers:  db.prepare(`
    SELECT id, email, name, dob, gender, status, id_check, tokens, created_at, photo_version, premium_until,
      (SELECT COUNT(*) FROM reports WHERE reported_id = users.id) AS reports
    FROM users WHERE email LIKE :like OR name LIKE :like OR id = :id ORDER BY id DESC LIMIT 50`),
  recentUsers:  db.prepare(`
    SELECT id, email, name, dob, gender, status, id_check, tokens, created_at, photo_version, premium_until,
      (SELECT COUNT(*) FROM reports WHERE reported_id = users.id) AS reports
    FROM users ORDER BY id DESC LIMIT 50`),

  // profile photos
  setPhotoPending: db.prepare(`UPDATE users SET photo_pending = 1, photo_flags = ?, photo_submitted_at = datetime('now'), photo_note = NULL WHERE id = ?`),
  approvePhoto: db.prepare(`UPDATE users SET photo_pending = 0, photo_version = ?, photo_flags = '[]', photo_note = NULL WHERE id = ?`),
  declinePhoto: db.prepare(`UPDATE users SET photo_pending = 0, photo_flags = '[]', photo_note = ? WHERE id = ?`),
  removePhoto:  db.prepare(`UPDATE users SET photo_version = NULL, photo_pending = 0, photo_flags = '[]' WHERE id = ?`),
  pendingPhotos: db.prepare(`SELECT id, name, email, dob, photo_flags, photo_submitted_at, photo_version FROM users
    WHERE photo_pending = 1 ORDER BY json_array_length(photo_flags) DESC, photo_submitted_at LIMIT 200`),
  pendingPhotoCount: db.prepare('SELECT COUNT(*) AS n FROM users WHERE photo_pending = 1'),

  // interests & premium
  setInterests: db.prepare('UPDATE users SET interests = ? WHERE id = ?'),
  extendPremium: db.prepare(`UPDATE users SET premium_until =
    datetime(MAX(COALESCE(premium_until, datetime('now')), datetime('now')), '+' || ? || ' days') WHERE id = ?`),
  endPremium:   db.prepare('UPDATE users SET premium_until = NULL WHERE id = ?'),

  // likes you haven't returned yet (Premium shows who; everyone sees how many)
  likesReceived: db.prepare(`
    SELECT u.id, u.name, u.dob, u.gender, u.bio, u.interests, u.photo_version, u.premium_until, a.created_at AS liked_at
    FROM likes a JOIN users u ON u.id = a.liker_id
    WHERE a.liked_id = :id AND u.status = 'active'
      AND NOT EXISTS (SELECT 1 FROM likes b WHERE b.liker_id = :id AND b.liked_id = a.liker_id)
      AND NOT EXISTS (SELECT 1 FROM blocks k WHERE (k.blocker_id = :id AND k.blocked_id = u.id) OR (k.blocker_id = u.id AND k.blocked_id = :id))
    ORDER BY a.created_at DESC LIMIT 100`),
  likesReceivedCount: db.prepare(`
    SELECT COUNT(*) AS n FROM likes a JOIN users u ON u.id = a.liker_id
    WHERE a.liked_id = :id AND u.status = 'active'
      AND NOT EXISTS (SELECT 1 FROM likes b WHERE b.liker_id = :id AND b.liked_id = a.liker_id)
      AND NOT EXISTS (SELECT 1 FROM blocks k WHERE (k.blocker_id = :id AND k.blocked_id = u.id) OR (k.blocker_id = u.id AND k.blocked_id = :id))`),
  isMatch: db.prepare(`
    SELECT 1 FROM likes a JOIN likes b ON b.liker_id = a.liked_id AND b.liked_id = a.liker_id
    WHERE a.liker_id = :a AND a.liked_id = :b
      AND NOT EXISTS (SELECT 1 FROM blocks k WHERE (k.blocker_id = :a AND k.blocked_id = :b) OR (k.blocker_id = :b AND k.blocked_id = :a))`),

  // messages
  addMessage:   db.prepare('INSERT INTO messages (from_id, to_id, body, gift) VALUES (?, ?, ?, ?)'),
  messagesBetween: db.prepare(`
    SELECT id, from_id, body, gift, created_at, read_at FROM messages
    WHERE ((from_id = :a AND to_id = :b) OR (from_id = :b AND to_id = :a)) AND id < :before
    ORDER BY id DESC LIMIT 50`),
  lastMessage:  db.prepare(`
    SELECT id, from_id, body, gift, created_at FROM messages
    WHERE (from_id = :a AND to_id = :b) OR (from_id = :b AND to_id = :a) ORDER BY id DESC LIMIT 1`),
  unreadFrom:   db.prepare('SELECT COUNT(*) AS n FROM messages WHERE to_id = ? AND from_id = ? AND read_at IS NULL'),
  markRead:     db.prepare(`UPDATE messages SET read_at = datetime('now') WHERE to_id = ? AND from_id = ? AND read_at IS NULL`),
  unreadTotal:  db.prepare(`
    SELECT COUNT(*) AS n FROM messages m JOIN users u ON u.id = m.from_id
    WHERE m.to_id = :id AND m.read_at IS NULL AND u.status = 'active'
      AND NOT EXISTS (SELECT 1 FROM blocks k WHERE (k.blocker_id = :id AND k.blocked_id = m.from_id) OR (k.blocker_id = m.from_id AND k.blocked_id = :id))`),
  recentMessagesFrom: db.prepare(`SELECT COUNT(*) AS n FROM messages WHERE from_id = ? AND created_at > datetime('now', '-1 hour')`),

  // push notifications
  addPushSub:   db.prepare(`INSERT INTO push_subscriptions (endpoint, user_id, p256dh, auth) VALUES (?, ?, ?, ?)
    ON CONFLICT(endpoint) DO UPDATE SET user_id = excluded.user_id, p256dh = excluded.p256dh, auth = excluded.auth`),
  pushSubsFor:  db.prepare('SELECT endpoint, p256dh, auth FROM push_subscriptions WHERE user_id = ?'),
  deletePushSub: db.prepare('DELETE FROM push_subscriptions WHERE endpoint = ?'),
  deletePushSubFor: db.prepare('DELETE FROM push_subscriptions WHERE endpoint = ? AND user_id = ?'),

  setAgeCheck:  db.prepare(`UPDATE users SET age_check = ?, age_checked_at = datetime('now') WHERE id = ?`),
  logAgeCheck:  db.prepare(`INSERT INTO age_checks (user_id, outcome, estimate, real_score, live_score, detail) VALUES (?, ?, ?, ?, ?, ?)`),
  // Scored attempts (a face was found and assessed) in the last 24 hours.
  // (counting restarts when a moderator lets someone try again)
  recentScoredChecks: db.prepare(`SELECT COUNT(*) AS n FROM age_checks WHERE user_id = :id
    AND outcome IN ('retry','review','flagged','passed') AND created_at > datetime('now', '-1 day')
    AND id > COALESCE((SELECT MAX(id) FROM age_checks WHERE user_id = :id AND outcome = 'moderator-reset'), 0)`),
  recentAllChecks: db.prepare(`SELECT COUNT(*) AS n FROM age_checks WHERE user_id = ? AND created_at > datetime('now', '-1 hour')`),
  ageReviewQueue: db.prepare(`
    SELECT u.id, u.name, u.email, u.dob, u.age_checked_at,
      (SELECT json_group_array(json_object('at', c.created_at, 'outcome', c.outcome, 'estimate', round(c.estimate, 1),
              'real', round(c.real_score, 2), 'live', round(c.live_score, 2)))
         FROM (SELECT * FROM age_checks WHERE user_id = u.id ORDER BY id DESC LIMIT 5) c) AS checks
    FROM users u WHERE u.age_check = 'review' ORDER BY u.age_checked_at`),
};

module.exports = { db, q, transaction, hashPassword, verifyPassword, createSession, userIdForToken, deleteSession };
