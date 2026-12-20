// Encrypted storage for ID-check photos (the ID document and the selfie).
//
// Files are encrypted with AES-256-GCM. The key comes from ID_ENCRYPTION_KEY (any long random string;
// Render generates one, see render.yaml). Without it, a random key is created in a file next to the
// database, which is fine for local testing but means anyone with the disk can read the photos.
// Photos are deleted as soon as a moderator makes a decision.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

let key = null;
let dir = null;

function init(dataDir) {
  dir = path.join(dataDir, 'id-checks');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  let secret = process.env.ID_ENCRYPTION_KEY;
  if (!secret) {
    const keyFile = path.join(dataDir, '.id-key');
    if (!fs.existsSync(keyFile)) fs.writeFileSync(keyFile, crypto.randomBytes(32).toString('hex'), { mode: 0o600 });
    secret = fs.readFileSync(keyFile, 'utf8').trim();
    console.warn('[id-check] ID_ENCRYPTION_KEY is not set; using a key file next to the database');
  }
  key = crypto.createHash('sha256').update(secret).digest();
}

const file = (checkId, kind) => path.join(dir, `${Number(checkId)}-${kind === 'document' ? 'document' : 'selfie'}.bin`);

function save(checkId, kind, buffer) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([cipher.update(buffer), cipher.final()]);
  fs.writeFileSync(file(checkId, kind), Buffer.concat([iv, cipher.getAuthTag(), data]), { mode: 0o600 });
}

function load(checkId, kind) {
  const f = file(checkId, kind);
  if (!fs.existsSync(f)) return null;
  const raw = fs.readFileSync(f);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12));
  decipher.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]);
}

function remove(checkId) {
  for (const kind of ['document', 'selfie']) fs.rmSync(file(checkId, kind), { force: true });
}

module.exports = { init, save, load, remove };
