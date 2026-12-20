/* QuickFlirt client: account -> profile -> WebRTC cam-to-cam matching */
const $ = id => document.getElementById(id);

// STUN/TURN servers come from the server (/api/ice), configured with environment variables.
let ICE = { iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] };
fetch('/api/site').then(r => r.json()).then(({ banner }) => {
  if (!banner) return;
  const b = document.createElement('div');
  b.className = 'site-banner';
  b.textContent = banner;
  document.body.prepend(b);
}).catch(() => {});
fetch('/api/ice').then(r => r.json()).then(c => { ICE = c; }).catch(() => {});

let me = null;
let socket = null;
let localStream = null;
let pc = null;
let pendingIce = [];
let cameraOn = false;
let micOn = true;
let inMatch = false;
let partner = null;
let category = null;          // the category picked for this session
let explicitConsent = false;  // confirmed the explicit-category checklist this session
let partnerTipMenu = [];      // the current partner's tip menu
let tokenInfo = null;         // packages, payment mode and limits from /api/tokens
let options = { interests: [], maxInterests: 5, premium: { tokens: 300, days: 30 } };
let inbox = null;             // always-on connection for messages, matches and calls
let callMode = null;          // { role: 'caller'|'callee', partnerId, partner, callId, sent }
let convo = null;             // the open conversation: { id, partner, oldest, more }
let reportTarget = null;      // null = the current video partner, or a user id from a conversation
let pendingIncoming = null;   // { callId, from } shown in the incoming-call dialog
fetch('/api/options').then(r => r.json()).then(o => { options = o; }).catch(() => {});

// ---- Utilities ---------------------------------------------------------------
function show(screen) {
  document.querySelectorAll('.screen').forEach(s => s.classList.toggle('active', s.id === screen));
}

function toast(text) {
  const t = $('toast');
  t.textContent = text;
  t.classList.add('show');
  setTimeout(() => t.classList.remove('show'), 2600);
}

function addMsg(text, who) {
  const div = document.createElement('div');
  div.className = 'msg ' + who;
  div.textContent = text;
  $('messages').appendChild(div);
  $('messages').scrollTop = $('messages').scrollHeight;
}

async function api(method, url, body) {
  const res = await fetch(url, {
    method, credentials: 'same-origin',
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || 'Something went wrong.'), { status: res.status });
  return data;
}

const interestById = id => options.interests.find(i => i.id === id);
const sqlDate = s => new Date(String(s).replace(' ', 'T') + 'Z');

function timeAgo(s) {
  const d = sqlDate(s), secs = (Date.now() - d) / 1000;
  if (secs < 60) return 'now';
  if (secs < 3600) return `${Math.floor(secs / 60)}m`;
  if (secs < 86400) return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  if (secs < 6 * 86400) return d.toLocaleDateString([], { weekday: 'short' });
  return d.toLocaleDateString([], { month: 'short', day: 'numeric' });
}

// A round photo, or the first letter of their name.
function avatar(p, cls = 'av') {
  const el = document.createElement('span');
  el.className = cls;
  if (p?.photo) {
    const img = document.createElement('img');
    img.src = p.photo; img.alt = ''; img.loading = 'lazy';
    el.appendChild(img);
  } else {
    el.classList.add('letter');
    el.textContent = (p?.name || '?').trim().charAt(0).toUpperCase();
  }
  return el;
}

function interestChips(ids, container, shared = []) {
  container.innerHTML = '';
  for (const id of ids || []) {
    const i = interestById(id);
    if (!i) continue;
    const c = document.createElement('span');
    c.className = 'chip' + (shared.includes(id) ? ' on' : '');
    c.textContent = `${i.icon} ${i.name}`;
    container.appendChild(c);
  }
}

function showProfileDialog(p) {
  const ph = $('pd-photo');
  ph.innerHTML = '';
  ph.appendChild(avatar(p, 'av xl'));
  $('pd-name').textContent = `${p.name}, ${p.age}${p.premium ? ' 👑' : ''}`;
  $('pd-bio').textContent = p.bio || '';
  interestChips(p.interests, $('pd-interests'));
  $('profile-dialog').showModal();
}

function ageOf(value) {
  const d = new Date(value), now = new Date();
  let a = now.getFullYear() - d.getFullYear();
  const m = now.getMonth() - d.getMonth();
  if (m < 0 || (m === 0 && now.getDate() < d.getDate())) a--;
  return a;
}

// ---- Startup: are we already logged in? -------------------------------------
(async function init() {
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
  try {
    me = await api('GET', '/api/me');
    afterLogin();
  } catch {
    show('auth');
  }
})();

// Logged in: open the always-on connection, then follow any link from a notification.
function afterLogin() {
  connectInbox();
  syncPushSubscription();
  if (!handleDeepLink(location.href)) goHome();
  history.replaceState(null, '', '/');
}

// ?chat=<userId> opens a conversation. ?answer=<callId> waits for the call (the inbox re-sends it).
function handleDeepLink(href) {
  const u = new URL(href, location.origin);
  const chat = Number(u.searchParams.get('chat'));
  if (chat && me?.profileComplete) { openConversation(chat); return true; }
  return false;
}
navigator.serviceWorker?.addEventListener('message', e => {
  if (e.data?.type === 'open' && me) handleDeepLink(e.data.url);
});

// ---- Inbox: messages, new matches and incoming calls --------------------------
function connectInbox() {
  if (inbox) inbox.disconnect();
  inbox = io('/inbox', { auth: { visible: !document.hidden } });
  inbox.on('message', m => {
    if (convo && convo.id === m.from.id && $('conversation').classList.contains('active')) {
      addConvoMsg({ ...m, mine: false });
      api('POST', `/api/messages/${m.from.id}/read`).catch(() => {});
    } else {
      toast(`💬 ${m.from.name}: ${m.text.slice(0, 60)}`);
      refreshBadges();
      if ($('matches-screen').classList.contains('active')) openMatches(true);
    }
  });
  inbox.on('match', p => {
    toast(`It's a match with ${p.name}! ♥`);
    refreshBadges();
  });
  inbox.on('unread-changed', refreshBadges);
  inbox.on('incoming-call', showIncomingCall);
  inbox.on('call-cancelled', ({ callId, reason }) => {
    if (pendingIncoming?.callId !== callId) return;
    const name = pendingIncoming.from.name;
    pendingIncoming = null;
    if ($('call-dialog').open) $('call-dialog').close('gone');
    if (reason !== 'answered') toast(`Missed video call from ${name}`);
  });
  inbox.on('connect_error', () => {});
}
document.addEventListener('visibilitychange', () => inbox?.emit('visible', !document.hidden));

async function refreshBadges() {
  try {
    const s = await api('GET', '/api/summary');
    const setBadge = (el, n) => { el.textContent = n > 99 ? '99+' : n; el.classList.toggle('hidden', !n); };
    setBadge($('unread-badge'), s.unread);
    setBadge($('likes-badge'), s.likes);
    $('tile-matches-sub').textContent = s.unread ? `${s.unread} unread ${s.unread === 1 ? 'message' : 'messages'}`
      : s.matches ? `${s.matches} ${s.matches === 1 ? 'match' : 'matches'}` : 'Chat and video call your matches';
    $('tile-likes-sub').textContent = s.likes ? `${s.likes} ${s.likes === 1 ? 'person likes' : 'people like'} you` : 'People who liked you on a video date';
  } catch {}
}

// ---- Install as an app --------------------------------------------------------------
let installPrompt = null;
const isStandalone = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
const isIOS = /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
window.addEventListener('beforeinstallprompt', e => { e.preventDefault(); installPrompt = e; updateInstallTile(); });
window.addEventListener('appinstalled', () => { installPrompt = null; updateInstallTile(); toast('QuickFlirt installed ✓'); });
function updateInstallTile() { $('tile-install').classList.toggle('hidden', isStandalone() || !(installPrompt || isIOS)); }
$('tile-install').onclick = async () => {
  if (installPrompt) { installPrompt.prompt(); await installPrompt.userChoice.catch(() => {}); installPrompt = null; updateInstallTile(); }
  else $('install-dialog').showModal();
};

// ---- Notifications (Web Push) -----------------------------------------------------
const pushSupported = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
function b64ToBytes(b64) {
  const s = atob((b64 + '='.repeat((4 - b64.length % 4) % 4)).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(s, c => c.charCodeAt(0));
}
async function currentSub() {
  if (!pushSupported()) return null;
  const reg = await navigator.serviceWorker.ready;
  return reg.pushManager.getSubscription();
}
// 'on' | 'off' | 'blocked' | 'needs-install' | 'unsupported'
async function pushState() {
  if (!pushSupported()) return isIOS && !isStandalone() ? 'needs-install' : 'unsupported';
  if (Notification.permission === 'denied') return 'blocked';
  return (await currentSub()) && Notification.permission === 'granted' ? 'on' : 'off';
}
async function enablePush() {
  const perm = await Notification.requestPermission();
  if (perm !== 'granted') throw new Error(perm === 'denied' ? 'Notifications are blocked. Allow them in your browser or phone settings.' : 'Notifications were not turned on.');
  const { key } = await api('GET', '/api/push/key');
  const reg = await navigator.serviceWorker.ready;
  let sub = await reg.pushManager.getSubscription();
  const keyNow = b64ToBytes(key);
  const same = sub?.options?.applicationServerKey && new Uint8Array(sub.options.applicationServerKey).every((b, i) => b === keyNow[i]);
  if (sub && !same) { await sub.unsubscribe(); sub = null; }
  if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyNow });
  await api('POST', '/api/push/subscribe', sub.toJSON());
}
async function disablePush() {
  const sub = await currentSub();
  if (sub) { await api('POST', '/api/push/unsubscribe', { endpoint: sub.endpoint }).catch(() => {}); await sub.unsubscribe(); }
}
// This device's subscription follows whoever is logged in.
async function syncPushSubscription() {
  try {
    const sub = await currentSub();
    if (sub && Notification.permission === 'granted') await api('POST', '/api/push/subscribe', sub.toJSON());
  } catch {}
}
async function updatePushBanner() {
  const st = await pushState().catch(() => 'unsupported');
  $('push-banner').classList.toggle('hidden', st !== 'off' || !!localStorage.getItem('spark-push-dismissed'));
}
$('push-banner-on').onclick = async () => {
  try { await enablePush(); toast('Notifications on ✓'); } catch (ex) { toast(ex.message); }
  updatePushBanner();
};
$('push-banner-x').onclick = () => { localStorage.setItem('spark-push-dismissed', '1'); updatePushBanner(); };

async function renderAccountPush() {
  const st = await pushState().catch(() => 'unsupported');
  const label = { on: 'On', off: 'Off', blocked: 'Blocked in settings', 'needs-install': 'Install the app first', unsupported: 'Not supported here' };
  $('acct-push').textContent = label[st];
  $('acct-push-btn').classList.toggle('hidden', !['on', 'off', 'needs-install'].includes(st));
  $('acct-push-btn').textContent = st === 'on' ? 'Turn off' : st === 'needs-install' ? 'How?' : 'Turn on';
  $('acct-push-test').classList.toggle('hidden', st !== 'on');
  $('acct-push-btn').onclick = async () => {
    if (st === 'needs-install') return $('install-dialog').showModal();
    try { if (st === 'on') await disablePush(); else { await enablePush(); toast('Notifications on ✓'); } } catch (ex) { toast(ex.message); }
    renderAccountPush();
  };
}
$('acct-push-test').onclick = async () => { await api('POST', '/api/push/test').catch(() => {}); toast('Sent. It should appear in a few seconds.'); };

// ---- 1. Sign up / log in -------------------------------------------------
let mode = 'signup';
function setMode(m) {
  mode = m;
  $('tab-signup').classList.toggle('active', m === 'signup');
  $('tab-login').classList.toggle('active', m === 'login');
  $('signup-only').classList.toggle('hidden', m !== 'signup');
  $('auth-submit').textContent = m === 'signup' ? 'Create account' : 'Log in';
  $('password').autocomplete = m === 'signup' ? 'new-password' : 'current-password';
  $('auth-error').textContent = '';
}
$('tab-signup').onclick = () => setMode('signup');
$('tab-login').onclick = () => setMode('login');
$('leave').onclick = () => { location.href = 'about:blank'; };

$('auth-form').onsubmit = async e => {
  e.preventDefault();
  const err = $('auth-error');
  err.textContent = '';
  const email = $('email').value, password = $('password').value;
  try {
    if (mode === 'signup') {
      const dob = $('dob').value;
      if (!dob) return (err.textContent = 'Please enter your date of birth.');
      if (ageOf(dob) < 18 || sessionStorage.getItem('spark-underage')) {
        sessionStorage.setItem('spark-underage', '1');
        return (err.textContent = 'Sorry, QuickFlirt is only for adults 18 and over.');
      }
      if (!$('agree').checked) return (err.textContent = 'Please confirm you agree to the rules.');
      me = await api('POST', '/api/signup', { email, password, dob, agreed: true });
    } else {
      me = await api('POST', '/api/login', { email, password });
    }
    $('password').value = '';
    afterLogin();
  } catch (ex) {
    err.textContent = ex.message;
  }
};

// New accounts fill in their profile first; everyone else lands on the menu.
function goHome(message) {
  if (!me.profileComplete) return openProfile();
  openMenu(message);
}

// ---- Main menu ---------------------------------------------------------------
const ID_LABEL = { verified: 'Verified ✓', none: 'Not done yet', pending: 'Being reviewed', rejected: 'Not approved', exempt: 'Not required for your account', 'not-required': 'Not required' };
const AGE_LABEL = { passed: 'Passed ✓', none: 'Not done yet', review: 'Waiting for a moderator', failed: 'Not passed', 'not-required': 'Not required' };

function openMenu(message) {
  callMode = null;
  leaveVideo();
  setBalance(me.tokens ?? 0);
  $('tile-admin').classList.toggle('hidden', !me.isAdmin);
  $('menu-name').textContent = me.name;
  $('menu-account').textContent = (me.name || '?').trim().charAt(0).toUpperCase();
  const SEEKING_LABEL = { everyone: 'everyone', woman: 'women', man: 'men', nonbinary: 'nonbinary people' };
  $('tile-profile-sub').textContent = `${me.age} · looking for ${SEEKING_LABEL[me.seeking] || 'everyone'}`;

  let note = '';
  if (me.status !== 'active') note = 'Your account is suspended while our team reviews reports.';
  else if (me.idCheck === 'none') note = "You'll verify your ID first. It only takes a minute, once.";
  else if (me.idCheck === 'pending') note = 'Your ID is being reviewed. Usually within 24 hours.';
  else if (me.idCheck === 'rejected') note = 'Your ID check was not approved.';
  else if (me.ageCheck === 'none') note = "You'll take a quick selfie age check first.";
  else if (me.ageCheck === 'review') note = 'Your age check is waiting for a moderator.';
  else if (me.ageCheck === 'failed') note = 'QuickFlirt is only for adults 18 and over.';
  $('start-note').textContent = note;
  $('start-btn').disabled = me.status !== 'active' || me.ageCheck === 'failed' || me.idCheck === 'rejected';

  $('menu-msg').textContent = message || '';
  $('menu-msg').classList.toggle('hidden', !message);
  $('tile-premium-sub').textContent = me.premium
    ? `Active until ${sqlDate(me.premiumUntil).toLocaleDateString()}` : 'See who liked you and get matched first';
  updateInstallTile();
  updatePushBanner();
  show('menu');
  refreshMenu();
  refreshBadges();
}

async function refreshMenu() {
  try {
    const stats = await api('GET', '/api/stats');
    $('online-count').textContent = stats.online === 0 ? 'Be the first one in'
      : stats.online === 1 ? '1 person video dating now' : `${stats.online} people video dating now`;
  } catch (ex) {
    if (ex.status === 401) { me = null; setMode('login'); show('auth'); }
  }
}

$('start-btn').onclick = openCategories;
$('tile-profile').onclick = () => openProfile();
$('tile-matches').onclick = () => openMatches();
$('tile-likes').onclick = openLikes;
$('tile-premium').onclick = openPremium;
$('tile-safety').onclick = () => show('safety');
$('tile-account').onclick = openAccount;
$('tile-tokens').onclick = openTokens;
$('menu-balance').onclick = openTokens;
$('menu-account').onclick = openAccount;
$('profile-back').onclick = () => (me.profileComplete ? openMenu() : null);
document.querySelectorAll('.to-menu').forEach(b => (b.onclick = () => openMenu()));

async function openMatches(quiet = false) {
  show('matches-screen');
  const ul = $('match-list');
  if (!quiet) ul.innerHTML = '<li class="muted small">Loading…</li>';
  try {
    const list = await api('GET', '/api/conversations');
    ul.innerHTML = '';
    if (!list.length) {
      ul.innerHTML = '<li class="muted small empty">No matches yet. Start video dating and tap ♥ Like on someone you click with. If they like you too, they show up here.</li>';
      return;
    }
    for (const m of list) {
      const li = document.createElement('li');
      li.className = 'convo-item' + (m.unread ? ' unread' : '');
      const av = avatar(m);
      if (m.online) av.classList.add('online');
      const mid = document.createElement('div');
      mid.className = 'convo-mid';
      const name = document.createElement('strong');
      name.textContent = `${m.name}, ${m.age}${m.premium ? ' 👑' : ''}`;
      const last = document.createElement('span');
      last.className = 'muted small last';
      last.textContent = m.last ? (m.last.mine ? 'You: ' : '') + m.last.text : 'New match! Say hi 👋';
      mid.append(name, last);
      const right = document.createElement('div');
      right.className = 'convo-right';
      const when = document.createElement('span');
      when.className = 'muted small';
      when.textContent = timeAgo(m.last?.at || m.matchedAt);
      right.append(when);
      if (m.unread) { const b = document.createElement('span'); b.className = 'count-badge'; b.textContent = m.unread; right.append(b); }
      li.append(av, mid, right);
      li.onclick = () => openConversation(m.id);
      ul.appendChild(li);
    }
  } catch {
    ul.innerHTML = '<li class="muted small">Could not load your matches.</li>';
  }
}

// ---- Conversation -------------------------------------------------------------
function addConvoMsg(m, prepend = false) {
  const box = $('convo-messages');
  const div = document.createElement('div');
  div.className = 'cmsg ' + (m.mine ? 'me' : 'them');
  div.textContent = m.text;
  const t = document.createElement('span');
  t.className = 'cmsg-time';
  t.textContent = timeAgo(m.at);
  div.appendChild(t);
  if (prepend) box.insertBefore(div, box.querySelector('.cmsg'));
  else { box.appendChild(div); box.scrollTop = box.scrollHeight; }
  box.querySelector('.convo-empty')?.remove();
}

async function openConversation(id) {
  convo = { id, partner: null, oldest: null, more: false };
  show('conversation');
  $('convo-messages').innerHTML = '<p class="muted small center">Loading…</p>';
  $('convo-name').textContent = '';
  $('convo-sub').textContent = '';
  $('convo-avatar').innerHTML = '';
  try {
    const r = await api('GET', `/api/messages/${id}`);
    if (convo?.id !== id) return;
    convo.partner = r.partner;
    convo.more = r.more;
    convo.oldest = r.messages[0]?.id ?? null;
    $('convo-avatar').appendChild(avatar(r.partner));
    $('convo-name').textContent = `${r.partner.name}, ${r.partner.age}${r.partner.premium ? ' 👑' : ''}`;
    $('convo-sub').textContent = r.partner.online ? 'Online' : '';
    const box = $('convo-messages');
    box.innerHTML = '';
    if (r.more) {
      const more = document.createElement('button');
      more.type = 'button'; more.className = 'linkish center'; more.textContent = 'Load earlier messages';
      more.onclick = loadOlder;
      box.appendChild(more);
    }
    if (!r.messages.length) box.innerHTML += `<p class="muted small center convo-empty">You matched with ${r.partner.name}. Say hi, or tap 📹 Call to video call.</p>`;
    r.messages.forEach(m => addConvoMsg(m));
    refreshBadges();
    if (!matchMedia('(pointer: coarse)').matches) $('convo-input').focus();
  } catch (ex) {
    $('convo-messages').innerHTML = '';
    toast(ex.message);
    openMatches();
  }
}

async function loadOlder() {
  if (!convo?.more) return;
  const r = await api('GET', `/api/messages/${convo.id}?before=${convo.oldest}`).catch(() => null);
  if (!r) return;
  convo.more = r.more;
  if (r.messages.length) convo.oldest = r.messages[0].id;
  r.messages.slice().reverse().forEach(m => addConvoMsg(m, true));
  if (!r.more) $('convo-messages').querySelector('.linkish')?.remove();
}

$('convo-form').onsubmit = async e => {
  e.preventDefault();
  const text = $('convo-input').value.trim();
  if (!text || !convo) return;
  $('convo-input').value = '';
  try {
    addConvoMsg(await api('POST', `/api/messages/${convo.id}`, { text }));
  } catch (ex) {
    $('convo-input').value = text;
    toast(ex.message);
  }
};
$('convo-back').onclick = () => { convo = null; openMatches(); };
$('convo-who').onclick = () => convo?.partner && showProfileDialog(convo.partner);
$('convo-call').onclick = () => convo?.partner && startCall(convo.partner);
$('convo-more').onclick = () => {
  if (!convo?.partner) return;
  $('convo-menu-title').textContent = convo.partner.name;
  $('convo-menu').showModal();
};
$('convo-menu').addEventListener('close', async () => {
  const v = $('convo-menu').returnValue;
  if (!convo?.partner) return;
  if (v === 'profile') showProfileDialog(convo.partner);
  if (v === 'report') { reportTarget = convo.partner.id; openReport(false); }
  if (v === 'unmatch') {
    if (!confirm(`Unmatch ${convo.partner.name}? You won't be able to message or meet each other again.`)) return;
    await api('POST', `/api/matches/${convo.partner.id}/unmatch`).catch(() => {});
    toast(`Unmatched ${convo.partner.name}`);
    convo = null;
    openMatches();
  }
});

// ---- Who liked you -----------------------------------------------------------------
async function openLikes() {
  show('likes-screen');
  const list = $('likes-list');
  list.innerHTML = '<p class="muted small">Loading…</p>';
  $('likes-upsell').classList.add('hidden');
  let r;
  try { r = await api('GET', '/api/likes'); } catch { list.innerHTML = '<p class="muted small">Could not load likes.</p>'; return; }
  list.innerHTML = '';
  $('likes-intro').textContent = r.count
    ? `${r.count} ${r.count === 1 ? 'person' : 'people'} liked you on a video date. Like them back for an instant match.`
    : "Nobody new yet. When someone taps ♥ Like on a video date with you, they'll show up here.";
  if (!r.premium) {
    if (r.count) {
      $('likes-upsell-count').textContent = `${r.count} ${r.count === 1 ? 'person likes' : 'people like'} you`;
      $('likes-upsell').classList.remove('hidden');
      for (let i = 0; i < Math.min(r.count, 6); i++) {
        const c = document.createElement('div'); c.className = 'like-card blurred';
        c.innerHTML = '<span class="av xl letter">?</span><strong>Someone</strong>';
        list.appendChild(c);
      }
    }
    return;
  }
  for (const p of r.people) {
    const c = document.createElement('div');
    c.className = 'like-card';
    const name = document.createElement('strong');
    name.textContent = `${p.name}, ${p.age}`;
    const chips = document.createElement('div'); chips.className = 'chips mini';
    interestChips(p.interests.slice(0, 3), chips);
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'like small-btn'; b.textContent = '♥ Like back';
    b.onclick = async () => {
      b.disabled = true;
      try {
        await api('POST', `/api/likes/${p.id}`);
        toast(`It's a match with ${p.name}! ♥`);
        c.remove();
        refreshBadges();
      } catch (ex) { toast(ex.message); b.disabled = false; }
    };
    const av = avatar(p, 'av xl');
    av.onclick = () => showProfileDialog(p);
    c.append(av, name, chips, b);
    list.appendChild(c);
  }
}
$('likes-get-premium').onclick = openPremium;

// ---- Premium ------------------------------------------------------------------------
async function openPremium() {
  show('premium-screen');
  $('premium-msg').textContent = '';
  $('premium-tokens').classList.add('hidden');
  try { me = await api('GET', '/api/me'); } catch {}
  setBalance(me.tokens ?? 0);
  const { tokens, days } = options.premium;
  $('premium-price').textContent = `🪙 ${tokens} tokens for ${days} days`;
  $('premium-status').classList.toggle('hidden', !me.premium);
  $('premium-status').textContent = me.premium ? `👑 You're Premium until ${sqlDate(me.premiumUntil).toLocaleDateString()}.` : '';
  $('premium-buy').textContent = me.premium ? `Add ${days} more days` : 'Get Premium';
}
$('premium-buy').onclick = async () => {
  const btn = $('premium-buy');
  btn.disabled = true;
  $('premium-msg').className = 'small';
  $('premium-msg').textContent = '';
  try {
    me = await api('POST', '/api/premium');
    setBalance(me.tokens);
    toast("👑 You're Premium!");
    openPremium();
  } catch (ex) {
    $('premium-msg').className = 'small err-text';
    $('premium-msg').textContent = ex.message;
    $('premium-tokens').classList.toggle('hidden', ex.status !== 400);
  } finally { btn.disabled = false; }
};
$('premium-tokens').onclick = openTokens;

function openAccount() {
  $('acct-email').textContent = me.email;
  $('acct-age').textContent = AGE_LABEL[me.ageCheck] || me.ageCheck;
  $('acct-id').textContent = ID_LABEL[me.idCheck] || me.idCheck;
  $('acct-status').textContent = me.status === 'active' ? 'Active' : me.status[0].toUpperCase() + me.status.slice(1);
  $('acct-premium').textContent = me.premium ? `Until ${sqlDate(me.premiumUntil).toLocaleDateString()}` : 'No';
  renderAccountPush();
  show('account');
}

// ---- Tokens & tip menu -------------------------------------------------------------
function setBalance(n) {
  if (me) me.tokens = n;
  document.querySelectorAll('.bal').forEach(el => (el.textContent = n.toLocaleString()));
}

const money = (cents, currency) =>
  new Intl.NumberFormat(undefined, { style: 'currency', currency }).format(cents / 100);

async function loadTokenInfo() {
  tokenInfo = await api('GET', '/api/tokens');
  setBalance(tokenInfo.balance);
  return tokenInfo;
}

function renderPackages(container, msgEl) {
  container.innerHTML = '';
  for (const p of tokenInfo.packages) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'pkg';
    b.disabled = tokenInfo.provider === 'off';
    b.innerHTML = '<span class="amt"></span><span class="price"></span>';
    b.querySelector('.amt').textContent = `🪙 ${p.tokens.toLocaleString()}`;
    b.querySelector('.price').textContent = money(p.priceCents, tokenInfo.currency);
    if (p.tag) { const t = document.createElement('span'); t.className = 'tag'; t.textContent = p.tag; b.append(t); }
    b.onclick = () => buyPackage(p, b, msgEl);
    container.appendChild(b);
  }
}

async function buyPackage(p, btn, msgEl) {
  btn.disabled = true;
  msgEl.className = 'small';
  msgEl.textContent = 'Processing…';
  try {
    const r = await api('POST', '/api/tokens/buy', { packageId: p.id });
    if (r.status === 'redirect') { location.href = r.url; return; } // real payment providers
    setBalance(r.balance);
    msgEl.className = 'small ok-text';
    msgEl.textContent = `Added ${p.tokens.toLocaleString()} tokens.`;
    if ($('tokens-screen').classList.contains('active')) renderHistory();
  } catch (ex) {
    msgEl.className = 'small err-text';
    msgEl.textContent = ex.message;
  } finally {
    btn.disabled = tokenInfo.provider === 'off';
  }
}

async function openTokens() {
  show('tokens-screen');
  $('buy-msg').textContent = '';
  $('menu-save-msg').textContent = '';
  $('history').innerHTML = '<li class="muted small">Loading…</li>';
  try { await loadTokenInfo(); } catch { $('buy-msg').textContent = 'Could not load tokens.'; return; }
  const note = $('pay-note');
  note.classList.toggle('hidden', tokenInfo.provider !== 'test' && tokenInfo.provider !== 'off');
  note.textContent = tokenInfo.provider === 'test' ? 'Test mode: no money is charged and tokens are free.'
    : tokenInfo.provider === 'off' ? 'Buying tokens is coming soon.' : '';
  renderPackages($('packages'), $('buy-msg'));
  renderMenuEditor(tokenInfo.menu);
  renderHistory(tokenInfo.history);
}

function menuRow(item = { label: '', tokens: '', explicit: false }) {
  const row = document.createElement('div');
  row.className = 'menu-item';
  const label = document.createElement('input');
  label.maxLength = 60; label.placeholder = 'e.g. Say my name'; label.value = item.label; label.className = 'mi-label';
  const tokens = document.createElement('input');
  tokens.type = 'number'; tokens.min = 1; tokens.max = tokenInfo.limits.maxItemTokens; tokens.placeholder = 'Tokens';
  tokens.value = item.tokens; tokens.className = 'mi-tokens';
  const ex = document.createElement('label'); ex.className = 'check';
  ex.innerHTML = '<input type="checkbox" class="mi-explicit" /> 18+';
  ex.querySelector('input').checked = !!item.explicit;
  const x = document.createElement('button'); x.type = 'button'; x.className = 'x'; x.textContent = '✕'; x.title = 'Remove';
  x.onclick = () => row.remove();
  row.append(label, tokens, ex, x);
  return row;
}

function renderMenuEditor(items) {
  const box = $('menu-items');
  box.innerHTML = '';
  items.forEach(i => box.appendChild(menuRow(i)));
  if (!items.length) box.appendChild(menuRow());
}

$('add-item').onclick = () => {
  if ($('menu-items').children.length >= tokenInfo.limits.maxMenuItems) {
    $('menu-save-msg').className = 'small err-text';
    $('menu-save-msg').textContent = `Up to ${tokenInfo.limits.maxMenuItems} items.`;
    return;
  }
  $('menu-items').appendChild(menuRow());
};

$('save-menu').onclick = async () => {
  const items = [...$('menu-items').children]
    .map(r => ({ label: r.querySelector('.mi-label').value.trim(), tokens: r.querySelector('.mi-tokens').value, explicit: r.querySelector('.mi-explicit').checked }))
    .filter(i => i.label || i.tokens);
  const msg = $('menu-save-msg');
  try {
    const r = await api('PUT', '/api/tip-menu', { items });
    renderMenuEditor(r.menu);
    msg.className = 'small ok-text';
    msg.textContent = r.menu.length ? 'Tip menu saved.' : 'Tip menu cleared.';
  } catch (ex) {
    msg.className = 'small err-text';
    msg.textContent = ex.message;
  }
};

async function renderHistory(history) {
  if (!history) history = (await loadTokenInfo()).history;
  const ul = $('history');
  ul.innerHTML = '';
  if (!history.length) { ul.innerHTML = '<li class="muted small">Nothing yet.</li>'; return; }
  for (const h of history) {
    const li = document.createElement('li');
    const what = document.createElement('span');
    const who = h.other_name || 'a deleted user';
    what.textContent = h.kind === 'purchase' ? 'Bought tokens'
      : h.kind === 'tip_sent' ? `Tip to ${who}${h.note && h.note !== 'Tip' ? ' · ' + h.note.replace('Tip menu: ', '') : ''}`
      : h.kind === 'tip_received' ? `Tip from ${who}${h.note && h.note !== 'Tip' ? ' · ' + h.note.replace('Tip menu: ', '') : ''}`
      : h.kind === 'premium' ? `👑 ${h.note || 'Premium'}`
      : h.note || 'Adjustment';
    const amt = document.createElement('span');
    amt.className = h.amount > 0 ? 'plus' : 'minus';
    amt.textContent = (h.amount > 0 ? '+' : '') + h.amount.toLocaleString();
    li.append(what, amt);
    ul.appendChild(li);
  }
}

// ---- Tipping during a video date --------------------------------------------------
async function openTip() {
  if (!inMatch) return;
  if (!tokenInfo) { try { await loadTokenInfo(); } catch {} }
  $('tip-name').textContent = partner?.name || '';
  $('tip-msg').textContent = '';
  $('tip-buy').classList.add('hidden');
  $('tip-amount').value = '';
  const list = $('tip-menu-list');
  list.innerHTML = '';
  if (!partnerTipMenu.length) list.innerHTML = `<p class="muted small">${partner?.name || 'They'} hasn't set up a tip menu. You can still send a custom tip.</p>`;
  for (const item of partnerTipMenu) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'tip-item';
    b.innerHTML = '<span class="what"></span><span class="cost"></span>';
    b.querySelector('.what').textContent = item.label;
    b.querySelector('.cost').textContent = `🪙 ${item.tokens.toLocaleString()}`;
    b.onclick = () => sendTip({ itemId: item.id }, item.tokens, item.label);
    list.appendChild(b);
  }
  $('tip-dialog').showModal();
}
$('tip-btn').onclick = openTip;
$('tip-custom').onclick = () => {
  const n = Math.floor(Number($('tip-amount').value));
  if (!(n >= 1)) { $('tip-msg').className = 'small err-text'; $('tip-msg').textContent = 'Enter how many tokens to send.'; return; }
  sendTip({ amount: n }, n, null);
};

function sendTip(payload, amount, label) {
  if (!socket) return;
  const msg = $('tip-msg');
  msg.className = 'small';
  msg.textContent = 'Sending…';
  socket.emit('tip', payload, res => {
    if (!res?.ok) {
      msg.className = 'small err-text';
      msg.textContent = res?.error || 'Tip failed.';
      if (res?.needTokens && tokenInfo && tokenInfo.provider !== 'off') {
        renderPackages($('tip-packages'), msg);
        $('tip-buy').classList.remove('hidden');
      }
      return;
    }
    setBalance(res.balance);
    msg.className = 'small ok-text';
    msg.textContent = `Sent ${amount.toLocaleString()} tokens.`;
    addMsg(`🪙 You tipped ${amount.toLocaleString()} tokens${label ? ` · ${label}` : ''}`, 'tipmsg');
  });
}

// ---- Category picker ------------------------------------------------------------
async function openCategories() {
  callMode = null;
  show('categories');
  const list = $('category-list');
  list.innerHTML = '<p class="muted small">Loading…</p>';
  let cats;
  try { cats = await api('GET', '/api/categories'); } catch { list.innerHTML = '<p class="error">Could not load categories.</p>'; return; }
  list.innerHTML = '';
  for (const c of cats) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'cat-card' + (c.explicit ? ' explicit' : '');
    btn.dataset.id = c.id;
    const top = document.createElement('div'); top.className = 'cat-top';
    const icon = document.createElement('span'); icon.className = 'cat-icon'; icon.textContent = c.icon;
    top.append(icon);
    if (c.explicit) { const b = document.createElement('span'); b.className = 'badge-18'; b.textContent = '18+ Explicit'; top.append(b); }
    const name = document.createElement('span'); name.className = 'cat-name'; name.textContent = c.name;
    const desc = document.createElement('span'); desc.className = 'cat-desc'; desc.textContent = c.description;
    const online = document.createElement('span'); online.className = 'cat-online' + (c.online === 0 ? ' empty' : '');
    online.innerHTML = '<span class="dot"></span>';
    online.append(c.online === 0 ? 'Nobody here yet' : `${c.online} here now`);
    btn.append(top, name, desc, online);
    btn.onclick = () => pickCategory(c);
    list.appendChild(btn);
  }
}

function pickCategory(c) {
  if (!c.explicit) {
    category = c; explicitConsent = false;
    localStorage.setItem('spark-category', c.id);
    return startDating();
  }
  const dlg = $('explicit-dialog');
  $('explicit-title').textContent = `${c.icon} Enter ${c.name}?`;
  dlg.querySelectorAll('.consent').forEach(x => (x.checked = false));
  $('explicit-enter').disabled = true;
  dlg.onclose = () => {
    if (dlg.returnValue !== 'enter') return;
    category = c; explicitConsent = true;
    localStorage.setItem('spark-category', c.id);
    startDating();
  };
  dlg.showModal();
}
$('explicit-dialog').addEventListener('change', () => {
  $('explicit-enter').disabled = ![...$('explicit-dialog').querySelectorAll('.consent')].every(x => x.checked);
});

// ---- Video calls with matches ------------------------------------------------------
function startCall(partner) {
  leaveVideo();
  callMode = { role: 'caller', partnerId: partner.id, partner, sent: false };
  startDating();
}

function showIncomingCall({ callId, from }) {
  if (callMode?.callId === callId) return;
  pendingIncoming = { callId, from };
  const box = $('call-avatar');
  box.innerHTML = '';
  box.appendChild(avatar(from, 'av xl'));
  $('call-title').textContent = `${from.name} is video calling you`;
  if ($('call-dialog').open) $('call-dialog').close('replaced');
  $('call-dialog').returnValue = '';
  $('call-dialog').showModal();
  navigator.vibrate?.([300, 200, 300, 200, 300]);
}
$('call-dialog').addEventListener('close', () => {
  const v = $('call-dialog').returnValue;
  const call = pendingIncoming;
  if (!call || (v !== 'accept' && v !== 'decline')) return;
  pendingIncoming = null;
  if (v === 'decline') return inbox?.emit('decline-call', call.callId);
  leaveVideo();
  callMode = { role: 'callee', callId: call.callId, partnerId: call.from.id, partner: call.from, sent: false };
  startDating();
});

// The call is over: back to the conversation.
function endCallView(message) {
  const id = callMode?.partnerId;
  callMode = null;
  leaveVideo();
  if (message) toast(message);
  if (id) openConversation(id); else openMenu();
}
$('end-call-btn').onclick = () => {
  socket?.emit('stop');
  endCallView(inMatch ? 'Call ended.' : 'Call cancelled.');
};

// Camera -> (age check if needed) -> video
async function startDating() {
  if (!category && !callMode) return openCategories();
  try { me = await api('GET', '/api/me'); } catch (ex) { if (ex.status === 401) { setMode('login'); return show('auth'); } }
  if (me.status !== 'active') return openMenu('Your account is suspended while our team reviews reports.');
  if (!localStream) {
    try {
      localStream = await navigator.mediaDevices.getUserMedia({ video: { width: 1280, height: 720 }, audio: true });
    } catch {
      return openMenu('Camera and microphone access is needed for video dating. Allow it in your browser settings and try again.');
    }
    $('local').srcObject = localStream;
  }
  if (['none', 'pending', 'rejected'].includes(me.idCheck)) return openIdCheck();
  if (me.ageCheck === 'passed' || me.ageCheck === 'not-required') startVideo();
  else openAgeCheck();
}

// ---- 2c. ID verification -----------------------------------------------------------
let idDoc = null;     // JPEG blob of the ID
let idSelfie = null;  // JPEG blob of the selfie

function idStatus(text, cls) {
  $('id-form').classList.add('hidden');
  $('id-status').classList.remove('hidden');
  $('id-status-text').className = 'age-msg ' + cls;
  $('id-status-text').textContent = text;
  $('id-refresh').classList.toggle('hidden', cls !== 'wait');
}

function openIdCheck() {
  show('idcheck');
  if (me.idCheck === 'pending') return idStatus("Thanks! Your ID is being reviewed by a moderator, usually within 24 hours. Come back then and tap Check again.", 'wait');
  if (me.idCheck === 'rejected') return idStatus('Your ID check was not approved' + (me.idCheckNote && me.idCheckNote !== 'underage' ? `: ${me.idCheckNote}` : '.'), 'bad');
  $('id-form').classList.remove('hidden');
  $('id-status').classList.add('hidden');
  $('id-note').classList.toggle('hidden', !me.idCheckNote);
  $('id-note').textContent = me.idCheckNote ? `A moderator asked you to try again: ${me.idCheckNote}` : '';
  idDoc = idSelfie = null;
  $('id-preview').classList.add('hidden');
  $('id-selfie-preview').classList.add('hidden');
  $('id-file-label').textContent = '📷 Take or choose a photo';
  $('id-take-selfie').textContent = 'Take selfie';
  $('id-msg').textContent = '';
  $('id-file').value = '';
  localStream.getVideoTracks().forEach(t => (t.enabled = true));
  $('id-selfie-video').srcObject = localStream;
  updateIdSubmit();
}

function updateIdSubmit() { $('id-submit').disabled = !(idDoc && idSelfie); }

// Shrink any image to a JPEG no bigger than maxSide pixels.
function toJpeg(source, w, h, maxSide, mirror = false) {
  const scale = Math.min(1, maxSide / Math.max(w, h));
  const c = document.createElement('canvas');
  c.width = Math.round(w * scale);
  c.height = Math.round(h * scale);
  const ctx = c.getContext('2d');
  if (mirror) { ctx.translate(c.width, 0); ctx.scale(-1, 1); }
  ctx.drawImage(source, 0, 0, c.width, c.height);
  return new Promise(resolve => c.toBlob(resolve, 'image/jpeg', 0.9));
}

$('id-file').onchange = async () => {
  const f = $('id-file').files[0];
  if (!f) return;
  try {
    const bmp = await createImageBitmap(f, { imageOrientation: 'from-image' });
    idDoc = await toJpeg(bmp, bmp.width, bmp.height, 1600);
    $('id-preview').src = URL.createObjectURL(idDoc);
    $('id-preview').classList.remove('hidden');
    $('id-file-label').textContent = '📷 Retake ID photo';
    $('id-msg').textContent = '';
  } catch {
    idDoc = null;
    $('id-msg').className = 'age-msg bad';
    $('id-msg').textContent = "That photo couldn't be opened. Please try another one.";
  }
  updateIdSubmit();
};

$('id-take-selfie').onclick = async () => {
  const v = $('id-selfie-video');
  $('id-selfie-preview').classList.add('hidden');
  idSelfie = null; updateIdSubmit();
  const cd = $('id-countdown');
  cd.classList.remove('hidden');
  for (const n of [3, 2, 1]) { cd.textContent = n; await new Promise(r => setTimeout(r, 700)); }
  cd.classList.add('hidden');
  if (v.videoWidth < 160) { $('id-msg').className = 'age-msg bad'; $('id-msg').textContent = 'Camera is not ready yet. Try again.'; return; }
  idSelfie = await toJpeg(v, v.videoWidth, v.videoHeight, 800);
  $('id-selfie-preview').src = URL.createObjectURL(idSelfie);
  $('id-selfie-preview').classList.remove('hidden');
  $('id-take-selfie').textContent = 'Retake selfie';
  updateIdSubmit();
};

$('id-submit').onclick = async () => {
  const btn = $('id-submit');
  btn.disabled = true;
  $('id-msg').className = 'age-msg';
  $('id-msg').textContent = 'Uploading…';
  const len = new Uint8Array(4);
  new DataView(len.buffer).setUint32(0, idDoc.size);
  try {
    const res = await fetch('/api/id-check', {
      method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: new Blob([len, idDoc, idSelfie]),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Upload failed. Please try again.');
    if (data.status === 'retry') {
      $('id-msg').className = 'age-msg bad';
      $('id-msg').textContent = data.message;
      btn.disabled = false;
      return;
    }
    me = await api('GET', '/api/me');
    if (data.status === 'verified') return startDating();
    openIdCheck();
  } catch (ex) {
    $('id-msg').className = 'age-msg bad';
    $('id-msg').textContent = ex.message;
    btn.disabled = false;
  }
};

$('id-refresh').onclick = async () => {
  me = await api('GET', '/api/me');
  if (me.idCheck === 'verified' || me.idCheck === 'exempt') return startDating();
  openIdCheck();
};

// ---- 2. Profile ------------------------------------------------------------
function openProfile() {
  $('profile-back').classList.toggle('hidden', !me.profileComplete);
  $('save').textContent = me.profileComplete ? 'Save profile' : 'Save & continue';
  $('name').value = me.name || '';
  if (me.gender) $('gender').value = me.gender;
  $('seeking').value = me.seeking || 'everyone';
  $('minAge').value = me.minAge ?? 18;
  $('maxAge').value = me.maxAge ?? 60;
  $('bio').value = me.bio || '';
  $('profile-error').textContent = me.status === 'suspended'
    ? 'Your account is suspended while our team reviews reports.' : '';
  pickedInterests = new Set(me.interests || []);
  renderInterestChips();
  renderPhoto();
  show('profile');
}

// Interests
let pickedInterests = new Set();
function renderInterestChips() {
  const box = $('interest-chips');
  box.innerHTML = '';
  for (const i of options.interests) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'chip pick' + (pickedInterests.has(i.id) ? ' on' : '');
    b.textContent = `${i.icon} ${i.name}`;
    b.onclick = () => {
      if (pickedInterests.has(i.id)) pickedInterests.delete(i.id);
      else if (pickedInterests.size >= options.maxInterests) return toast(`Pick up to ${options.maxInterests}.`);
      else pickedInterests.add(i.id);
      renderInterestChips();
    };
    box.appendChild(b);
  }
  $('interest-count').textContent = `(${pickedInterests.size}/${options.maxInterests})`;
}

// Profile photo
function renderPhoto(localUrl) {
  const box = $('photo-preview');
  box.innerHTML = '';
  const src = localUrl || (me.photoPending ? `/api/photo/pending?t=${Date.now()}` : me.photo);
  if (src) { const img = document.createElement('img'); img.src = src; img.alt = 'Your photo'; box.appendChild(img); box.classList.remove('letter'); }
  else { box.textContent = (me.name || '?').trim().charAt(0).toUpperCase(); box.classList.add('letter'); }
  box.classList.toggle('pending', !!me.photoPending);
  $('photo-file-label').textContent = me.photo || me.photoPending ? '📷 Change photo' : '📷 Add a photo';
  $('photo-remove').classList.toggle('hidden', !(me.photo || me.photoPending));
  const st = $('photo-status');
  st.className = 'small ' + (me.photoPending ? 'wait-text' : me.photoNote ? 'err-text' : 'muted');
  st.textContent = me.photoPending ? 'Waiting for a moderator. Only you can see it until then.'
    : me.photoNote ? me.photoNote : me.photo ? 'Approved ✓' : 'Profiles with a photo get more likes.';
}

// Crop the middle square of any image to a 640px JPEG.
async function squareJpeg(file) {
  const bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
  const side = Math.min(bmp.width, bmp.height);
  const out = Math.min(640, side);
  const c = document.createElement('canvas');
  c.width = c.height = out;
  c.getContext('2d').drawImage(bmp, (bmp.width - side) / 2, (bmp.height - side) / 2, side, side, 0, 0, out, out);
  return new Promise(resolve => c.toBlob(resolve, 'image/jpeg', 0.9));
}

$('photo-file').onchange = async () => {
  const f = $('photo-file').files[0];
  $('photo-file').value = '';
  if (!f) return;
  const st = $('photo-status');
  st.className = 'small muted';
  st.textContent = 'Checking your photo…';
  try {
    const jpg = await squareJpeg(f);
    const res = await fetch('/api/photo', { method: 'POST', headers: { 'Content-Type': 'image/jpeg' }, body: jpg });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Upload failed. Please try again.');
    if (data.status === 'retry') { st.className = 'small err-text'; st.textContent = data.message; return; }
    me = data.me;
    renderPhoto(URL.createObjectURL(jpg));
  } catch (ex) {
    st.className = 'small err-text';
    st.textContent = ex.message === 'The source image could not be decoded.' ? "That photo couldn't be opened. Try another one." : ex.message;
  }
};
$('photo-remove').onclick = async () => {
  if (!confirm('Remove your profile photo?')) return;
  try { me = await api('DELETE', '/api/photo'); renderPhoto(); } catch (ex) { toast(ex.message); }
};

$('save').onclick = async () => {
  $('profile-error').textContent = '';
  try {
    me = await api('PUT', '/api/profile', {
      name: $('name').value, gender: $('gender').value, seeking: $('seeking').value,
      minAge: $('minAge').value, maxAge: $('maxAge').value, bio: $('bio').value,
      interests: [...pickedInterests],
    });
  } catch (ex) {
    if (ex.status === 401) return show('auth');
    return ($('profile-error').textContent = ex.message);
  }
  toast('Profile saved');
  openMenu();
};

function startVideo() {
  setCamera(false);
  const c = callMode ? { icon: '📞', name: 'Private call', explicit: false } : category;
  $('cat-chip').textContent = `${c.icon} ${c.name}`;
  $('cat-chip').classList.toggle('explicit', !!c.explicit);
  $('cat-chip').classList.remove('hidden');
  $('reason-sfw').classList.toggle('hidden', !!c.explicit);
  ['next-btn', 'stop-btn', 'like-btn'].forEach(id => $(id).classList.toggle('hidden', !!callMode));
  $('end-call-btn').classList.toggle('hidden', !callMode);
  $('end-call-btn').textContent = 'Cancel call';
  show('chat');
  loadMatches();
  connect();
}

// ---- 2b. AI age check ----------------------------------------------------------
function ageState(status, message, cls = '') {
  const waiting = status === 'review' || status === 'failed';
  $('selfie-box').classList.toggle('hidden', waiting);
  $('age-tips').classList.toggle('hidden', waiting);
  $('take-selfie').classList.toggle('hidden', waiting);
  $('age-intro').classList.toggle('hidden', waiting);
  $('age-msg').className = 'age-msg ' + cls;
  $('age-msg').textContent = message || '';
}

function openAgeCheck() {
  show('agecheck');
  if (me.ageCheck === 'review') {
    return ageState('review', "Thanks! We couldn't confirm your age automatically, so a moderator will review your selfie. Check back soon.", 'wait');
  }
  if (me.ageCheck === 'failed') return ageState('failed', 'QuickFlirt is only for adults 18 and over.', 'bad');
  // The check needs the real camera image even though cameras are hidden in matches by default.
  localStream.getVideoTracks().forEach(t => (t.enabled = true));
  $('selfie-video').srcObject = localStream;
  $('take-selfie').disabled = false;
  ageState('none', '');
}

function snapshot() {
  const v = $('selfie-video');
  const scale = Math.min(1, 640 / Math.max(v.videoWidth, v.videoHeight));
  const c = document.createElement('canvas');
  c.width = Math.round(v.videoWidth * scale);
  c.height = Math.round(v.videoHeight * scale);
  c.getContext('2d').drawImage(v, 0, 0, c.width, c.height);
  return new Promise(resolve => c.toBlob(resolve, 'image/jpeg', 0.9));
}

$('take-selfie').onclick = async () => {
  const btn = $('take-selfie');
  btn.disabled = true;
  ageState('none', '');
  const cd = $('countdown');
  cd.classList.remove('hidden');
  for (const n of [3, 2, 1]) { cd.textContent = n; await new Promise(r => setTimeout(r, 700)); }
  cd.classList.add('hidden');
  if ($('selfie-video').videoWidth < 160) { btn.disabled = false; return ageState('none', 'Camera is not ready yet. Try again.', 'bad'); }
  const blob = await snapshot();
  ageState('none', 'Checking…');
  try {
    const res = await fetch('/api/age-check', { method: 'POST', headers: { 'Content-Type': 'image/jpeg' }, body: blob });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Something went wrong. Please try again.');
    me.ageCheck = data.status === 'retry' ? me.ageCheck : data.status;
    if (data.status === 'passed') {
      ageState('none', 'Age check passed ✓', 'good');
      setTimeout(startVideo, 900);
    } else if (data.status === 'retry') {
      const left = data.triesLeft != null ? ` (${data.triesLeft} ${data.triesLeft === 1 ? 'try' : 'tries'} left before a moderator reviews it)` : '';
      ageState('none', data.message + left, 'bad');
      btn.disabled = false;
    } else {
      openAgeCheck();
    }
  } catch (ex) {
    ageState('none', ex.message, 'bad');
    btn.disabled = false;
  }
};

$('age-back').onclick = () => { callMode = null; openMenu(); };

$('logout').onclick = async () => {
  // Stop this device's notifications for this account before logging out.
  const sub = await currentSub().catch(() => null);
  if (sub) await api('POST', '/api/push/unsubscribe', { endpoint: sub.endpoint }).catch(() => {});
  await api('POST', '/api/logout').catch(() => {});
  inbox?.disconnect(); inbox = null;
  callMode = null;
  leaveVideo();
  me = null;
  setMode('login');
  show('auth');
};

$('delete-account').onclick = () => {
  $('delete-password').value = '';
  $('delete-error').textContent = '';
  $('delete-dialog').showModal();
};
$('delete-confirm').onclick = async e => {
  e.preventDefault();
  try {
    await api('DELETE', '/api/account', { password: $('delete-password').value });
    $('delete-dialog').close();
    inbox?.disconnect(); inbox = null;
    leaveVideo();
    me = null;
    setMode('signup');
    show('auth');
    toast('Your account has been deleted.');
  } catch (ex) {
    $('delete-error').textContent = ex.message;
  }
};

$('menu-btn').onclick = () => {
  if (callMode) { socket?.emit('stop'); callMode = null; }
  openMenu();
};

function leaveVideo() {
  if (socket) { socket.removeAllListeners(); socket.disconnect(); socket = null; }
  closePeer();
  setInMatch(false);
  localStream?.getTracks().forEach(t => t.stop());
  localStream = null;
}

// ---- Matches list (saved in the database) -----------------------------------
async function loadMatches() {
  try {
    renderMatches(await api('GET', '/api/matches'));
  } catch {}
}
function renderMatches(list) {
  const ul = $('matches');
  ul.innerHTML = '';
  if (!list.length) {
    ul.innerHTML = '<li class="muted small">Mutual likes show up here.</li>';
    return;
  }
  for (const m of list) {
    const li = document.createElement('li');
    li.textContent = `♥ ${m.name}, ${m.age}`;
    if (m.bio) li.title = m.bio;
    ul.appendChild(li);
  }
}

// ---- Camera / mic (camera starts hidden for every new match) -----------------
function setCamera(on) {
  cameraOn = on;
  localStream?.getVideoTracks().forEach(t => (t.enabled = on)); // disabled track sends black frames
  $('cam-btn').textContent = on ? 'Hide my camera' : 'Show my camera';
  $('cam-btn').classList.toggle('on', on);
  $('local-hidden').classList.toggle('hidden', on);
  if (inMatch) socket?.emit('camera', on);
}
$('cam-btn').onclick = () => setCamera(!cameraOn);

$('mic-btn').onclick = () => {
  micOn = !micOn;
  localStream?.getAudioTracks().forEach(t => (t.enabled = micOn));
  $('mic-btn').textContent = micOn ? 'Mic on' : 'Mic off';
  $('mic-btn').classList.toggle('on', micOn);
};

// ---- WebRTC ----------------------------------------------------------------
function createPeer() {
  closePeer();
  pc = new RTCPeerConnection(ICE);
  localStream.getTracks().forEach(t => pc.addTrack(t, localStream));
  pc.ontrack = e => { $('remote').srcObject = e.streams[0]; };
  pc.onicecandidate = e => { if (e.candidate) socket.emit('signal', { candidate: e.candidate }); };
  pc.onconnectionstatechange = () => {
    if (pc && pc.connectionState === 'failed') addMsg('Connection failed. Try Next.', 'sys');
  };
}

function closePeer() {
  if (pc) { pc.ontrack = pc.onicecandidate = pc.onconnectionstatechange = null; pc.close(); }
  pc = null;
  pendingIce = [];
  $('remote').srcObject = null;
}

async function flushIce() {
  for (const c of pendingIce) { try { await pc.addIceCandidate(c); } catch {} }
  pendingIce = [];
}

// ---- Socket: matching lifecycle ----------------------------------------------
function setInMatch(on) {
  inMatch = on;
  ['like-btn', 'tip-btn', 'report-btn', 'chat-input', 'send-btn'].forEach(id => ($(id).disabled = !on));
  if (!on && $('tip-dialog').open) $('tip-dialog').close();
  $('partner-card').classList.toggle('hidden', !on);
  $('liked-badge').classList.add('hidden');
  $('like-btn').classList.remove('done');
  $('like-btn').textContent = '♥ Like';
}

function searchingUI(text = 'Looking for someone…') {
  setInMatch(false);
  closePeer();
  setCamera(false);
  $('status-text').textContent = text;
  $('remote-overlay').classList.remove('hidden', 'idle');
}

function setPartnerCam(on) {
  $('p-cam').textContent = on ? 'Camera on' : 'Camera hidden';
  $('p-cam').classList.toggle('on', on);
}

function connect() {
  if (socket) socket.disconnect();
  socket = io({ reconnection: true });
  searchingUI('Connecting…');

  socket.on('connect', () => {
    if (!callMode) return socket.emit('find', { category: category.id, explicitConsent });
    // A dropped connection ends a call; it isn't re-dialled.
    if (callMode.sent) return endCallView('The call was disconnected.');
    callMode.sent = true;
    if (callMode.role === 'caller') {
      searchingUI(`Calling ${callMode.partner.name}…`);
      socket.emit('call', { userId: callMode.partnerId });
    } else {
      searchingUI('Connecting…');
      socket.emit('answer', callMode.callId);
    }
  });
  socket.on('ringing', p => searchingUI(`Calling ${p.name}…`));
  socket.on('call-ended', reason => {
    if (!callMode) return;
    const name = callMode.partner?.name || 'They';
    const why = { missed: `${name} didn't answer.`, declined: `${name} can't talk right now.`, unavailable: `${name} can't take video calls right now.`, gone: 'This call has ended.' };
    endCallView(why[reason] || 'Call ended.');
  });
  socket.on('pick-category', () => { leaveVideo(); openCategories(); });
  socket.on('connect_error', err => {
    socket.disconnect();
    leaveVideo();
    if (err.message === 'unauthorized') { setMode('login'); show('auth'); return; }
    api('GET', '/api/me').then(m => {
      me = m;
      if (err.message === 'age-check' || err.message === 'id-check') return startDating();
      if (err.message === 'profile-incomplete') return openProfile();
      openMenu(err.message === 'suspended' || err.message === 'banned' ? `Your account is ${err.message}.` : 'Could not connect. Please try again.');
    }).catch(() => { setMode('login'); show('auth'); });
  });
  socket.on('kicked', msg => {
    api('GET', '/api/me').then(m => { me = m; openMenu(msg); }).catch(() => { setMode('login'); show('auth'); });
  });

  socket.on('searching', () => { if (!callMode) searchingUI(); });

  socket.on('matched', async ({ partner: p, initiator, tipMenu, shared = [] }) => {
    partner = p;
    partnerTipMenu = tipMenu || [];
    $('p-tipmenu').classList.toggle('hidden', !partnerTipMenu.length);
    setCamera(false);
    setInMatch(true);
    if (callMode) $('end-call-btn').textContent = 'End call';
    $('messages').innerHTML = '';
    addMsg(`You're connected with ${p.name}. Cameras start hidden; show yours when you're ready.`, 'sys');
    if (shared.length) addMsg(`You both like ${shared.map(id => { const i = interestById(id); return i ? `${i.icon} ${i.name}` : ''; }).filter(Boolean).join(', ')}`, 'sys');
    $('p-name').textContent = p.name;
    $('p-age').textContent = p.age;
    $('p-bio').textContent = p.bio || '';
    $('p-premium').classList.toggle('hidden', !p.premium);
    $('p-avatar').innerHTML = '';
    if (p.photo) { const a = avatar(p, 'av sm'); a.onclick = () => showProfileDialog(p); $('p-avatar').appendChild(a); }
    interestChips(p.interests, $('p-interests'), shared);
    setPartnerCam(false);
    $('remote-overlay').classList.add('hidden');
    createPeer();
    if (initiator) {
      await pc.setLocalDescription(await pc.createOffer());
      socket.emit('signal', { sdp: pc.localDescription });
    }
  });

  socket.on('signal', async data => {
    if (!pc) return;
    try {
      if (data.sdp) {
        await pc.setRemoteDescription(data.sdp);
        await flushIce();
        if (data.sdp.type === 'offer') {
          await pc.setLocalDescription(await pc.createAnswer());
          socket.emit('signal', { sdp: pc.localDescription });
        }
      } else if (data.candidate) {
        if (pc.remoteDescription) await pc.addIceCandidate(data.candidate);
        else pendingIce.push(data.candidate);
      }
    } catch (e) { console.warn('signal error', e); }
  });

  socket.on('partner-camera', setPartnerCam);

  socket.on('partner-left', () => {
    if (callMode) return endCallView(`${partner?.name || 'They'} ended the call.`);
    addMsg(`${partner?.name || 'They'} left.`, 'sys');
    searchingUI('They left. Finding someone new…');
    socket.emit('find');
  });

  socket.on('chat', text => addMsg(text, 'them'));
  socket.on('balance', n => setBalance(n));
  socket.on('tipped', t => {
    const what = `${t.amount.toLocaleString()} tokens${t.label ? ` · ${t.label}` : ''}`;
    addMsg(`🪙 ${t.from} tipped you ${what}`, 'tipmsg');
    toast(`🪙 ${t.from} tipped you ${t.amount.toLocaleString()}!`);
  });
  socket.on('partner-liked', () => { if (!callMode) $('liked-badge').classList.remove('hidden'); });
  socket.on('mutual', p => {
    toast(`It's a match with ${p.name}! ♥`);
    addMsg(`It's a match! You both liked each other.`, 'sys');
    loadMatches();
  });
}

// ---- Controls ----------------------------------------------------------------
$('next-btn').onclick = () => {
  if (!socket) return;
  searchingUI();
  $('messages').innerHTML = '';
  socket.emit('next');
};

$('stop-btn').onclick = () => {
  socket?.emit('stop');
  searchingUI('Stopped. Press Next to meet someone.');
  $('remote-overlay').classList.add('idle');
};

$('chat-form').onsubmit = e => {
  e.preventDefault();
  const text = $('chat-input').value.trim();
  if (!text || !inMatch) return;
  socket.emit('chat', text);
  addMsg(text, 'me');
  $('chat-input').value = '';
};

$('like-btn').onclick = () => {
  socket.emit('like');
  $('like-btn').classList.add('done');
  $('like-btn').textContent = '♥ Liked';
  $('like-btn').disabled = true;
};

// The report dialog is used during video dates and from conversations (reportTarget = their user id).
function openReport(inVideo) {
  if (inVideo) reportTarget = null;
  $('reason-sfw').classList.toggle('hidden', !inVideo || !!(callMode ? false : category?.explicit));
  $('report-dialog').returnValue = '';
  $('report-dialog').showModal();
}
$('report-btn').onclick = () => openReport(true);
$('report-dialog').addEventListener('close', async () => {
  if ($('report-dialog').returnValue !== 'submit') return;
  const reason = document.querySelector('input[name=reason]:checked').value;
  if (reportTarget) {
    const id = reportTarget;
    reportTarget = null;
    await api('POST', `/api/users/${id}/report`, { reason }).catch(() => {});
    toast('Thanks. Our moderators will review this.');
    convo = null;
    return openMatches();
  }
  socket.emit('report', reason);
  toast('Thanks. Our moderators will review this.');
  if (callMode) { callMode = null; leaveVideo(); return openMatches(); }
  searchingUI('Reported and blocked. Finding someone new…');
  $('messages').innerHTML = '';
});

window.addEventListener('beforeunload', () => localStream?.getTracks().forEach(t => t.stop()));
