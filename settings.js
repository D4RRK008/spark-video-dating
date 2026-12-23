// Site settings the owner edits on the Moderation page (Site tab): text, colours, token packages, gifts,
// Premium and the live viewer limit. Stored as JSON in the settings table; the code files (tokens.js, gifts.js)
// are the defaults. Packages and gifts are updated in place, so the rest of the server keeps using the same objects.
const TOKENS = require('./tokens');
const GIFTS = require('./gifts');

const DEFAULT_TEXT = {
  appName: 'VYBE.TV',
  tagline: 'Live video dating for adults',
  intro: 'Meet new people face to face, one at a time. You must be 18 or older to join.',
  home: 'Turn on your camera, then tap Start matching to meet someone new at random.',
  banner: process.env.SITE_BANNER || '',
  rules: [
    'No recording, screenshots or sharing of other users.',
    'Consent comes first. If someone skips you or says no, move on.',
    'Nudity and sexual content only in categories marked 18+ Explicit.',
    'No harassment, hate, threats, or soliciting money.',
  ],
};
// Always shown first and last, whatever is edited: the age rule and how to report.
const FIXED_RULES = {
  first: 'You are 18 or older, and so is everyone on your camera.',
  last: 'Report anyone who looks underage or breaks these rules.',
};
const DEFAULT_THEME = { accent: '#ff1a3c', accent2: '#c8001e' };
const DEFAULTS = {
  text: DEFAULT_TEXT,
  theme: DEFAULT_THEME,
  packages: TOKENS.packages.map(p => ({ ...p })),
  gifts: GIFTS.map(g => ({ ...g })),
  premium: { ...TOKENS.premium },
  live: { maxViewers: Math.max(1, Math.min(50, parseInt(process.env.LIVE_MAX_VIEWERS, 10) || 10)) },
};

let db, current, bannedCheck = () => false;
const clone = x => JSON.parse(JSON.stringify(x));

function init(database, isBanned) {
  db = database;
  if (isBanned) bannedCheck = isBanned;
  db.exec(`CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL DEFAULT (datetime('now')))`);
  const saved = {};
  for (const r of db.prepare('SELECT key, value FROM settings').all()) { try { saved[r.key] = JSON.parse(r.value); } catch {} }
  current = clone(DEFAULTS);
  for (const k of Object.keys(DEFAULTS)) if (saved[k] !== undefined) current[k] = k === 'text' ? { ...DEFAULT_TEXT, ...saved[k] } : saved[k];
  apply();
}

// Push packages, gifts and Premium into the shared objects.
function apply() {
  TOKENS.packages.splice(0, TOKENS.packages.length, ...current.packages);
  GIFTS.splice(0, GIFTS.length, ...current.gifts);
  Object.assign(TOKENS.premium, current.premium);
}

const get = () => current;
const rules = () => [FIXED_RULES.first, ...current.text.rules, FIXED_RULES.last];
const maxViewers = () => current.live.maxViewers;

// ---- validation -------------------------------------------------------------------------
const str = (v, max) => String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);
const int = (v, min, max, label) => {
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${label} must be a whole number from ${min.toLocaleString()} to ${max.toLocaleString()}.`);
  return n;
};
const hex = (v, label) => { const s = str(v, 7); if (!/^#[0-9a-f]{6}$/i.test(s)) throw new Error(`${label} must be a colour like #ff1a3c.`); return s.toLowerCase(); };
const checkTheme = text => { if (bannedCheck(text)) throw new Error("That wording isn't allowed. It's on the off-limits list in the Terms."); };
const slug = (s, taken) => {
  const base = s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 20) || 'item';
  let id = base, n = 2; while (taken.has(id)) id = `${base}-${n++}`; taken.add(id); return id;
};

const validators = {
  text(v) {
    const t = {
      appName: str(v.appName, 24), tagline: str(v.tagline, 80), intro: str(v.intro, 200), home: str(v.home, 200), banner: str(v.banner, 200),
      rules: (Array.isArray(v.rules) ? v.rules : String(v.rules || '').split('\n')).map(r => str(r, 160)).filter(Boolean).slice(0, 12),
    };
    if (!t.appName) throw new Error('The app needs a name.');
    if (!t.tagline) throw new Error('Add a tagline.');
    checkTheme([t.appName, t.tagline, t.intro, t.home, t.banner, ...t.rules].join(' '));
    return t;
  },
  theme(v) { return { accent: hex(v.accent, 'Main colour'), accent2: hex(v.accent2, 'Second colour') }; },
  packages(v) {
    if (!Array.isArray(v) || !v.length) throw new Error('Keep at least one token package.');
    if (v.length > 8) throw new Error('8 packages at most.');
    const taken = new Set(v.map(p => p.id).filter(Boolean));
    return v.map((p, i) => {
      const tokens = int(p.tokens, 1, 100000, `Package ${i + 1} tokens`);
      const cents = Math.round(Number(p.price) * 100);
      if (!Number.isFinite(cents) || cents < 50 || cents > 99999) throw new Error(`Package ${i + 1} price must be from $0.50 to $999.99.`);
      const tag = str(p.tag, 16);
      checkTheme(tag);
      const id = p.id && /^[a-z0-9-]{1,24}$/.test(p.id) ? p.id : slug(`t${tokens}`, taken);
      return { id, tokens, priceCents: cents, ...(tag ? { tag } : {}) };
    });
  },
  gifts(v) {
    if (!Array.isArray(v)) throw new Error('Bad gift list.');
    if (v.length > 40) throw new Error('40 gifts at most.');
    if (!v.some(g => !g.hidden)) throw new Error('Keep at least one gift.');
    const taken = new Set(v.map(g => g.id).filter(Boolean));
    // Gifts that were sent before keep their id (messages refer to it); a removed gift is only hidden.
    const old = new Map(current.gifts.map(g => [g.id, g]));
    const out = v.map((g, i) => {
      const name = str(g.name, 24), icon = str(g.icon, 16);
      if (!name || !icon) throw new Error(`Gift ${i + 1} needs an emoji and a name.`);
      checkTheme(name);
      const id = g.id && /^[a-z0-9-]{1,24}$/.test(g.id) ? g.id : slug(name, taken);
      return { id, icon, name, tokens: int(g.tokens, 1, 100000, `${name} price`), ...(g.hidden ? { hidden: true } : {}) };
    });
    for (const [id, g] of old) if (!out.some(x => x.id === id)) out.push({ ...g, hidden: true });
    return out;
  },
  premium(v) { return { tokens: int(v.tokens, 1, 100000, 'Premium price'), days: int(v.days, 1, 365, 'Premium length (days)') }; },
  live(v) { return { maxViewers: int(v.maxViewers, 1, 50, 'Viewers per stream') }; },
};

// Check a section without saving it (the assistant's proposals). Throws Error with a message if a value is wrong.
function validate(section, value) {
  if (!validators[section]) throw new Error('Unknown setting.');
  return validators[section](value || {});
}
// Save one section; throws Error with a message for the owner if a value is wrong.
function save(section, value) {
  const clean = validate(section, value);
  db.prepare(`INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`)
    .run(section, JSON.stringify(clean));
  current[section] = clean;
  apply();
  return clean;
}
function reset(section) {
  if (!DEFAULTS[section]) throw new Error('Unknown setting.');
  db.prepare('DELETE FROM settings WHERE key = ?').run(section);
  current[section] = clone(DEFAULTS[section]);
  if (section === 'gifts') { // keep gifts that were added, hidden, so old messages still show them
    for (const g of clone(GIFTS)) if (!current.gifts.some(x => x.id === g.id)) current.gifts.push({ ...g, hidden: true });
  }
  apply();
  return current[section];
}

module.exports = { init, get, validate, save, reset, rules, maxViewers, FIXED_RULES };
