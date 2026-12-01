'use strict';

/* ==================== PWA & WEBSITE NOTIFICATIONS ==================== */
let SW_REG = null;
let NOTIF_TIMER = null;

function isIosSafari() {
  const ua = navigator.userAgent || '';
  return /iPhone|iPad|iPod/i.test(ua) && !window.navigator.standalone;
}
function isStandalone() {
  return window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
}

function initPwaAndNotifs() {
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').then(reg => { SW_REG = reg; }).catch(() => {});
  }
  window.addEventListener('beforeinstallprompt', e => {
    e.preventDefault();
    S.installPrompt = e;
    renderInstallHint('#installLoginHint');
    renderInstallHint('#installSideSlot', true);
  });
  window.addEventListener('appinstalled', () => {
    S.installPrompt = null;
    toast('App installed to your home screen');
    renderInstallHint('#installLoginHint');
    renderInstallHint('#installSideSlot', true);
  });
  if (NOTIF_TIMER) clearInterval(NOTIF_TIMER);
  NOTIF_TIMER = setInterval(() => { if (S.me) refreshNotifications(true); }, 30000);
}

function renderInstallHint(sel, compact) {
  const el = document.querySelector(sel);
  if (!el || isStandalone()) { if (el) el.innerHTML = ''; return; }
  if (S.installPrompt) {
    el.innerHTML = `<button type="button" class="bell-btn" onclick="triggerInstallPrompt()">${ico('phone', 16)} ${compact ? 'Install App' : 'Add to Home Screen'}</button>`;
  } else if (isIosSafari()) {
    el.innerHTML = compact
      ? `<button type="button" class="bell-btn" onclick="iosInstallHelp()">${ico('phone', 16)} Install</button>`
      : `<button type="button" class="linkbtn" onclick="iosInstallHelp()">Add this portal to your iPhone Home Screen</button>`;
  } else {
    el.innerHTML = '';
  }
}

async function triggerInstallPrompt() {
  if (!S.installPrompt) return;
  S.installPrompt.prompt();
  await S.installPrompt.userChoice.catch(() => {});
  S.installPrompt = null;
  renderInstallHint('#installLoginHint');
  renderInstallHint('#installSideSlot', true);
}

function iosInstallHelp() {
  openModal('Add to Home Screen', `<p style="margin-bottom:12px">Install <b>${esc(S.pub.schoolName)}</b> on your phone like an app:</p>
    <ol style="padding-left:20px;display:grid;gap:8px;color:#334155">
      <li>Tap the <b>Share</b> button at the bottom of Safari.</li>
      <li>Scroll down and tap <b>Add to Home Screen</b>.</li>
      <li>Tap <b>Add</b> in the top right corner.</li>
    </ol>
    <div class="acts" style="margin-top:16px"><button class="btn" onclick="closeModal()">Got it</button></div>`);
}

function updateNotifBadges() {
  const n = S.notifs.unread || 0;
  document.querySelectorAll('[data-notif-badge]').forEach(el => {
    el.textContent = n > 99 ? '99+' : String(n);
    el.classList.toggle('hide', n <= 0);
  });
}

let PUSH_SYNCED_USER = null;

function urlBase64ToUint8Array(base64String) {
  const pad = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + pad).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(base64);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

async function ensurePushSubscription(askPermission = false) {
  if (!S.me || !('serviceWorker' in navigator) || !('PushManager' in window) || typeof Notification === 'undefined') return false;
  if (Notification.permission === 'default') {
    if (!askPermission) return false;
    const perm = await Notification.requestPermission();
    if (perm !== 'granted') return false;
  } else if (Notification.permission !== 'granted') {
    return false;
  }
  try {
    const reg = SW_REG || await navigator.serviceWorker.ready;
    if (!reg || !reg.pushManager) return false;
    SW_REG = reg;
    let sub = await reg.pushManager.getSubscription();
    if (!sub) {
      const { publicKey } = await api('GET', '/api/push/vapid-key');
      if (!publicKey) return false;
      sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(publicKey)
      });
    }
    const json = sub.toJSON();
    if (json && json.endpoint && json.keys && json.keys.p256dh && json.keys.auth) {
      await api('POST', '/api/push/subscribe', { endpoint: json.endpoint, keys: json.keys });
      PUSH_SYNCED_USER = S.me.id;
      return true;
    }
  } catch { /* ignore push subscription errors (e.g. insecure origin) */ }
  return false;
}

async function unsubscribePush() {
  PUSH_SYNCED_USER = null;
  if (!('serviceWorker' in navigator)) return;
  try {
    const reg = SW_REG || await navigator.serviceWorker.ready;
    const sub = reg && reg.pushManager ? await reg.pushManager.getSubscription() : null;
    if (sub) {
      await api('POST', '/api/push/unsubscribe', { endpoint: sub.endpoint }).catch(() => {});
      await sub.unsubscribe().catch(() => {});
    }
  } catch { /* ignore */ }
}

function showBrowserNotif(item) {
  if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
  const opts = { body: item.body, icon: '/icon-192.png', badge: '/icon-192.png', tag: 'portal-' + item.id, data: { url: item.link ? '/' + item.link : '/' } };
  if (SW_REG && SW_REG.showNotification) {
    SW_REG.showNotification(item.title, opts).catch(() => { try { new Notification(item.title, opts); } catch {} });
  } else {
    try { new Notification(item.title, opts); } catch {}
  }
}

async function refreshNotifications(notifyNew = false) {
  if (!S.me) return;
  if (PUSH_SYNCED_USER !== S.me.id && typeof Notification !== 'undefined' && Notification.permission === 'granted') {
    ensurePushSubscription(false);
  }
  try {
    const d = await api('GET', '/api/notifications?limit=30');
    const storageKey = `notif_seen_${location.host}_${S.me.id}`;
    const prevMax = Number(localStorage.getItem(storageKey) || 0);
    const maxId = d.items.reduce((m, x) => Math.max(m, x.id), 0);
    if (notifyNew && prevMax > 0) {
      const fresh = d.items.filter(x => !x.is_read && x.id > prevMax).slice(0, 3);
      for (const item of fresh) showBrowserNotif(item);
    }
    if (maxId > prevMax) localStorage.setItem(storageKey, String(maxId));
    S.notifs = d;
    updateNotifBadges();
  } catch { /* ignore background polling errors */ }
}

async function requestWebNotifPermission() {
  if (typeof Notification === 'undefined') {
    if (isIosSafari()) return iosInstallHelp();
    return toast('This browser does not support push notifications', true);
  }
  const perm = await Notification.requestPermission();
  if (perm === 'granted') {
    const ok = await ensurePushSubscription(false);
    toast(ok ? 'Push notifications enabled for this device' : 'Website notifications enabled');
    openNotifModal();
  } else {
    toast('Notifications were blocked in your browser settings', true);
  }
}

async function sendTestPush(btn) {
  await withBusy(btn, async () => {
    try {
      await ensurePushSubscription(false);
      await api('POST', '/api/push/test', {});
      toast('Test push notification sent');
    } catch (e) { fail(e); }
  });
}

async function openNotifModal() {
  await refreshNotifications(false);
  const canWeb = typeof Notification !== 'undefined' && 'PushManager' in window;
  const perm = typeof Notification !== 'undefined' ? Notification.permission : 'unsupported';
  let permBanner = '';
  if (isIosSafari() && !isStandalone()) {
    permBanner = `<div class="note info" style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap"><span>To receive push notifications on iPhone/iPad even when closed, first add this portal to your Home Screen.</span><button class="btn sm" onclick="iosInstallHelp()">How to install</button></div>`;
  } else if (perm === 'default') {
    permBanner = `<div class="note info" style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap"><span>Enable push alerts to be notified on your phone when results, announcements, or fee reminders arrive — even when the portal is closed.</span><button class="btn sm" onclick="requestWebNotifPermission()">Enable push alerts</button></div>`;
  } else if (perm === 'denied') {
    permBanner = `<div class="note">Notifications are blocked. Allow notifications for this site in your browser or phone settings to receive alerts.</div>`;
  } else if (perm === 'granted' && canWeb) {
    permBanner = `<div class="note ok" style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap"><span>Push notifications are active on this device (works even when the app is closed).</span><button class="btn ghost sm" onclick="sendTestPush(this)">Send test</button></div>`;
  }
  const listHtml = S.notifs.items.length
    ? `<div class="tablebox">${S.notifs.items.map(n => `<div class="notif-item ${n.is_read ? '' : 'unread'}">
        <div style="flex:1">
          <div><b>${esc(n.title)}</b> ${n.is_read ? '' : '<span class="pill ok">new</span>'}</div>
          <div style="font-size:13.5px;color:#334155;margin:2px 0">${esc(n.body)}</div>
          <small class="muted">${fdate(n.created_at)}</small>
        </div>
        ${n.link ? `<button class="btn ghost sm" onclick="openNotifLink(${n.id},'${esc(n.link)}')">Open</button>` : (!n.is_read ? `<button class="btn ghost sm" onclick="markNotifRead(${n.id})">Read</button>` : '')}
      </div>`).join('')}</div>`
    : '<div class="empty">No notifications yet.</div>';
  openModal('Notifications', `${permBanner}
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px">
      <span class="muted">${S.notifs.unread} unread</span>
      ${S.notifs.unread ? '<button class="btn ghost sm" onclick="markAllNotifsRead()">Mark all read</button>' : ''}
    </div>${listHtml}`);
}

async function markNotifRead(id) {
  try { await api('POST', '/api/notifications/read', { id }); await openNotifModal(); } catch (e) { fail(e); }
}
async function markAllNotifsRead() {
  try { await api('POST', '/api/notifications/read', { all: true }); await openNotifModal(); } catch (e) { fail(e); }
}
async function openNotifLink(id, link) {
  try { await api('POST', '/api/notifications/read', { id }); await refreshNotifications(false); } catch {}
  closeModal();
  location.hash = link;
}

/* ==================== FORGOT PASSWORD REQUEST ==================== */
function forgotPasswordModal() {
  openModal('Request a password reset', `<form id="fpr" onsubmit="return false">
    <p style="margin-bottom:12px;color:var(--muted)">Enter your username so the school administrator can reset your password for you.</p>
    ${field('Username *', inp('username', '', 'text', 'autocapitalize="none" autofocus'))}
    ${field('Note (optional)', inp('note', '', 'text', 'maxlength="300" placeholder="e.g. Parent of Chidi Obi (JSS 1)"'))}
    <div class="err" id="fprerr"></div>
    <div class="acts"><button class="btn" onclick="submitPwReq(this)">Send request</button><button class="btn ghost" onclick="closeModal()">Cancel</button></div>
  </form>`);
}
async function submitPwReq(btn) {
  await withBusy(btn, async () => {
    $('#fprerr').textContent = '';
    try {
      const r = await api('POST', '/api/password-requests', fd('#fpr'));
      closeModal();
      toast(r.message);
    } catch (e) { $('#fprerr').textContent = e.message; }
  });
}

/* ==================== ANNOUNCEMENTS ==================== */
async function renderAnnouncementsBox(sel) {
  const el = document.querySelector(sel);
  if (!el) return;
  try {
    const list = await api('GET', '/api/announcements');
    if (!list.length) { el.innerHTML = ''; return; }
    el.innerHTML = `<div class="card"><h3>Announcements</h3>${list.slice(0, 4).map(a => `<div class="ann-item ${a.pinned ? 'pin' : ''}">
      <h4>${a.pinned ? '<span class="pill wait">Pinned</span>' : ''}${esc(a.title)}</h4>
      <p>${esc(a.body)}</p>
      <small>${fdate(a.created_at)}${a.audience !== 'all' ? ` · ${esc(a.audience === 'class' ? (a.class_name || 'Class') : a.audience)}` : ''}</small>
    </div>`).join('')}</div>`;
  } catch { el.innerHTML = ''; }
}

async function pAnnouncements() {
  const [list, classes] = await Promise.all([api('GET', '/api/announcements'), api('GET', '/api/classes')]);
  V().innerHTML = `${head('Announcements', '<button class="btn" onclick="announcementForm()">+ Post announcement</button>', 'Broadcast updates to teachers, parents, students or a specific class. Everyone notified also gets an alert.')}
  <div id="annlist">${list.length ? list.map(a => `<div class="ann-item ${a.pinned ? 'pin' : ''}">
    <div style="display:flex;justify-content:space-between;gap:10px;align-items:flex-start">
      <div><h4>${a.pinned ? '<span class="pill wait">Pinned</span>' : ''}${esc(a.title)}</h4>
      <small>Audience: <b>${esc(a.audience === 'class' ? (a.class_name || 'Class') : a.audience)}</b> · ${fdate(a.created_at)}</small></div>
      <button class="btn danger sm" onclick="delAnnouncement(${a.id})">Delete</button>
    </div>
    <p style="margin-top:6px">${esc(a.body)}</p>
  </div>`).join('') : '<div class="card"><div class="empty">No announcements yet.</div></div>'}</div>`;
  window._ANN_CLASSES = classes;
}

function announcementForm() {
  const classes = window._ANN_CLASSES || [];
  openModal('Post announcement', `<form id="annf" onsubmit="return false">
    ${field('Title *', inp('title', '', 'text', 'maxlength="140"'))}
    ${field('Message *', '<textarea name="body" rows="4" maxlength="2000"></textarea>')}
    <div class="grid2">
      ${field('Audience', `<select name="audience" onchange="$('#annClsWrap').classList.toggle('hide',this.value!=='class')">
        <option value="all">Everyone</option><option value="parents">Parents only</option><option value="teachers">Teachers only</option><option value="students">Students only</option><option value="class">Specific class</option>
      </select>`)}
      <div id="annClsWrap" class="hide">${field('Class', `<select name="class_id">${opts(classes, '', c => c.name, 'Choose class')}</select>`)}</div>
    </div>
    <label class="check"><input type="checkbox" name="pinned"> Pin to top</label>
    <div class="acts"><button class="btn" onclick="saveAnnouncement(this)">Post &amp; notify</button><button class="btn ghost" onclick="closeModal()">Cancel</button></div>
  </form>`);
}
async function saveAnnouncement(btn) {
  await withBusy(btn, async () => {
    try { await api('POST', '/api/announcements', fd('#annf')); closeModal(); toast('Announcement posted'); pAnnouncements(); } catch (e) { fail(e); }
  });
}
async function delAnnouncement(id) {
  if (!confirm('Delete this announcement?')) return;
  try { await api('DELETE', '/api/announcements/' + id); toast('Deleted'); pAnnouncements(); } catch (e) { fail(e); }
}

/* ==================== CSV HELPERS + BULK STUDENT IMPORT ==================== */
function csvCell(v) {
  let s = String(v ?? '');
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  if (/[",\r\n]/.test(s)) s = '"' + s.replace(/"/g, '""') + '"';
  return s;
}
function csvDownload(filename, headers, rows) {
  const lines = [headers.map(csvCell).join(','), ...rows.map(r => r.map(csvCell).join(','))];
  const blob = new Blob(['\uFEFF' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 500);
}

function parseCsvClient(text) {
  const rows = []; let row = [], cur = '', inQ = false;
  const s = String(text || '').replace(/^\uFEFF/, '');
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inQ) {
      if (ch === '"' && s[i + 1] === '"') { cur += '"'; i++; }
      else if (ch === '"') inQ = false;
      else cur += ch;
    } else if (ch === '"') inQ = true;
    else if (ch === ',') { row.push(cur.trim()); cur = ''; }
    else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && s[i + 1] === '\n') i++;
      row.push(cur.trim()); if (row.some(c => c !== '')) rows.push(row); row = []; cur = '';
    } else cur += ch;
  }
  row.push(cur.trim()); if (row.some(c => c !== '')) rows.push(row);
  return rows;
}

function downloadSampleCsv() {
  csvDownload('students-sample.csv',
    ['first_name', 'last_name', 'gender', 'dob', 'class_name', 'admission_no', 'parent_name', 'parent_phone', 'parent_email'],
    [['Amina', 'Bello', 'Female', '2014-05-12', 'JSS 1', '', 'Alhaji Bello', '08012345678', 'bello@example.com'],
     ['Tobi', 'Adeyemi', 'Male', '2014-08-20', 'JSS 1', '', 'Mrs Adeyemi', '08098765432', '']]);
}

function importStudentsModal() {
  openModal('Import students from CSV', `<p style="margin-bottom:10px;color:var(--muted)">Upload a CSV file or paste rows below. Required columns: <b>first_name, last_name, class_name</b>. Optional: <b>gender, dob, admission_no, parent_name, parent_phone, parent_email</b>.</p>
    <div style="margin-bottom:12px"><button type="button" class="btn ghost sm" onclick="downloadSampleCsv()">Download sample CSV</button></div>
    ${field('Choose CSV file', '<input type="file" id="csvFile" accept=".csv,text/csv">')}
    ${field('Or paste CSV text', '<textarea id="csvText" rows="6" placeholder="first_name,last_name,gender,class_name,parent_name,parent_phone&#10;Chidi,Obi,Male,JSS 1,Mrs Ada Obi,08012345678"></textarea>')}
    <label class="check"><input type="checkbox" id="csvLogins" checked> Automatically create student &amp; parent logins</label>
    <div id="csvPreview" style="margin-bottom:10px"></div>
    <div class="acts"><button class="btn ghost" type="button" onclick="previewCsvImport()">Preview</button><button class="btn" type="button" onclick="runCsvImport(this)">Import students</button><button class="btn ghost" type="button" onclick="closeModal()">Cancel</button></div>`, true);
  $('#csvFile').onchange = async e => {
    const f = e.target.files[0]; if (!f) return;
    $('#csvText').value = await f.text();
    previewCsvImport();
  };
}

function parsedCsvObjects() {
  const matrix = parseCsvClient($('#csvText').value);
  if (matrix.length < 2) return [];
  const headers = matrix[0].map(h => h.toLowerCase().replace(/\s+/g, '_'));
  return matrix.slice(1).map(cols => {
    const o = {};
    headers.forEach((h, i) => { o[h] = cols[i] ?? ''; });
    return o;
  });
}

function previewCsvImport() {
  const rows = parsedCsvObjects();
  if (!rows.length) { $('#csvPreview').innerHTML = '<div class="note">Include a header row and at least one student row.</div>'; return; }
  $('#csvPreview').innerHTML = `<p class="muted" style="margin-bottom:6px">Ready to import <b>${rows.length}</b> student(s). Showing first 5:</p>` +
    table(['First name', 'Last name', 'Class', 'Parent'], rows.slice(0, 5).map(r => `<tr><td>${esc(r.first_name)}</td><td>${esc(r.last_name)}</td><td>${esc(r.class_name || r.class)}</td><td>${esc(r.parent_name || '–')}</td></tr>`), '');
}

async function runCsvImport(btn) {
  const rows = parsedCsvObjects();
  if (!rows.length) return toast('Paste or upload a valid CSV first', true);
  await withBusy(btn, async () => {
    try {
      const r = await api('POST', '/api/students/import', { rows, create_logins: $('#csvLogins').checked });
      closeModal();
      toast(`Imported ${r.imported} students`);
      if (r.credentials && r.credentials.length) showCreds(r.credentials, `Created ${r.credentials.length} login(s)`);
      loadStudents();
    } catch (e) { fail(e); }
  });
}

function exportStudentsCsv() {
  if (!LAST_STUDENTS.length) return toast('No students to export', true);
  csvDownload('students.csv', ['Admission No', 'Last Name', 'First Name', 'Gender', 'DOB', 'Class', 'Parent', 'Status', 'Username'],
    LAST_STUDENTS.map(s => [s.admission_no, s.last_name, s.first_name, s.gender || '', s.dob || '', s.class_name || '', s.parent_name || '', s.status, s.username || '']));
}

/* ==================== REMARKS, ATTENDANCE & AFFECTIVE SKILLS ==================== */
const SKILL_NAMES = ['Punctuality', 'Neatness', 'Conduct', 'Attentiveness', 'Cooperation'];
let RM_CTX = null;

async function pRemarks() {
  const isAdmin = S.me.role === 'admin';
  const [classes, pub] = await Promise.all([
    isAdmin ? api('GET', '/api/classes') : api('GET', '/api/my/assignments'),
    api('GET', '/api/public')
  ]);
  S.pub = pub;
  const classList = isAdmin ? classes : [...new Map(classes.map(a => [a.class_id, { id: a.class_id, name: a.class_name }])).values()];
  if (!classList.length) {
    V().innerHTML = `${head('Attendance & Remarks')}<div class="note">No classes are assigned yet.</div>`;
    return;
  }
  const terms = isAdmin ? [1, 2, 3] : [1, 2, 3].filter(t => t <= +pub.term);
  V().innerHTML = `${head(isAdmin ? 'Remarks & Attendance' : 'Attendance & Remarks', '', `Session ${esc(pub.session)}. Record attendance, conduct skills (1–5), and ${isAdmin ? 'teacher/principal' : 'class teacher'} comments.`)}
  <div class="toolbar">
    ${field('Class', `<select id="rmc">${opts(classList, '', c => c.name)}</select>`)}
    ${field('Term', `<select id="rmt">${terms.map(t => `<option value="${t}"${t === +pub.term ? ' selected' : ''}>Term ${t}</option>`).join('')}</select>`)}
    <button class="btn" onclick="loadRemarks()">Open</button>
  </div>
  <div id="rmsheet"></div>`;
}

async function loadRemarks() {
  const cid = +$('#rmc').value, term = +$('#rmt').value;
  try {
    const d = await api('GET', `/api/remarks?class_id=${cid}&session=${encodeURIComponent(S.pub.session)}&term=${term}`);
    RM_CTX = { cid, term, session: d.session, isAdmin: S.me.role === 'admin' };
    $('#rmsheet').innerHTML = !d.students.length
      ? '<div class="tablebox"><div class="empty">No active students in this class.</div></div>'
      : `<div style="margin-bottom:10px;display:flex;gap:8px;align-items:center;flex-wrap:wrap">
          <input type="number" id="bulkOpened" min="0" max="366" placeholder="Days opened" style="width:140px">
          <button type="button" class="btn ghost sm" onclick="fillTimesOpened()">Set days opened for all</button>
        </div>
        <div class="tablebox" style="margin-bottom:14px"><table><thead><tr>
          <th>Student</th><th>Opened</th><th>Present</th><th>Skills (1–5)</th><th>Teacher's remark</th>${RM_CTX.isAdmin ? "<th>Principal's remark</th>" : ''}
        </tr></thead><tbody>
        ${d.students.map(s => `<tr data-id="${s.id}">
          <td><b>${esc(s.last_name)}</b> ${esc(s.first_name)}<br><small class="muted">${esc(s.admission_no)}</small></td>
          <td><input class="gin rm-open" type="number" min="0" max="366" value="${s.times_opened ?? ''}"></td>
          <td><input class="gin rm-pres" type="number" min="0" max="366" value="${s.times_present ?? ''}"></td>
          <td><div class="skills-grid" style="min-width:210px">${SKILL_NAMES.map(k => `<label style="font-size:11.5px;color:var(--muted)">${esc(k)}<select class="rm-sk" data-k="${esc(k)}" style="padding:4px 6px;font-size:13px"><option value="">–</option>${[5, 4, 3, 2, 1].map(n => `<option value="${n}"${String(s.skills?.[k]) === String(n) ? ' selected' : ''}>${n}</option>`).join('')}</select></label>`).join('')}</div></td>
          <td><input type="text" class="rm-tc" value="${esc(s.teacher_comment || '')}" maxlength="300" style="min-width:180px" placeholder="Teacher comment…"></td>
          ${RM_CTX.isAdmin ? `<td><input type="text" class="rm-pc" value="${esc(s.principal_comment || '')}" maxlength="300" style="min-width:180px" placeholder="Principal comment…"></td>` : ''}
        </tr>`).join('')}
        </tbody></table></div>
        <button class="btn alt" onclick="saveRemarks(this)">Save remarks &amp; attendance</button>`;
  } catch (e) { fail(e); }
}
function fillTimesOpened() {
  const v = $('#bulkOpened').value;
  document.querySelectorAll('#rmsheet .rm-open').forEach(i => { i.value = v; });
}
async function saveRemarks(btn) {
  await withBusy(btn, async () => {
    const rows = [...document.querySelectorAll('#rmsheet tbody tr')].map(tr => {
      const skills = {};
      tr.querySelectorAll('.rm-sk').forEach(sel => { if (sel.value) skills[sel.dataset.k] = +sel.value; });
      const row = {
        student_id: +tr.dataset.id,
        times_opened: tr.querySelector('.rm-open').value,
        times_present: tr.querySelector('.rm-pres').value,
        teacher_comment: tr.querySelector('.rm-tc').value,
        skills
      };
      if (RM_CTX.isAdmin) row.principal_comment = tr.querySelector('.rm-pc').value;
      return row;
    });
    try {
      const r = await api('PUT', '/api/remarks', { class_id: RM_CTX.cid, session: RM_CTX.session, term: RM_CTX.term, rows });
      toast(`Saved remarks for ${r.saved} students`);
    } catch (e) { fail(e); }
  });
}

/* ==================== RESULT PUBLISHING & BROADSHEET ==================== */
let LAST_BROADSHEET = null;
async function loadReleaseBar() {
  const bar = $('#relbar'); if (!bar) return;
  const c = $('#rc')?.value, sess = $('#rs')?.value, t = $('#rt')?.value;
  if (!c) { bar.innerHTML = ''; return; }
  try {
    const list = await api('GET', `/api/results/releases?session=${encodeURIComponent(sess)}&term=${t}`);
    const rel = list.find(x => String(x.class_id) === String(c));
    if (!rel) { bar.innerHTML = ''; return; }
    const pub = !!rel.published;
    bar.innerHTML = `<div class="note ${pub ? 'info' : ''}" style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap">
      <span>${pub ? `<b>Published</b> for parents and students (${fdate(rel.published_at)})` : '<b>Not published yet.</b> Parents and students cannot see these results until you publish them.'}</span>
      <button class="btn ${pub ? 'ghost' : ''} sm" onclick="togglePublish(${c},${!pub})">${pub ? 'Unpublish' : 'Publish results'}</button>
    </div>`;
  } catch { bar.innerHTML = ''; }
}
async function togglePublish(cid, published) {
  try {
    await api('POST', '/api/results/publish', { class_id: cid, session: $('#rs').value, term: +$('#rt').value, published });
    toast(published ? 'Results published & families notified' : 'Results unpublished');
    loadReleaseBar();
  } catch (e) { fail(e); }
}
async function publishAllResults() {
  const sess = $('#rs')?.value || S.pub.session, t = +($('#rt')?.value || S.pub.term);
  if (!confirm(`Publish Term ${t} (${sess}) results for ALL classes? Parents and students will be notified.`)) return;
  try {
    await api('POST', '/api/results/publish', { class_id: 'all', session: sess, term: t, published: true });
    toast('All classes published');
    loadReleaseBar();
  } catch (e) { fail(e); }
}

async function loadBroadsheet() {
  const c = $('#rc').value; if (!c) return toast('Choose a class', true);
  try {
    await loadReleaseBar();
    const b = await api('GET', `/api/results/broadsheet/${c}?session=${encodeURIComponent($('#rs').value)}&term=${$('#rt').value}`);
    LAST_BROADSHEET = b;
    if (!b.rows.length) { $('#rlist').innerHTML = '<div class="tablebox"><div class="empty">No grades recorded for this class, session and term yet.</div></div>'; return; }
    const html = `<div style="margin-bottom:12px;display:flex;gap:10px;flex-wrap:wrap">
      <button class="btn alt" onclick="printBroadsheet()">Print broadsheet</button>
      <button class="btn ghost" onclick="exportBroadsheetCsv()">Export CSV</button>
    </div>
    <div class="tablebox"><table><thead><tr><th>Pos</th><th>Adm. no</th><th>Name</th>${b.subjects.map(s => `<th class="num">${esc(s)}</th>`).join('')}<th class="num">Total</th><th class="num">Avg</th><th class="num">Grade</th></tr></thead>
    <tbody>${b.rows.map(r => `<tr><td>${r.position || '–'}</td><td>${esc(r.student.admission_no)}</td><td><b>${esc(r.student.last_name)}</b> ${esc(r.student.first_name)}</td>${b.subjects.map(s => `<td class="num">${fmt(r.scores[s])}</td>`).join('')}<td class="num"><b>${fmt(r.total)}</b></td><td class="num">${fmt(r.average)}</td><td class="num">${esc(r.grade || '–')}</td></tr>`).join('')}</tbody></table></div>`;
    $('#rlist').innerHTML = html;
  } catch (e) { fail(e); }
}
function printBroadsheet() {
  const b = LAST_BROADSHEET; if (!b) return;
  printHTML(`<div class="sheet"><div class="sh-head">${logoHTML()}<div><h2>${esc(S.pub.schoolName)}</h2><p>${esc(b.class_name)} Broadsheet · ${esc(b.session)} · Term ${b.term}</p></div></div>
  <table><thead><tr><th>Pos</th><th>Adm. no</th><th>Name</th>${b.subjects.map(s => `<th class="num">${esc(s)}</th>`).join('')}<th class="num">Total</th><th class="num">Avg</th><th class="num">Grade</th></tr></thead>
  <tbody>${b.rows.map(r => `<tr><td>${r.position || '–'}</td><td>${esc(r.student.admission_no)}</td><td><b>${esc(r.student.last_name)}</b> ${esc(r.student.first_name)}</td>${b.subjects.map(s => `<td class="num">${fmt(r.scores[s])}</td>`).join('')}<td class="num"><b>${fmt(r.total)}</b></td><td class="num">${fmt(r.average)}</td><td class="num">${esc(r.grade || '–')}</td></tr>`).join('')}</tbody></table></div>`);
}
function exportBroadsheetCsv() {
  const b = LAST_BROADSHEET; if (!b) return;
  csvDownload(`broadsheet-${b.class_name}-T${b.term}.csv`,
    ['Position', 'Admission No', 'Last Name', 'First Name', ...b.subjects, 'Total', 'Average', 'Grade'],
    b.rows.map(r => [r.position || '', r.student.admission_no, r.student.last_name, r.student.first_name, ...b.subjects.map(s => r.scores[s] ?? ''), r.total, r.average, r.grade || '']));
}

/* ==================== FEE SUMMARY, TEMPLATES, WAIVERS & INVOICE ==================== */
async function loadFeeSummary() {
  const box = $('#feeSummary'); if (!box) return;
  try {
    const qs = new URLSearchParams({ session: FS.session, ...(FS.class_id ? { class_id: FS.class_id } : {}) });
    const s = await api('GET', '/api/fees/summary?' + qs);
    const rate = s.net_total > 0 ? Math.round((s.collected / s.net_total) * 100) : 0;
    box.innerHTML = `<div class="fstats" style="margin-bottom:14px">
      <div>Net expected (${s.student_count} students)<b>${naira(s.net_total)}</b></div>
      <div>Collected (${rate}%)<b class="done">${naira(s.collected)}</b></div>
      <div>Pending review (${s.pending_count})<b>${naira(s.pending_amount)}</b></div>
      <div>Outstanding balance<b class="${s.outstanding > 0 ? 'due' : 'done'}">${naira(s.outstanding)}</b></div>
    </div>`;
  } catch { box.innerHTML = ''; }
}

async function feeTemplatesModal() {
  try {
    const [tpls, classes] = await Promise.all([api('GET', `/api/fees/templates?session=${encodeURIComponent(FS.session)}`), api('GET', '/api/classes')]);
    openModal(`Fee templates (${FS.session})`, `<p style="margin-bottom:12px;color:var(--muted)">Templates automatically attach fees when new students are registered in a class.</p>
      ${tpls.length ? `<div class="tablebox" style="margin-bottom:14px"><table><thead><tr><th>Class</th><th>Fee</th><th>Amount</th><th>Auto</th><th></th></tr></thead><tbody>
      ${tpls.map(t => `<tr><td>${esc(t.class_name)}</td><td>${esc(t.title)} <span class="pill">${TERMN[t.term]}</span>${t.due_date ? ` <small class="muted">· Due ${fdate(t.due_date)}</small>` : ''}</td><td><b>${naira(t.amount)}</b></td><td>${t.auto_apply ? 'Yes' : 'No'}</td>
        <td class="row-actions"><button class="btn ghost sm" onclick="applyFeeTemplate(${t.id})">Apply now</button><button class="btn danger sm" onclick="delFeeTemplate(${t.id})">Delete</button></td></tr>`).join('')}
      </tbody></table></div>` : '<p class="muted" style="margin-bottom:12px">No templates for this session yet.</p>'}
      <form id="ftf" onsubmit="return false">
        <div class="grid2">${field('Class *', `<select name="class_id">${opts(classes, FS.class_id, c => c.name, 'Choose class')}</select>`)}${field('Term', `<select name="term">${TERMN.map((t, i) => `<option value="${i}">${t}</option>`).join('')}</select>`)}</div>
        <div class="grid2">${field('Fee name *', inp('title', '', 'text', 'placeholder="e.g. Tuition"'))}${field('Amount (₦) *', inp('amount', '', 'number', 'min="1" step="0.01"'))}</div>
        ${field('Due date (optional)', inp('due_date', '', 'date'))}
        <label class="check"><input type="checkbox" name="auto_apply" checked> Auto-apply to newly registered students in this class</label>
        <label class="check"><input type="checkbox" name="apply_existing" checked> Also apply to existing active students who don't have it yet</label>
        <div class="acts"><button class="btn" onclick="saveFeeTemplate(this)">Save template</button><button class="btn ghost" onclick="closeModal()">Close</button></div>
      </form>`, true);
  } catch (e) { fail(e); }
}
async function saveFeeTemplate(btn) {
  await withBusy(btn, async () => {
    const d = fd('#ftf'); d.session = FS.session;
    try { const r = await api('POST', '/api/fees/templates', d); toast(`Template saved${r.applied ? ` (applied to ${r.applied} students)` : ''}`); feeTemplatesModal(); loadFees(); } catch (e) { fail(e); }
  });
}
async function applyFeeTemplate(id) {
  try { const r = await api('POST', `/api/fees/templates/${id}/apply`, {}); toast(`Applied to ${r.applied} student(s)`); loadFees(); } catch (e) { fail(e); }
}
async function delFeeTemplate(id) {
  try { await api('DELETE', `/api/fees/templates/${id}`); feeTemplatesModal(); } catch (e) { fail(e); }
}

function addWaiverForm(sid) {
  openModal('Add discount / waiver', `<form id="wf" onsubmit="return false">
    <p style="margin-bottom:12px">Outstanding balance: <b>${naira(Math.max(FM.balance, 0))}</b></p>
    <div class="grid2">${field('Discount name *', inp('title', '', 'text', 'placeholder="e.g. Sibling discount"'))}${field('Amount (₦) *', inp('amount', '', 'number', 'min="1" step="0.01"'))}</div>
    ${field('Reason (optional)', inp('reason', '', 'text', 'maxlength="300"'))}
    <div class="acts"><button class="btn" onclick="saveWaiver(${sid},this)">Apply discount</button><button class="btn ghost" onclick="studentFees(${sid})">Cancel</button></div>
  </form>`);
}
async function saveWaiver(sid, btn) {
  await withBusy(btn, async () => {
    const d = fd('#wf'); d.student_id = sid; d.session = FS.session;
    try { await api('POST', '/api/fees/waivers', d); toast('Discount applied'); studentFees(sid); loadFees(); } catch (e) { fail(e); }
  });
}
async function delWaiver(id) {
  if (!confirm('Remove this discount?')) return;
  const sid = FM.student.id;
  try { await api('DELETE', `/api/fees/waivers/${id}`); toast('Discount removed'); studentFees(sid); loadFees(); } catch (e) { fail(e); }
}

async function printInvoice(sid) {
  try {
    const [d, acct] = await Promise.all([api('GET', `/api/fees/students/${sid}?session=${encodeURIComponent(FS.session)}`), api('GET', '/api/fees/account')]);
    const P = S.pub, s = d.student;
    printHTML(`<div class="sheet"><div class="sh-head">${logoHTML()}<div><h2>${esc(P.schoolName)}</h2>${P.address ? `<p>${esc(P.address)}</p>` : ''}<p>${[P.phone, P.email].filter(Boolean).map(esc).join(' · ')}</p></div></div>
      <div class="sh-title">School Fees Bill / Reminder</div>
      <div class="sh-info"><div><span>Student:</span> <b>${esc(s.last_name)} ${esc(s.first_name)}</b></div><div><span>Admission no:</span> ${esc(s.admission_no)}</div><div><span>Class:</span> ${esc(s.class_name || '–')}</div><div><span>Session:</span> ${esc(d.session)}</div></div>
      <table><thead><tr><th>Fee item</th><th>Period</th><th class="num">Amount</th></tr></thead><tbody>
      ${d.items.map(it => `<tr><td>${esc(it.title)}</td><td>${TERMN[it.term]}</td><td class="num">${naira(it.amount)}</td></tr>`).join('')}
      ${(d.waiver_items || []).map(w => `<tr><td>Discount: ${esc(w.title)}</td><td>–</td><td class="num">-${naira(w.amount)}</td></tr>`).join('')}
      <tr><td colspan="2"><b>Net fees payable</b></td><td class="num"><b>${naira(d.net_total)}</b></td></tr>
      <tr><td colspan="2">Total paid to date</td><td class="num">${naira(d.paid)}</td></tr>
      <tr><td colspan="2"><b>Balance outstanding</b></td><td class="num"><b>${naira(Math.max(0, d.balance))}</b></td></tr>
      </tbody></table>
      ${acctBox(acct)}
      <div class="sh-sign"><div>Bursar</div><div>Parent / guardian</div></div></div>`);
  } catch (e) { fail(e); }
}

function exportFeesCsv() {
  if (!LAST_FEE_LIST.length) return toast('No fee records to export', true);
  csvDownload(`fees-${FS.session}.csv`,
    ['Admission No', 'Last Name', 'First Name', 'Class', 'Status', 'Gross Fees', 'Waivers', 'Net Fees', 'Paid', 'Balance'],
    LAST_FEE_LIST.map(s => [s.admission_no, s.last_name, s.first_name, s.class_name || '', s.status, s.total, s.waivers || 0, s.net_total, s.paid, s.balance]));
}

async function sendFeeReminderModal() {
  const classes = await api('GET', '/api/classes');
  openModal('Send Fee Reminders', `<form id="frem" onsubmit="return false">
    <p style="margin-bottom:12px;color:var(--muted)">Send a push &amp; in-app fee reminder to parents of students who still have an outstanding balance for <b>${esc(FS.session)}</b>.</p>
    ${field('Target', `<select name="class_id"><option value="">All classes with unpaid fees</option>${classes.map(c => `<option value="${c.id}"${String(FS.class_id) === String(c.id) ? ' selected' : ''}>${esc(c.name)} only</option>`).join('')}</select>`)}
    ${field('Optional note', inp('message', '', 'text', 'maxlength="160" placeholder="e.g. Kindly settle outstanding fees before Friday"'))}
    <div class="err" id="fremerr"></div>
    <div class="acts"><button class="btn" onclick="submitFeeReminder(this)">Send reminders</button><button class="btn ghost" onclick="closeModal()">Cancel</button></div>
  </form>`);
}

async function submitFeeReminder(btn) {
  await withBusy(btn, async () => {
    const d = formData($('#frem'));
    try {
      const res = await api('POST', '/api/fees/remind', {
        session: FS.session,
        ...(d.class_id ? { class_id: +d.class_id } : {}),
        ...(d.message ? { message: d.message } : {})
      });
      closeModal();
      toast(`Fee reminder sent to ${res.notified_parents} parent(s) (${res.reminded_students} student(s))`);
    } catch (e) { $('#fremerr').textContent = e.message; }
  });
}

/* ==================== AUDIT LOG ==================== */
async function pAudit() {
  const rows = await api('GET', '/api/audit?limit=150');
  V().innerHTML = `${head('Audit Log', '', 'Recent sensitive actions inside your school portal.')}
  ${table(['Time (UTC)', 'Actor', 'Action', 'Target', 'Details'], rows.map(r => `<tr><td>${esc(r.created_at)}</td><td><b>${esc(r.actor_name)}</b> <span class="pill">${esc(r.actor_role)}</span></td><td>${esc(r.action)}</td><td>${esc(r.target || '–')}</td><td class="muted">${esc(r.details || '')}</td></tr>`), 'No audit events recorded yet.')}`;
}


/* ==================== DAILY ROLL CALL & ABSENCE ALERTS ==================== */
const ATT = { class_id: '', date: new Date().toISOString().slice(0, 10) };
async function pAttendance() {
  const pub = await api('GET', '/api/public'); S.pub = pub;
  const classes = S.me.role === 'admin'
    ? await api('GET', '/api/classes')
    : (() => {
        const seen = new Map();
        return api('GET', '/api/my/assignments').then(asg => {
          for (const a of asg) if (!seen.has(a.class_id)) seen.set(a.class_id, { id: a.class_id, name: a.class_name });
          return [...seen.values()];
        });
      })();
  const clsList = await classes;
  if (!clsList.length) {
    V().innerHTML = `${head('Daily Roll Call')}<div class="note">No classes available to mark attendance.</div>`;
    return;
  }
  if (!ATT.class_id || !clsList.some(c => String(c.id) === String(ATT.class_id))) ATT.class_id = String(clsList[0].id);
  V().innerHTML = `${head('Daily Roll Call', '<button class="btn ghost sm" onclick="markAllPresent()">Mark all present</button>', 'Mark daily attendance. Marking a student absent immediately sends a push alert to their parent.')}
  <div class="toolbar">
    ${field('Class', `<select onchange="ATT.class_id=this.value;loadDailyAtt()">${clsList.map(c => `<option value="${c.id}"${String(c.id) === String(ATT.class_id) ? ' selected' : ''}>${esc(c.name)}</option>`).join('')}</select>`)}
    ${field('Date', `<input type="date" value="${esc(ATT.date)}" onchange="ATT.date=this.value;loadDailyAtt()">`)}
  </div>
  <div id="attBox"></div>`;
  loadDailyAtt();
}
async function loadDailyAtt() {
  try {
    const d = await api('GET', `/api/attendance/daily?class_id=${ATT.class_id}&date=${encodeURIComponent(ATT.date)}`);
    if (!d.students.length) { $('#attBox').innerHTML = '<div class="empty">No active students in this class.</div>'; return; }
    $('#attBox').innerHTML = `<form id="attf" onsubmit="return false"><div class="tablebox"><table><thead><tr><th>Adm. no</th><th>Student</th><th>Status</th></tr></thead><tbody>
      ${d.students.map(s => `<tr data-sid="${s.id}"><td>${esc(s.admission_no)}</td><td><b>${esc(s.last_name)}</b> ${esc(s.first_name)}</td><td>
        <select name="st_${s.id}">
          <option value="present"${s.status === 'present' ? ' selected' : ''}>Present</option>
          <option value="late"${s.status === 'late' ? ' selected' : ''}>Late</option>
          <option value="absent"${s.status === 'absent' ? ' selected' : ''}>Absent</option>
        </select>
      </td></tr>`).join('')}
    </tbody></table></div>
    <div style="margin-top:12px"><button class="btn" onclick="saveDailyAtt(this)">Save roll call</button></div></form>`;
  } catch (e) { $('#attBox').innerHTML = `<div class="note">${esc(e.message)}</div>`; }
}
function markAllPresent() {
  document.querySelectorAll('#attf select').forEach(sel => { sel.value = 'present'; });
}
async function saveDailyAtt(btn) {
  await withBusy(btn, async () => {
    const rows = [...document.querySelectorAll('#attf tr[data-sid]')].map(tr => ({
      student_id: +tr.dataset.sid,
      status: tr.querySelector('select').value
    }));
    try {
      const r = await api('PUT', '/api/attendance/daily', {
        class_id: +ATT.class_id, date: ATT.date, session: S.pub.session, term: S.pub.term, rows
      });
      toast(`Attendance saved (${r.saved} student(s))${r.alerted_parents ? ` · ${r.alerted_parents} absence alert(s) sent` : ''}`);
    } catch (e) { fail(e); }
  });
}

/* ==================== ACADEMIC CALENDAR & EXAM TIMETABLE ==================== */
async function pCalendar() {
  const isAdmin = S.me.role === 'admin';
  const events = await api('GET', '/api/calendar');
  const kindPill = k => k === 'exam' ? '<span class="pill off">Exam</span>'
    : k === 'pta' ? '<span class="pill wait">PTA</span>'
    : k === 'holiday' ? '<span class="pill ok">Holiday</span>'
    : '<span class="pill">Event</span>';
  V().innerHTML = `${head('Calendar & Exam Timetable', isAdmin ? '<button class="btn" onclick="calendarModal()">+ Add event</button>' : '', 'Upcoming school events, holidays, PTA meetings, and exam dates.')}
  ${events.length ? `<div class="tablebox"><table><thead><tr><th>Date</th><th>Type</th><th>Title &amp; Details</th><th>Audience</th>${isAdmin ? '<th></th>' : ''}</tr></thead><tbody>
    ${events.map(e => `<tr>
      <td style="white-space:nowrap"><b>${fdate(e.event_date)}</b>${e.end_date ? `<br><small class="muted">to ${fdate(e.end_date)}</small>` : ''}</td>
      <td>${kindPill(e.kind)}</td>
      <td><b>${esc(e.title)}</b>${e.details ? `<br><small class="muted">${esc(e.details)}</small>` : ''}</td>
      <td>${e.class_name ? esc(e.class_name) : 'Whole school'}</td>
      ${isAdmin ? `<td><button class="btn danger sm" onclick="delCalendarEvent(${e.id})">Delete</button></td>` : ''}
    </tr>`).join('')}
  </tbody></table></div>` : '<div class="empty">No calendar events or exam dates scheduled yet.</div>'}`;
}
async function calendarModal() {
  const classes = await api('GET', '/api/classes');
  openModal('Add Calendar Event / Exam', `<form id="calf" onsubmit="return false">
    <div class="grid2">${field('Title *', inp('title', '', 'text', 'placeholder="e.g. First Term Mathematics Exam"'))}${field('Type', `<select name="kind"><option value="event">School Event</option><option value="exam">Exam Timetable</option><option value="pta">PTA Meeting</option><option value="holiday">Holiday / Break</option></select>`)}</div>
    <div class="grid2">${field('Start Date *', inp('event_date', new Date().toISOString().slice(0, 10), 'date'))}${field('End Date (optional)', inp('end_date', '', 'date'))}</div>
    ${field('Class (optional)', `<select name="class_id"><option value="">Whole school</option>${classes.map(c => `<option value="${c.id}">${esc(c.name)}</option>`).join('')}</select>`)}
    ${field('Details (optional)', `<textarea name="details" rows="2" maxlength="500" placeholder="Venue, time, or instructions"></textarea>`)}
    <label class="check"><input type="checkbox" name="notify" checked> Send push &amp; in-app notification</label>
    <div class="err" id="calerr"></div>
    <div class="acts"><button class="btn" onclick="saveCalendarEvent(this)">Save event</button><button class="btn ghost" onclick="closeModal()">Cancel</button></div>
  </form>`);
}
async function saveCalendarEvent(btn) {
  await withBusy(btn, async () => {
    const d = formData($('#calf'));
    d.notify = $('#calf [name="notify"]').checked;
    try { await api('POST', '/api/calendar', d); closeModal(); toast('Calendar event added'); pCalendar(); }
    catch (e) { $('#calerr').textContent = e.message; }
  });
}
async function delCalendarEvent(id) {
  if (!confirm('Remove this calendar event?')) return;
  try { await api('DELETE', `/api/calendar/${id}`); toast('Event removed'); pCalendar(); } catch (e) { fail(e); }
}

/* ==================== VISUAL ANALYTICS (SVG CHARTS) ==================== */
async function renderAnalyticsBox(sel, feesOnly = false) {
  const box = document.querySelector(sel);
  if (!box) return;
  try {
    const qs = (typeof FS !== 'undefined' && FS.session) ? `?session=${encodeURIComponent(FS.session)}` : '';
    const d = await api('GET', '/api/analytics' + qs);
    const feeChart = d.fees_by_class.length ? (() => {
      const maxVal = Math.max(1, ...d.fees_by_class.map(x => Math.max(x.net, x.collected)));
      return `<div class="card" style="margin-bottom:14px">
        <h3 style="margin-bottom:4px">Fee Collection by Class (${esc(d.session)})</h3>
        <p class="sub" style="margin-bottom:12px">Green = collected · Grey = net billed</p>
        <div style="display:grid;gap:10px">
          ${d.fees_by_class.map(c => {
            const wNet = Math.round((c.net / maxVal) * 100);
            const wCol = Math.round((c.collected / maxVal) * 100);
            const pct = c.net > 0 ? Math.min(100, Math.round((c.collected / c.net) * 100)) : 0;
            return `<div>
              <div style="display:flex;justify-content:space-between;font-size:13px;margin-bottom:4px">
                <b>${esc(c.class_name)}</b>
                <span>${naira(c.collected)} / ${naira(c.net)} (${pct}%)</span>
              </div>
              <svg width="100%" height="14" style="display:block;border-radius:6px;background:#f1f5f9">
                <rect x="0" y="0" width="${wNet}%" height="14" rx="6" fill="#cbd5e1"/>
                <rect x="0" y="0" width="${wCol}%" height="14" rx="6" fill="#0f766e"/>
              </svg>
            </div>`;
          }).join('')}
        </div>
      </div>`;
    })() : '';

    const subjChart = (!feesOnly && d.subjects.length) ? `<div class="card" style="margin-bottom:14px">
      <h3 style="margin-bottom:4px">Subject Performance (${esc(d.session)} · Term ${esc(d.term)})</h3>
      <p class="sub" style="margin-bottom:12px">Average score and pass rate (&ge; 40%)</p>
      <div style="display:grid;gap:10px">
        ${d.subjects.slice(0, 10).map(s => `<div>
          <div style="display:flex;justify-content:space-between;font-size:13px;margin-bottom:4px">
            <b>${esc(s.subject)}</b>
            <span>Avg ${s.avg_score}% · Pass ${s.pass_rate}% (${s.count})</span>
          </div>
          <svg width="100%" height="12" style="display:block;border-radius:6px;background:#f1f5f9">
            <rect x="0" y="0" width="${Math.min(100, Math.round(s.avg_score))}%" height="12" rx="6" fill="${s.avg_score >= 50 ? '#2563eb' : '#d97706'}"/>
          </svg>
        </div>`).join('')}
      </div>
    </div>` : '';

    const attHtml = (!feesOnly && d.attendance && d.attendance.total > 0) ? `<div class="card" style="margin-bottom:14px">
      <h3 style="margin-bottom:8px">Daily Attendance Summary (Term ${esc(d.term)})</h3>
      <div class="fstats" style="margin:0">
        <div>Present<b class="done">${d.attendance.present}</b></div>
        <div>Late<b>${d.attendance.late}</b></div>
        <div>Absent<b class="due">${d.attendance.absent}</b></div>
        <div>Attendance rate<b>${Math.round(((d.attendance.present + d.attendance.late) / d.attendance.total) * 100)}%</b></div>
      </div>
    </div>` : '';

    box.innerHTML = feeChart + subjChart + attHtml;
  } catch { box.innerHTML = ''; }
}

/* ==================== TWO-WAY PARENT INQUIRIES ==================== */
async function pInquiries() {
  const isParent = S.me.role === 'parent';
  const rows = await api('GET', '/api/inquiries');
  V().innerHTML = `${head(isParent ? 'Inquiries & Support' : 'Parent Inquiries', isParent ? '<button class="btn" onclick="newInquiryModal()">+ New inquiry</button>' : '', isParent ? 'Send a message to the school office or bursar.' : 'Reply to parent messages and fee inquiries.')}
  ${rows.length ? `<div class="tablebox"><table><thead><tr><th>Subject</th>${isParent ? '' : '<th>Parent</th>'}<th>Category</th><th>Status</th><th>Last message</th><th></th></tr></thead><tbody>
    ${rows.map(r => `<tr>
      <td><b>${esc(r.subject)}</b><br><small class="muted">${r.msg_count} message(s)</small></td>
      ${isParent ? '' : `<td>${esc(r.parent_name)}</td>`}
      <td><span class="pill">${esc(r.category)}</span></td>
      <td><span class="pill ${r.status === 'open' ? 'ok' : 'off'}">${esc(r.status)}</span></td>
      <td class="muted">${esc((r.last_message || '').slice(0, 70))}</td>
      <td><button class="btn ghost sm" onclick="openInquiryThread(${r.id})">Open</button></td>
    </tr>`).join('')}
  </tbody></table></div>` : '<div class="empty">No inquiries yet.</div>'}`;
}
function newInquiryModal() {
  openModal('New Inquiry', `<form id="inqf" onsubmit="return false">
    ${field('Topic', `<select name="category"><option value="fees">School Fees &amp; Receipts</option><option value="academics">Academics &amp; Results</option><option value="general">General</option></select>`)}
    ${field('Subject *', inp('subject', '', 'text', 'maxlength="140" placeholder="e.g. Question about Term 2 tuition"'))}
    ${field('Message *', `<textarea name="message" rows="4" maxlength="1500" placeholder="Write your message to the school..."></textarea>`)}
    <div class="err" id="inqerr"></div>
    <div class="acts"><button class="btn" onclick="submitInquiry(this)">Send message</button><button class="btn ghost" onclick="closeModal()">Cancel</button></div>
  </form>`);
}
async function submitInquiry(btn) {
  await withBusy(btn, async () => {
    const d = formData($('#inqf'));
    try { await api('POST', '/api/inquiries', d); closeModal(); toast('Inquiry sent'); pInquiries(); }
    catch (e) { $('#inqerr').textContent = e.message; }
  });
}
async function openInquiryThread(id) {
  try {
    const d = await api('GET', `/api/inquiries/${id}`);
    const inq = d.inquiry;
    openModal(inq.subject, `<div style="margin-bottom:10px;display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
        <span class="muted">${esc(inq.parent_name)} · <span class="pill">${esc(inq.category)}</span></span>
        <span class="pill ${inq.status === 'open' ? 'ok' : 'off'}">${esc(inq.status)}</span>
      </div>
      <div style="display:grid;gap:8px;max-height:300px;overflow:auto;margin-bottom:12px">
        ${d.messages.map(m => `<div style="padding:10px 12px;border-radius:10px;background:${m.sender_role === 'parent' ? '#f1f5f9' : '#ecfdf5'};border:1px solid #e2e8f0">
          <div style="display:flex;justify-content:space-between;font-size:12px;color:#64748b;margin-bottom:4px"><b>${esc(m.sender_name)} (${esc(m.sender_role)})</b><span>${fdate(m.created_at)}</span></div>
          <div style="white-space:pre-wrap;font-size:14px">${esc(m.body)}</div>
        </div>`).join('')}
      </div>
      <form id="inqr" onsubmit="return false">
        ${field('Reply', `<textarea name="message" rows="2" maxlength="1500" placeholder="Write a reply..."></textarea>`)}
        <div class="err" id="inqrerr"></div>
        <div class="acts">
          <button class="btn" onclick="replyInquiry(${inq.id},this)">Send reply</button>
          ${inq.status === 'open' ? `<button class="btn ghost" onclick="closeInquiry(${inq.id})">Mark closed</button>` : ''}
          <button class="btn ghost" onclick="closeModal()">Close</button>
        </div>
      </form>`, true);
  } catch (e) { fail(e); }
}
async function replyInquiry(id, btn) {
  await withBusy(btn, async () => {
    const d = formData($('#inqr'));
    try { await api('POST', `/api/inquiries/${id}/reply`, d); openInquiryThread(id); pInquiries(); }
    catch (e) { $('#inqrerr').textContent = e.message; }
  });
}
async function closeInquiry(id) {
  try { await api('POST', `/api/inquiries/${id}/close`, {}); closeModal(); toast('Inquiry closed'); pInquiries(); } catch (e) { fail(e); }
}
