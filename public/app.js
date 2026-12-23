/* VYBE.TV client: account -> profile -> WebRTC cam-to-cam matching */
const $ = id => document.getElementById(id);

// STUN/TURN servers come from the server (/api/ice), configured with environment variables.
let ICE = { iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] };
// Text, colours and rules the owner edits on the Moderation page (Site tab).
fetch('/api/site').then(r => r.json()).then(applySite).catch(() => {});
function applySite({ banner, text, theme } = {}) {
  if (theme?.accent) {
    document.documentElement.style.setProperty('--accent', theme.accent);
    document.documentElement.style.setProperty('--accent2', theme.accent2 || theme.accent);
  }
  if (text) {
    document.title = `${text.appName} · ${text.tagline}`;
    document.querySelectorAll('.logo').forEach(l => { if (l.firstChild?.nodeType === 3) l.firstChild.textContent = text.appName; });
    const h = document.querySelector('#auth h1'); if (h) h.textContent = text.tagline;
    const i = document.querySelector('#auth h1 + p'); if (i) i.textContent = text.intro;
    const w = document.querySelector('.hero-text.when-off'); if (w) w.textContent = text.home;
    for (const ul of document.querySelectorAll('.site-rules')) {
      ul.innerHTML = '';
      for (const r of text.rules || []) { const li = document.createElement('li'); li.textContent = r; ul.appendChild(li); }
    }
  }
  if (!banner) return;
  const b = document.createElement('div');
  b.className = 'site-banner';
  b.textContent = banner;
  document.body.prepend(b);
  document.body.classList.add('has-banner');
}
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
let tokenInfo = null;         // packages, payment mode and limits from /api/tokens
let options = { interests: [], maxInterests: 5, premium: { tokens: 300, days: 30 } };
let inbox = null;             // always-on connection for messages, matches and calls
let callMode = null;          // { role: 'caller'|'callee', partnerId, partner, callId, sent }
let convo = null;             // the open conversation: { id, partner, oldest, more }
let reportPostId = null;     // a post being reported
let reportTarget = null;      // null = the current video partner, or a user id from a conversation
let pendingIncoming = null;   // { callId, from } shown in the incoming-call dialog
fetch('/api/options').then(r => r.json()).then(o => { options = o; }).catch(() => {});

// ---- Utilities ---------------------------------------------------------------
// Screens that use the camera. Going anywhere else turns the home preview off.
const CAMERA_SCREENS = new Set(['menu', 'chat', 'agecheck', 'idcheck', 'categories', 'live-room']);
function show(screen) {
  document.querySelectorAll('.screen').forEach(s => s.classList.toggle('active', s.id === screen));
  if (!CAMERA_SCREENS.has(screen)) stopPreview();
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
  if (!handlePurchaseReturn(location.href) && !handleDeepLink(location.href)) goHome();
  history.replaceState(null, '', '/');
}

// ?chat=<userId> opens a conversation. ?answer=<callId> waits for the call (the inbox re-sends it).
function handleDeepLink(href) {
  const u = new URL(href, location.origin);
  const chat = Number(u.searchParams.get('chat'));
  if (chat && me?.profileComplete) { openConversation(chat); return true; }
  return false;
}
// Coming back from the payment page: ?purchase=success or ?purchase=cancelled
function handlePurchaseReturn(href) {
  const r = new URL(href, location.origin).searchParams.get('purchase');
  if (!r || !me?.profileComplete) return false;
  openTokens();
  if (r === 'success') {
    toast('Payment received ✓ Your tokens will appear in a moment.');
    // The payment provider confirms the payment separately; refresh until it has.
    const before = me.tokens;
    let tries = 0;
    const poll = setInterval(async () => {
      tries++;
      try { const t = await loadTokenInfo(); if (t.balance !== before || tries >= 10) { clearInterval(poll); if ($('tokens-screen').classList.contains('active')) renderHistory(t.history); } }
      catch { if (tries >= 10) clearInterval(poll); }
    }, 3000);
  } else toast('Payment cancelled. You were not charged.');
  return true;
}
navigator.serviceWorker?.addEventListener('message', e => {
  if (e.data?.type === 'open' && me) handleDeepLink(e.data.url);
});

// ---- Inbox: messages, new matches and incoming calls --------------------------
function connectInbox() {
  if (inbox) inbox.disconnect();
  inbox = io('/inbox', { auth: { visible: !document.hidden } });
  inbox.on('balance', n => setBalance(n));
  inbox.on('message', m => {
    if (convo && convo.id === m.from.id && $('conversation').classList.contains('active')) {
      addConvoMsg({ ...m, mine: false });
      api('POST', `/api/messages/${m.from.id}/read`).catch(() => {});
    } else {
      toast(m.gift ? `🎁 ${m.from.name} sent you ${m.text.replace(/^Sent /, '')}` : `💬 ${m.from.name}: ${m.text.slice(0, 60)}`);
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
window.addEventListener('appinstalled', () => { installPrompt = null; updateInstallTile(); toast('VYBE.TV installed ✓'); });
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
        return (err.textContent = 'Sorry, VYBE.TV is only for adults 18 and over.');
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
  leaveLive();
  leaveVideo();
  setBalance(me.tokens ?? 0);
  $('dd-admin').classList.toggle('hidden', !me.isAdmin);
  $('menu-name').textContent = me.name;
  for (const id of ['menu-avatar', 'dd-avatar']) setAvatar($(id), me);
  $('dd-name').textContent = me.name || '';
  $('dd-email').textContent = me.email || '';
  const SEEKING_LABEL = { everyone: 'everyone', woman: 'women', man: 'men', nonbinary: 'nonbinary people' };
  $('tile-profile-sub').textContent = `${me.age} · looking for ${SEEKING_LABEL[me.seeking] || 'everyone'}`;

  let note = '';
  if (me.status !== 'active') note = 'Your account is suspended while our team reviews reports.';
  else if (me.idCheck === 'none') note = "You'll verify your ID first. It only takes a minute, once.";
  else if (me.idCheck === 'pending') note = 'Your ID is being reviewed. Usually within 24 hours.';
  else if (me.idCheck === 'rejected') note = 'Your ID check was not approved.';
  else if (me.ageCheck === 'none') note = "You'll take a quick selfie age check first.";
  else if (me.ageCheck === 'review') note = 'Your age check is waiting for a moderator.';
  else if (me.ageCheck === 'failed') note = 'VYBE.TV is only for adults 18 and over.';
  $('start-note').textContent = note;
  $('start-btn').disabled = me.status !== 'active' || me.ageCheck === 'failed' || me.idCheck === 'rejected';

  $('menu-msg').textContent = message || '';
  $('menu-msg').classList.toggle('hidden', !message);
  updateInstallTile();
  updatePushBanner();
  show('menu');
  refreshMenu();
  refreshBadges();
  loadHomeCategory();
  startPreview();
  refreshLiveBadge();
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

$('start-btn').onclick = startMatching;
$('home-cat').onclick = openCategories;
$('cam-on-btn').onclick = () => startPreview(true);

// ---- Home: live camera preview + Start matching ---------------------------------------
async function ensureCamera() {
  if (!localStream) localStream = await navigator.mediaDevices.getUserMedia({ video: { width: 1280, height: 720 }, audio: true });
  $('local').srcObject = localStream;
  return localStream;
}
async function cameraPermission() {
  try { return (await navigator.permissions.query({ name: 'camera' })).state; } catch { return 'prompt'; }
}
function showPreview(on, message = '') {
  $('menu').classList.toggle('cam-live', on);
  $('cam-off-msg').textContent = message;
}
// ask = true when the person tapped "Turn on camera"; otherwise only start if they already allowed it.
async function startPreview(ask = false) {
  if (!$('menu').classList.contains('active')) return;
  if (!ask && (await cameraPermission()) !== 'granted') return showPreview(false);
  try { await ensureCamera(); } catch {
    return showPreview(false, 'Your camera is blocked. Allow camera and microphone access in your browser settings.');
  }
  if (!$('menu').classList.contains('active')) return stopPreview(); // they left while the camera was starting
  localStream.getVideoTracks().forEach(t => (t.enabled = true));
  $('home-cam').srcObject = localStream;
  showPreview(true);
}
function stopPreview() {
  $('home-cam').srcObject = null;
  $('menu').classList.remove('cam-live');
  if (localStream && !socket && !liveState?.streaming) { localStream.getTracks().forEach(t => t.stop()); localStream = null; }
}
let homeCategories = null;
async function loadHomeCategory() {
  try { homeCategories = await api('GET', '/api/categories'); } catch { return; }
  const c = homeCategory();
  if (c) $('home-cat-name').textContent = `${c.icon} ${c.name}`;
}
function homeCategory() {
  const saved = localStorage.getItem('spark-category');
  return homeCategories?.find(c => c.id === saved) || homeCategories?.find(c => !c.explicit) || homeCategories?.[0];
}
// Random matching in the last-used category (Just chatting by default). Explicit ones still ask for consent.
async function startMatching() {
  callMode = null;
  if (!homeCategories) await loadHomeCategory();
  const c = homeCategory();
  if (!c) return toast('Could not connect. Please try again.');
  pickCategory(c);
}
$('tile-profile').onclick = () => openProfile();
$('tile-matches').onclick = () => openMatches();
$('tile-likes').onclick = openLikes;
$('menu-balance').onclick = openTokens;
// Account dropdown (top right)
function setAvatar(el, u) {
  el.textContent = '';
  el.style.backgroundImage = u.photo ? `url("${u.photo}")` : '';
  el.classList.toggle('has-photo', !!u.photo);
  if (!u.photo) el.textContent = (u.name || '?').trim().charAt(0).toUpperCase();
}
function toggleAcctMenu(open = $('acct-menu').classList.contains('hidden')) {
  $('acct-menu').classList.toggle('hidden', !open);
  $('menu-account').setAttribute('aria-expanded', String(open));
}
$('menu-account').onclick = e => { e.stopPropagation(); toggleAcctMenu(); };
$('acct-menu').onclick = e => {
  const go = e.target.closest('[data-go]')?.dataset.go;
  if (!go && !e.target.closest('a, #dd-logout, #tile-install')) return e.stopPropagation(); // clicks on the header keep it open
  toggleAcctMenu(false);
  if (go === 'profile') openProfile();
  else if (go === 'account') openAccount();
  else if (go === 'tokens') openTokens();
  else if (go === 'premium') openPremium();
  else if (go === 'safety') show('safety');
};
$('dd-logout').onclick = () => $('logout').click();
document.addEventListener('click', e => { if (!e.target.closest('.acct-wrap')) toggleAcctMenu(false); });
document.addEventListener('keydown', e => { if (e.key === 'Escape') toggleAcctMenu(false); });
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
      last.textContent = !m.last ? 'New match! Say hi 👋'
        : m.last.gift ? (m.last.mine ? 'You sent a gift 🎁' : 'Sent you a gift 🎁')
        : (m.last.mine ? 'You: ' : '') + m.last.text;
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
  const g = m.gift && giftById(m.gift);
  if (g) {
    div.classList.add('gift-msg');
    const icon = document.createElement('span'); icon.className = 'gm-icon'; icon.textContent = g.icon;
    const label = document.createElement('span'); label.textContent = m.mine ? `You sent ${g.name}` : `Sent you ${g.name}`;
    div.append(icon, label);
  } else div.textContent = m.text;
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

// ---- Tokens ----------------------------------------------------------------------------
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
  $('history').innerHTML = '<li class="muted small">Loading…</li>';
  try { await loadTokenInfo(); } catch { $('buy-msg').textContent = 'Could not load tokens.'; return; }
  const note = $('pay-note');
  note.classList.toggle('hidden', !['test', 'off', 'stripe'].includes(tokenInfo.provider));
  note.textContent = tokenInfo.provider === 'test' ? 'Test mode: no money is charged and tokens are free.'
    : tokenInfo.provider === 'off' ? 'Buying tokens is coming soon.'
    : tokenInfo.provider === 'stripe' ? 'Secure checkout by Stripe. Purchases are covered by our Refund Policy.' : '';
  renderPackages($('packages'), $('buy-msg'));
  renderGiftGrid($('gift-catalog'), null);
  $('gifts-received').textContent = tokenInfo.giftsReceived ? `You've received ${tokenInfo.giftsReceived.toLocaleString()} ${tokenInfo.giftsReceived === 1 ? 'gift' : 'gifts'} so far.` : '';
  renderHistory(tokenInfo.history);
}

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
      : h.kind === 'gift_sent' ? `${h.note || 'Gift'} to ${who}`
      : h.kind === 'gift_received' ? `${h.note || 'Gift'} from ${who}`
      : h.kind === 'tip_sent' ? `Tip to ${who}${h.note && h.note !== 'Tip' ? ' · ' + h.note.replace('Tip menu: ', '') : ''}`
      : h.kind === 'tip_received' ? `Tip from ${who}${h.note && h.note !== 'Tip' ? ' · ' + h.note.replace('Tip menu: ', '') : ''}`
      : h.kind === 'post_bought' ? `Unlocked ${h.note || 'a post'} by ${who}`
      : h.kind === 'post_sold' ? `${who} unlocked your ${h.note || 'post'}`
      : h.kind === 'premium' ? `👑 ${h.note || 'Premium'}`
      : h.note || 'Adjustment';
    const amt = document.createElement('span');
    amt.className = h.amount > 0 ? 'plus' : 'minus';
    amt.textContent = (h.amount > 0 ? '+' : '') + h.amount.toLocaleString();
    li.append(what, amt);
    ul.appendChild(li);
  }
}

// ---- Gifts (video dates and conversations) -------------------------------------------
const giftById = id => (options.gifts || []).find(g => g.id === id);
let giftTarget = null; // 'video', or a user id for a conversation

// onPick(gift) sends it; without onPick the grid is just a price list.
function renderGiftGrid(box, onPick) {
  box.innerHTML = '';
  for (const g of (options.gifts || []).filter(g => !g.hidden)) {
    const b = document.createElement(onPick ? 'button' : 'div');
    if (onPick) { b.type = 'button'; b.onclick = () => onPick(g, b); }
    b.className = 'gift';
    b.innerHTML = '<span class="g-icon"></span><span class="g-name"></span><span class="g-cost"></span>';
    b.querySelector('.g-icon').textContent = g.icon;
    b.querySelector('.g-name').textContent = g.name;
    b.querySelector('.g-cost').textContent = `🪙 ${g.tokens.toLocaleString()}`;
    box.appendChild(b);
  }
}

async function openGifts(target, name) {
  giftTarget = target;
  if (!tokenInfo) { try { await loadTokenInfo(); } catch {} }
  $('gift-name').textContent = name || 'them';
  $('gift-msg').textContent = '';
  $('gift-buy').classList.add('hidden');
  renderGiftGrid($('gift-list'), sendGift);
  $('gift-dialog').showModal();
}
$('gift-btn').onclick = () => inMatch && openGifts('video', callMode ? partner?.name : null);
$('convo-gift').onclick = () => convo?.partner && openGifts(convo.partner.id, convo.partner.name);

function giftFailed(error, needTokens) {
  const msg = $('gift-msg');
  msg.className = 'small err-text';
  msg.textContent = error || "The gift couldn't be sent.";
  if (needTokens && tokenInfo && tokenInfo.provider !== 'off') {
    renderPackages($('gift-packages'), msg);
    $('gift-buy').classList.remove('hidden');
  }
}

async function sendGift(g, btn) {
  const msg = $('gift-msg');
  msg.className = 'small';
  msg.textContent = 'Sending…';
  btn.disabled = true;
  const done = balance => {
    setBalance(balance);
    msg.className = 'small ok-text';
    msg.textContent = `Sent ${g.icon} ${g.name}!`;
    btn.disabled = false;
  };
  if (giftTarget === 'live') {
    if (!liveSock || !liveState?.watching) return giftFailed("You're not watching a stream.");
    liveSock.emit('gift', { giftId: g.id }, res => {
      if (!res?.ok) { btn.disabled = false; return giftFailed(res?.error, res?.needTokens); }
      done(res.balance); // the room's 'gift' event shows the animation for everyone, including you
    });
    return;
  }
  if (giftTarget === 'video') {
    if (!socket || !inMatch) return giftFailed("You're not in a video date.");
    socket.emit('gift', { giftId: g.id }, res => {
      if (!res?.ok) { btn.disabled = false; return giftFailed(res?.error, res?.needTokens); }
      done(res.balance);
      addMsg(`🎁 You sent ${g.icon} ${g.name}`, 'tipmsg');
      giftBurst(g, 'You sent');
    });
    return;
  }
  try {
    const r = await api('POST', `/api/messages/${giftTarget}/gift`, { giftId: g.id });
    done(r.balance);
    if (convo?.id === giftTarget) addConvoMsg(r);
  } catch (ex) {
    btn.disabled = false;
    giftFailed(ex.message, ex.message === 'Not enough tokens.');
  }
}

// Big animated gift over the video.
let burstTimer = null;
function giftBurst(g, text, el = $('gift-burst')) {
  el.querySelector('.gb-icon').textContent = g.icon;
  el.querySelector('.gb-text').textContent = `${text} ${g.name}`;
  el.classList.remove('hidden', 'go');
  void el.offsetWidth; // restart the animation
  el.classList.add('go');
  clearTimeout(burstTimer);
  burstTimer = setTimeout(() => el.classList.add('hidden'), 2600);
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
  let group = null;
  for (const c of cats) {
    if (c.group && c.group !== group) {
      group = c.group;
      const h = document.createElement('h3'); h.className = 'cat-group'; h.textContent = group;
      list.appendChild(h);
    }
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
  try { await ensureCamera(); } catch {
    return openMenu('Camera and microphone access is needed for video dating. Allow it in your browser settings and try again.');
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
  if (me.ageCheck === 'failed') return ageState('failed', 'VYBE.TV is only for adults 18 and over.', 'bad');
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
function fillPartnerCard(p) {
  $('p-name').textContent = p.name || '';
  $('p-age').textContent = p.age || '';
  $('p-bio').textContent = p.bio || '';
  $('p-premium').classList.toggle('hidden', !p.premium);
  $('p-avatar').innerHTML = '';
  if (p.photo) { const a = avatar(p, 'av sm'); a.onclick = () => showProfileDialog(p); $('p-avatar').appendChild(a); }
  interestChips(p.interests || [], $('p-interests'));
}
function setInMatch(on) {
  inMatch = on;
  ['like-btn', 'gift-btn', 'report-btn', 'chat-input', 'send-btn'].forEach(id => ($(id).disabled = !on));
  if (!on && giftTarget === 'video' && $('gift-dialog').open) $('gift-dialog').close();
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

  socket.on('matched', async ({ partner: p, initiator }) => {
    partner = p;
    setCamera(false);
    setInMatch(true);
    if (callMode) $('end-call-btn').textContent = 'End call';
    $('messages').innerHTML = '';
    // Random video dates are anonymous: no name, photo or profile until you match. Calls with a match show who it is.
    $('partner-card').classList.toggle('anon', !callMode);
    addMsg(callMode ? `You're connected with ${p.name}. Cameras start hidden; show yours when you're ready.`
      : "You're connected with someone new. Cameras start hidden; show yours when you're ready. Like each other to match and see profiles.", 'sys');
    fillPartnerCard(p);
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
    const p = partner, alreadyLiked = $('like-btn').classList.contains('done');
    addMsg('They left.', 'sys');
    searchingUI('They left. Finding someone new…');
    socket.emit('find');
    if (!alreadyLiked) rateAfterDate(p, 'They left. Did you like them?');
  });

  socket.on('chat', text => addMsg(text, 'them'));
  socket.on('balance', n => setBalance(n));
  socket.on('gift', ({ from, giftId }) => {
    const g = giftById(giftId) || { icon: '🎁', name: 'a gift' };
    addMsg(`🎁 ${from} sent you ${g.icon} ${g.name}`, 'tipmsg');
    giftBurst(g, `${from} sent you`);
  });
  socket.on('partner-liked', () => { if (!callMode) $('liked-badge').classList.remove('hidden'); });
  socket.on('mutual', p => {
    toast(`It's a match with ${p.name}! ♥`);
    partner = p;
    fillPartnerCard(p);
    $('partner-card').classList.remove('anon'); // matched: now you can see who it is
    addMsg(`It's a match! You both liked each other.`, 'sys');
    loadMatches();
  });
}

// ---- Controls ----------------------------------------------------------------
// Ask "Did you like them?" about someone you just met. Resolves true for Like.
let likeAsk = null;
function askLike(question) {
  if (likeAsk) return Promise.resolve(false); // already asking
  const dlg = $('like-dialog');
  $('like-q').textContent = question;
  return new Promise(resolve => {
    likeAsk = resolve;
    dlg.returnValue = '';
    dlg.onclose = () => { likeAsk = null; resolve(dlg.returnValue === 'like'); };
    dlg.showModal();
  });
}
async function rateAfterDate(p, question) {
  if (!p?.id || !socket) return;
  if (await askLike(question)) {
    socket?.emit('rate', { userId: p.id, like: true });
    toast("Liked ♥ If they like you too, you'll match.");
  }
}

$('next-btn').onclick = async () => {
  if (!socket) return;
  // Before moving on, ask if they liked this person (unless they already tapped Like).
  if (inMatch && partner && !callMode && !$('like-btn').classList.contains('done')) {
    const p = partner;
    if (await askLike('Did you like them?')) { socket.emit('rate', { userId: p.id, like: true }); toast("Liked ♥ If they like you too, you'll match."); }
    if (!socket) return;
  }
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
let reportLive = false;
function openReport(inVideo) {
  reportLive = false;
  if (inVideo) reportTarget = null;
  $('reason-sfw').classList.toggle('hidden', !inVideo || !!(callMode ? false : category?.explicit));
  $('report-dialog').returnValue = '';
  $('report-dialog').showModal();
}
$('report-btn').onclick = () => openReport(true);
$('report-dialog').addEventListener('close', async () => {
  if ($('report-dialog').returnValue !== 'submit') return;
  const reason = document.querySelector('input[name=reason]:checked').value;
  if (reportLive) {
    reportLive = false;
    liveSock?.emit('report', reason);
    toast('Thanks. Our moderators will review this. You won\'t see this streamer again.');
    return;
  }
  if (reportPostId) {
    const id = reportPostId;
    reportPostId = null;
    await api('POST', `/api/posts/${id}/report`, { reason }).catch(() => {});
    toast("Thanks. Our moderators will review it. You won't see their posts again.");
    return loadPosts(true);
  }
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

// ---- Live streaming ----------------------------------------------------------------------
// The streamer sends their camera straight to each viewer (one WebRTC connection per viewer).
let liveSock = null;
let liveState = null; // { streaming: true, stream } or { watching: id, stream }
const livePeers = new Map(); // streamer side: viewerSocketId -> RTCPeerConnection
let viewerPc = null, viewerIce = [];
let liveCats = null;

function liveSocket() {
  if (liveSock) return liveSock;
  liveSock = io('/live');
  liveSock.on('connect_error', err => {
    const m = err.message;
    toast(m === 'id-check' || m === 'age-check' ? 'Finish your ID check to use Live.' : m === 'profile-incomplete' ? 'Finish your profile first.' : 'Could not connect to Live.');
  });
  liveSock.on('viewers', n => { $('live-viewers').textContent = `👁 ${n}`; });
  liveSock.on('stream-ended', reason => {
    const wasStreaming = liveState?.streaming;
    leaveLive(false);
    if (!$('live-room').classList.contains('active')) return;
    const msg = { kicked: 'The streamer removed you from this stream.', reported: '', removed: 'This stream was stopped by a moderator.' }[reason];
    if (msg) toast(msg); else if (!wasStreaming && reason !== 'reported') toast('The stream has ended.');
    openLive();
  });
  liveSock.on('chat', m => addLiveMsg(m));
  liveSock.on('gift', ({ userId, name, giftId }) => {
    const g = giftById(giftId) || { icon: '🎁', name: 'a gift' };
    const mine = userId === me?.id;
    addLiveMsg({ text: `${mine ? 'You' : name} sent ${g.icon} ${g.name}`, system: true, gift: true });
    giftBurst(g, mine ? 'You sent' : `${name} sent`, $('live-burst'));
  });
  liveSock.on('balance', n => setBalance(n));
  // Streamer: a viewer arrived, so send them our camera.
  liveSock.on('viewer-joined', async ({ viewer, user }) => {
    if (!liveState?.streaming || !localStream) return;
    addLiveMsg({ text: `${user.name} joined`, system: true });
    const pc = new RTCPeerConnection(ICE);
    livePeers.set(viewer, pc);
    localStream.getTracks().forEach(t => pc.addTrack(t, localStream));
    pc.onicecandidate = e => { if (e.candidate) liveSock.emit('signal', { to: viewer, candidate: e.candidate }); };
    pc.onconnectionstatechange = () => { if (['failed', 'closed'].includes(pc.connectionState)) dropViewerPeer(viewer); };
    await pc.setLocalDescription(await pc.createOffer());
    liveSock.emit('signal', { to: viewer, sdp: pc.localDescription });
  });
  liveSock.on('viewer-left', ({ viewer }) => dropViewerPeer(viewer));
  liveSock.on('signal', async data => {
    try {
      if (liveState?.streaming) { // answer or ICE from a viewer
        const pc = livePeers.get(data.from);
        if (!pc) return;
        if (data.sdp) await pc.setRemoteDescription(data.sdp);
        else if (data.candidate) await pc.addIceCandidate(data.candidate).catch(() => {});
        return;
      }
      if (!liveState?.watching) return; // offer or ICE from the streamer
      if (data.sdp) {
        if (!viewerPc) createViewerPeer();
        await viewerPc.setRemoteDescription(data.sdp);
        await viewerPc.setLocalDescription(await viewerPc.createAnswer());
        liveSock.emit('signal', { sdp: viewerPc.localDescription });
        for (const c of viewerIce) await viewerPc.addIceCandidate(c).catch(() => {});
        viewerIce = [];
      } else if (data.candidate) {
        if (viewerPc?.remoteDescription) await viewerPc.addIceCandidate(data.candidate).catch(() => {});
        else viewerIce.push(data.candidate);
      }
    } catch (ex) { console.warn('[live] signal', ex); }
  });
  return liveSock;
}
function createViewerPeer() {
  viewerPc = new RTCPeerConnection(ICE);
  viewerPc.ontrack = e => { $('live-video').srcObject = e.streams[0]; $('live-wait').classList.add('hidden'); };
  viewerPc.onicecandidate = e => { if (e.candidate) liveSock.emit('signal', { candidate: e.candidate }); };
  viewerPc.onconnectionstatechange = () => {
    if (viewerPc?.connectionState === 'failed') { $('live-wait').textContent = "Couldn't connect to this stream."; $('live-wait').classList.remove('hidden'); }
  };
}
function dropViewerPeer(id) {
  const pc = livePeers.get(id);
  if (pc) { pc.onicecandidate = pc.onconnectionstatechange = null; pc.close(); }
  livePeers.delete(id);
}
// Stop streaming or watching. tell = false when the server already ended it.
function leaveLive(tell = true) {
  if (!liveState) return;
  if (tell) liveSock?.emit(liveState.streaming ? 'end-live' : 'leave');
  for (const id of [...livePeers.keys()]) dropViewerPeer(id);
  if (viewerPc) { viewerPc.ontrack = viewerPc.onicecandidate = viewerPc.onconnectionstatechange = null; viewerPc.close(); }
  viewerPc = null; viewerIce = [];
  $('live-video').srcObject = null;
  const wasStreaming = liveState.streaming;
  liveState = null;
  if (wasStreaming && !socket) { localStream?.getTracks().forEach(t => t.stop()); localStream = null; }
  if ($('gift-dialog').open && giftTarget === 'live') $('gift-dialog').close();
}

function confirmExplicit(c, forStreaming) {
  return new Promise(resolve => {
    const dlg = $('explicit-dialog');
    $('explicit-title').textContent = `${c.icon} ${forStreaming ? 'Stream in' : 'Watch'} ${c.name}?`;
    $('explicit-cam-note').classList.add('hidden');
    dlg.querySelectorAll('.consent').forEach(x => (x.checked = false));
    $('explicit-enter').disabled = true;
    dlg.onclose = () => { $('explicit-cam-note').classList.remove('hidden'); resolve(dlg.returnValue === 'enter'); };
    dlg.showModal();
  });
}

async function openLive() {
  leaveLive();
  show('live-list');
  liveSocket();
  const verified = me.idCheck === 'verified' || me.idCheck === 'exempt' || me.idCheck === 'not-required';
  $('golive-btn').disabled = !verified || me.status !== 'active';
  $('golive-note').textContent = verified ? '' : 'Finish your ID check (tap Start matching on Home) to watch and go live.';
  const grid = $('live-grid');
  grid.innerHTML = '<p class="muted small">Loading…</p>';
  let list;
  try { list = await api('GET', '/api/live'); } catch { grid.innerHTML = '<p class="error">Could not load streams.</p>'; return; }
  grid.innerHTML = '';
  if (!list.length) { grid.innerHTML = '<p class="muted center live-empty">Nobody is live right now.<br>Be the first: tap Go live.</p>'; return; }
  for (const st of list) {
    const card = document.createElement('button');
    card.type = 'button';
    card.className = 'live-card' + (st.category?.explicit ? ' explicit' : '');
    const thumb = document.createElement('div'); thumb.className = 'live-thumb';
    if (st.streamer?.photo) thumb.style.backgroundImage = `url("${st.streamer.photo}")`;
    else thumb.textContent = (st.streamer?.name || '?').charAt(0).toUpperCase();
    const badge = document.createElement('span'); badge.className = 'live-badge'; badge.textContent = 'LIVE';
    const views = document.createElement('span'); views.className = 'live-viewers'; views.textContent = `👁 ${st.viewers}${st.full ? ' · full' : ''}`;
    thumb.append(badge, views);
    const title = document.createElement('strong'); title.className = 'live-title'; title.textContent = st.title;
    const who = document.createElement('span'); who.className = 'muted small';
    who.textContent = `${st.streamer?.name || ''}${st.streamer?.age ? ', ' + st.streamer.age : ''} · ${st.category?.icon || ''} ${st.category?.name || ''}`;
    card.append(thumb, title, who);
    card.disabled = st.full || !verified;
    card.onclick = () => watchStream(st);
    grid.appendChild(card);
  }
}
$('tile-live').onclick = openLive;

async function watchStream(st) {
  if (st.category?.explicit && !(await confirmExplicit(st.category, false))) return;
  stopPreview();
  liveSocket().emit('watch', { id: st.id, consent: !!st.category?.explicit }, res => {
    if (!res?.ok) { toast(res?.error || 'Could not open this stream.'); return openLive(); }
    liveState = { watching: st.id, stream: res.stream };
    enterLiveRoom(res.stream, false);
  });
}

function enterLiveRoom(st, streaming) {
  $('live-room').classList.toggle('streamer', streaming);
  $('live-msgs').innerHTML = '';
  $('live-who').textContent = streaming ? st.title : `${st.streamer?.name || ''} · ${st.title}`;
  $('live-viewers').textContent = `👁 ${st.viewers}`;
  $('live-cat').textContent = `${st.category.icon} ${st.category.name}`;
  $('live-cat').classList.toggle('explicit', !!st.category.explicit);
  $('live-wait').textContent = 'Connecting…';
  $('live-wait').classList.toggle('hidden', streaming);
  $('live-video').muted = streaming;
  $('live-video').classList.toggle('mirror', streaming);
  if (streaming) {
    $('live-video').srcObject = localStream;
    $('live-mic').textContent = 'Mic on'; $('live-mic').classList.add('on');
    $('live-cam').textContent = 'Camera on'; $('live-cam').classList.add('on');
    addLiveMsg({ text: "You're live! Viewers will appear as they join. Tap Remove next to anyone's message to remove them.", system: true });
  } else {
    addLiveMsg({ text: 'Be respectful. No recording or screenshots.', system: true });
  }
  show('live-room');
}

function addLiveMsg(m) {
  const box = $('live-msgs');
  const row = document.createElement('div');
  row.className = 'live-msg' + (m.system ? ' sys' : '') + (m.gift ? ' giftmsg' : '') + (m.streamer ? ' host' : '');
  if (!m.system) {
    const n = document.createElement('b'); n.textContent = (m.streamer ? '🎥 ' : '') + m.name + ' ';
    row.append(n);
  }
  row.append(document.createTextNode(m.text));
  if (liveState?.streaming && !m.system && m.userId !== me.id) {
    const kick = document.createElement('button');
    kick.type = 'button'; kick.className = 'linkish kick'; kick.textContent = 'Remove';
    kick.onclick = () => {
      if (!confirm(`Remove ${m.name} from your stream?`)) return;
      liveSock.emit('kick', m.userId);
      addLiveMsg({ text: `${m.name} was removed.`, system: true });
    };
    row.append(kick);
  }
  box.appendChild(row);
  while (box.children.length > 200) box.firstChild.remove();
  box.scrollTop = box.scrollHeight;
}

$('live-form').onsubmit = e => {
  e.preventDefault();
  const text = $('live-input').value.trim();
  if (!text || !liveState) return;
  liveSock.emit('chat', text);
  $('live-input').value = '';
};
$('live-gift').onclick = () => liveState?.watching && openGifts('live', liveState.stream.streamer?.name);
$('live-report').onclick = () => {
  reportLive = true; reportTarget = null;
  $('reason-sfw').classList.toggle('hidden', !!liveState?.stream.category.explicit);
  $('report-dialog').returnValue = '';
  $('report-dialog').showModal();
};
$('live-leave').onclick = () => openLive();
$('live-end').onclick = () => { if (confirm('End your stream?')) { leaveLive(); toast('Stream ended.'); openLive(); } };
$('live-mic').onclick = () => {
  const on = !$('live-mic').classList.contains('on');
  localStream?.getAudioTracks().forEach(t => (t.enabled = on));
  $('live-mic').classList.toggle('on', on); $('live-mic').textContent = on ? 'Mic on' : 'Mic off';
};
$('live-cam').onclick = () => {
  const on = !$('live-cam').classList.contains('on');
  localStream?.getVideoTracks().forEach(t => (t.enabled = on));
  $('live-cam').classList.toggle('on', on); $('live-cam').textContent = on ? 'Camera on' : 'Camera off';
};

// Go live: title + category (+ 18+ confirmation), then camera.
$('golive-btn').onclick = async () => {
  try { liveCats = await api('GET', '/api/categories'); } catch { if (!liveCats) return toast('Could not load categories.'); } // fresh each time: categories can be edited
  const sel = $('golive-cat');
  sel.innerHTML = '';
  let group = null, og = null;
  for (const c of liveCats) {
    if (c.group !== group) { group = c.group; og = document.createElement('optgroup'); og.label = group || ''; sel.appendChild(og); }
    const o = document.createElement('option'); o.value = c.id; o.textContent = `${c.icon} ${c.name}${c.explicit ? ' (18+)' : ''}`;
    og.appendChild(o);
  }
  sel.value = localStorage.getItem('spark-live-category') || liveCats[0].id;
  $('golive-title').value = localStorage.getItem('spark-live-title') || '';
  document.querySelectorAll('.gl-consent').forEach(x => (x.checked = false));
  $('golive-error').textContent = '';
  updateGoLive();
  $('golive-dialog').showModal();
};
function updateGoLive() {
  const c = liveCats?.find(x => x.id === $('golive-cat').value);
  $('golive-consent').classList.toggle('hidden', !c?.explicit);
  $('golive-start').disabled = !!c?.explicit && ![...document.querySelectorAll('.gl-consent')].every(x => x.checked);
}
$('golive-cat').onchange = updateGoLive;
$('golive-consent').onchange = updateGoLive;
$('golive-dialog').addEventListener('close', async () => {
  if ($('golive-dialog').returnValue !== 'go') return;
  const c = liveCats.find(x => x.id === $('golive-cat').value);
  const title = $('golive-title').value.trim();
  localStorage.setItem('spark-live-category', c.id);
  localStorage.setItem('spark-live-title', title);
  try { await ensureCamera(); } catch { return toast('Camera and microphone access is needed to go live.'); }
  localStream.getTracks().forEach(t => (t.enabled = true));
  liveSocket().emit('go-live', { title, category: c.id, consent: !!c.explicit }, res => {
    if (!res?.ok) { toast(res?.error || 'Could not go live.'); return; }
    liveState = { streaming: true, stream: res.stream };
    enterLiveRoom(res.stream, true);
  });
});

// Live tab badge: how many people are streaming.
async function refreshLiveBadge() {
  try {
    const list = await api('GET', '/api/live');
    const n = list.filter(s => !s.mine).length;
    $('live-badge').textContent = n ? String(n) : '';
    $('live-badge').classList.toggle('hidden', !n);
  } catch {}
}

window.addEventListener('beforeunload', () => localStream?.getTracks().forEach(t => t.stop()));


// ---- Posts: photos and videos for sale -----------------------------------------------------
const postsState = { mode: 'feed', creator: null, before: null, maxMb: 60 };
function openPosts(creator = null) {
  postsState.mode = 'feed'; postsState.creator = creator;
  show('posts');
  $('posts-feed-btn').classList.add('active'); $('posts-mine-btn').classList.remove('active');
  $('posts-title').textContent = creator ? `Posts by ${creator.name}` : 'Posts';
  loadPosts(true);
}
$('tile-posts').onclick = () => openPosts();
$('posts-feed-btn').onclick = () => openPosts();
$('posts-mine-btn').onclick = () => {
  postsState.mode = 'mine'; postsState.creator = null;
  $('posts-mine-btn').classList.add('active'); $('posts-feed-btn').classList.remove('active');
  $('posts-title').textContent = 'My posts';
  loadPosts(true);
};
$('posts-more').onclick = () => loadPosts(false);

async function loadPosts(fresh) {
  const list = $('posts-list');
  if (fresh) { postsState.before = null; list.innerHTML = '<p class="muted small">Loading…</p>'; }
  let data;
  try {
    data = postsState.mode === 'mine' ? await api('GET', '/api/posts/mine')
      : await api('GET', `/api/posts?${new URLSearchParams({ ...(postsState.creator ? { creator: postsState.creator.id } : {}), ...(postsState.before ? { before: postsState.before } : {}) })}`);
  } catch { list.innerHTML = '<p class="error">Could not load posts.</p>'; return; }
  if (fresh) list.innerHTML = '';
  postsState.maxMb = data.maxMb;
  $('new-post-btn').disabled = !data.canPost;
  $('posts-note').textContent = data.canPost ? '' : 'Finish your ID check (tap Start matching on Home) to post photos and videos.';
  for (const p of data.posts) list.appendChild(postCard(p));
  if (!list.children.length) list.innerHTML = postsState.mode === 'mine'
    ? '<p class="muted center">You haven\'t posted anything yet.<br>Tap New post to share a photo or video.</p>'
    : '<p class="muted center">No posts yet. Be the first!</p>';
  const more = postsState.mode === 'feed' && data.posts.length === 20;
  $('posts-more').classList.toggle('hidden', !more);
  if (data.posts.length) postsState.before = data.posts[data.posts.length - 1].id;
}

function postMedia(p) {
  const box = document.createElement('div');
  box.className = 'post-media';
  if (p.unlocked && p.media) {
    const el = document.createElement(p.kind === 'video' ? 'video' : 'img');
    el.src = p.media;
    if (p.kind === 'video') { el.controls = true; el.playsInline = true; el.preload = 'metadata'; el.setAttribute('controlslist', 'nodownload'); if (p.preview) el.poster = p.preview; }
    else { el.alt = p.caption || 'Photo'; el.loading = 'lazy'; }
    el.oncontextmenu = e => e.preventDefault();
    box.appendChild(el);
  } else {
    box.classList.add('locked');
    if (p.preview) { const bg = document.createElement('div'); bg.className = 'post-blur'; bg.style.backgroundImage = `url("${p.preview}")`; box.appendChild(bg); }
    const lock = document.createElement('div'); lock.className = 'post-lock';
    lock.innerHTML = '<div class="lock-ic">🔒</div><div class="lock-kind"></div>';
    lock.querySelector('.lock-kind').textContent = p.kind === 'video' ? 'Video' : 'Photo';
    const btn = document.createElement('button'); btn.type = 'button'; btn.className = 'primary unlock-btn';
    btn.textContent = `Unlock for 🪙 ${p.price.toLocaleString()}`;
    btn.onclick = () => unlockPost(p, btn);
    lock.appendChild(btn);
    box.appendChild(lock);
  }
  return box;
}

function postCard(p) {
  const card = document.createElement('article');
  card.className = 'post-card';
  card.dataset.id = p.id;
  const head = document.createElement('div'); head.className = 'post-head';
  const av = document.createElement('button'); av.type = 'button'; av.className = 'avatar sm'; setAvatar(av, p.creator || {});
  const who = document.createElement('button'); who.type = 'button'; who.className = 'post-who';
  who.textContent = p.creator ? `${p.creator.name}${p.creator.age ? ', ' + p.creator.age : ''}` : 'Someone';
  if (p.creator && !p.mine) av.onclick = who.onclick = () => openPosts(p.creator);
  const when = document.createElement('span'); when.className = 'muted small'; when.textContent = timeAgo(p.createdAt);
  head.append(av, who, when);
  if (!p.mine) {
    const rep = document.createElement('button'); rep.type = 'button'; rep.className = 'ghost small-btn post-report'; rep.textContent = 'Report';
    rep.onclick = () => { reportPostId = p.id; reportTarget = null; reportLive = false; $('reason-sfw').classList.add('hidden'); $('report-dialog').returnValue = ''; $('report-dialog').showModal(); };
    head.appendChild(rep);
  }
  card.appendChild(head);
  if (p.status && p.status !== 'live') {
    const st = document.createElement('div'); st.className = 'post-status ' + p.status;
    st.textContent = p.status === 'pending' ? '⏳ Waiting for review. Only you can see it.' : `✕ Not approved${p.note ? ': ' + p.note : ''}`;
    card.appendChild(st);
  }
  if (p.status !== 'declined') card.appendChild(postMedia(p));
  if (p.caption) { const c = document.createElement('p'); c.className = 'post-caption'; c.textContent = p.caption; card.appendChild(c); }
  const foot = document.createElement('div'); foot.className = 'post-foot muted small';
  foot.textContent = p.price ? `🪙 ${p.price.toLocaleString()}${p.unlocked && !p.mine ? ' · Unlocked' : ''}` : 'Free';
  if (p.mine && 'sales' in p) foot.textContent += ` · ${p.sales} ${p.sales === 1 ? 'sale' : 'sales'} · earned 🪙 ${p.earned.toLocaleString()}`;
  if (p.mine) {
    const del = document.createElement('button'); del.type = 'button'; del.className = 'ghost small-btn danger-text'; del.textContent = 'Delete';
    del.onclick = async () => {
      if (!confirm('Delete this post? People who bought it will lose access too.')) return;
      try { await api('DELETE', `/api/posts/${p.id}`); card.remove(); toast('Post deleted.'); } catch (e) { toast(e.message); }
    };
    foot.appendChild(del);
  }
  card.appendChild(foot);
  return card;
}

async function unlockPost(p, btn) {
  if (!confirm(`Unlock this ${p.kind} for ${p.price.toLocaleString()} tokens?`)) return;
  btn.disabled = true;
  try {
    const out = await api('POST', `/api/posts/${p.id}/unlock`);
    setBalance(out.balance);
    const card = btn.closest('.post-card');
    card.replaceWith(postCard(out.post));
    toast('Unlocked 🔓');
  } catch (e) {
    btn.disabled = false;
    if (e.status === 402) { if (confirm("You don't have enough tokens. Buy some now?")) openTokens(); }
    else toast(e.message);
  }
}

// New post: photos are re-encoded as JPEG in the browser (max 2048px; this also strips location data);
// a tiny blurred preview is made from the photo or a video frame, so locked posts show a hint and nothing more.
let postFile = null, postPreviewBlob = null, postImageBlob = null;
const canvasToJpeg = (c, qual) => new Promise(r => c.toBlob(r, 'image/jpeg', qual));
function tinyPreview(src, w, h) {
  const c = document.createElement('canvas');
  const scale = 24 / Math.max(w, h);
  c.width = Math.max(1, Math.round(w * scale)); c.height = Math.max(1, Math.round(h * scale));
  c.getContext('2d').drawImage(src, 0, 0, c.width, c.height);
  return canvasToJpeg(c, 0.6);
}
function resetPostForm() {
  postFile = postPreviewBlob = postImageBlob = null;
  $('post-file').value = ''; $('post-caption').value = ''; $('post-price').value = '0';
  $('post-preview').innerHTML = ''; $('post-preview').classList.add('hidden');
  $('post-pick-text').textContent = '📷 Choose a photo or video';
  document.querySelectorAll('.post-consent').forEach(x => (x.checked = false));
  $('post-error').textContent = ''; $('post-progress').classList.add('hidden');
  updatePostSubmit();
}
function updatePostSubmit() {
  $('post-submit').disabled = !postFile || ![...document.querySelectorAll('.post-consent')].every(x => x.checked);
}
document.querySelectorAll('.post-consent').forEach(x => (x.onchange = updatePostSubmit));
$('new-post-btn').onclick = () => { resetPostForm(); $('post-dialog').showModal(); };
$('post-file').onchange = async () => {
  const f = $('post-file').files[0];
  postFile = postPreviewBlob = postImageBlob = null;
  $('post-error').textContent = '';
  const box = $('post-preview'); box.innerHTML = ''; box.classList.add('hidden');
  if (!f) return updatePostSubmit();
  const isVideo = f.type.startsWith('video/');
  if (!isVideo && !f.type.startsWith('image/')) { $('post-error').textContent = 'Choose a photo or a video.'; return updatePostSubmit(); }
  if (f.size > postsState.maxMb * 1024 * 1024) { $('post-error').textContent = `That file is too big. The limit is ${postsState.maxMb} MB.`; return updatePostSubmit(); }
  const url = URL.createObjectURL(f);
  try {
    if (isVideo) {
      const v = document.createElement('video'); v.src = url; v.muted = true; v.playsInline = true; v.controls = true; v.preload = 'auto';
      await new Promise((ok, bad) => { v.onloadeddata = ok; v.onerror = () => bad(new Error('bad')); });
      v.currentTime = Math.min(1, (v.duration || 2) / 2);
      await new Promise(ok => { v.onseeked = ok; setTimeout(ok, 1500); });
      postPreviewBlob = await tinyPreview(v, v.videoWidth || 16, v.videoHeight || 9);
      box.appendChild(v);
      postFile = f;
    } else {
      const img = new Image(); img.src = url;
      await img.decode();
      const scale = Math.min(1, 2048 / Math.max(img.naturalWidth, img.naturalHeight));
      const c = document.createElement('canvas');
      c.width = Math.round(img.naturalWidth * scale); c.height = Math.round(img.naturalHeight * scale);
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      postImageBlob = await canvasToJpeg(c, 0.88);
      postPreviewBlob = await tinyPreview(img, img.naturalWidth, img.naturalHeight);
      const shown = new Image(); shown.src = URL.createObjectURL(postImageBlob); box.appendChild(shown);
      postFile = f;
    }
    box.classList.remove('hidden');
    $('post-pick-text').textContent = isVideo ? '🎬 Change video' : '📷 Change photo';
  } catch {
    $('post-error').textContent = isVideo ? "That video can't be played here. Try an MP4." : "That photo couldn't be read. Try a JPEG or PNG.";
  }
  updatePostSubmit();
};
$('post-submit').onclick = async () => {
  if (!postFile) return;
  const meta = new TextEncoder().encode(JSON.stringify({ caption: $('post-caption').value, price: Number($('post-price').value) || 0, consent: true }));
  const preview = postPreviewBlob ? new Uint8Array(await postPreviewBlob.arrayBuffer()) : new Uint8Array(0);
  const head = new Uint8Array(4); new DataView(head.buffer).setUint32(0, meta.length);
  const pHead = new Uint8Array(4); new DataView(pHead.buffer).setUint32(0, preview.length);
  const body = new Blob([head, meta, pHead, preview, postImageBlob || postFile]);
  $('post-submit').disabled = true; $('post-error').textContent = '';
  const bar = $('post-progress'); bar.classList.remove('hidden'); bar.firstElementChild.style.width = '0%';
  // XMLHttpRequest so we can show upload progress for big videos.
  const res = await new Promise(resolve => {
    const x = new XMLHttpRequest();
    x.open('POST', '/api/posts');
    x.setRequestHeader('Content-Type', 'application/octet-stream');
    x.upload.onprogress = e => { if (e.lengthComputable) bar.firstElementChild.style.width = `${Math.round(e.loaded / e.total * 100)}%`; };
    x.onload = () => { let d = {}; try { d = JSON.parse(x.responseText); } catch {} resolve({ ok: x.status < 300, data: d, status: x.status }); };
    x.onerror = () => resolve({ ok: false, data: { error: 'Upload failed. Check your connection and try again.' } });
    x.send(body);
  });
  if (!res.ok) {
    bar.classList.add('hidden');
    $('post-error').textContent = res.data.error || (res.status === 413 ? `That file is too big. The limit is ${postsState.maxMb} MB.` : 'Upload failed.');
    return updatePostSubmit();
  }
  $('post-dialog').close();
  toast('Posted! A moderator will review it soon.');
  $('posts-mine-btn').click();
};
