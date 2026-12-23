// Posts: ID-verified members sell photos and videos for tokens (or post them free).
// Every post is reviewed by a moderator before anyone else can see it (card networks require pre-publication
// review for adult content). Files are only ever sent to the poster, buyers, moderators, or everyone if free.
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');

const KINDS = {
  'image/jpeg': { kind: 'image', ext: 'jpg' },
  'video/mp4': { kind: 'video', ext: 'mp4' },
  'video/webm': { kind: 'video', ext: 'webm' },
  'video/quicktime': { kind: 'video', ext: 'mov' },
};
// Look at the bytes, not what the browser claims.
function sniff(b) {
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length > 12 && b.toString('ascii', 4, 8) === 'ftyp') return b.toString('ascii', 8, 10) === 'qt' ? 'video/quicktime' : 'video/mp4';
  if (b.length > 4 && b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return 'video/webm';
  return null;
}

function setup({ app, db, q, transaction, requireAuth, requireAdmin, idOk, ageOk, publicProfile, reportUser, dataDir, isBanned, clean, notifyUser }) {
  const DIR = path.join(dataDir, 'posts');
  fs.mkdirSync(DIR, { recursive: true });
  const MAX_MB = Math.max(5, Math.min(500, parseInt(process.env.POST_MAX_MB, 10) || 60));
  const MAX_PRICE = 10000;

  db.exec(`
    CREATE TABLE IF NOT EXISTS posts (
      id          INTEGER PRIMARY KEY,
      user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      kind        TEXT NOT NULL,              -- image | video
      mime        TEXT NOT NULL,
      ext         TEXT NOT NULL,
      bytes       INTEGER NOT NULL,
      caption     TEXT NOT NULL DEFAULT '',
      price       INTEGER NOT NULL DEFAULT 0, -- tokens; 0 = free
      status      TEXT NOT NULL DEFAULT 'pending', -- pending | live | declined | removed
      note        TEXT,                       -- why it was declined or removed
      created_at  TEXT NOT NULL DEFAULT (datetime('now')),
      reviewed_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_posts_status ON posts(status, id);
    CREATE INDEX IF NOT EXISTS idx_posts_user ON posts(user_id, id);
    CREATE TABLE IF NOT EXISTS post_purchases (
      post_id    INTEGER NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
      user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      price      INTEGER NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (post_id, user_id)
    );
  `);
  const P = {
    insert: db.prepare('INSERT INTO posts (user_id, kind, mime, ext, bytes, caption, price) VALUES (?, ?, ?, ?, ?, ?, ?)'),
    byId: db.prepare('SELECT p.*, u.status AS user_status FROM posts p JOIN users u ON u.id = p.user_id WHERE p.id = ?'),
    feed: db.prepare(`SELECT p.* FROM posts p JOIN users u ON u.id = p.user_id
      WHERE p.status = 'live' AND u.status = 'active' AND (? IS NULL OR p.user_id = ?) AND p.id < ?
        AND NOT EXISTS (SELECT 1 FROM blocks b WHERE (b.blocker_id = ? AND b.blocked_id = p.user_id) OR (b.blocker_id = p.user_id AND b.blocked_id = ?))
      ORDER BY p.id DESC LIMIT 20`),
    mine: db.prepare(`SELECT p.*, (SELECT COUNT(*) FROM post_purchases x WHERE x.post_id = p.id) AS sales,
      (SELECT COALESCE(SUM(price), 0) FROM post_purchases x WHERE x.post_id = p.id) AS earned
      FROM posts p WHERE p.user_id = ? AND p.status != 'removed' ORDER BY p.id DESC`),
    bought: db.prepare('SELECT 1 FROM post_purchases WHERE post_id = ? AND user_id = ?'),
    buy: db.prepare('INSERT INTO post_purchases (post_id, user_id, price) VALUES (?, ?, ?)'),
    todayCount: db.prepare(`SELECT COUNT(*) AS n FROM posts WHERE user_id = ? AND created_at > datetime('now', '-1 day')`),
    setStatus: db.prepare(`UPDATE posts SET status = ?, note = ?, reviewed_at = datetime('now') WHERE id = ?`),
    pending: db.prepare(`SELECT p.*, u.name, u.email, u.id_check FROM posts p JOIN users u ON u.id = p.user_id WHERE p.status = 'pending' ORDER BY p.id LIMIT 50`),
    recent: db.prepare(`SELECT p.*, u.name, u.email, u.id_check FROM posts p JOIN users u ON u.id = p.user_id WHERE p.status = 'live' ORDER BY p.id DESC LIMIT 50`),
    pendingCount: db.prepare(`SELECT COUNT(*) AS n FROM posts WHERE status = 'pending'`),
    removeAllFor: db.prepare(`UPDATE posts SET status = 'removed', note = ? WHERE user_id = ? AND status IN ('pending', 'live')`),
    filesFor: db.prepare(`SELECT id, ext FROM posts WHERE user_id = ?`),
  };
  const mediaFile = p => path.join(DIR, `${p.id}.${p.ext}`);
  const previewFile = id => path.join(DIR, `${Number(id)}-preview.jpg`);
  const dropFiles = p => { fs.rmSync(mediaFile(p), { force: true }); fs.rmSync(previewFile(p.id), { force: true }); };
  const canSee = (p, user) => p.user_id === user.id || p.price === 0 || !!P.bought.get(p.id, user.id);

  function view(p, user) {
    const author = q.userById.get(p.user_id);
    const unlocked = canSee(p, user);
    return {
      id: p.id, kind: p.kind, caption: p.caption, price: p.price, createdAt: p.created_at, mine: p.user_id === user.id,
      creator: author ? publicProfile(author) : null, unlocked,
      media: unlocked ? `/api/posts/${p.id}/media` : null,
      preview: fs.existsSync(previewFile(p.id)) ? `/api/posts/${p.id}/preview` : null,
    };
  }
  const canPost = u => u.status === 'active' && idOk(u) && ageOk(u);

  // ---- create: body = 4-byte length + JSON {caption, price, consent}, 4-byte length + preview JPEG (may be 0), then the file
  app.post('/api/posts', requireAuth, express.raw({ type: 'application/octet-stream', limit: `${MAX_MB + 1}mb` }), (req, res) => {
    const u = req.user;
    if (!canPost(u)) return res.status(403).json({ error: 'Finish your ID check before posting.' });
    if (P.todayCount.get(u.id).n >= 30) return res.status(429).json({ error: 'You can post up to 30 times a day.' });
    const b = req.body;
    if (!Buffer.isBuffer(b) || b.length < 12) return res.status(400).json({ error: 'No file received.' });
    let meta, preview, file;
    try {
      const mLen = b.readUInt32BE(0);
      meta = JSON.parse(b.toString('utf8', 4, 4 + mLen));
      const pLen = b.readUInt32BE(4 + mLen);
      preview = b.subarray(8 + mLen, 8 + mLen + pLen);
      file = b.subarray(8 + mLen + pLen);
    } catch { return res.status(400).json({ error: 'Upload was damaged. Please try again.' }); }
    if (meta?.consent !== true) return res.status(400).json({ error: 'Please confirm the posting rules.' });
    const mime = sniff(file);
    if (!mime) return res.status(400).json({ error: 'Use a JPEG photo or an MP4, WebM or MOV video.' });
    if (file.length > MAX_MB * 1024 * 1024) return res.status(413).json({ error: `Files can be up to ${MAX_MB} MB.` });
    const caption = clean(meta.caption, 500);
    if (isBanned(caption)) return res.status(400).json({ error: "That caption isn't allowed. It's on the off-limits list in the Terms." });
    const price = Number(meta.price) || 0;
    if (!Number.isInteger(price) || price < 0 || price > MAX_PRICE) return res.status(400).json({ error: `Price must be a whole number of tokens from 0 to ${MAX_PRICE}.` });
    const { kind, ext } = KINDS[mime];
    const { lastInsertRowid: id } = P.insert.run(u.id, kind, mime, ext, file.length, caption, price);
    fs.writeFileSync(path.join(DIR, `${id}.${ext}`), file);
    if (preview.length > 100 && sniff(preview) === 'image/jpeg' && preview.length < 200 * 1024) fs.writeFileSync(previewFile(id), preview);
    console.log(`[posts] user ${u.id} posted ${kind} ${id} (${Math.round(file.length / 1024)} KB, ${price} tokens) for review`);
    res.json({ ok: true, id: Number(id), status: 'pending' });
  });

  app.get('/api/posts', requireAuth, (req, res) => {
    const creator = req.query.creator ? Number(req.query.creator) : null;
    const before = Number(req.query.before) || 2 ** 53;
    const rows = P.feed.all(creator, creator, before, req.user.id, req.user.id);
    res.json({ posts: rows.map(p => view(p, req.user)), canPost: canPost(req.user), maxMb: MAX_MB });
  });

  app.get('/api/posts/mine', requireAuth, (req, res) => {
    res.json({ posts: P.mine.all(req.user.id).map(p => ({ ...view(p, req.user), status: p.status, note: p.note, sales: p.sales, earned: p.earned })), canPost: canPost(req.user), maxMb: MAX_MB });
  });

  app.post('/api/posts/:id/unlock', requireAuth, (req, res) => {
    const p = P.byId.get(Number(req.params.id));
    const u = req.user;
    if (!p || p.status !== 'live' || p.user_status !== 'active') return res.status(404).json({ error: 'This post is no longer available.' });
    if (q.blockedEither.get(u.id, p.user_id, p.user_id, u.id)) return res.status(404).json({ error: 'This post is no longer available.' });
    if (canSee(p, u)) return res.json({ ok: true, post: view(p, u), balance: q.userById.get(u.id).tokens });
    const ok = transaction(() => {
      if (q.debit.run({ amount: p.price, id: u.id }).changes !== 1) return false;
      q.credit.run(p.price, p.user_id);
      P.buy.run(p.id, u.id, p.price);
      const note = `${p.kind === 'video' ? '🎬 Video' : '📷 Photo'} #${p.id}`;
      q.addLedger.run(u.id, -p.price, 'post_bought', p.user_id, null, note);
      q.addLedger.run(p.user_id, p.price, 'post_sold', u.id, null, note);
      return true;
    });
    if (!ok) return res.status(402).json({ error: 'Not enough tokens.', needTokens: true });
    console.log(`[posts] user ${u.id} unlocked post ${p.id} for ${p.price}`);
    notifyUser?.(p.user_id, 'balance', q.userById.get(p.user_id).tokens, null);
    res.json({ ok: true, post: view(p, u), balance: q.userById.get(u.id).tokens });
  });

  // The file itself: only for the poster, buyers, or anyone if free. Range requests work, so videos stream.
  app.get('/api/posts/:id/media', requireAuth, (req, res) => {
    const p = P.byId.get(Number(req.params.id));
    const mine = p && p.user_id === req.user.id;
    if (!p || (!mine && (p.status !== 'live' || p.user_status !== 'active')) || p.status === 'removed') return res.sendStatus(404);
    if (!canSee(p, req.user)) return res.sendStatus(403);
    res.set({ 'Cache-Control': 'private, no-store', 'Content-Disposition': 'inline', 'X-Content-Type-Options': 'nosniff' });
    res.type(p.mime).sendFile(mediaFile(p), err => { if (err && !res.headersSent) res.sendStatus(404); });
  });
  app.get('/api/posts/:id/preview', requireAuth, (req, res) => {
    const p = P.byId.get(Number(req.params.id));
    if (!p || (p.user_id !== req.user.id && p.status !== 'live') || !fs.existsSync(previewFile(p.id))) return res.sendStatus(404);
    res.set('Cache-Control', 'private, max-age=86400').type('jpeg').sendFile(previewFile(p.id));
  });

  app.delete('/api/posts/:id', requireAuth, (req, res) => {
    const p = P.byId.get(Number(req.params.id));
    if (!p || p.user_id !== req.user.id) return res.sendStatus(404);
    P.setStatus.run('removed', 'Deleted by the poster', p.id);
    dropFiles(p);
    res.json({ ok: true });
  });

  app.post('/api/posts/:id/report', requireAuth, (req, res) => {
    const p = P.byId.get(Number(req.params.id));
    if (!p || p.user_id === req.user.id) return res.sendStatus(404);
    reportUser(req.user.id, p.user_id, String(req.body?.reason || 'other'), 'post');
    console.log(`[posts] post ${p.id} reported by user ${req.user.id}`);
    res.json({ ok: true });
  });

  // ---- moderation
  const adminView = p => ({ id: p.id, kind: p.kind, mime: p.mime, caption: p.caption, price: p.price, bytes: p.bytes, createdAt: p.created_at,
    user: { id: p.user_id, name: p.name, email: p.email, idCheck: p.id_check }, media: `/admin/posts/${p.id}/media` });
  app.get('/admin/posts', requireAdmin, (req, res) => {
    res.json({ posts: (req.query.status === 'live' ? P.recent : P.pending).all().map(adminView) });
  });
  app.get('/admin/posts/:id/media', requireAdmin, (req, res) => {
    const p = P.byId.get(Number(req.params.id));
    if (!p || p.status === 'removed') return res.sendStatus(404);
    res.set('Cache-Control', 'no-store').type(p.mime).sendFile(mediaFile(p), err => { if (err && !res.headersSent) res.sendStatus(404); });
  });
  app.post('/admin/posts/:id', requireAdmin, (req, res) => {
    const p = P.byId.get(Number(req.params.id));
    if (!p) return res.sendStatus(404);
    const action = req.body?.action, note = clean(req.body?.note, 200) || null;
    if (action === 'approve') P.setStatus.run('live', null, p.id);
    else if (action === 'decline') { P.setStatus.run('declined', note || "This post wasn't approved.", p.id); dropFiles(p); }
    else if (action === 'remove') { P.setStatus.run('removed', note || 'Removed by a moderator.', p.id); dropFiles(p); }
    else return res.status(400).json({ error: 'Bad action.' });
    console.log(`[moderation] post ${p.id} ${action}d`);
    res.json({ ok: true });
  });

  return {
    pendingCount: () => P.pendingCount.get().n,
    // Suspended, banned or deleted members: hide everything they posted.
    removeAllFor: (userId, why) => P.removeAllFor.run(why, userId),
    deleteFilesFor: userId => { for (const p of P.filesFor.all(userId)) dropFiles(p); },
  };
}

module.exports = { setup, sniff };
