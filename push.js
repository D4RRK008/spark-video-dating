// Phone and browser notifications (Web Push). Works on Android, desktop browsers, and iPhone when
// QuickFlirt is added to the Home Screen (iOS 16.4+).
//
// Keys: set VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY to fixed values, or leave them unset and a key pair is
// created once and saved next to the database (<data dir>/.vapid.json). Changing the keys signs everyone
// out of notifications, so keep that file (it's on the persistent disk on Render).
const fs = require('fs');
const path = require('path');
const webpush = require('web-push');
const { q } = require('./db');

let publicKey = null;

function init(dataDir) {
  let keys = null;
  if (process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY) {
    keys = { publicKey: process.env.VAPID_PUBLIC_KEY, privateKey: process.env.VAPID_PRIVATE_KEY };
  } else {
    const file = path.join(dataDir, '.vapid.json');
    try { keys = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
    if (!keys?.publicKey || !keys?.privateKey) {
      keys = webpush.generateVAPIDKeys();
      fs.writeFileSync(file, JSON.stringify(keys), { mode: 0o600 });
    }
  }
  // Push services want a contact URL or email for the sender. Render sets RENDER_EXTERNAL_URL automatically.
  const subject = process.env.VAPID_SUBJECT || process.env.RENDER_EXTERNAL_URL || 'mailto:noreply@quickflirt.invalid';
  webpush.setVapidDetails(subject, keys.publicKey, keys.privateKey);
  publicKey = keys.publicKey;
}

// payload: { title, body, url, tag }. Never put message text or anything explicit here:
// notifications show on lock screens.
async function send(userId, payload) {
  const subs = q.pushSubsFor.all(userId);
  await Promise.all(subs.map(async s => {
    try {
      await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } },
        JSON.stringify(payload), { TTL: 3600, urgency: 'high' });
    } catch (err) {
      // 404/410: the browser unsubscribed or the app was removed. Forget this device.
      if (err.statusCode === 404 || err.statusCode === 410) q.deletePushSub.run(s.endpoint);
      else console.error('[push] send failed', err.statusCode || err.message);
    }
  }));
}

module.exports = { init, send, publicKey: () => publicKey };
