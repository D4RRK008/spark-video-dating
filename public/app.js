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

function ageOf(value) {
  const d = new Date(value), now = new Date();
  let a = now.getFullYear() - d.getFullYear();
  const m = now.getMonth() - d.getMonth();
  if (m < 0 || (m === 0 && now.getDate() < d.getDate())) a--;
  return a;
}

// ---- Startup: are we already logged in? -------------------------------------
(async function init() {
  try {
    me = await api('GET', '/api/me');
    goHome();
  } catch {
    show('auth');
  }
})();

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
    goHome();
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
  show('menu');
  refreshMenu();
}

async function refreshMenu() {
  try {
    const [stats, matches] = await Promise.all([api('GET', '/api/stats'), api('GET', '/api/matches')]);
    $('online-count').textContent = stats.online === 0 ? 'Be the first one in'
      : stats.online === 1 ? '1 person video dating now' : `${stats.online} people video dating now`;
    $('tile-matches-sub').textContent = matches.length
      ? `${matches.length} ${matches.length === 1 ? 'match' : 'matches'}` : 'People who liked you back';
  } catch (ex) {
    if (ex.status === 401) { me = null; setMode('login'); show('auth'); }
  }
}

$('start-btn').onclick = openCategories;
$('tile-profile').onclick = () => openProfile();
$('tile-matches').onclick = openMatches;
$('tile-safety').onclick = () => show('safety');
$('tile-account').onclick = openAccount;
$('tile-tokens').onclick = openTokens;
$('menu-balance').onclick = openTokens;
$('menu-account').onclick = openAccount;
$('profile-back').onclick = () => (me.profileComplete ? openMenu() : null);
document.querySelectorAll('.to-menu').forEach(b => (b.onclick = () => openMenu()));

async function openMatches() {
  show('matches-screen');
  const ul = $('match-list');
  ul.innerHTML = '<li class="muted small">Loading…</li>';
  try {
    const list = await api('GET', '/api/matches');
    ul.innerHTML = '';
    if (!list.length) {
      ul.innerHTML = '<li class="muted small">No matches yet. Start video dating and tap ♥ Like on someone you click with.</li>';
      return;
    }
    for (const m of list) {
      const li = document.createElement('li');
      const when = document.createElement('span');
      when.className = 'when';
      when.textContent = new Date(m.matchedAt.replace(' ', 'T') + 'Z').toLocaleDateString();
      const name = document.createElement('strong');
      name.textContent = `♥ ${m.name}, ${m.age}`;
      const bio = document.createElement('div');
      bio.className = 'muted small';
      bio.textContent = m.bio || '';
      li.append(when, name, bio);
      ul.appendChild(li);
    }
  } catch {
    ul.innerHTML = '<li class="muted small">Could not load matches.</li>';
  }
}

function openAccount() {
  $('acct-email').textContent = me.email;
  $('acct-age').textContent = AGE_LABEL[me.ageCheck] || me.ageCheck;
  $('acct-id').textContent = ID_LABEL[me.idCheck] || me.idCheck;
  $('acct-status').textContent = me.status === 'active' ? 'Active' : me.status[0].toUpperCase() + me.status.slice(1);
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

// Camera -> (age check if needed) -> video
async function startDating() {
  if (!category) return openCategories();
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
  show('profile');
}

$('save').onclick = async () => {
  $('profile-error').textContent = '';
  try {
    me = await api('PUT', '/api/profile', {
      name: $('name').value, gender: $('gender').value, seeking: $('seeking').value,
      minAge: $('minAge').value, maxAge: $('maxAge').value, bio: $('bio').value,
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
  $('cat-chip').textContent = `${category.icon} ${category.name}`;
  $('cat-chip').classList.toggle('explicit', !!category.explicit);
  $('cat-chip').classList.remove('hidden');
  $('reason-sfw').classList.toggle('hidden', !!category.explicit);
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

$('age-back').onclick = () => openMenu();

$('logout').onclick = async () => {
  await api('POST', '/api/logout').catch(() => {});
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
    leaveVideo();
    me = null;
    setMode('signup');
    show('auth');
    toast('Your account has been deleted.');
  } catch (ex) {
    $('delete-error').textContent = ex.message;
  }
};

$('menu-btn').onclick = () => openMenu();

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

  socket.on('connect', () => socket.emit('find', { category: category.id, explicitConsent }));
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

  socket.on('searching', () => searchingUI());

  socket.on('matched', async ({ partner: p, initiator, tipMenu }) => {
    partner = p;
    partnerTipMenu = tipMenu || [];
    $('p-tipmenu').classList.toggle('hidden', !partnerTipMenu.length);
    setCamera(false);
    setInMatch(true);
    $('messages').innerHTML = '';
    addMsg(`You're connected with ${p.name}. Cameras start hidden; show yours when you're ready.`, 'sys');
    $('p-name').textContent = p.name;
    $('p-age').textContent = p.age;
    $('p-bio').textContent = p.bio || '';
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
  socket.on('partner-liked', () => $('liked-badge').classList.remove('hidden'));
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

$('report-btn').onclick = () => $('report-dialog').showModal();
$('report-dialog').addEventListener('close', () => {
  if ($('report-dialog').returnValue !== 'submit') return;
  const reason = document.querySelector('input[name=reason]:checked').value;
  socket.emit('report', reason);
  searchingUI('Reported and blocked. Finding someone new…');
  $('messages').innerHTML = '';
  toast('Thanks. Our moderators will review this.');
});

window.addEventListener('beforeunload', () => localStream?.getTracks().forEach(t => t.stop()));
