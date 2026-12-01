'use strict';
/*
  School Portal, multi-school edition. No npm packages needed: Node 22.5+ only.

  How it fits together
  - Every school has its own SQLite file: data/schools/<address>.db
  - A small registry (data/registry.db) maps web addresses to schools:
      yewa.yourdomain.com.ng  ->  data/schools/yewa.db
  - The platform owner signs in at PLATFORM_HOST to add schools, manage subscriptions,
    monitor storage/quotas, impersonate for support, and run backups.
*/
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { AsyncLocalStorage } = require('node:async_hooks');
const { DatabaseSync } = require('node:sqlite');
const { backupDatabases, pruneBackups } = require('./backup.js');
const { validDate, DEFAULT_SCALE, normalizeScale, gradeFor, makePngIcon, schoolSvgIcon } = require('./lib/helpers.js');
const { generateVapidKeys, sendWebPush } = require('./lib/webpush.js');
const { qrSvg } = require('./lib/qr.js');

const PUBLIC_DIR = path.join(__dirname, 'public');

/* ---------- the school this request belongs to ---------- */
const tenant = new AsyncLocalStorage();
const cur = () => { const t = tenant.getStore(); if (!t) throw new Error('No school selected for this request'); return t; };
const all = (sql, ...p) => cur().db.prepare(sql).all(...p);
const one = (sql, ...p) => cur().db.prepare(sql).get(...p);
const run = (sql, ...p) => cur().db.prepare(sql).run(...p);
const tx = fn => { const { db } = cur(); db.exec('BEGIN'); try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; } };

/* ---------- school database structure (versioned, so future changes can be rolled out to every school) ---------- */
const SCHEMA_V1 = `
CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS classes(id INTEGER PRIMARY KEY, name TEXT UNIQUE NOT NULL, position INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS subjects(id INTEGER PRIMARY KEY, name TEXT UNIQUE NOT NULL);
CREATE TABLE IF NOT EXISTS parents(id INTEGER PRIMARY KEY, name TEXT NOT NULL, phone TEXT, email TEXT, address TEXT, occupation TEXT);
CREATE TABLE IF NOT EXISTS teachers(id INTEGER PRIMARY KEY, name TEXT NOT NULL, phone TEXT, email TEXT, address TEXT, qualification TEXT);
CREATE TABLE IF NOT EXISTS students(
  id INTEGER PRIMARY KEY, admission_no TEXT UNIQUE NOT NULL, first_name TEXT NOT NULL, last_name TEXT NOT NULL,
  gender TEXT, dob TEXT, address TEXT,
  class_id INTEGER REFERENCES classes(id),
  parent_id INTEGER REFERENCES parents(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'active');
CREATE TABLE IF NOT EXISTS assignments(
  id INTEGER PRIMARY KEY,
  teacher_id INTEGER NOT NULL REFERENCES teachers(id) ON DELETE CASCADE,
  class_id INTEGER NOT NULL REFERENCES classes(id) ON DELETE CASCADE,
  subject_id INTEGER NOT NULL REFERENCES subjects(id) ON DELETE CASCADE,
  UNIQUE(teacher_id,class_id,subject_id));
CREATE TABLE IF NOT EXISTS grades(
  id INTEGER PRIMARY KEY,
  student_id INTEGER NOT NULL REFERENCES students(id) ON DELETE CASCADE,
  class_id INTEGER NOT NULL,
  subject_id INTEGER NOT NULL REFERENCES subjects(id),
  session TEXT NOT NULL, term INTEGER NOT NULL, ca REAL, exam REAL,
  UNIQUE(student_id,subject_id,session,term));
CREATE TABLE IF NOT EXISTS users(
  id INTEGER PRIMARY KEY, username TEXT UNIQUE NOT NULL COLLATE NOCASE,
  pw_hash TEXT NOT NULL, salt TEXT NOT NULL,
  role TEXT NOT NULL, ref_id INTEGER, active INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, expires INTEGER NOT NULL);
`;
const SCHEMA_V2 = `
CREATE TABLE IF NOT EXISTS fee_items(
  id INTEGER PRIMARY KEY,
  student_id INTEGER NOT NULL REFERENCES students(id) ON DELETE CASCADE,
  session TEXT NOT NULL, term INTEGER NOT NULL DEFAULT 0,
  title TEXT NOT NULL, amount REAL NOT NULL CHECK(amount>0),
  created_at TEXT NOT NULL DEFAULT (datetime('now')));
CREATE INDEX IF NOT EXISTS idx_fee_items_student ON fee_items(student_id, session);
CREATE TABLE IF NOT EXISTS payments(
  id INTEGER PRIMARY KEY,
  student_id INTEGER NOT NULL REFERENCES students(id) ON DELETE CASCADE,
  session TEXT NOT NULL, amount REAL NOT NULL CHECK(amount>0),
  paid_on TEXT, note TEXT, image BLOB, image_type TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','confirmed','rejected')),
  reject_reason TEXT, submitted_by INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  confirmed_by INTEGER, confirmed_at TEXT, receipt_no TEXT);
CREATE INDEX IF NOT EXISTS idx_payments_student ON payments(student_id, session, status);
`;
const SCHEMA_V3 = `
CREATE TABLE IF NOT EXISTS result_releases(
  session TEXT NOT NULL,
  term INTEGER NOT NULL,
  class_id INTEGER NOT NULL REFERENCES classes(id) ON DELETE CASCADE,
  published INTEGER NOT NULL DEFAULT 0,
  published_at TEXT,
  published_by INTEGER,
  PRIMARY KEY(session, term, class_id));
CREATE TABLE IF NOT EXISTS student_remarks(
  id INTEGER PRIMARY KEY,
  student_id INTEGER NOT NULL REFERENCES students(id) ON DELETE CASCADE,
  session TEXT NOT NULL,
  term INTEGER NOT NULL,
  times_opened INTEGER,
  times_present INTEGER,
  teacher_comment TEXT,
  principal_comment TEXT,
  skills_json TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(student_id, session, term));
CREATE TABLE IF NOT EXISTS fee_templates(
  id INTEGER PRIMARY KEY,
  class_id INTEGER NOT NULL REFERENCES classes(id) ON DELETE CASCADE,
  session TEXT NOT NULL,
  term INTEGER NOT NULL DEFAULT 0,
  title TEXT NOT NULL,
  amount REAL NOT NULL CHECK(amount>0),
  auto_apply INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now')));
CREATE TABLE IF NOT EXISTS fee_waivers(
  id INTEGER PRIMARY KEY,
  student_id INTEGER NOT NULL REFERENCES students(id) ON DELETE CASCADE,
  session TEXT NOT NULL,
  title TEXT NOT NULL,
  amount REAL NOT NULL CHECK(amount>0),
  reason TEXT,
  created_by INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now')));
CREATE INDEX IF NOT EXISTS idx_fee_waivers_student ON fee_waivers(student_id, session);
CREATE TABLE IF NOT EXISTS announcements(
  id INTEGER PRIMARY KEY,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  audience TEXT NOT NULL DEFAULT 'all' CHECK(audience IN ('all','teachers','parents','students','class')),
  class_id INTEGER REFERENCES classes(id) ON DELETE CASCADE,
  pinned INTEGER NOT NULL DEFAULT 0,
  created_by INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now')));
CREATE TABLE IF NOT EXISTS notifications(
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  link TEXT,
  kind TEXT NOT NULL DEFAULT 'info',
  is_read INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')));
CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications(user_id, is_read, id DESC);
CREATE TABLE IF NOT EXISTS password_requests(
  id INTEGER PRIMARY KEY,
  username TEXT NOT NULL,
  user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
  note TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','resolved','dismissed')),
  resolved_by INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  resolved_at TEXT);
CREATE TABLE IF NOT EXISTS audit_log(
  id INTEGER PRIMARY KEY,
  actor_id INTEGER,
  actor_name TEXT NOT NULL,
  actor_role TEXT NOT NULL,
  action TEXT NOT NULL,
  target TEXT,
  details TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')));
CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_log(id DESC);
`;
const MIGRATIONS = [
  db => db.exec(SCHEMA_V1),
  db => db.exec(SCHEMA_V2),
  db => {
    db.exec(SCHEMA_V3);
    const maxRc = db.prepare("SELECT COALESCE(MAX(CAST(SUBSTR(receipt_no, 4) AS INTEGER)), 0) m FROM payments WHERE receipt_no LIKE 'RC-%'").get().m;
    db.prepare("INSERT OR IGNORE INTO settings(key,value) VALUES('receipt_seq', ?)").run(String(maxRc));
  }
];
MIGRATIONS.push(db => db.exec('ALTER TABLE payments ADD COLUMN receipt_snapshot TEXT'));
MIGRATIONS.push(db => db.exec(`
  CREATE TABLE IF NOT EXISTS push_subscriptions(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    endpoint TEXT NOT NULL UNIQUE,
    p256dh TEXT NOT NULL,
    auth TEXT NOT NULL,
    user_agent TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    last_used_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_push_subs_user ON push_subscriptions(user_id);
`));
MIGRATIONS.push(db => db.exec(`
  ALTER TABLE fee_items ADD COLUMN due_date TEXT;
  ALTER TABLE fee_templates ADD COLUMN due_date TEXT;
  CREATE TABLE IF NOT EXISTS fee_due_reminders(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    student_id INTEGER NOT NULL REFERENCES students(id) ON DELETE CASCADE,
    session TEXT NOT NULL,
    due_date TEXT NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('upcoming','overdue')),
    sent_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(student_id, session, due_date, kind)
  );
`));
MIGRATIONS.push(db => db.exec(`
  CREATE TABLE IF NOT EXISTS attendance_daily(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    student_id INTEGER NOT NULL REFERENCES students(id) ON DELETE CASCADE,
    class_id INTEGER NOT NULL REFERENCES classes(id) ON DELETE CASCADE,
    session TEXT NOT NULL,
    term INTEGER NOT NULL,
    att_date TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('present','absent','late')),
    marked_by INTEGER,
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(student_id, att_date)
  );
  CREATE INDEX IF NOT EXISTS idx_att_daily_cls_date ON attendance_daily(class_id, att_date);
  CREATE TABLE IF NOT EXISTS calendar_events(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'event' CHECK(kind IN ('event','exam','holiday','pta')),
    event_date TEXT NOT NULL,
    end_date TEXT,
    class_id INTEGER REFERENCES classes(id) ON DELETE CASCADE,
    details TEXT,
    created_by INTEGER,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_calendar_date ON calendar_events(event_date);
  CREATE TABLE IF NOT EXISTS inquiries(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    parent_id INTEGER NOT NULL REFERENCES parents(id) ON DELETE CASCADE,
    category TEXT NOT NULL DEFAULT 'general' CHECK(category IN ('fees','academics','general')),
    subject TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','closed')),
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS inquiry_messages(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    inquiry_id INTEGER NOT NULL REFERENCES inquiries(id) ON DELETE CASCADE,
    sender_id INTEGER,
    sender_role TEXT NOT NULL,
    sender_name TEXT NOT NULL,
    body TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_inquiries_parent ON inquiries(parent_id, id DESC);
`));
function openSchoolDb(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
  let v = db.prepare('PRAGMA user_version').get().user_version;
  while (v < MIGRATIONS.length) {
    db.exec('BEGIN');
    try { MIGRATIONS[v](db); v++; db.exec(`PRAGMA user_version=${v}`); db.exec('COMMIT'); }
    catch (e) { try { db.exec('ROLLBACK'); } catch { /* ignore */ } db.close(); throw e; }
  }
  return db;
}

/* ---------- small helpers ---------- */
const nv = v => (v === undefined || v === null || (typeof v === 'string' && v.trim() === '')) ? null : (typeof v === 'string' ? v.trim() : v);
class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const bad = m => new HttpError(400, m);
const r2 = x => Math.round(x * 100) / 100;
const needStr = (v, label) => { const s = nv(v); if (!s) throw bad(label + ' is required'); return String(s); };
const todayUtc = () => new Date().toISOString().slice(0, 10);

/* ---------- settings ---------- */
function defaultSession() {
  const d = new Date(), y = d.getFullYear();
  return d.getMonth() >= 8 ? `${y}/${y + 1}` : `${y - 1}/${y}`;
}
const DEFAULTS = {
  schoolName: 'EduPortal', tagline: 'School Portal System', logoText: '', logoUrl: '',
  primaryColor: '#047857', accentColor: '#f59e0b', address: '', phone: '', email: '',
  session: defaultSession(), term: '1',
  caMax: '30', examMax: '70',
  gradingScale: JSON.stringify(DEFAULT_SCALE),
  requireResultPublish: '1'
};
function getSettings() {
  const s = { ...DEFAULTS };
  for (const r of all('SELECT key,value FROM settings')) if (r.key in DEFAULTS) s[r.key] = r.value;
  return s;
}
function getScale(st = getSettings()) {
  return normalizeScale(st.gradingScale) || DEFAULT_SCALE;
}
function saveSettings(b) {
  const curSet = getSettings();
  const out = {};
  for (const k of Object.keys(DEFAULTS)) if (b[k] !== undefined) out[k] = String(b[k] ?? '').trim();
  if ('schoolName' in out && !out.schoolName) throw bad('School name is required');
  if ('session' in out && !/^\d{4}\/\d{4}$/.test(out.session)) throw bad('Session must look like 2026/2027');
  if ('term' in out && !['1', '2', '3'].includes(out.term)) throw bad('Term must be 1, 2 or 3');
  for (const c of ['primaryColor', 'accentColor']) if (c in out && !/^#[0-9a-f]{6}$/i.test(out[c])) throw bad('Colours must be like #1e4fd8');
  if (out.logoUrl && !/^(https?:\/\/|\/)/i.test(out.logoUrl) && !/^data:image\/(png|jpeg|webp|gif|svg\+xml);base64,/i.test(out.logoUrl)) throw bad('Logo must be an image link or an uploaded image');
  if (out.logoUrl && out.logoUrl.length > 500000) throw bad('Logo image is too large (max about 350 KB)');
  if (out.logoText && out.logoText.length > 3) out.logoText = out.logoText.slice(0, 3);
  if ('caMax' in out || 'examMax' in out) {
    const ca = Number('caMax' in out ? out.caMax : curSet.caMax);
    const ex = Number('examMax' in out ? out.examMax : curSet.examMax);
    if (!Number.isFinite(ca) || !Number.isFinite(ex) || ca < 0 || ex < 0 || Math.round((ca + ex) * 100) / 100 !== 100) {
      throw bad('CA max and Exam max must be non-negative numbers that add up to 100');
    }
    out.caMax = String(r2(ca));
    out.examMax = String(r2(ex));
  }
  if ('gradingScale' in out) {
    const parsed = normalizeScale(out.gradingScale);
    if (!parsed) throw bad('Grading scale must be a valid list starting down to 0');
    out.gradingScale = JSON.stringify(parsed);
  }
  if ('requireResultPublish' in out) {
    out.requireResultPublish = (out.requireResultPublish === '0' || out.requireResultPublish === 'false') ? '0' : '1';
  }
  tx(() => { for (const [k, v] of Object.entries(out)) run('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', k, v); });
  return getSettings();
}

/* ---------- audit & notifications ---------- */
function logAudit(user, action, target, details) {
  try {
    run('INSERT INTO audit_log(actor_id,actor_name,actor_role,action,target,details) VALUES(?,?,?,?,?,?)',
      user ? user.id : null,
      user ? (user.name || user.username || 'System') : 'System',
      user ? user.role : 'system',
      action,
      target ? String(target).slice(0, 200) : null,
      details ? String(details).slice(0, 500) : null);
  } catch { /* never fail primary operation on audit logging */ }
}

function getVapidKeys() {
  const pub = one("SELECT value FROM settings WHERE key='vapid_public_key'");
  const priv = one("SELECT value FROM settings WHERE key='vapid_private_key'");
  if (pub && priv && pub.value && priv.value) {
    return { publicKey: pub.value, privateKey: priv.value };
  }
  const keys = generateVapidKeys();
  run("INSERT INTO settings(key,value) VALUES('vapid_public_key',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", keys.publicKey);
  run("INSERT INTO settings(key,value) VALUES('vapid_private_key',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", keys.privateKey);
  return keys;
}

async function dispatchPushBatch(db, items, vapid) {
  for (const { sub, payload } of items) {
    try {
      const res = await sendWebPush(sub, payload, vapid);
      if (res.gone) {
        try { db.prepare('DELETE FROM push_subscriptions WHERE endpoint=?').run(sub.endpoint); } catch {}
      }
    } catch { /* ignore transient push delivery errors */ }
  }
}

function notifyUsers(userIds, title, body, link = null, kind = 'info') {
  const unique = [...new Set((userIds || []).map(Number).filter(Boolean))];
  if (!unique.length) return;
  const db = cur().db;
  const cleanTitle = String(title).slice(0, 140);
  const cleanBody = String(body).slice(0, 400);
  const stmt = db.prepare('INSERT INTO notifications(user_id,title,body,link,kind) VALUES(?,?,?,?,?)');
  const subStmt = db.prepare('SELECT id,endpoint,p256dh,auth FROM push_subscriptions WHERE user_id=?');
  const pushItems = [];
  for (const uid of unique) {
    if (one('SELECT 1 FROM users WHERE id=? AND active=1', uid)) {
      const notifId = Number(stmt.run(uid, cleanTitle, cleanBody, link, kind).lastInsertRowid);
      const subs = subStmt.all(uid);
      if (subs.length) {
        const payload = {
          id: notifId,
          title: cleanTitle,
          body: cleanBody,
          url: link ? '/' + link : '/',
          kind,
          tag: 'portal-' + notifId
        };
        for (const sub of subs) pushItems.push({ sub, payload });
      }
    }
  }
  if (pushItems.length) {
    const vapid = getVapidKeys();
    const host = (cur().host || 'localhost').split(':')[0];
    const subject = `mailto:admin@${host.includes('.') ? host : 'schoolportal.local'}`;
    setImmediate(() => dispatchPushBatch(db, pushItems, { ...vapid, subject }));
  }
}

function notifyRoles(roles, title, body, link = null, kind = 'info') {
  const list = Array.isArray(roles) ? roles : [roles];
  const ph = list.map(() => '?').join(',');
  const ids = all(`SELECT id FROM users WHERE active=1 AND role IN (${ph})`, ...list).map(r => r.id);
  notifyUsers(ids, title, body, link, kind);
}

function nextReceiptNo() {
  const row = one("SELECT value FROM settings WHERE key='receipt_seq'");
  let n = row ? Number(row.value) || 0 : 0;
  if (!row) {
    n = one("SELECT COALESCE(MAX(CAST(SUBSTR(receipt_no, 4) AS INTEGER)), 0) m FROM payments WHERE receipt_no LIKE 'RC-%'").m;
  }
  n += 1;
  run("INSERT INTO settings(key,value) VALUES('receipt_seq',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", String(n));
  return 'RC-' + String(n).padStart(5, '0');
}

/* ---------- passwords and sessions ---------- */
const hashPw = (pw, salt) => crypto.scryptSync(pw, salt, 64).toString('hex');
function setPassword(userId, pw, keepToken) {
  const salt = crypto.randomBytes(16).toString('hex');
  run('UPDATE users SET salt=?, pw_hash=? WHERE id=?', salt, hashPw(pw, salt), userId);
  if (keepToken) run('DELETE FROM sessions WHERE user_id=? AND token<>?', userId, keepToken);
  else run('DELETE FROM sessions WHERE user_id=?', userId);
}
function checkPassword(u, pw) {
  const a = Buffer.from(hashPw(pw, u.salt), 'hex'), b = Buffer.from(u.pw_hash, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
const ALPHABET = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function genPassword(n = 8) { let s = ''; for (let i = 0; i < n; i++) s += ALPHABET[crypto.randomInt(ALPHABET.length)]; return s; }
const slug = s => String(s || '').toLowerCase().replace(/[^a-z0-9._-]/g, '');

function createUser(role, refId, wantedUser, wantedPw) {
  let base = slug(wantedUser);
  if (wantedUser && nv(wantedUser)) {
    if (!base) throw bad('Username may only use letters, numbers, dot, dash and underscore');
    if (one('SELECT 1 FROM users WHERE username=?', base)) throw new HttpError(409, `Username "${base}" is already taken`);
  } else {
    base = defaultUsername(role, refId) || `${role}${refId}`;
    let u = base, i = 1;
    while (one('SELECT 1 FROM users WHERE username=?', u)) u = base + (++i);
    base = u;
  }
  const pw = nv(wantedPw) || genPassword();
  if (pw.length < 6) throw bad('Password must be at least 6 characters');
  const info = run('INSERT INTO users(username,pw_hash,salt,role,ref_id) VALUES(?,?,?,?,?)', base, 'x', 'x', role, refId ?? null);
  setPassword(Number(info.lastInsertRowid), pw);
  return { id: Number(info.lastInsertRowid), username: base, password: pw };
}
function defaultUsername(role, refId) {
  if (role === 'student') { const s = one('SELECT admission_no FROM students WHERE id=?', refId); return s && slug(s.admission_no.replace(/\//g, '-')); }
  const t = role === 'parent' ? 'parents' : role === 'teacher' ? 'teachers' : null;
  if (!t) return null;
  const p = one(`SELECT name FROM ${t} WHERE id=?`, refId);
  return p && (slug(p.name.split(/\s+/)[0]) + refId);
}

/* a brand-new school: classes, subjects and its first administrator */
function seedSchool(schoolName) {
  if (!one("SELECT 1 FROM settings WHERE key='seeded'")) {
    const names = ['Nursery 1', 'Nursery 2', 'Primary 1', 'Primary 2', 'Primary 3', 'Primary 4', 'Primary 5', 'Primary 6', 'JSS 1', 'JSS 2', 'JSS 3', 'SS 1', 'SS 2', 'SS 3'];
    tx(() => {
      names.forEach((n, i) => run('INSERT INTO classes(name,position) VALUES(?,?)', n, i + 1));
      ['English Language', 'Mathematics', 'Basic Science', 'Social Studies', 'Civic Education', 'Computer Studies'].forEach(n => run('INSERT INTO subjects(name) VALUES(?)', n));
      run("INSERT INTO settings(key,value) VALUES('seeded','1')");
    });
  }
  if (schoolName) saveSettings({ schoolName });
}
function ensureAdmin(password) {
  if (one('SELECT 1 FROM users WHERE role=?', 'admin')) return null;
  return createUser('admin', null, 'admin', password || genPassword(10));
}

/* ---------- results engine ---------- */
function scoreSummary(rows, T, scale = DEFAULT_SCALE) {
  const by = new Map();
  for (const r of rows) {
    if (r.ca == null && r.exam == null) continue;
    if (!by.has(r.subject_id)) by.set(r.subject_id, { subject: r.subject, t: {} });
    by.get(r.subject_id).t[r.term] = { ca: r.ca, exam: r.exam, total: (r.ca || 0) + (r.exam || 0) };
  }
  const subjects = [];
  for (const e of by.values()) {
    if (T < 3) {
      const c = e.t[T]; if (!c) continue;
      const [grade, remark] = gradeFor(c.total, scale);
      subjects.push({ subject: e.subject, ca: c.ca, exam: c.exam, total: c.total, grade, remark });
    } else {
      const present = [1, 2, 3].filter(k => e.t[k]);
      const cum = present.reduce((a, k) => a + e.t[k].total, 0);
      const avg = r2(cum / present.length);
      const [grade, remark] = gradeFor(avg, scale);
      const c3 = e.t[3];
      subjects.push({
        subject: e.subject, t1: e.t[1] ? e.t[1].total : null, t2: e.t[2] ? e.t[2].total : null,
        ca: c3 ? c3.ca : null, exam: c3 ? c3.exam : null, t3: c3 ? c3.total : null,
        cumulative: cum, average: avg, grade, remark
      });
    }
  }
  subjects.sort((a, b) => a.subject.localeCompare(b.subject));
  const termTotal = subjects.reduce((a, s) => a + (T < 3 ? s.total : (s.t3 || 0)), 0);
  const termCount = T < 3 ? subjects.length : subjects.filter(s => s.t3 != null).length;
  const out = { subjects, termTotal, termCount, termAvg: termCount ? r2(termTotal / termCount) : 0 };
  if (T === 3) {
    out.cumTotal = subjects.reduce((a, s) => a + s.cumulative, 0);
    out.annualAvg = subjects.length ? r2(subjects.reduce((a, s) => a + s.average, 0) / subjects.length) : 0;
  }
  return out;
}
function rankOf(value, values) { return 1 + values.filter(v => v > value).length; }

function isPublished(session, term, classId) {
  const st = getSettings();
  if (st.requireResultPublish === '0') return true;
  if (!classId) return false;
  const row = one('SELECT published FROM result_releases WHERE session=? AND term=? AND class_id=?', session, term, classId);
  return !!(row && row.published);
}

function getVerifySecret() {
  const row = one("SELECT value FROM settings WHERE key='verify_secret'");
  if (row && row.value) return row.value;
  const sec = crypto.randomBytes(32).toString('hex');
  run("INSERT INTO settings(key,value) VALUES('verify_secret',?) ON CONFLICT(key) DO NOTHING", sec);
  return (one("SELECT value FROM settings WHERE key='verify_secret'") || {}).value || sec;
}
function signVerify(payload) {
  return crypto.createHmac('sha256', getVerifySecret()).update(String(payload)).digest('base64url').slice(0, 16);
}
function verifyTokenEq(payload, code) {
  const expected = signVerify(payload);
  const a = Buffer.from(expected), b = Buffer.from(String(code || ''));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function verifyQrUrl(pathAndQuery) {
  const h = cur().host;
  return h ? `${h.startsWith('localhost') || h.startsWith('127.') ? 'http' : 'https'}://${h}${pathAndQuery}` : pathAndQuery;
}

function buildResult(studentId, session, T) {
  const st = one(`SELECT s.*, c.name AS class_name, p.name AS parent_name FROM students s
                  LEFT JOIN classes c ON c.id=s.class_id LEFT JOIN parents p ON p.id=s.parent_id WHERE s.id=?`, studentId);
  if (!st) throw new HttpError(404, 'Student not found');
  const settings = getSettings();
  const scale = getScale(settings);
  const SQL = `SELECT g.*, sub.name AS subject FROM grades g JOIN subjects sub ON sub.id=g.subject_id`;
  const own = all(`${SQL} WHERE g.student_id=? AND g.session=? AND g.term<=?`, studentId, session, T);
  const classId = own.length ? own.reduce((a, r) => r.term >= a.term ? r : a).class_id : st.class_id;
  const className = (one('SELECT name FROM classes WHERE id=?', classId) || {}).name || st.class_name;
  const peerRows = all(`${SQL} WHERE g.class_id=? AND g.session=? AND g.term<=?`, classId, session, T);
  const peers = new Map();
  for (const r of peerRows) { if (!peers.has(r.student_id)) peers.set(r.student_id, []); peers.get(r.student_id).push(r); }
  if (!peers.has(studentId)) peers.set(studentId, own);
  const sums = new Map([...peers].map(([id, rows]) => [id, scoreSummary(rows, T, scale)]));
  const mine = sums.get(studentId);
  const inTerm = [...sums.values()].filter(s => s.termCount > 0);
  const rmRow = one('SELECT times_opened,times_present,teacher_comment,principal_comment,skills_json FROM student_remarks WHERE student_id=? AND session=? AND term=?', studentId, session, T);
  let skills = null;
  if (rmRow && rmRow.skills_json) { try { skills = JSON.parse(rmRow.skills_json); } catch { skills = null; } }
  const result = {
    student: { id: st.id, admission_no: st.admission_no, first_name: st.first_name, last_name: st.last_name, gender: st.gender, dob: st.dob, parent_name: st.parent_name, status: st.status },
    class_id: classId, class_name: className, session, term: T,
    published: isPublished(session, T, classId),
    ca_max: Number(settings.caMax) || 30, exam_max: Number(settings.examMax) || 70, scale,
    subjects: mine.subjects,
    remarks: rmRow ? {
      times_opened: rmRow.times_opened, times_present: rmRow.times_present,
      teacher_comment: rmRow.teacher_comment, principal_comment: rmRow.principal_comment, skills
    } : null,
    summary: { subject_count: mine.termCount, total: mine.termTotal, average: mine.termAvg, class_size: inTerm.length,
      position: mine.termCount ? rankOf(mine.termTotal, inTerm.map(s => s.termTotal)) : null }
  };
  if (mine.termCount) { const [g, rm] = gradeFor(mine.termAvg, scale); result.summary.grade = g; result.summary.remark = rm; }
  if (T === 3) {
    const withAny = [...sums.values()].filter(s => s.subjects.length > 0);
    const [g, rm] = mine.subjects.length ? gradeFor(mine.annualAvg, scale) : ['', ''];
    result.cumulative = {
      total: mine.cumTotal, average: mine.annualAvg, grade: g, remark: rm, class_size: withAny.length,
      position: mine.subjects.length ? rankOf(mine.annualAvg, withAny.map(s => s.annualAvg)) : null
    };
  }
  const verifyPayload = `result:${st.id}:${session}:${T}`;
  const verifyCode = signVerify(verifyPayload);
  const verifyPath = `/verify?t=result&s=${st.id}&ses=${encodeURIComponent(session)}&term=${T}&c=${verifyCode}`;
  result.verify_code = verifyCode;
  result.verify_url = verifyPath;
  result.qr_svg = qrSvg(verifyQrUrl(verifyPath), 84);
  return result;
}

/* ---------- http plumbing ---------- */
const routes = [];
const route = (method, pattern, roles, fn) => routes.push({ method, roles, fn, re: new RegExp('^' + pattern.replace(/:(\w+)/g, '(?<$1>[^/]+)') + '$') });
const ADMIN = ['admin'], AUTHED = ['*'], BURSAR = ['bursar', 'admin'], FEE_VIEWERS = ['bursar', 'admin', 'parent'];

function parseCookies(h) { const o = {}; (h || '').split(';').forEach(p => { const i = p.indexOf('='); if (i > 0) { try { o[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim()); } catch { /* ignore a malformed cookie */ } } }); return o; }
function sessionUser(req) {
  const tok = parseCookies(req.headers.cookie).sid; if (!tok) return null;
  const u = one(`SELECT u.id,u.username,u.role,u.ref_id FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token=? AND s.expires>? AND u.active=1`, tok, Date.now());
  return u ? { ...u, token: tok } : null;
}
function displayName(u) {
  if (u.role === 'admin') return 'School Administrator';
  if (u.role === 'bursar') return 'Bursar';
  if (u.role === 'student') { const s = one('SELECT first_name,last_name FROM students WHERE id=?', u.ref_id); return s ? `${s.first_name} ${s.last_name}` : u.username; }
  const t = u.role === 'parent' ? 'parents' : 'teachers';
  const p = one(`SELECT name FROM ${t} WHERE id=?`, u.ref_id); return p ? p.name : u.username;
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => { size += c.length; if (size > 1.8e6) { reject(new HttpError(413, 'Request too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { if (!chunks.length) return resolve({}); try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { reject(bad('Invalid JSON')); } });
    req.on('error', reject);
  });
}
const SEC = { 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'same-origin',
  'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; img-src 'self' data: https:; frame-ancestors 'none'" };
function send(res, status, body, extra = {}) {
  const isObj = typeof body === 'object' && !Buffer.isBuffer(body);
  res.writeHead(status, { 'Content-Type': isObj ? 'application/json; charset=utf-8' : 'text/html; charset=utf-8', 'Cache-Control': 'no-store', ...SEC, ...extra });
  res.end(isObj ? JSON.stringify(body) : body);
}

/* ---------- login throttling ---------- */
const attempts = new Map();
const WINDOW = 15 * 60e3;
function throttled(key, max = 8) { const a = attempts.get(key); return !!a && a.n >= max && Date.now() - a.t < WINDOW; }
function noteFail(key) {
  const now = Date.now();
  if (attempts.size > 5000) for (const [k, a] of attempts) if (now - a.t > WINDOW) attempts.delete(k);
  const a = attempts.get(key);
  if (!a || now - a.t > WINDOW) attempts.set(key, { n: 1, t: now }); else a.n++;
}
const isLoopback = a => a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1';
function clientIp(req) {
  const peer = req.socket.remoteAddress || '';
  if (process.env.TRUST_PROXY === '1' || isLoopback(peer)) {
    const xff = String(req.headers['x-forwarded-for'] || '').split(',').map(s => s.trim()).filter(Boolean);
    if (xff.length) return xff[xff.length - 1];
  }
  return peer;
}

function subscriptionState(s) {
  if (!s || !s.paid_until) return { state: 'no_expiry', paid_until: null, days_left: null, grace_days: Number(s?.grace_days ?? 7) };
  const today = todayUtc();
  const msDay = 86400e3;
  const daysLeft = Math.round((Date.parse(s.paid_until + 'T00:00:00Z') - Date.parse(today + 'T00:00:00Z')) / msDay);
  const grace = Math.max(0, Number(s.grace_days ?? 7));
  if (daysLeft > 7) return { state: 'active', paid_until: s.paid_until, days_left: daysLeft, grace_days: grace };
  if (daysLeft >= 0) return { state: 'expiring_soon', paid_until: s.paid_until, days_left: daysLeft, grace_days: grace };
  if (-daysLeft <= grace) return { state: 'grace', paid_until: s.paid_until, days_left: daysLeft, grace_left: grace + daysLeft, grace_days: grace };
  return { state: 'expired', paid_until: s.paid_until, days_left: daysLeft, grace_left: 0, grace_days: grace };
}

/* ---------- public + auth routes ---------- */
route('GET', '/api/public', null, () => getSettings());
route('POST', '/api/login', null, ({ body, req }) => {
  const username = String(body.username || '').trim(), pw = String(body.password || '');
  const sub = cur().school.subdomain, ip = clientIp(req);
  const userKey = `${sub}|u|${ip}|${username.toLowerCase()}`, ipKey = `${sub}|ip|${ip}`;
  if (throttled(userKey, 8) || throttled(ipKey, 40)) throw new HttpError(429, 'Too many attempts. Please wait 15 minutes or ask the administrator.');
  const u = one('SELECT * FROM users WHERE username=?', username);
  if (!u || !u.active || !checkPassword(u, pw)) { noteFail(userKey); noteFail(ipKey); throw new HttpError(401, 'Wrong username or password'); }
  attempts.delete(userKey);
  const token = crypto.randomBytes(32).toString('hex');
  run('DELETE FROM sessions WHERE expires<?', Date.now());
  run('INSERT INTO sessions(token,user_id,expires) VALUES(?,?,?)', token, u.id, Date.now() + 7 * 864e5);
  const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
  return { __send: true, body: { ok: true }, headers: { 'Set-Cookie': `sid=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${7 * 86400}${secure}` } };
});
route('POST', '/api/password-requests', null, ({ body, req }) => {
  const ip = clientIp(req), sub = cur().school.subdomain;
  const key = `${sub}|pwreq|${ip}`;
  if (throttled(key, 6)) throw new HttpError(429, 'Too many requests. Please try again later.');
  noteFail(key);
  const username = needStr(body.username, 'Username').slice(0, 80);
  const note = nv(body.note) ? String(body.note).trim().slice(0, 300) : null;
  const u = one('SELECT id,username,role FROM users WHERE username=?', username);
  if (u) {
    const existing = one("SELECT id FROM password_requests WHERE user_id=? AND status='pending'", u.id);
    if (!existing) {
      run('INSERT INTO password_requests(username,user_id,note) VALUES(?,?,?)', u.username, u.id, note);
      notifyRoles('admin', 'Password reset request', `${u.username} (${u.role}) requested a password reset.`, '#accounts', 'warning');
    }
  }
  return { ok: true, message: 'If that username exists, your request has been sent to the school administrator.' };
});
route('POST', '/api/me/password', AUTHED, ({ user, body }) => {
  const key = `${cur().school.subdomain}|pw|${user.id}`;
  if (throttled(key, 8)) throw new HttpError(429, 'Too many attempts. Please wait 15 minutes.');
  const u = one('SELECT * FROM users WHERE id=?', user.id);
  const current = String(body.current_password ?? ''), next = String(body.new_password ?? '');
  if (!checkPassword(u, current)) { noteFail(key); throw bad('Your current password is not correct'); }
  if (next.length < 6) throw bad('The new password must be at least 6 characters');
  if (next === current) throw bad('Choose a password that is different from the current one');
  attempts.delete(key);
  setPassword(u.id, next, user.token);
  logAudit({ ...user, name: displayName(user) }, 'password_self_change', u.username, null);
  return { ok: true };
});
route('POST', '/api/logout', null, ({ user }) => {
  if (user) run('DELETE FROM sessions WHERE token=?', user.token);
  return { __send: true, body: { ok: true }, headers: { 'Set-Cookie': 'sid=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0' } };
});
route('GET', '/api/me', null, ({ user }) => {
  if (!user) return { __send: true, status: 401, body: { error: 'Not logged in' } };
  const out = { id: user.id, username: user.username, role: user.role, ref_id: user.ref_id, name: displayName(user) };
  if (user.role === 'admin') {
    const sub = subscriptionState(cur().school);
    if (['expiring_soon', 'grace', 'expired'].includes(sub.state)) out.billing = sub;
  }
  return out;
});

/* ---------- settings, stats ---------- */
route('PUT', '/api/settings', ADMIN, ({ body, user }) => {
  const s = saveSettings(body);
  logAudit({ ...user, name: displayName(user) }, 'update_settings', s.schoolName, `Session ${s.session}, Term ${s.term}`);
  return s;
});
route('GET', '/api/stats', ADMIN, () => ({
  students: one("SELECT COUNT(*) n FROM students WHERE status='active'").n,
  graduated: one("SELECT COUNT(*) n FROM students WHERE status='graduated'").n,
  parents: one('SELECT COUNT(*) n FROM parents').n,
  teachers: one('SELECT COUNT(*) n FROM teachers').n,
  classes: one('SELECT COUNT(*) n FROM classes').n,
  subjects: one('SELECT COUNT(*) n FROM subjects').n
}));

/* ---------- classes and subjects ---------- */
route('GET', '/api/classes', AUTHED, () => all('SELECT c.*, (SELECT COUNT(*) FROM students s WHERE s.class_id=c.id AND s.status=\'active\') AS students FROM classes c ORDER BY position'));
route('POST', '/api/classes', ADMIN, ({ body }) => {
  const name = needStr(body.name, 'Class name');
  const pos = (one('SELECT MAX(position) m FROM classes').m || 0) + 1;
  return { id: Number(run('INSERT INTO classes(name,position) VALUES(?,?)', name, pos).lastInsertRowid) };
});
route('PUT', '/api/classes/:id', ADMIN, ({ params, body }) => {
  if (!one('SELECT 1 FROM classes WHERE id=?', +params.id)) throw new HttpError(404, 'Class not found');
  run('UPDATE classes SET name=? WHERE id=?', needStr(body.name, 'Class name'), +params.id);
});
route('POST', '/api/classes/:id/move', ADMIN, ({ params, body }) => {
  const c = one('SELECT * FROM classes WHERE id=?', +params.id); if (!c) throw new HttpError(404, 'Class not found');
  const other = body.dir < 0 ? one('SELECT * FROM classes WHERE position<? ORDER BY position DESC LIMIT 1', c.position) : one('SELECT * FROM classes WHERE position>? ORDER BY position LIMIT 1', c.position);
  if (!other) return;
  tx(() => { run('UPDATE classes SET position=-1 WHERE id=?', c.id); run('UPDATE classes SET position=? WHERE id=?', c.position, other.id); run('UPDATE classes SET position=? WHERE id=?', other.position, c.id); });
});
route('DELETE', '/api/classes/:id', ADMIN, ({ params }) => {
  if (one('SELECT 1 FROM students WHERE class_id=?', +params.id)) throw new HttpError(409, 'Move or promote the students out of this class first');
  if (one('SELECT 1 FROM grades WHERE class_id=?', +params.id)) throw new HttpError(409, 'This class has recorded grades and cannot be deleted');
  run('DELETE FROM classes WHERE id=?', +params.id);
});
route('GET', '/api/subjects', AUTHED, () => all('SELECT * FROM subjects ORDER BY name'));
route('POST', '/api/subjects', ADMIN, ({ body }) => ({ id: Number(run('INSERT INTO subjects(name) VALUES(?)', needStr(body.name, 'Subject name')).lastInsertRowid) }));
route('PUT', '/api/subjects/:id', ADMIN, ({ params, body }) => {
  if (!one('SELECT 1 FROM subjects WHERE id=?', +params.id)) throw new HttpError(404, 'Subject not found');
  run('UPDATE subjects SET name=? WHERE id=?', needStr(body.name, 'Subject name'), +params.id);
});
route('DELETE', '/api/subjects/:id', ADMIN, ({ params }) => {
  if (one('SELECT 1 FROM grades WHERE subject_id=?', +params.id)) throw new HttpError(409, 'This subject has recorded grades and cannot be deleted');
  run('DELETE FROM subjects WHERE id=?', +params.id);
});

/* ---------- students ---------- */
const STUDENT_SQL = `SELECT s.*, c.name AS class_name, p.name AS parent_name, u.username, u.active AS login_active
  FROM students s LEFT JOIN classes c ON c.id=s.class_id LEFT JOIN parents p ON p.id=s.parent_id
  LEFT JOIN users u ON u.role='student' AND u.ref_id=s.id`;

function checkStudentQuota(addingCount = 1) {
  const limit = cur().school.max_students;
  if (limit != null && Number(limit) > 0) {
    const activeCount = one("SELECT COUNT(*) n FROM students WHERE status='active'").n;
    if (activeCount + addingCount > Number(limit)) {
      throw new HttpError(403, `Student limit reached (${limit} active students for your school plan). Contact the platform owner to increase your quota.`);
    }
  }
}

function applyAutoTemplatesForStudent(studentId, classId, session) {
  const templates = all('SELECT term,title,amount,due_date FROM fee_templates WHERE class_id=? AND session=? AND auto_apply=1', classId, session);
  for (const t of templates) {
    if (!one('SELECT 1 FROM fee_items WHERE student_id=? AND session=? AND term=? AND title=?', studentId, session, t.term, t.title)) {
      run('INSERT INTO fee_items(student_id,session,term,title,amount,due_date) VALUES(?,?,?,?,?,?)', studentId, session, t.term, t.title, t.amount, t.due_date || null);
    }
  }
}

route('GET', '/api/students', ADMIN, ({ query }) => {
  const w = [], p = [];
  if (query.class_id) { w.push('s.class_id=?'); p.push(+query.class_id); }
  if (query.status) { w.push('s.status=?'); p.push(query.status); }
  if (query.q) { w.push('(s.first_name LIKE ? OR s.last_name LIKE ? OR s.admission_no LIKE ?)'); const l = `%${query.q}%`; p.push(l, l, l); }
  const lim = query.all === '1' ? 5000 : 1000;
  return all(`${STUDENT_SQL} ${w.length ? 'WHERE ' + w.join(' AND ') : ''} ORDER BY c.position, s.last_name, s.first_name LIMIT ${lim}`, ...p);
});
route('GET', '/api/students/:id', ADMIN, ({ params }) => one(`${STUDENT_SQL} WHERE s.id=?`, +params.id) || (() => { throw new HttpError(404, 'Student not found'); })());
function studentFields(b, existing) {
  const f = {
    first_name: needStr(b.first_name ?? existing?.first_name, 'First name'),
    last_name: needStr(b.last_name ?? existing?.last_name, 'Last name'),
    gender: nv(b.gender ?? existing?.gender), dob: nv(b.dob ?? existing?.dob), address: nv(b.address ?? existing?.address),
    class_id: +(b.class_id ?? existing?.class_id) || null,
    parent_id: b.parent_id === undefined ? (existing?.parent_id ?? null) : (+b.parent_id || null),
    status: b.status ?? existing?.status ?? 'active'
  };
  if (!f.class_id || !one('SELECT 1 FROM classes WHERE id=?', f.class_id)) throw bad('Choose a class');
  if (f.parent_id && !one('SELECT 1 FROM parents WHERE id=?', f.parent_id)) throw bad('Parent not found');
  if (!['active', 'graduated', 'withdrawn'].includes(f.status)) throw bad('Invalid status');
  if (f.gender && !['Male', 'Female'].includes(f.gender)) throw bad('Gender must be Male or Female');
  if (f.dob && !validDate(f.dob)) throw bad('Date of birth must be a valid YYYY-MM-DD date');
  return f;
}
function nextAdmNo() {
  const y = new Date().getFullYear();
  let n = one('SELECT COUNT(*) n FROM students').n + 1;
  let adm;
  do { adm = `STU-${y}-${String(n++).padStart(3, '0')}`; } while (one('SELECT 1 FROM students WHERE admission_no=?', adm));
  return adm;
}
route('POST', '/api/students', ADMIN, ({ body }) => tx(() => {
  const f = studentFields(body);
  if (f.status === 'active') checkStudentQuota(1);
  const adm = nv(body.admission_no) || nextAdmNo();
  const id = Number(run('INSERT INTO students(admission_no,first_name,last_name,gender,dob,address,class_id,parent_id,status) VALUES(?,?,?,?,?,?,?,?,?)',
    adm, f.first_name, f.last_name, f.gender, f.dob, f.address, f.class_id, f.parent_id, f.status).lastInsertRowid);
  if (f.status === 'active') applyAutoTemplatesForStudent(id, f.class_id, getSettings().session);
  const credentials = body.create_login === false ? null : createUser('student', id, body.username, body.password);
  return { id, admission_no: adm, credentials };
}));
route('POST', '/api/students/import', ADMIN, ({ body, user }) => tx(() => {
  const rows = Array.isArray(body.rows) ? body.rows : [];
  if (!rows.length) throw bad('No student rows provided');
  if (rows.length > 500) throw bad('Please import at most 500 students at a time');
  checkStudentQuota(rows.length);
  const classes = all('SELECT id,name FROM classes');
  const classByName = new Map(classes.map(c => [c.name.trim().toLowerCase(), c.id]));
  const createLogins = body.create_logins !== false;
  const session = getSettings().session;
  const credentials = [];
  let imported = 0;

  for (let idx = 0; idx < rows.length; idx++) {
    const r = rows[idx] || {};
    const rowNum = idx + 1;
    const cid = r.class_id ? +r.class_id : classByName.get(String(r.class_name || r.class || '').trim().toLowerCase());
    if (!cid || !one('SELECT 1 FROM classes WHERE id=?', cid)) throw bad(`Row ${rowNum}: unknown class "${r.class_name || r.class || ''}"`);

    let parentId = r.parent_id ? +r.parent_id : null;
    const pName = nv(r.parent_name);
    if (!parentId && pName) {
      const pPhone = nv(r.parent_phone);
      const pEmail = nv(r.parent_email);
            const existingParent = pPhone ? one('SELECT id FROM parents WHERE LOWER(name)=LOWER(?) AND phone=?', pName, pPhone) : null; // match on name AND phone only
      if (existingParent) {
        parentId = existingParent.id;
      } else {
        parentId = Number(run('INSERT INTO parents(name,phone,email,address,occupation) VALUES(?,?,?,?,?)',
          pName, pPhone, pEmail, nv(r.address), null).lastInsertRowid);
        if (createLogins) {
          const pc = createUser('parent', parentId);
          credentials.push({ who: `Parent: ${pName}`, ...pc });
        }
      }
    }

    const f = studentFields({
      first_name: r.first_name, last_name: r.last_name,
      gender: nv(r.gender) ? (String(r.gender).trim().toLowerCase().startsWith('m') ? 'Male' : String(r.gender).trim().toLowerCase().startsWith('f') ? 'Female' : r.gender) : null,
      dob: nv(r.dob), address: nv(r.address), class_id: cid, parent_id: parentId, status: 'active'
    });
    const adm = nv(r.admission_no) || nextAdmNo();
    const id = Number(run('INSERT INTO students(admission_no,first_name,last_name,gender,dob,address,class_id,parent_id,status) VALUES(?,?,?,?,?,?,?,?,?)',
      adm, f.first_name, f.last_name, f.gender, f.dob, f.address, f.class_id, f.parent_id, 'active').lastInsertRowid);
    applyAutoTemplatesForStudent(id, f.class_id, session);
    if (createLogins) {
      const sc = createUser('student', id);
      credentials.push({ who: `Student: ${f.first_name} ${f.last_name} (${adm})`, ...sc });
    }
    imported++;
  }
  logAudit({ ...user, name: displayName(user) }, 'import_students', `${imported} students`, null);
  return { imported, credentials };
}));
route('PUT', '/api/students/:id', ADMIN, ({ params, body, user }) => tx(() => {
  const ex = one('SELECT * FROM students WHERE id=?', +params.id); if (!ex) throw new HttpError(404, 'Student not found');
  const f = studentFields(body, ex);
  if (ex.status !== 'active' && f.status === 'active') checkStudentQuota(1);
  const adm = nv(body.admission_no) || ex.admission_no;
  run('UPDATE students SET admission_no=?,first_name=?,last_name=?,gender=?,dob=?,address=?,class_id=?,parent_id=?,status=? WHERE id=?',
    adm, f.first_name, f.last_name, f.gender, f.dob, f.address, f.class_id, f.parent_id, f.status, ex.id);
  if (f.status === 'withdrawn') {
    run("DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE role='student' AND ref_id=?)", ex.id);
    run("UPDATE users SET active=0 WHERE role='student' AND ref_id=?", ex.id);
  }
  if (ex.status !== f.status) logAudit({ ...user, name: displayName(user) }, 'student_status', `${f.first_name} ${f.last_name}`, `${ex.status} -> ${f.status}`);
}));
route('DELETE', '/api/students/:id', ADMIN, ({ params, user }) => tx(() => {
  const st = one('SELECT first_name,last_name,admission_no FROM students WHERE id=?', +params.id);
  if (!st) throw new HttpError(404, 'Student not found');
    if (one('SELECT 1 FROM payments WHERE student_id=?', +params.id)) throw new HttpError(409, 'This student has fee payment records, so they cannot be deleted. Change their status to Withdrawn or Graduated instead.');
  run("DELETE FROM users WHERE role='student' AND ref_id=?", +params.id);
  run('DELETE FROM students WHERE id=?', +params.id);
  logAudit({ ...user, name: displayName(user) }, 'delete_student', `${st.first_name} ${st.last_name} (${st.admission_no})`, null);
}));

/* promotion: move chosen students up (or graduate them) without re-entering anything */
route('POST', '/api/promote', ADMIN, ({ body, user }) => {
  const ids = (body.student_ids || []).map(Number).filter(Boolean);
  if (!ids.length) throw bad('Choose at least one student');
  const graduate = !!body.graduate;
  const to = +body.to_class_id;
  if (!graduate && !one('SELECT 1 FROM classes WHERE id=?', to)) throw bad('Choose the class to promote into');
  return tx(() => {
    let n = 0;
    for (const id of ids) {
      const r = graduate ? run("UPDATE students SET status='graduated' WHERE id=? AND status='active'", id) : run("UPDATE students SET class_id=? WHERE id=? AND status='active'", to, id);
      n += Number(r.changes);
    }
    logAudit({ ...user, name: displayName(user) }, graduate ? 'graduate_students' : 'promote_students', `${n} students`, graduate ? 'Graduated' : `To class #${to}`);
    return { moved: n };
  });
});

/* ---------- parents ---------- */
const PARENT_SQL = `SELECT p.*, u.username, u.active AS login_active FROM parents p LEFT JOIN users u ON u.role='parent' AND u.ref_id=p.id`;
route('GET', '/api/parents', ADMIN, ({ query }) => {
  const l = `%${query.q || ''}%`;
  const lim = query.all === '1' ? 5000 : 1000;
  const rows = all(`${PARENT_SQL} WHERE p.name LIKE ? OR p.phone LIKE ? ORDER BY p.name LIMIT ${lim}`, l, l);
  const kids = all(`SELECT s.id,s.parent_id,s.first_name,s.last_name,c.name AS class_name FROM students s LEFT JOIN classes c ON c.id=s.class_id WHERE s.parent_id IS NOT NULL AND s.status!='withdrawn'`);
  return rows.map(p => ({ ...p, children: kids.filter(k => k.parent_id === p.id) }));
});
route('GET', '/api/parents/:id', ADMIN, ({ params }) => {
  const p = one(`${PARENT_SQL} WHERE p.id=?`, +params.id);
  if (!p) throw new HttpError(404, 'Parent not found');
  const children = all(`SELECT s.id,s.parent_id,s.first_name,s.last_name,c.name AS class_name FROM students s LEFT JOIN classes c ON c.id=s.class_id WHERE s.parent_id=? AND s.status!='withdrawn'`, p.id);
  return { ...p, children };
});
function personFields(b, extra) {
  const f = { name: needStr(b.name, 'Name'), phone: nv(b.phone), email: nv(b.email), address: nv(b.address) };
  for (const k of extra) f[k] = nv(b[k]);
  return f;
}
route('POST', '/api/parents', ADMIN, ({ body }) => tx(() => {
  const f = personFields(body, ['occupation']);
  const id = Number(run('INSERT INTO parents(name,phone,email,address,occupation) VALUES(?,?,?,?,?)', f.name, f.phone, f.email, f.address, f.occupation).lastInsertRowid);
  const credentials = body.create_login === false ? null : createUser('parent', id, body.username, body.password);
  return { id, credentials };
}));
route('PUT', '/api/parents/:id', ADMIN, ({ params, body }) => {
  if (!one('SELECT 1 FROM parents WHERE id=?', +params.id)) throw new HttpError(404, 'Parent not found');
  const f = personFields(body, ['occupation']);
  run('UPDATE parents SET name=?,phone=?,email=?,address=?,occupation=? WHERE id=?', f.name, f.phone, f.email, f.address, f.occupation, +params.id);
});
route('DELETE', '/api/parents/:id', ADMIN, ({ params }) => tx(() => {
  if (!one('SELECT 1 FROM parents WHERE id=?', +params.id)) throw new HttpError(404, 'Parent not found');
  run("DELETE FROM users WHERE role='parent' AND ref_id=?", +params.id);
  run('DELETE FROM parents WHERE id=?', +params.id);
}));

/* ---------- teachers ---------- */
const TEACHER_SQL = `SELECT t.*, u.username, u.active AS login_active,
  (SELECT COUNT(*) FROM assignments a WHERE a.teacher_id=t.id) AS assignment_count
  FROM teachers t LEFT JOIN users u ON u.role='teacher' AND u.ref_id=t.id`;
route('GET', '/api/teachers', ADMIN, ({ query }) => { const l = `%${query.q || ''}%`; return all(`${TEACHER_SQL} WHERE t.name LIKE ? OR t.phone LIKE ? ORDER BY t.name`, l, l); });
route('GET', '/api/teachers/:id', ADMIN, ({ params }) => one(`${TEACHER_SQL} WHERE t.id=?`, +params.id) || (() => { throw new HttpError(404, 'Teacher not found'); })());
function saveAssignments(teacherId, list) {
  run('DELETE FROM assignments WHERE teacher_id=?', teacherId);
  for (const a of list || []) {
    const c = +a.class_id, s = +a.subject_id;
    if (!one('SELECT 1 FROM classes WHERE id=?', c) || !one('SELECT 1 FROM subjects WHERE id=?', s)) throw bad('Invalid class or subject in assignments');
    run('INSERT OR IGNORE INTO assignments(teacher_id,class_id,subject_id) VALUES(?,?,?)', teacherId, c, s);
  }
}
route('POST', '/api/teachers', ADMIN, ({ body }) => tx(() => {
  const f = personFields(body, ['qualification']);
  const id = Number(run('INSERT INTO teachers(name,phone,email,address,qualification) VALUES(?,?,?,?,?)', f.name, f.phone, f.email, f.address, f.qualification).lastInsertRowid);
  saveAssignments(id, body.assignments);
  const credentials = body.create_login === false ? null : createUser('teacher', id, body.username, body.password);
  return { id, credentials };
}));
route('PUT', '/api/teachers/:id', ADMIN, ({ params, body }) => tx(() => {
  if (!one('SELECT 1 FROM teachers WHERE id=?', +params.id)) throw new HttpError(404, 'Teacher not found');
  const f = personFields(body, ['qualification']);
  run('UPDATE teachers SET name=?,phone=?,email=?,address=?,qualification=? WHERE id=?', f.name, f.phone, f.email, f.address, f.qualification, +params.id);
  if (body.assignments) saveAssignments(+params.id, body.assignments);
}));
route('GET', '/api/teachers/:id/assignments', ADMIN, ({ params }) => all('SELECT class_id,subject_id FROM assignments WHERE teacher_id=?', +params.id));
route('DELETE', '/api/teachers/:id', ADMIN, ({ params }) => tx(() => {
  if (!one('SELECT 1 FROM teachers WHERE id=?', +params.id)) throw new HttpError(404, 'Teacher not found');
  run("DELETE FROM users WHERE role='teacher' AND ref_id=?", +params.id);
  run('DELETE FROM teachers WHERE id=?', +params.id);
}));
route('GET', '/api/my/assignments', ['teacher'], ({ user }) => all(`SELECT a.class_id,a.subject_id,c.name AS class_name,s.name AS subject_name FROM assignments a
  JOIN classes c ON c.id=a.class_id JOIN subjects s ON s.id=a.subject_id WHERE a.teacher_id=? ORDER BY c.position,s.name`, user.ref_id));

/* ---------- accounts ---------- */
route('GET', '/api/users', ADMIN, () => all('SELECT id,username,role,ref_id,active FROM users ORDER BY role,username').map(u => ({ ...u, name: displayName(u) })));
route('POST', '/api/users', ADMIN, ({ body, user }) => {
  const role = body.role;
  if (!['admin', 'bursar', 'teacher', 'parent', 'student'].includes(role)) throw bad('Invalid role');
  const standalone = role === 'admin' || role === 'bursar';
  const ref = standalone ? null : +body.ref_id;
  if (!standalone) {
    const t = { teacher: 'teachers', parent: 'parents', student: 'students' }[role];
    if (!one(`SELECT 1 FROM ${t} WHERE id=?`, ref)) throw bad('Person not found');
    if (one('SELECT 1 FROM users WHERE role=? AND ref_id=?', role, ref)) throw new HttpError(409, 'This person already has a login');
  } else if (!nv(body.username)) throw bad(`Username is required for ${role === 'bursar' ? 'a bursar' : 'an administrator'}`);
  const created = createUser(role, ref, body.username, body.password);
  logAudit({ ...user, name: displayName(user) }, 'create_account', created.username, `Role: ${role}`);
  return created;
});
route('POST', '/api/users/:id/reset', ADMIN, ({ params, body, user }) => {
  const u = one('SELECT * FROM users WHERE id=?', +params.id); if (!u) throw new HttpError(404, 'Account not found');
  const pw = nv(body.password) || genPassword();
  if (pw.length < 6) throw bad('Password must be at least 6 characters');
  setPassword(u.id, pw);
  run("UPDATE password_requests SET status='resolved', resolved_by=?, resolved_at=? WHERE user_id=? AND status='pending'", user.id, new Date().toISOString(), u.id);
  logAudit({ ...user, name: displayName(user) }, 'reset_password', u.username, `Role: ${u.role}`);
  return { username: u.username, password: pw };
});
route('PUT', '/api/users/:id', ADMIN, ({ params, body, user }) => {
  const u = one('SELECT * FROM users WHERE id=?', +params.id); if (!u) throw new HttpError(404, 'Account not found');
  if (body.username !== undefined) {
    const nu = slug(body.username); if (!nu) throw bad('Username may only use letters, numbers, dot, dash and underscore');
    run('UPDATE users SET username=? WHERE id=?', nu, u.id);
    logAudit({ ...user, name: displayName(user) }, 'rename_account', `${u.username} -> ${nu}`, null);
  }
  if (body.active !== undefined) {
    if (u.id === user.id && !body.active) throw bad('You cannot deactivate your own account');
    run('UPDATE users SET active=? WHERE id=?', body.active ? 1 : 0, u.id);
    if (!body.active) run('DELETE FROM sessions WHERE user_id=?', u.id);
    logAudit({ ...user, name: displayName(user) }, body.active ? 'enable_account' : 'disable_account', u.username, null);
  }
});
route('GET', '/api/password-requests', ADMIN, () =>
  all(`SELECT r.*, u.role, u.active FROM password_requests r LEFT JOIN users u ON u.id=r.user_id
       ORDER BY (r.status='pending') DESC, r.id DESC LIMIT 100`)
);
route('POST', '/api/password-requests/:id/resolve', ADMIN, ({ params, body, user }) => {
  const reqRow = one('SELECT * FROM password_requests WHERE id=?', +params.id);
  if (!reqRow) throw new HttpError(404, 'Request not found');
  if (reqRow.status !== 'pending') throw new HttpError(409, 'Request already handled');
  if (body.action === 'dismiss') {
    run("UPDATE password_requests SET status='dismissed', resolved_by=?, resolved_at=? WHERE id=?", user.id, new Date().toISOString(), reqRow.id);
    return { status: 'dismissed' };
  }
  if (!reqRow.user_id) throw bad('User account no longer exists');
  const u = one('SELECT * FROM users WHERE id=?', reqRow.user_id);
  if (!u) throw new HttpError(404, 'Account not found');
  const pw = nv(body.password) || genPassword();
  if (pw.length < 6) throw bad('Password must be at least 6 characters');
  setPassword(u.id, pw);
  run("UPDATE password_requests SET status='resolved', resolved_by=?, resolved_at=? WHERE id=?", user.id, new Date().toISOString(), reqRow.id);
  logAudit({ ...user, name: displayName(user) }, 'reset_password_request', u.username, null);
  return { status: 'resolved', username: u.username, password: pw };
});

/* ---------- grade entry (teachers ONLY) ---------- */
function gradeAccess(user, classId, subjectId, term) {
  const st = getSettings();
  if (![1, 2, 3].includes(term)) throw bad('Choose a term');
  if (!one('SELECT 1 FROM assignments WHERE teacher_id=? AND class_id=? AND subject_id=?', user.ref_id, classId, subjectId)) {
    throw new HttpError(403, 'You are not assigned to this class and subject');
  }
  if (term > +st.term) throw new HttpError(403, `Term ${term} has not been opened by the administrator yet`);
  return st;
}
route('GET', '/api/gradesheet', ['teacher'], ({ user, query }) => {
  const classId = +query.class_id, subjectId = +query.subject_id, term = +query.term;
  const st = gradeAccess(user, classId, subjectId, term);
  const students = all(`SELECT s.id,s.admission_no,s.first_name,s.last_name,g.ca,g.exam FROM students s
    LEFT JOIN grades g ON g.student_id=s.id AND g.subject_id=? AND g.session=? AND g.term=?
    WHERE s.class_id=? AND s.status='active' ORDER BY s.last_name,s.first_name`, subjectId, st.session, term, classId);
  return { session: st.session, term, caMax: Number(st.caMax) || 30, examMax: Number(st.examMax) || 70, students };
});
route('PUT', '/api/gradesheet', ['teacher'], ({ user, body }) => {
  const classId = +body.class_id, subjectId = +body.subject_id, term = +body.term;
  const st = gradeAccess(user, classId, subjectId, term);
  const caMax = Number(st.caMax) || 30, examMax = Number(st.examMax) || 70;
  const rows = Array.isArray(body.rows) ? body.rows : [];
  const parse = (v, max, label, who) => {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(v);
    if (!Number.isFinite(n) || n < 0 || n > max) throw bad(`${label} for ${who} must be a number from 0 to ${max}`);
    return Math.round(n * 100) / 100;
  };
  return tx(() => {
    let saved = 0;
    for (const r of rows) {
      const s = one('SELECT * FROM students WHERE id=?', +r.student_id);
      if (!s || s.class_id !== classId || s.status !== 'active') throw bad('A student in this list is no longer in the class. Reload the page.');
      const who = `${s.first_name} ${s.last_name}`;
      const ca = parse(r.ca, caMax, 'Continuous Assessment', who), exam = parse(r.exam, examMax, 'Exam', who);
      if (ca === null && exam === null) run('DELETE FROM grades WHERE student_id=? AND subject_id=? AND session=? AND term=?', s.id, subjectId, st.session, term);
      else run(`INSERT INTO grades(student_id,class_id,subject_id,session,term,ca,exam) VALUES(?,?,?,?,?,?,?)
        ON CONFLICT(student_id,subject_id,session,term) DO UPDATE SET ca=excluded.ca, exam=excluded.exam, class_id=excluded.class_id`, s.id, classId, subjectId, st.session, term, ca, exam);
      saved++;
    }
    return { saved };
  });
});

/* ---------- remarks, attendance & affective skills ---------- */
route('GET', '/api/remarks', ['teacher', 'admin'], ({ user, query }) => {
  const classId = +query.class_id;
  if (!one('SELECT 1 FROM classes WHERE id=?', classId)) throw bad('Choose a class');
  const st = getSettings();
  const session = sessionParam(query), term = termParam(query);
  if (user.role === 'teacher') {
    if (!one('SELECT 1 FROM assignments WHERE teacher_id=? AND class_id=?', user.ref_id, classId)) {
      throw new HttpError(403, 'You are not assigned to this class');
    }
    if (term > +st.term) throw new HttpError(403, `Term ${term} has not been opened by the administrator yet`);
  }
  const rows = all(`SELECT s.id,s.admission_no,s.first_name,s.last_name,
    r.times_opened,r.times_present,r.teacher_comment,r.principal_comment,r.skills_json
    FROM students s
    LEFT JOIN student_remarks r ON r.student_id=s.id AND r.session=? AND r.term=?
    WHERE s.class_id=? AND s.status='active' ORDER BY s.last_name,s.first_name`, session, term, classId);
  return {
    session, term,
    students: rows.map(r => {
      let skills = {};
      if (r.skills_json) { try { skills = JSON.parse(r.skills_json); } catch { skills = {}; } }
      return { ...r, skills, skills_json: undefined };
    })
  };
});

route('PUT', '/api/remarks', ['teacher', 'admin'], ({ user, body }) => {
  const classId = +body.class_id;
  if (!one('SELECT 1 FROM classes WHERE id=?', classId)) throw bad('Choose a class');
  const st = getSettings();
  const session = sessionParam(body), term = termParam(body);
  if (user.role === 'teacher') {
    if (!one('SELECT 1 FROM assignments WHERE teacher_id=? AND class_id=?', user.ref_id, classId)) {
      throw new HttpError(403, 'You are not assigned to this class');
    }
    if (term > +st.term) throw new HttpError(403, `Term ${term} has not been opened by the administrator yet`);
  }
  const rows = Array.isArray(body.rows) ? body.rows : [];
  return tx(() => {
    let saved = 0;
    for (const r of rows) {
      const s = one('SELECT id,class_id,status,first_name,last_name FROM students WHERE id=?', +r.student_id);
      if (!s || s.class_id !== classId || s.status !== 'active') throw bad('A student in this list is no longer in the class.');
      const existing = one('SELECT * FROM student_remarks WHERE student_id=? AND session=? AND term=?', s.id, session, term);
      let opened = existing ? existing.times_opened : null;
      let present = existing ? existing.times_present : null;
      let tComment = existing ? existing.teacher_comment : null;
      let pComment = existing ? existing.principal_comment : null;
      let skillsJson = existing ? existing.skills_json : null;

      if (r.times_opened !== undefined) {
        opened = (r.times_opened === '' || r.times_opened === null) ? null : Number(r.times_opened);
        if (opened !== null && (!Number.isInteger(opened) || opened < 0 || opened > 366)) throw bad(`Invalid times opened for ${s.first_name}`);
      }
      if (r.times_present !== undefined) {
        present = (r.times_present === '' || r.times_present === null) ? null : Number(r.times_present);
        if (present !== null && (!Number.isInteger(present) || present < 0 || present > 366)) throw bad(`Invalid times present for ${s.first_name}`);
      }
      if (opened !== null && present !== null && present > opened) throw bad(`Times present cannot exceed times school opened for ${s.first_name} ${s.last_name}`);
      if (r.teacher_comment !== undefined) tComment = nv(r.teacher_comment) ? String(r.teacher_comment).trim().slice(0, 300) : null;
      if (user.role === 'admin' && r.principal_comment !== undefined) {
        pComment = nv(r.principal_comment) ? String(r.principal_comment).trim().slice(0, 300) : null;
      }
      if (r.skills !== undefined && r.skills && typeof r.skills === 'object') {
        const cleanSkills = {};
        for (const [k, v] of Object.entries(r.skills)) {
          if (v !== '' && v !== null && v !== undefined) {
            const n = Number(v);
            if (!Number.isInteger(n) || n < 1 || n > 5) throw bad('Skill ratings must be between 1 and 5');
            cleanSkills[String(k).slice(0, 40)] = n;
          }
        }
        skillsJson = Object.keys(cleanSkills).length ? JSON.stringify(cleanSkills) : null;
      }

      run(`INSERT INTO student_remarks(student_id,session,term,times_opened,times_present,teacher_comment,principal_comment,skills_json,updated_at)
        VALUES(?,?,?,?,?,?,?,?,datetime('now'))
        ON CONFLICT(student_id,session,term) DO UPDATE SET
          times_opened=excluded.times_opened, times_present=excluded.times_present,
          teacher_comment=excluded.teacher_comment, principal_comment=excluded.principal_comment,
          skills_json=excluded.skills_json, updated_at=datetime('now')`,
        s.id, session, term, opened, present, tComment, pComment, skillsJson);
      saved++;
    }
    return { saved };
  });
});

/* ---------- daily attendance roll call + instant absence alerts ---------- */
route('GET', '/api/attendance/daily', ['teacher', 'admin'], ({ user, query }) => {
  const classId = +query.class_id;
  if (!classId || !one('SELECT 1 FROM classes WHERE id=?', classId)) throw bad('Choose a class');
  if (user.role === 'teacher' && !one('SELECT 1 FROM assignments WHERE teacher_id=? AND class_id=?', user.ref_id, classId)) {
    throw new HttpError(403, 'You are not assigned to this class');
  }
  const attDate = nv(query.date) || todayUtc();
  if (!validDate(attDate)) throw bad('Attendance date is not valid');
  const students = all("SELECT id,admission_no,first_name,last_name FROM students WHERE class_id=? AND status='active' ORDER BY last_name,first_name", classId);
  const existing = Object.fromEntries(all('SELECT student_id,status FROM attendance_daily WHERE class_id=? AND att_date=?', classId, attDate).map(r => [r.student_id, r.status]));
  return {
    class_id: classId,
    date: attDate,
    students: students.map(s => ({ ...s, status: existing[s.id] || 'present' }))
  };
});

route('PUT', '/api/attendance/daily', ['teacher', 'admin'], ({ user, body }) => {
  const classId = +body.class_id;
  if (!classId || !one('SELECT 1 FROM classes WHERE id=?', classId)) throw bad('Choose a class');
  if (user.role === 'teacher' && !one('SELECT 1 FROM assignments WHERE teacher_id=? AND class_id=?', user.ref_id, classId)) {
    throw new HttpError(403, 'You are not assigned to this class');
  }
  const attDate = nv(body.date) || todayUtc();
  if (!validDate(attDate)) throw bad('Attendance date is not valid');
  const session = sessionParam(body), term = termParam(body);
  const rows = Array.isArray(body.rows) ? body.rows : [];
  if (!rows.length) throw bad('No attendance rows supplied');
  let saved = 0, alertedParents = 0;
  tx(() => {
    for (const r of rows) {
      const sid = +r.student_id;
      const st = String(r.status || 'present');
      if (!['present', 'absent', 'late'].includes(st)) throw bad('Invalid attendance status');
      const s = one("SELECT id,first_name,last_name,parent_id FROM students WHERE id=? AND class_id=? AND status='active'", sid, classId);
      if (!s) continue;
      const prev = one('SELECT status FROM attendance_daily WHERE student_id=? AND att_date=?', sid, attDate);
      run(`INSERT INTO attendance_daily(student_id,class_id,session,term,att_date,status,marked_by,updated_at)
        VALUES(?,?,?,?,?,?,?,datetime('now'))
        ON CONFLICT(student_id,att_date) DO UPDATE SET
          class_id=excluded.class_id, session=excluded.session, term=excluded.term,
          status=excluded.status, marked_by=excluded.marked_by, updated_at=datetime('now')`,
        sid, classId, session, term, attDate, st, user.id);
      const agg = one("SELECT COUNT(*) opened, SUM(CASE WHEN status IN ('present','late') THEN 1 ELSE 0 END) present FROM attendance_daily WHERE student_id=? AND session=? AND term=?", sid, session, term);
      const opened = Number(agg.opened || 0), present = Number(agg.present || 0);
      run(`INSERT INTO student_remarks(student_id,session,term,times_opened,times_present,updated_at)
        VALUES(?,?,?,?,?,datetime('now'))
        ON CONFLICT(student_id,session,term) DO UPDATE SET
          times_opened=excluded.times_opened, times_present=excluded.times_present, updated_at=datetime('now')`,
        sid, session, term, opened, present);
      if (st === 'absent' && (!prev || prev.status !== 'absent') && s.parent_id) {
        const uids = all("SELECT id FROM users WHERE role='parent' AND active=1 AND ref_id=?", s.parent_id).map(u => u.id);
        if (uids.length) {
          notifyUsers(uids, 'Attendance Alert', `${s.first_name} ${s.last_name} was marked absent on ${attDate}.`, '#myresults', 'warning');
          alertedParents++;
        }
      }
      saved++;
    }
  });
  return { saved, alerted_parents: alertedParents };
});

/* ---------- results, publishing & broadsheet ---------- */
function resultAccess(user, studentId) {
  if (user.role === 'admin') return;
  if (user.role === 'student' && user.ref_id === studentId) return;
  if (user.role === 'parent') { const s = one('SELECT parent_id FROM students WHERE id=?', studentId); if (s && s.parent_id === user.ref_id) return; }
  throw new HttpError(403, 'You cannot view these results');
}
function sessionParam(q) { const s = (q && q.session) || getSettings().session; if (!/^\d{4}\/\d{4}$/.test(s)) throw bad('Invalid session'); return s; }
function termParam(q) { const t = +(q && q.term); if (![1, 2, 3].includes(t)) throw bad('Choose a term'); return t; }

route('GET', '/api/sessions', AUTHED, () => {
  const curSet = getSettings().session;
  const list = new Set(all('SELECT DISTINCT session FROM grades').map(r => r.session)); list.add(curSet);
  return [...list].sort().reverse();
});
route('GET', '/api/my/children', ['parent'], ({ user }) => all(`SELECT s.id,s.first_name,s.last_name,s.admission_no,c.name AS class_name FROM students s LEFT JOIN classes c ON c.id=s.class_id WHERE s.parent_id=? AND s.status!='withdrawn' ORDER BY s.first_name`, user.ref_id));

route('GET', '/api/results/releases', ADMIN, ({ query }) => {
  const session = sessionParam(query), T = termParam(query);
  return all(`SELECT c.id AS class_id, c.name AS class_name,
    COALESCE(r.published, 0) AS published, r.published_at
    FROM classes c LEFT JOIN result_releases r ON r.class_id=c.id AND r.session=? AND r.term=?
    ORDER BY c.position`, session, T);
});

route('POST', '/api/results/publish', ADMIN, ({ body, user }) => {
  const session = sessionParam(body), T = termParam(body);
  const pub = body.published !== false;
  const targetAll = body.class_id === 'all';
  const classIds = targetAll ? all('SELECT id FROM classes').map(c => c.id) : [+body.class_id];
  if (!classIds.length || (!targetAll && !one('SELECT 1 FROM classes WHERE id=?', classIds[0]))) throw bad('Choose a valid class');
  const now = new Date().toISOString();
  tx(() => {
    for (const cid of classIds) {
      run(`INSERT INTO result_releases(session,term,class_id,published,published_at,published_by)
        VALUES(?,?,?,?,?,?)
        ON CONFLICT(session,term,class_id) DO UPDATE SET published=excluded.published, published_at=excluded.published_at, published_by=excluded.published_by`,
        session, T, cid, pub ? 1 : 0, pub ? now : null, user.id);
      if (pub) {
        const studentUsers = all("SELECT id FROM users WHERE role='student' AND active=1 AND ref_id IN (SELECT id FROM students WHERE class_id=? AND status='active')", cid).map(r => r.id);
        const parentUsers = all("SELECT id FROM users WHERE role='parent' AND active=1 AND ref_id IN (SELECT DISTINCT parent_id FROM students WHERE class_id=? AND parent_id IS NOT NULL AND status!='withdrawn')", cid).map(r => r.id);
        const cname = (one('SELECT name FROM classes WHERE id=?', cid) || {}).name || '';
        notifyUsers([...studentUsers, ...parentUsers],
          `Term ${T} results published`,
          `${cname} results for ${session} Term ${T} are now available to view and print.`,
          '#myresults', 'result');
      }
    }
    logAudit({ ...user, name: displayName(user) }, pub ? 'publish_results' : 'unpublish_results', targetAll ? 'All classes' : `Class #${classIds[0]}`, `${session} Term ${T}`);
  });
  return { ok: true, published: pub, classes: classIds.length };
});

function classResults(classId, session, T) {
  const ids = all('SELECT DISTINCT student_id FROM grades WHERE class_id=? AND session=? AND term<=?', classId, session, T).map(r => r.student_id);
  return ids
    .map(id => buildResult(id, session, T))
    .filter(r => r.class_id === classId)
    .sort((a, b) => (a.summary.position || 999) - (b.summary.position || 999) || a.student.last_name.localeCompare(b.student.last_name));
}

route('GET', '/api/results/class/:classId', ADMIN, ({ params, query }) => classResults(+params.classId, sessionParam(query), termParam(query)));

route('GET', '/api/results/broadsheet/:classId', ADMIN, ({ params, query }) => {
  const classId = +params.classId;
  const cls = one('SELECT id,name FROM classes WHERE id=?', classId);
  if (!cls) throw new HttpError(404, 'Class not found');
  const session = sessionParam(query), T = termParam(query);
  const results = classResults(classId, session, T);
  const subjSet = new Set();
  for (const r of results) for (const s of r.subjects) subjSet.add(s.subject);
  const subjects = [...subjSet].sort((a, b) => a.localeCompare(b));
  const rows = results.map(r => {
    const scores = {};
    for (const s of r.subjects) {
      scores[s.subject] = T === 3 ? s.average : s.total;
    }
    return {
      student: r.student,
      scores,
      total: T === 3 ? r.cumulative.total : r.summary.total,
      average: T === 3 ? r.cumulative.average : r.summary.average,
      grade: T === 3 ? r.cumulative.grade : r.summary.grade,
      position: T === 3 ? r.cumulative.position : r.summary.position
    };
  });
  return { class_id: cls.id, class_name: cls.name, session, term: T, published: isPublished(session, T, cls.id), subjects, rows };
});

route('GET', '/api/results/:id', AUTHED, ({ user, params, query }) => {
  const id = +params.id; resultAccess(user, id);
  const session = sessionParam(query), T = termParam(query);
  const res = buildResult(id, session, T);
  if ((user.role === 'parent' || user.role === 'student') && !res.published) {
    throw new HttpError(403, 'Results for this class and term have not been published yet');
  }
  return res;
});

/* ======================================================================================
   School fees: templates, waivers, bursar queue, parent uploads, receipts
   ====================================================================================== */
const ACCOUNT_KEYS = ['bankName', 'accountName', 'accountNumber', 'payNote'];
const naira = n => '₦' + (Math.round(n * 100) / 100).toLocaleString('en-NG', { maximumFractionDigits: 2 });
const feeSession = q => { const s = (q && q.session) || getSettings().session; if (!/^\d{4}\/\d{4}$/.test(s)) throw bad('Invalid session'); return s; };
const money = (v, label) => { const n = r2(Number(v)); if (!Number.isFinite(n) || n <= 0 || n > 1e9) throw bad(`${label} must be a number greater than 0`); return n; };
const FEE_TERMS = [0, 1, 2, 3];

function feeBalance(studentId, session) {
  const sum = status => one('SELECT COALESCE(SUM(amount),0) n FROM payments WHERE student_id=? AND session=? AND status=?', studentId, session, status).n;
  const total = r2(one('SELECT COALESCE(SUM(amount),0) n FROM fee_items WHERE student_id=? AND session=?', studentId, session).n);
  const waivers = r2(one('SELECT COALESCE(SUM(amount),0) n FROM fee_waivers WHERE student_id=? AND session=?', studentId, session).n);
  const net_total = r2(Math.max(0, total - waivers));
  const paid = r2(sum('confirmed')), pending = r2(sum('pending'));
  return { total, waivers, net_total, paid, pending, balance: r2(net_total - paid) };
}
function feeStudent(studentId) {
  const s = one('SELECT s.id,s.admission_no,s.first_name,s.last_name,s.parent_id,s.status,c.name AS class_name FROM students s LEFT JOIN classes c ON c.id=s.class_id WHERE s.id=?', studentId);
  if (!s) throw new HttpError(404, 'Student not found');
  return s;
}
function feeAccess(user, studentId) {
  const s = feeStudent(studentId);
  if (user.role === 'parent' && s.parent_id !== user.ref_id) throw new HttpError(403, 'You cannot view this student\'s fees');
  return s;
}
const PAYMENT_COLS = `id,student_id,session,amount,paid_on,note,status,reject_reason,created_at,confirmed_at,receipt_no,(image IS NOT NULL) AS has_image`;
const paymentRow = id => one(`SELECT ${PAYMENT_COLS} FROM payments WHERE id=?`, id) || (() => { throw new HttpError(404, 'Payment not found'); })();
/* keeps the figures a receipt was issued with, so it never changes when fees or discounts are edited later */
function freezeReceipt(paymentId) {
  const p = one('SELECT student_id,session FROM payments WHERE id=?', paymentId);
  const s = feeStudent(p.student_id), b = feeBalance(p.student_id, p.session);
  run('UPDATE payments SET receipt_snapshot=? WHERE id=?', JSON.stringify({ first_name: s.first_name, last_name: s.last_name, admission_no: s.admission_no, class_name: s.class_name,
    total: b.total, waivers: b.waivers, net_total: b.net_total, paid_to_date: b.paid, balance_after: b.balance }), paymentId);
}
route('GET', '/api/fees/account', FEE_VIEWERS, () => {
  const o = Object.fromEntries(ACCOUNT_KEYS.map(k => [k, '']));
  for (const r of all('SELECT key,value FROM settings')) if (r.key in o) o[r.key] = r.value;
  return o;
});
route('PUT', '/api/fees/account', BURSAR, ({ body, user }) => {
  const out = {};
  for (const k of ACCOUNT_KEYS) out[k] = String(body[k] ?? '').trim().slice(0, k === 'payNote' ? 500 : 120);
  if (out.accountNumber && !/^[0-9 -]{6,20}$/.test(out.accountNumber)) throw bad('Account number should contain digits only');
  tx(() => { for (const [k, v] of Object.entries(out)) run('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', k, v); });
  logAudit({ ...user, name: displayName(user) }, 'update_school_account', out.accountNumber || 'cleared', out.bankName);
  return out;
});
route('GET', '/api/fees/sessions', FEE_VIEWERS, () => {
  const set = new Set([
    ...all('SELECT DISTINCT session FROM fee_items').map(r => r.session),
    ...all('SELECT DISTINCT session FROM fee_templates').map(r => r.session)
  ]);
  set.add(getSettings().session);
  return [...set].sort().reverse();
});

route('GET', '/api/fees/summary', BURSAR, ({ query }) => {
  const session = feeSession(query);
  const w = ["(s.status='active' OR EXISTS(SELECT 1 FROM fee_items f WHERE f.student_id=s.id AND f.session=?) OR EXISTS(SELECT 1 FROM payments p WHERE p.student_id=s.id AND p.session=?))"];
  const p = [session, session];
  if (query.class_id) { w.push('s.class_id=?'); p.push(+query.class_id); }
  const students = all(`SELECT s.id FROM students s WHERE ${w.join(' AND ')}`, ...p);
  let gross_total = 0, waivers_total = 0, net_total = 0, collected = 0, pending_amount = 0, pending_count = 0, outstanding = 0, paid_up_count = 0;
  for (const s of students) {
    const b = feeBalance(s.id, session);
    gross_total += b.total;
    waivers_total += b.waivers;
    net_total += b.net_total;
    collected += b.paid;
    pending_amount += b.pending;
    if (b.balance > 0) outstanding += b.balance;
    if (b.net_total > 0 && b.balance <= 0) paid_up_count++;
  }
  pending_count = one("SELECT COUNT(*) n FROM payments WHERE session=? AND status='pending'", session).n;
  return {
    session,
    student_count: students.length,
    paid_up_count,
    gross_total: r2(gross_total),
    waivers_total: r2(waivers_total),
    net_total: r2(net_total),
    collected: r2(collected),
    pending_amount: r2(pending_amount),
    pending_count,
    outstanding: r2(outstanding)
  };
});

/* ----- bursar: student fees, templates & waivers ----- */
route('GET', '/api/fees/students', BURSAR, ({ query }) => {
  const session = feeSession(query), w = [], p = [session, session, session, session];
  if (query.status === 'all') {
    // no status filter
  } else if (['active', 'graduated', 'withdrawn'].includes(query.status)) {
    w.push('s.status=?'); p.push(query.status);
  } else {
    w.push(`(s.status='active' OR COALESCE((SELECT SUM(amount) FROM fee_items f WHERE f.student_id=s.id AND f.session=?),0) - COALESCE((SELECT SUM(amount) FROM fee_waivers fw WHERE fw.student_id=s.id AND fw.session=?),0) - COALESCE((SELECT SUM(amount) FROM payments pm WHERE pm.student_id=s.id AND pm.session=? AND pm.status='confirmed'),0) > 0 OR EXISTS(SELECT 1 FROM payments pm WHERE pm.student_id=s.id AND pm.session=? AND pm.status='pending'))`);
    p.push(session, session, session, session);
  }
  if (query.class_id) { w.push('s.class_id=?'); p.push(+query.class_id); }
  if (query.q) { w.push('(s.first_name LIKE ? OR s.last_name LIKE ? OR s.admission_no LIKE ?)'); const l = `%${query.q}%`; p.push(l, l, l); }
  let rows = all(`SELECT s.id,s.admission_no,s.first_name,s.last_name,s.status,c.name AS class_name,
      COALESCE((SELECT SUM(amount) FROM fee_items f WHERE f.student_id=s.id AND f.session=?),0) AS total,
      COALESCE((SELECT SUM(amount) FROM fee_waivers fw WHERE fw.student_id=s.id AND fw.session=?),0) AS waivers,
      COALESCE((SELECT SUM(amount) FROM payments p WHERE p.student_id=s.id AND p.session=? AND p.status='confirmed'),0) AS paid,
      (SELECT COUNT(*) FROM payments p WHERE p.student_id=s.id AND p.session=? AND p.status='pending') AS pending
    FROM students s LEFT JOIN classes c ON c.id=s.class_id ${w.length ? 'WHERE ' + w.join(' AND ') : ''} ORDER BY c.position, s.last_name, s.first_name LIMIT 1000`, ...p);
  rows = rows.map(r => {
    const total = r2(r.total), waivers = r2(r.waivers), net_total = r2(Math.max(0, total - waivers)), paid = r2(r.paid);
    return { ...r, total, waivers, net_total, paid, balance: r2(net_total - paid) };
  });
  if (query.pay_status === 'unpaid') rows = rows.filter(r => r.net_total > 0 && r.paid <= 0);
  else if (query.pay_status === 'part') rows = rows.filter(r => r.paid > 0 && r.balance > 0);
  else if (query.pay_status === 'paid') rows = rows.filter(r => r.net_total > 0 && r.balance <= 0);
  else if (query.pay_status === 'pending') rows = rows.filter(r => r.pending > 0);
  return rows;
});
route('GET', '/api/fees/students/:id', BURSAR, ({ params, query }) => {
  const session = feeSession(query), student = feeStudent(+params.id);
  return {
    student, session, ...feeBalance(student.id, session),
    items: all('SELECT id,term,title,amount,due_date FROM fee_items WHERE student_id=? AND session=? ORDER BY term,id', student.id, session),
    waiver_items: all('SELECT id,title,amount,reason,created_at FROM fee_waivers WHERE student_id=? AND session=? ORDER BY id', student.id, session),
    payments: all(`SELECT ${PAYMENT_COLS} FROM payments WHERE student_id=? AND session=? ORDER BY id DESC`, student.id, session)
  };
});
function optDueDate(v) {
  const d = nv(v);
  if (!d) return null;
  if (!validDate(d)) throw bad('Due date is not valid (use YYYY-MM-DD)');
  return d;
}
route('POST', '/api/fees/items', BURSAR, ({ body, user }) => {
  const session = feeSession(body), term = +(body.term ?? 0), title = needStr(body.title, 'Fee name'), amount = money(body.amount, 'Amount');
  const dueDate = optDueDate(body.due_date);
  if (!FEE_TERMS.includes(term)) throw bad('Invalid term');
  let ids;
  if (body.class_id) {
    if (!one('SELECT 1 FROM classes WHERE id=?', +body.class_id)) throw bad('Class not found');
    ids = all("SELECT id FROM students WHERE class_id=? AND status='active'", +body.class_id).map(r => r.id);
  } else {
    ids = [...new Set((Array.isArray(body.student_ids) ? body.student_ids : []).map(Number).filter(Boolean))];
  }
  if (!ids.length) throw bad('There are no students to add this fee to');
  return tx(() => {
    for (const id of ids) {
      if (!one('SELECT 1 FROM students WHERE id=?', id)) throw bad('A student in this list no longer exists');
      run('INSERT INTO fee_items(student_id,session,term,title,amount,due_date) VALUES(?,?,?,?,?,?)', id, session, term, title, amount, dueDate);
    }
    const ph = ids.map(() => '?').join(',');
    const parentUids = all(`SELECT DISTINCT u.id FROM users u JOIN students s ON s.parent_id=u.ref_id WHERE u.role='parent' AND u.active=1 AND s.id IN (${ph})`, ...ids).map(r => r.id);
    const dueNote = dueDate ? ` (Due ${dueDate})` : '';
    notifyUsers(parentUids, 'New school fee added', `${title} (${naira(amount)}) has been added for ${session}${dueNote}.`, '#myfees', 'fee');
    logAudit({ ...user, name: displayName(user) }, 'add_fee_item', title, `${naira(amount)} for ${ids.length} student(s) (${session}${dueNote})`);
    return { added: ids.length };
  });
});
route('POST', '/api/fees/remind', BURSAR, ({ body, user }) => {
  const session = feeSession(body);
  const customNote = nv(body.message) ? String(body.message).trim().slice(0, 160) : '';
  let students;
  if (body.student_id) {
    const s = feeStudent(+body.student_id);
    students = [s];
  } else if (body.class_id) {
    if (!one('SELECT 1 FROM classes WHERE id=?', +body.class_id)) throw bad('Class not found');
    students = all("SELECT id,first_name,last_name,parent_id FROM students WHERE class_id=? AND status!='withdrawn'", +body.class_id);
  } else {
    students = all("SELECT id,first_name,last_name,parent_id FROM students WHERE status!='withdrawn'");
  }
  const byParent = new Map();
  let remindedStudents = 0;
  for (const s of students) {
    const bal = feeBalance(s.id, session).balance;
    if (bal <= 0 || !s.parent_id) continue;
    remindedStudents++;
    if (!byParent.has(s.parent_id)) byParent.set(s.parent_id, []);
    byParent.get(s.parent_id).push({ name: `${s.first_name} ${s.last_name}`, balance: bal });
  }
  if (!remindedStudents) throw bad('No students with an outstanding fee balance were found');
  let notifiedParents = 0;
  tx(() => {
    for (const [parentId, kids] of byParent.entries()) {
      const uids = all("SELECT id FROM users WHERE role='parent' AND active=1 AND ref_id=?", parentId).map(r => r.id);
      if (!uids.length) continue;
      notifiedParents++;
      const totalDue = r2(kids.reduce((sum, k) => sum + k.balance, 0));
      const names = kids.map(k => k.name).join(', ');
      const msg = customNote
        ? `${customNote} (${names}: ${naira(totalDue)} due for ${session}).`
        : `Outstanding school fees of ${naira(totalDue)} due for ${names} (${session}).`;
      notifyUsers(uids, 'School Fees Reminder', msg, '#myfees', 'fee');
    }
    logAudit({ ...user, name: displayName(user) }, 'send_fee_reminder', session, `${remindedStudents} student(s), ${notifiedParents} parent(s)`);
  });
  return { reminded_students: remindedStudents, notified_parents: notifiedParents };
});
route('PUT', '/api/fees/items/:id', BURSAR, ({ params, body, user }) => tx(() => {
  const it = one('SELECT * FROM fee_items WHERE id=?', +params.id); if (!it) throw new HttpError(404, 'Fee not found');
  const term = +(body.term ?? it.term); if (!FEE_TERMS.includes(term)) throw bad('Invalid term');
  const nextTitle = needStr(body.title ?? it.title, 'Fee name');
  const nextAmount = money(body.amount ?? it.amount, 'Amount');
  const nextDue = body.due_date === undefined ? it.due_date : optDueDate(body.due_date);
  const curBal = feeBalance(it.student_id, it.session);
  const newTotal = r2(curBal.total - it.amount + nextAmount);
  const newNet = r2(Math.max(0, newTotal - curBal.waivers));
  if (newNet + 0.004 < curBal.paid) {
    throw new HttpError(409, `Cannot reduce this fee below already confirmed payments (${naira(curBal.paid)})`);
  }
  run('UPDATE fee_items SET title=?, amount=?, term=?, due_date=? WHERE id=?', nextTitle, nextAmount, term, nextDue, it.id);
  logAudit({ ...user, name: displayName(user) }, 'edit_fee_item', nextTitle, `${naira(it.amount)} -> ${naira(nextAmount)} (Student #${it.student_id})`);
}));
route('DELETE', '/api/fees/items/:id', BURSAR, ({ params, user }) => tx(() => {
  const it = one('SELECT * FROM fee_items WHERE id=?', +params.id); if (!it) throw new HttpError(404, 'Fee not found');
  const curBal = feeBalance(it.student_id, it.session);
  const newNet = r2(Math.max(0, (curBal.total - it.amount) - curBal.waivers));
  if (newNet + 0.004 < curBal.paid) {
    throw new HttpError(409, `Cannot remove this fee because payments covering it (${naira(curBal.paid)}) have already been confirmed`);
  }
  run('DELETE FROM fee_items WHERE id=?', it.id);
  logAudit({ ...user, name: displayName(user) }, 'delete_fee_item', it.title, `${naira(it.amount)} (Student #${it.student_id})`);
}));

/* fee templates */
route('GET', '/api/fees/templates', BURSAR, ({ query }) => {
  const session = feeSession(query);
  return all(`SELECT t.*, c.name AS class_name FROM fee_templates t JOIN classes c ON c.id=t.class_id
    WHERE t.session=? ORDER BY c.position, t.term, t.id`, session);
});
route('POST', '/api/fees/templates', BURSAR, ({ body, user }) => tx(() => {
  const classId = +body.class_id;
  if (!one('SELECT 1 FROM classes WHERE id=?', classId)) throw bad('Choose a class');
  const session = feeSession(body), term = +(body.term ?? 0);
  if (!FEE_TERMS.includes(term)) throw bad('Invalid term');
  const title = needStr(body.title, 'Fee name'), amount = money(body.amount, 'Amount');
  const dueDate = optDueDate(body.due_date);
  const autoApply = body.auto_apply === false ? 0 : 1;
  const id = Number(run('INSERT INTO fee_templates(class_id,session,term,title,amount,auto_apply,due_date) VALUES(?,?,?,?,?,?,?)',
    classId, session, term, title, amount, autoApply, dueDate).lastInsertRowid);
  let applied = 0;
  if (body.apply_existing) {
    const sids = all("SELECT id FROM students WHERE class_id=? AND status='active'", classId).map(r => r.id);
    for (const sid of sids) {
      if (!one('SELECT 1 FROM fee_items WHERE student_id=? AND session=? AND term=? AND title=?', sid, session, term, title)) {
        run('INSERT INTO fee_items(student_id,session,term,title,amount,due_date) VALUES(?,?,?,?,?,?)', sid, session, term, title, amount, dueDate);
        applied++;
      }
    }
  }
  logAudit({ ...user, name: displayName(user) }, 'create_fee_template', title, `${naira(amount)} for class #${classId}`);
  return { id, applied };
}));
route('POST', '/api/fees/templates/:id/apply', BURSAR, ({ params }) => tx(() => {
  const t = one('SELECT * FROM fee_templates WHERE id=?', +params.id);
  if (!t) throw new HttpError(404, 'Template not found');
  const sids = all("SELECT id FROM students WHERE class_id=? AND status='active'", t.class_id).map(r => r.id);
  let applied = 0;
  for (const sid of sids) {
    if (!one('SELECT 1 FROM fee_items WHERE student_id=? AND session=? AND term=? AND title=?', sid, t.session, t.term, t.title)) {
      run('INSERT INTO fee_items(student_id,session,term,title,amount,due_date) VALUES(?,?,?,?,?,?)', sid, t.session, t.term, t.title, t.amount, t.due_date || null);
      applied++;
    }
  }
  return { applied };
}));
route('DELETE', '/api/fees/templates/:id', BURSAR, ({ params }) => { run('DELETE FROM fee_templates WHERE id=?', +params.id); });

/* fee waivers / discounts */
route('POST', '/api/fees/waivers', BURSAR, ({ body, user }) => tx(() => {
  const s = feeStudent(+body.student_id), session = feeSession(body);
  const title = needStr(body.title, 'Discount / waiver name'), amount = money(body.amount, 'Amount');
  const reason = nv(body.reason) ? String(body.reason).trim().slice(0, 300) : null;
  const b = feeBalance(s.id, session);
  if (b.total <= 0) throw bad('Add fee items before adding a discount or waiver');
  if (amount > b.balance + 0.004) throw bad(`Discount cannot exceed the outstanding balance (${naira(Math.max(0, b.balance))})`);
  const id = Number(run('INSERT INTO fee_waivers(student_id,session,title,amount,reason,created_by) VALUES(?,?,?,?,?,?)',
    s.id, session, title, amount, reason, user.id).lastInsertRowid);
  logAudit({ ...user, name: displayName(user) }, 'add_fee_waiver', `${s.first_name} ${s.last_name}`, `${title}: ${naira(amount)}`);
  return { id };
}));
route('DELETE', '/api/fees/waivers/:id', BURSAR, ({ params, user }) => tx(() => {
  const w = one('SELECT * FROM fee_waivers WHERE id=?', +params.id);
  if (!w) throw new HttpError(404, 'Waiver not found');
  run('DELETE FROM fee_waivers WHERE id=?', w.id);
  logAudit({ ...user, name: displayName(user) }, 'delete_fee_waiver', w.title, `${naira(w.amount)} (Student #${w.student_id})`);
}));

/* ----- the bursar's queue of payments to check ----- */
route('GET', '/api/fees/payments', BURSAR, ({ query }) => {
  const session = feeSession(query), w = ['p.session=?'], p = [session];
  if (['pending', 'confirmed', 'rejected'].includes(query.status)) { w.push('p.status=?'); p.push(query.status); }
  const rows = all(`SELECT p.id,p.student_id,p.session,p.amount,p.paid_on,p.note,p.status,p.reject_reason,p.created_at,p.confirmed_at,p.receipt_no,(p.image IS NOT NULL) AS has_image,
      s.admission_no,s.first_name,s.last_name,c.name AS class_name,pa.name AS parent_name
    FROM payments p JOIN students s ON s.id=p.student_id LEFT JOIN classes c ON c.id=s.class_id LEFT JOIN parents pa ON pa.id=s.parent_id
    WHERE ${w.join(' AND ')} ORDER BY (p.status='pending') DESC, p.id DESC LIMIT 500`, ...p);
  return rows.map(r => ({ ...r, ...feeBalance(r.student_id, r.session) }));
});
route('POST', '/api/fees/payments/:id/confirm', BURSAR, ({ params, body, user }) => tx(() => {
  const p = one('SELECT id,student_id,session,amount,status,submitted_by FROM payments WHERE id=?', +params.id); if (!p) throw new HttpError(404, 'Payment not found');
  if (p.status !== 'pending') throw new HttpError(409, `This payment has already been ${p.status}`);
  const amount = body.amount === undefined || body.amount === '' ? p.amount : money(body.amount, 'Amount');
  const { balance } = feeBalance(p.student_id, p.session);
  if (amount > balance + 0.004) throw bad(`${naira(amount)} is more than the outstanding balance of ${naira(Math.max(balance, 0))}. Correct the amount or reject the payment.`);
  const rc = nextReceiptNo();
  run("UPDATE payments SET status='confirmed', amount=?, confirmed_by=?, confirmed_at=?, receipt_no=?, reject_reason=NULL WHERE id=?",
    amount, user.id, new Date().toISOString(), rc, p.id);
  freezeReceipt(p.id);
  const st = feeStudent(p.student_id);
  const parentUids = all("SELECT id FROM users WHERE role='parent' AND active=1 AND ref_id=?", st.parent_id).map(r => r.id);
  notifyUsers(parentUids, 'Payment confirmed', `${naira(amount)} for ${st.first_name} ${st.last_name} was confirmed (Receipt ${rc}).`, '#myfees', 'payment');
  logAudit({ ...user, name: displayName(user) }, 'confirm_payment', rc, `${st.first_name} ${st.last_name}: ${naira(amount)}`);
  return paymentRow(p.id);
}));
route('POST', '/api/fees/payments/:id/reject', BURSAR, ({ params, body, user }) => tx(() => {
  const p = one('SELECT id,student_id,amount,status FROM payments WHERE id=?', +params.id); if (!p) throw new HttpError(404, 'Payment not found');
  if (p.status !== 'pending') throw new HttpError(409, `This payment has already been ${p.status}`);
  const reason = needStr(body.reason, 'Reason').slice(0, 300);
  run("UPDATE payments SET status='rejected', reject_reason=?, confirmed_by=?, confirmed_at=? WHERE id=?", reason, user.id, new Date().toISOString(), p.id);
  const st = feeStudent(p.student_id);
  const parentUids = all("SELECT id FROM users WHERE role='parent' AND active=1 AND ref_id=?", st.parent_id).map(r => r.id);
  notifyUsers(parentUids, 'Payment rejected', `${naira(p.amount)} for ${st.first_name} ${st.last_name} was rejected: ${reason}`, '#myfees', 'warning');
  logAudit({ ...user, name: displayName(user) }, 'reject_payment', `Payment #${p.id}`, `${st.first_name} ${st.last_name}: ${reason}`);
  return paymentRow(p.id);
}));
route('POST', '/api/fees/payments/:id/void', BURSAR, ({ params, body, user }) => tx(() => {
  const p = one('SELECT id,student_id,amount,status,receipt_no FROM payments WHERE id=?', +params.id); if (!p) throw new HttpError(404, 'Payment not found');
  if (p.status !== 'confirmed') throw new HttpError(409, 'Only a confirmed payment can be cancelled');
  const reason = needStr(body.reason, 'Reason').slice(0, 280);
  run("UPDATE payments SET status='rejected', reject_reason=? WHERE id=?", `Cancelled after confirmation (receipt ${p.receipt_no}): ${reason}`, p.id);
  const st = feeStudent(p.student_id);
  const parentUids = all("SELECT id FROM users WHERE role='parent' AND active=1 AND ref_id=?", st.parent_id).map(r => r.id);
  notifyUsers(parentUids, 'Receipt cancelled', `Receipt ${p.receipt_no} (${naira(p.amount)}) for ${st.first_name} ${st.last_name} was cancelled: ${reason}`, '#myfees', 'warning');
  logAudit({ ...user, name: displayName(user) }, 'void_payment', p.receipt_no, `${st.first_name} ${st.last_name}: ${naira(p.amount)}. ${reason}`);
  return paymentRow(p.id);
}));
route('POST', '/api/fees/payments/record', BURSAR, ({ user, body }) => tx(() => {
  const s = feeStudent(+body.student_id), session = feeSession(body), amount = money(body.amount, 'Amount');
  const how = needStr(body.note, 'How it was paid').slice(0, 300);
  const paidOn = nv(body.paid_on) || todayUtc();
  if (!validDate(paidOn)) throw bad('Date of payment is not valid');
  const { balance } = feeBalance(s.id, session);
  if (amount > balance + 0.004) throw bad(`${naira(amount)} is more than the outstanding balance of ${naira(Math.max(balance, 0))}.`);
  const rc = nextReceiptNo();
  const id = Number(run(`INSERT INTO payments(student_id,session,amount,paid_on,note,status,submitted_by,confirmed_by,confirmed_at,receipt_no)
    VALUES(?,?,?,?,?,'confirmed',?,?,?,?)`, s.id, session, amount, paidOn, how, user.id, user.id, new Date().toISOString(), rc).lastInsertRowid);
  freezeReceipt(id);
  const parentUids = all("SELECT id FROM users WHERE role='parent' AND active=1 AND ref_id=?", s.parent_id).map(r => r.id);
  notifyUsers(parentUids, 'Payment recorded', `${naira(amount)} recorded for ${s.first_name} ${s.last_name} (Receipt ${rc}).`, '#myfees', 'payment');
  logAudit({ ...user, name: displayName(user) }, 'record_payment', rc, `${s.first_name} ${s.last_name}: ${naira(amount)} (${how})`);
  return paymentRow(id);
}));

/* ----- parents: see fees, submit a payment screenshot, print receipts ----- */
route('GET', '/api/my/fees', ['parent'], ({ user, query }) => {
  const session = feeSession(query);
  const kids = all("SELECT s.id,s.first_name,s.last_name,s.admission_no,c.name AS class_name FROM students s LEFT JOIN classes c ON c.id=s.class_id WHERE s.parent_id=? AND s.status!='withdrawn' ORDER BY s.first_name", user.ref_id);
  return {
    session,
    children: kids.map(k => ({
      ...k, ...feeBalance(k.id, session),
      items: all('SELECT id,term,title,amount,due_date FROM fee_items WHERE student_id=? AND session=? ORDER BY term,id', k.id, session),
      waiver_items: all('SELECT id,title,amount,reason FROM fee_waivers WHERE student_id=? AND session=? ORDER BY id', k.id, session),
      payments: all(`SELECT ${PAYMENT_COLS} FROM payments WHERE student_id=? AND session=? ORDER BY id DESC`, k.id, session)
    }))
  };
});
const IMAGE_RE = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/;
route('POST', '/api/fees/payments', ['parent'], ({ user, body }) => tx(() => {
  const s = feeAccess(user, +body.student_id), session = feeSession(body), amount = money(body.amount, 'Amount');
  const paidOn = nv(body.paid_on);
  if (paidOn && (!validDate(paidOn) || paidOn > new Date(Date.now() + 864e5).toISOString().slice(0, 10))) throw bad('Date of payment is not valid');
  const m = IMAGE_RE.exec(String(body.image || '')); if (!m) throw bad('Please attach a screenshot or photo of the payment (PNG, JPG or WebP)');
  const img = Buffer.from(m[2], 'base64'); if (img.length > 900000) throw bad('The screenshot is too large. Please use a smaller image.');
    const isPic = (m[1] === 'image/png' && img.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))) || (m[1] === 'image/jpeg' && img.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) || (m[1] === 'image/webp' && img.subarray(0, 4).toString('latin1') === 'RIFF' && img.subarray(8, 12).toString('latin1') === 'WEBP');
  if (!isPic) throw bad('That file is not a valid picture. Please attach a screenshot or photo of the payment.');
  const f = feeBalance(s.id, session);
  if (f.total <= 0) throw bad('No fees have been set for this child yet. Please contact the school bursar.');
  if (f.balance <= 0) throw bad('All fees for this session have already been paid.');
  if (one("SELECT COUNT(*) n FROM payments WHERE student_id=? AND status='pending'", s.id).n >= 5) throw bad('You already have several payments waiting to be checked. Please wait for the bursar to confirm them.');
  const id = Number(run('INSERT INTO payments(student_id,session,amount,paid_on,note,image,image_type,submitted_by) VALUES(?,?,?,?,?,?,?,?)',
    s.id, session, amount, paidOn, nv(body.note) ? String(body.note).trim().slice(0, 300) : null, img, m[1], user.id).lastInsertRowid);
  notifyRoles(['bursar', 'admin'], 'New fee payment uploaded', `${s.first_name} ${s.last_name}: ${naira(amount)} waiting for verification.`, '#payments', 'payment');
  return paymentRow(id);
}));
route('DELETE', '/api/fees/payments/:id', ['parent'], ({ user, params }) => {
  const p = one('SELECT id,student_id,status FROM payments WHERE id=?', +params.id); if (!p) throw new HttpError(404, 'Payment not found');
  feeAccess(user, p.student_id);
  if (p.status !== 'pending') throw new HttpError(409, 'Only a payment that is still waiting can be withdrawn');
  run('DELETE FROM payments WHERE id=?', p.id);
});
route('GET', '/api/fees/payments/:id/image', FEE_VIEWERS, ({ user, params }) => {
  const p = one('SELECT student_id,image,image_type FROM payments WHERE id=?', +params.id);
  if (!p || !p.image) throw new HttpError(404, 'Screenshot not found');
  feeAccess(user, p.student_id);
  return { __send: true, body: Buffer.from(p.image), headers: { 'Content-Type': p.image_type, 'Content-Disposition': 'inline' } };
});
route('GET', '/api/fees/payments/:id/receipt', FEE_VIEWERS, ({ user, params }) => {
  const p = one(`SELECT ${PAYMENT_COLS} FROM payments WHERE id=?`, +params.id); if (!p) throw new HttpError(404, 'Payment not found');
  const student = feeAccess(user, p.student_id);
  if (p.status !== 'confirmed') throw new HttpError(409, 'A receipt is only available once the bursar has confirmed the payment');
  const verifyCode = signVerify(`receipt:${p.id}:${p.receipt_no}`);
  const verifyPath = `/verify?t=receipt&id=${p.id}&c=${verifyCode}`;
  const vMeta = { verify_code: verifyCode, verify_url: verifyPath, qr_svg: qrSvg(verifyQrUrl(verifyPath), 84) };
  const snapRow = one('SELECT receipt_snapshot FROM payments WHERE id=?', p.id);
  if (snapRow && snapRow.receipt_snapshot) {
    const sn = JSON.parse(snapRow.receipt_snapshot);
    return { payment: p, student: { ...student, first_name: sn.first_name, last_name: sn.last_name, admission_no: sn.admission_no, class_name: sn.class_name },
      total: sn.total, waivers: sn.waivers, net_total: sn.net_total, paid_to_date: sn.paid_to_date, balance_after: sn.balance_after, ...vMeta };
  }
  const b = feeBalance(p.student_id, p.session);
  const paidToDate = r2(one(`SELECT COALESCE(SUM(amount),0) n FROM payments WHERE student_id=? AND session=? AND status='confirmed' AND (confirmed_at<? OR (confirmed_at=? AND id<=?))`,
    p.student_id, p.session, p.confirmed_at, p.confirmed_at, p.id).n);
  return { payment: p, student, total: b.total, waivers: b.waivers, net_total: b.net_total, paid_to_date: paidToDate, balance_after: r2(b.net_total - paidToDate), ...vMeta };
});

/* ---------- announcements, notifications & audit log ---------- */
route('GET', '/api/announcements', AUTHED, ({ user }) => {
  if (user.role === 'admin') {
    return all('SELECT a.*, c.name AS class_name FROM announcements a LEFT JOIN classes c ON c.id=a.class_id ORDER BY a.pinned DESC, a.id DESC LIMIT 50');
  }
  const roleMap = { teacher: 'teachers', parent: 'parents', student: 'students', bursar: 'bursar' };
  const aud = roleMap[user.role] || '';
  let classIds = [];
  if (user.role === 'student') {
    const s = one('SELECT class_id FROM students WHERE id=?', user.ref_id);
    if (s && s.class_id) classIds = [s.class_id];
  } else if (user.role === 'parent') {
    classIds = all("SELECT DISTINCT class_id FROM students WHERE parent_id=? AND status!='withdrawn' AND class_id IS NOT NULL", user.ref_id).map(r => r.class_id);
  } else if (user.role === 'teacher') {
    classIds = all('SELECT DISTINCT class_id FROM assignments WHERE teacher_id=?', user.ref_id).map(r => r.class_id);
  }
  const rows = all('SELECT a.*, c.name AS class_name FROM announcements a LEFT JOIN classes c ON c.id=a.class_id ORDER BY a.pinned DESC, a.id DESC LIMIT 50');
  return rows.filter(a => a.audience === 'all' || a.audience === aud || (a.audience === 'class' && classIds.includes(a.class_id)));
});
route('POST', '/api/announcements', ADMIN, ({ body, user }) => tx(() => {
  const title = needStr(body.title, 'Title').slice(0, 140);
  const msgBody = needStr(body.body, 'Message').slice(0, 2000);
  const audience = body.audience || 'all';
  if (!['all', 'teachers', 'parents', 'students', 'class'].includes(audience)) throw bad('Invalid audience');
  let classId = null;
  if (audience === 'class') {
    classId = +body.class_id;
    if (!one('SELECT 1 FROM classes WHERE id=?', classId)) throw bad('Choose a class');
  }
  const pinned = body.pinned ? 1 : 0;
  const id = Number(run('INSERT INTO announcements(title,body,audience,class_id,pinned,created_by) VALUES(?,?,?,?,?,?)',
    title, msgBody, audience, classId, pinned, user.id).lastInsertRowid);

  let targetUserIds = [];
  if (audience === 'all') targetUserIds = all('SELECT id FROM users WHERE active=1 AND id<>?', user.id).map(r => r.id);
  else if (audience === 'teachers') targetUserIds = all("SELECT id FROM users WHERE active=1 AND role='teacher'").map(r => r.id);
  else if (audience === 'parents') targetUserIds = all("SELECT id FROM users WHERE active=1 AND role='parent'").map(r => r.id);
  else if (audience === 'students') targetUserIds = all("SELECT id FROM users WHERE active=1 AND role='student'").map(r => r.id);
  else if (audience === 'class') {
    const stu = all("SELECT id FROM users WHERE active=1 AND role='student' AND ref_id IN (SELECT id FROM students WHERE class_id=? AND status='active')", classId).map(r => r.id);
    const par = all("SELECT id FROM users WHERE active=1 AND role='parent' AND ref_id IN (SELECT DISTINCT parent_id FROM students WHERE class_id=? AND parent_id IS NOT NULL AND status!='withdrawn')", classId).map(r => r.id);
    const tch = all("SELECT id FROM users WHERE active=1 AND role='teacher' AND ref_id IN (SELECT DISTINCT teacher_id FROM assignments WHERE class_id=?)", classId).map(r => r.id);
    targetUserIds = [...stu, ...par, ...tch];
  }
  notifyUsers(targetUserIds, title, msgBody.slice(0, 160), '#dashboard', 'announcement');
  logAudit({ ...user, name: displayName(user) }, 'post_announcement', title, `Audience: ${audience}`);
  return { id };
}));
route('DELETE', '/api/announcements/:id', ADMIN, ({ params, user }) => {
  const a = one('SELECT title FROM announcements WHERE id=?', +params.id);
  if (!a) throw new HttpError(404, 'Announcement not found');
  run('DELETE FROM announcements WHERE id=?', +params.id);
  logAudit({ ...user, name: displayName(user) }, 'delete_announcement', a.title, null);
});

route('GET', '/api/notifications', AUTHED, ({ user, query }) => {
  const limit = Math.min(100, Math.max(1, +query.limit || 30));
  const items = all('SELECT id,title,body,link,kind,is_read,created_at FROM notifications WHERE user_id=? ORDER BY id DESC LIMIT ?', user.id, limit);
  const unread = one('SELECT COUNT(*) n FROM notifications WHERE user_id=? AND is_read=0', user.id).n;
  return { unread, items };
});
route('POST', '/api/notifications/read', AUTHED, ({ user, body }) => {
  if (body.all) run('UPDATE notifications SET is_read=1 WHERE user_id=? AND is_read=0', user.id);
  else if (body.id) run('UPDATE notifications SET is_read=1 WHERE id=? AND user_id=?', +body.id, user.id);
  const unread = one('SELECT COUNT(*) n FROM notifications WHERE user_id=? AND is_read=0', user.id).n;
  return { unread };
});

route('GET', '/api/push/vapid-key', AUTHED, () => ({ publicKey: getVapidKeys().publicKey }));

route('POST', '/api/push/subscribe', AUTHED, ({ user, body, req }) => {
  const endpoint = needStr(body.endpoint, 'Push endpoint').slice(0, 1000);
  let parsedUrl;
  try { parsedUrl = new URL(endpoint); } catch { throw bad('Invalid push endpoint URL'); }
  const isLocal = parsedUrl.hostname === '127.0.0.1' || parsedUrl.hostname === 'localhost';
  if (parsedUrl.protocol !== 'https:' && !(parsedUrl.protocol === 'http:' && isLocal)) {
    throw bad('Push endpoint must use HTTPS');
  }
  const p256dh = needStr(body.keys && body.keys.p256dh, 'Push p256dh key');
  const auth = needStr(body.keys && body.keys.auth, 'Push auth key');
  if (Buffer.from(p256dh, 'base64url').length !== 65 || Buffer.from(auth, 'base64url').length !== 16) {
    throw bad('Invalid push subscription keys');
  }
  const ua = String(req.headers['user-agent'] || '').slice(0, 300);
  run(`INSERT INTO push_subscriptions(user_id,endpoint,p256dh,auth,user_agent,last_used_at)
    VALUES(?,?,?,?,?,datetime('now'))
    ON CONFLICT(endpoint) DO UPDATE SET
      user_id=excluded.user_id, p256dh=excluded.p256dh, auth=excluded.auth,
      user_agent=excluded.user_agent, last_used_at=datetime('now')`,
    user.id, endpoint, p256dh, auth, ua);
  return { ok: true };
});

route('POST', '/api/push/unsubscribe', AUTHED, ({ user, body }) => {
  if (body.all) {
    run('DELETE FROM push_subscriptions WHERE user_id=?', user.id);
  } else if (body.endpoint) {
    run('DELETE FROM push_subscriptions WHERE endpoint=? AND user_id=?', String(body.endpoint), user.id);
  }
  return { ok: true };
});

route('POST', '/api/push/test', AUTHED, ({ user }) => {
  const count = one('SELECT COUNT(*) n FROM push_subscriptions WHERE user_id=?', user.id).n;
  if (!count) throw bad('No push subscription is active on this account yet');
  notifyUsers([user.id], 'Test notification', 'Push notifications are working on your device!', '#dashboard', 'info');
  return { ok: true, devices: count };
});

route('GET', '/api/audit', ADMIN, ({ query }) => {
  const limit = Math.min(250, Math.max(1, +query.limit || 100));
  return all('SELECT * FROM audit_log ORDER BY id DESC LIMIT ?', limit);
});

/* ---------- public document verification (QR codes on receipts & results) ---------- */
function verifyDocument(query) {
  const t = String(query.t || '');
  const code = String(query.c || '');
  const school = getSettings().schoolName || 'School Portal';
  if (t === 'receipt') {
    const pid = +query.id;
    const p = one('SELECT id,student_id,session,amount,paid_on,status,confirmed_at,receipt_no,receipt_snapshot FROM payments WHERE id=?', pid);
    if (!p || !p.receipt_no || !verifyTokenEq(`receipt:${p.id}:${p.receipt_no}`, code)) {
      return { valid: false, reason: 'Invalid or tampered receipt verification code.' };
    }
    if (p.status !== 'confirmed') {
      return { valid: false, reason: `Receipt ${p.receipt_no} has been cancelled / voided.` };
    }
    let stName = '';
    if (p.receipt_snapshot) {
      try { const sn = JSON.parse(p.receipt_snapshot); stName = `${sn.first_name} ${sn.last_name} (${sn.admission_no})`; } catch {}
    }
    if (!stName) {
      const s = one('SELECT first_name,last_name,admission_no FROM students WHERE id=?', p.student_id);
      if (s) stName = `${s.first_name} ${s.last_name} (${s.admission_no})`;
    }
    return {
      valid: true, kind: 'receipt', school,
      receipt_no: p.receipt_no, student: stName, session: p.session,
      amount: p.amount, paid_on: p.paid_on, confirmed_at: p.confirmed_at
    };
  }
  if (t === 'result') {
    const sid = +query.s, session = String(query.ses || ''), term = +query.term;
    if (!sid || !session || ![1, 2, 3].includes(term) || !verifyTokenEq(`result:${sid}:${session}:${term}`, code)) {
      return { valid: false, reason: 'Invalid or tampered report card verification code.' };
    }
    const r = buildResult(sid, session, term);
    if (!r.published) return { valid: false, reason: 'These results have not been published yet.' };
    return {
      valid: true, kind: 'result', school,
      student: `${r.student.first_name} ${r.student.last_name} (${r.student.admission_no})`,
      class_name: r.class_name, session: r.session, term: r.term,
      average: r.summary.average, grade: r.summary.grade || '', position: r.summary.position
    };
  }
  return { valid: false, reason: 'Unknown document type.' };
}
route('GET', '/api/verify', null, ({ query }) => verifyDocument(query));

/* ---------- academic calendar & exam timetable ---------- */
route('GET', '/api/calendar', AUTHED, ({ user }) => {
  let classIds = [];
  if (user.role === 'student') {
    const s = one('SELECT class_id FROM students WHERE id=?', user.ref_id);
    if (s && s.class_id) classIds = [s.class_id];
  } else if (user.role === 'parent') {
    classIds = all("SELECT DISTINCT class_id FROM students WHERE parent_id=? AND status!='withdrawn' AND class_id IS NOT NULL", user.ref_id).map(r => r.class_id);
  } else if (user.role === 'teacher') {
    classIds = all('SELECT DISTINCT class_id FROM assignments WHERE teacher_id=?', user.ref_id).map(r => r.class_id);
  }
  const rows = all('SELECT e.*, c.name AS class_name FROM calendar_events e LEFT JOIN classes c ON c.id=e.class_id ORDER BY e.event_date ASC, e.id ASC LIMIT 120');
  if (user.role === 'admin' || user.role === 'bursar') return rows;
  return rows.filter(e => !e.class_id || classIds.includes(e.class_id));
});
route('POST', '/api/calendar', ADMIN, ({ body, user }) => tx(() => {
  const title = needStr(body.title, 'Event title').slice(0, 140);
  const kind = ['event', 'exam', 'holiday', 'pta'].includes(body.kind) ? body.kind : 'event';
  const eventDate = needStr(body.event_date, 'Start date');
  if (!validDate(eventDate)) throw bad('Start date is not valid');
  const endDate = nv(body.end_date);
  if (endDate && (!validDate(endDate) || endDate < eventDate)) throw bad('End date is not valid');
  const classId = body.class_id ? +body.class_id : null;
  if (classId && !one('SELECT 1 FROM classes WHERE id=?', classId)) throw bad('Class not found');
  const details = nv(body.details) ? String(body.details).trim().slice(0, 500) : null;
  const id = Number(run('INSERT INTO calendar_events(title,kind,event_date,end_date,class_id,details,created_by) VALUES(?,?,?,?,?,?,?)',
    title, kind, eventDate, endDate, classId, details, user.id).lastInsertRowid);
  if (body.notify !== false) {
    let uids = [];
    if (classId) {
      const stu = all("SELECT id FROM users WHERE active=1 AND role='student' AND ref_id IN (SELECT id FROM students WHERE class_id=? AND status='active')", classId).map(r => r.id);
      const par = all("SELECT id FROM users WHERE active=1 AND role='parent' AND ref_id IN (SELECT DISTINCT parent_id FROM students WHERE class_id=? AND parent_id IS NOT NULL AND status!='withdrawn')", classId).map(r => r.id);
      const tch = all("SELECT id FROM users WHERE active=1 AND role='teacher' AND ref_id IN (SELECT DISTINCT teacher_id FROM assignments WHERE class_id=?)", classId).map(r => r.id);
      uids = [...stu, ...par, ...tch];
    } else {
      uids = all('SELECT id FROM users WHERE active=1 AND id<>?', user.id).map(r => r.id);
    }
    const label = kind === 'exam' ? 'Exam Timetable' : kind === 'pta' ? 'PTA Event' : kind === 'holiday' ? 'Holiday Notice' : 'School Calendar';
    notifyUsers(uids, `${label}: ${title}`, `${eventDate}${endDate ? ' to ' + endDate : ''}${details ? ' — ' + details.slice(0, 100) : ''}`, '#calendar', 'info');
  }
  logAudit({ ...user, name: displayName(user) }, 'add_calendar_event', title, `${kind} on ${eventDate}`);
  return { id };
}));
route('DELETE', '/api/calendar/:id', ADMIN, ({ params, user }) => {
  const ev = one('SELECT title FROM calendar_events WHERE id=?', +params.id);
  if (!ev) throw new HttpError(404, 'Event not found');
  run('DELETE FROM calendar_events WHERE id=?', +params.id);
  logAudit({ ...user, name: displayName(user) }, 'delete_calendar_event', ev.title, null);
});

/* ---------- visual analytics (fees by class, subject performance, attendance) ---------- */
route('GET', '/api/analytics', BURSAR, ({ query }) => {
  const st = getSettings();
  const session = nv(query.session) || st.session;
  const term = +(query.term || st.term || 1);
  const classes = all('SELECT id,name FROM classes ORDER BY position');
  const feesByClass = classes.map(c => {
    const gross = r2(one(`SELECT COALESCE(SUM(f.amount),0) n FROM fee_items f JOIN students s ON s.id=f.student_id WHERE s.class_id=? AND f.session=?`, c.id, session).n);
    const waivers = r2(one(`SELECT COALESCE(SUM(w.amount),0) n FROM fee_waivers w JOIN students s ON s.id=w.student_id WHERE s.class_id=? AND w.session=?`, c.id, session).n);
    const collected = r2(one(`SELECT COALESCE(SUM(p.amount),0) n FROM payments p JOIN students s ON s.id=p.student_id WHERE s.class_id=? AND p.session=? AND p.status='confirmed'`, c.id, session).n);
    const net = r2(Math.max(0, gross - waivers));
    const outstanding = r2(Math.max(0, net - collected));
    return { class_id: c.id, class_name: c.name, net, collected, outstanding };
  }).filter(x => x.net > 0 || x.collected > 0);

  const subRows = all(`
    SELECT sub.name AS subject, COUNT(*) cnt,
      ROUND(AVG(COALESCE(g.ca,0) + COALESCE(g.exam,0)), 1) avg_score,
      SUM(CASE WHEN (COALESCE(g.ca,0) + COALESCE(g.exam,0)) >= 40 THEN 1 ELSE 0 END) passed
    FROM grades g JOIN subjects sub ON sub.id=g.subject_id
    WHERE g.session=? AND g.term=?
    GROUP BY sub.id ORDER BY avg_score DESC`, session, term);
  const subjects = subRows.map(r => ({
    subject: r.subject,
    count: Number(r.cnt),
    avg_score: Number(r.avg_score || 0),
    pass_rate: r.cnt ? Math.round((Number(r.passed || 0) / Number(r.cnt)) * 100) : 0
  }));

  const att = one(`
    SELECT COUNT(*) total,
      SUM(CASE WHEN status='present' THEN 1 ELSE 0 END) present,
      SUM(CASE WHEN status='late' THEN 1 ELSE 0 END) late,
      SUM(CASE WHEN status='absent' THEN 1 ELSE 0 END) absent
    FROM attendance_daily WHERE session=? AND term=?`, session, term);
  return {
    session, term,
    fees_by_class: feesByClass,
    subjects,
    attendance: {
      total: Number(att.total || 0),
      present: Number(att.present || 0),
      late: Number(att.late || 0),
      absent: Number(att.absent || 0)
    }
  };
});

/* ---------- two-way parent inquiries ---------- */
route('GET', '/api/inquiries', ['parent', 'admin', 'bursar'], ({ user }) => {
  const baseSql = `SELECT i.*, p.name AS parent_name,
    (SELECT COUNT(*) FROM inquiry_messages m WHERE m.inquiry_id=i.id) AS msg_count,
    (SELECT body FROM inquiry_messages m WHERE m.inquiry_id=i.id ORDER BY m.id DESC LIMIT 1) AS last_message
    FROM inquiries i JOIN parents p ON p.id=i.parent_id`;
  if (user.role === 'parent') return all(`${baseSql} WHERE i.parent_id=? ORDER BY i.status='open' DESC, i.updated_at DESC, i.id DESC`, user.ref_id);
  if (user.role === 'bursar') return all(`${baseSql} WHERE i.category='fees' ORDER BY i.status='open' DESC, i.updated_at DESC, i.id DESC`);
  return all(`${baseSql} ORDER BY i.status='open' DESC, i.updated_at DESC, i.id DESC LIMIT 100`);
});
route('POST', '/api/inquiries', ['parent'], ({ user, body }) => tx(() => {
  const category = ['fees', 'academics', 'general'].includes(body.category) ? body.category : 'general';
  const subject = needStr(body.subject, 'Subject').slice(0, 140);
  const msg = needStr(body.message, 'Message').slice(0, 1500);
  const pName = displayName(user);
  const id = Number(run('INSERT INTO inquiries(parent_id,category,subject) VALUES(?,?,?)', user.ref_id, category, subject).lastInsertRowid);
  run('INSERT INTO inquiry_messages(inquiry_id,sender_id,sender_role,sender_name,body) VALUES(?,?,?,?,?)', id, user.id, user.role, pName, msg);
  const notifyTo = category === 'fees' ? ['bursar', 'admin'] : ['admin'];
  notifyRoles(notifyTo, `New Parent Inquiry: ${subject}`, `${pName}: ${msg.slice(0, 140)}`, '#inquiries', 'info');
  return { id };
}));
route('GET', '/api/inquiries/:id', ['parent', 'admin', 'bursar'], ({ user, params }) => {
  const inq = one('SELECT i.*, p.name AS parent_name FROM inquiries i JOIN parents p ON p.id=i.parent_id WHERE i.id=?', +params.id);
  if (!inq) throw new HttpError(404, 'Inquiry not found');
  if (user.role === 'parent' && inq.parent_id !== user.ref_id) throw new HttpError(403, 'Access denied');
  if (user.role === 'bursar' && inq.category !== 'fees') throw new HttpError(403, 'Access denied');
  const messages = all('SELECT * FROM inquiry_messages WHERE inquiry_id=? ORDER BY id ASC', inq.id);
  return { inquiry: inq, messages };
});
route('POST', '/api/inquiries/:id/reply', ['parent', 'admin', 'bursar'], ({ user, params, body }) => tx(() => {
  const inq = one('SELECT * FROM inquiries WHERE id=?', +params.id);
  if (!inq) throw new HttpError(404, 'Inquiry not found');
  if (user.role === 'parent' && inq.parent_id !== user.ref_id) throw new HttpError(403, 'Access denied');
  if (user.role === 'bursar' && inq.category !== 'fees') throw new HttpError(403, 'Access denied');
  const msg = needStr(body.message, 'Reply message').slice(0, 1500);
  const sName = displayName(user);
  run('INSERT INTO inquiry_messages(inquiry_id,sender_id,sender_role,sender_name,body) VALUES(?,?,?,?,?)', inq.id, user.id, user.role, sName, msg);
  run("UPDATE inquiries SET status='open', updated_at=datetime('now') WHERE id=?", inq.id);
  if (user.role === 'parent') {
    notifyRoles(inq.category === 'fees' ? ['bursar', 'admin'] : ['admin'], `Inquiry Reply: ${inq.subject}`, `${sName}: ${msg.slice(0, 140)}`, '#inquiries', 'info');
  } else {
    const parentUids = all("SELECT id FROM users WHERE role='parent' AND active=1 AND ref_id=?", inq.parent_id).map(r => r.id);
    notifyUsers(parentUids, `School Reply: ${inq.subject}`, `${sName}: ${msg.slice(0, 140)}`, '#inquiries', 'info');
  }
  return { ok: true };
}));
route('POST', '/api/inquiries/:id/close', ['parent', 'admin', 'bursar'], ({ user, params }) => {
  const inq = one('SELECT * FROM inquiries WHERE id=?', +params.id);
  if (!inq) throw new HttpError(404, 'Inquiry not found');
  if (user.role === 'parent' && inq.parent_id !== user.ref_id) throw new HttpError(403, 'Access denied');
  if (user.role === 'bursar' && inq.category !== 'fees') throw new HttpError(403, 'Access denied');
  run("UPDATE inquiries SET status='closed', updated_at=datetime('now') WHERE id=?", inq.id);
  return { ok: true };
});

/* ======================================================================================
   The platform: school addresses, owner login, subscriptions, quotas, impersonation, backups
   ====================================================================================== */
const SUBDOMAIN_RE = /^[a-z0-9][a-z0-9-]{0,28}[a-z0-9]$/;
const RESERVED = new Set(['www', 'platform', 'admin', 'api', 'app', 'mail', 'smtp', 'ftp', 'ns1', 'ns2', 'static', 'cdn', 'support', 'help', 'status', 'billing', 'login', 'portal']);
const compile = pattern => new RegExp('^' + pattern.replace(/:(\w+)/g, '(?<$1>[^/]+)') + '$');

const pageHtml = (title, msg) => `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title>
<style>body{font-family:system-ui,-apple-system,"Segoe UI",sans-serif;background:#f8fafc;color:#0f172a;display:grid;place-items:center;min-height:100vh;margin:0}div{max-width:420px;padding:32px;text-align:center}h1{font-size:22px;margin:0 0 8px}p{color:#64748b;margin:0}</style></head>
<body><div><h1>${title}</h1><p>${msg}</p></div></body></html>`;
function unavailable(res, url, status, msg) {
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/platform-api/')) return send(res, status, { error: msg });
  return send(res, status, pageHtml(status === 404 ? 'Not found' : 'Unavailable', msg));
}
function sendError(res, e) {
  if (res.headersSent) { try { res.end(); } catch { /* ignore */ } return; }
  if (e instanceof HttpError) return send(res, e.status, { error: e.message });
  if (e && /UNIQUE constraint failed: students.admission_no/.test(e.message)) return send(res, 409, { error: 'That admission number is already used' });
  if (e && /UNIQUE constraint failed: (classes|subjects)\.name/.test(e.message)) return send(res, 409, { error: 'That name already exists' });
  if (e && /UNIQUE constraint failed: users.username/.test(e.message)) return send(res, 409, { error: 'That username is already taken' });
  console.error(e);
  send(res, 500, { error: 'Something went wrong on the server' });
}
const STATIC_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon'
};
function serveSchoolStatic(req, res, url) {
  if (req.method !== 'GET') return send(res, 405, { error: 'Not allowed' });
  if (url.pathname === '/manifest.webmanifest') {
    const s = getSettings();
    const manifest = {
      name: s.schoolName,
      short_name: s.logoText || s.schoolName.slice(0, 16),
      description: s.tagline || 'School Portal',
      start_url: '/',
      scope: '/',
      display: 'standalone',
      background_color: '#f8fafc',
      theme_color: s.primaryColor || '#047857',
      icons: [
        { src: '/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
        { src: '/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
        { src: '/icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any' }
      ]
    };
    return send(res, 200, JSON.stringify(manifest), { 'Content-Type': 'application/manifest+json; charset=utf-8' });
  }
  if (url.pathname === '/icon.svg') {
    const s = getSettings();
    return send(res, 200, schoolSvgIcon(s.primaryColor), { 'Content-Type': 'image/svg+xml; charset=utf-8', 'Cache-Control': 'public, max-age=3600' });
  }
  if (url.pathname === '/icon-192.png' || url.pathname === '/icon-512.png') {
    const s = getSettings();
    const size = url.pathname === '/icon-512.png' ? 512 : 192;
    return send(res, 200, makePngIcon(size, s.primaryColor), { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=3600' });
  }
  const index = path.join(PUBLIC_DIR, 'index.html');
  let full = '';
  try { full = path.normalize(path.join(PUBLIC_DIR, url.pathname === '/' ? '/index.html' : decodeURIComponent(url.pathname))); } catch { /* bad encoding */ }
  const hidden = path.basename(full) === 'platform.html';
  if (!full.startsWith(PUBLIC_DIR + path.sep) || hidden || !fs.existsSync(full) || fs.statSync(full).isDirectory()) return send(res, 200, fs.readFileSync(index));
  res.writeHead(200, { 'Content-Type': STATIC_TYPES[path.extname(full).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-cache', ...SEC });
  return res.end(fs.readFileSync(full));
}

function createApp(opts = {}) {
  const env = process.env;
  const dataDir = path.resolve(opts.dataDir || env.DATA_DIR || path.join(__dirname, 'data'));
  const baseDomain = String(opts.baseDomain || env.BASE_DOMAIN || 'localhost').toLowerCase();
  const platformHost = String(opts.platformHost || env.PLATFORM_HOST || `platform.${baseDomain}`).toLowerCase();
  const defaultSchool = String(opts.defaultSchool ?? env.DEFAULT_SCHOOL ?? '').toLowerCase();
  const backupRoot = path.resolve(opts.backupDir || env.BACKUP_DIR || path.join(dataDir, 'backups'));
  const backupKeep = +opts.backupKeep || +env.BACKUP_KEEP || 14;
  const log = opts.quiet ? () => {} : console.log;
  fs.mkdirSync(path.join(dataDir, 'schools'), { recursive: true });

  /* ----- the registry: which address belongs to which school ----- */
  const reg = new DatabaseSync(path.join(dataDir, 'registry.db'));
  reg.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS schools(id INTEGER PRIMARY KEY, subdomain TEXT UNIQUE NOT NULL, name TEXT NOT NULL, db_file TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active', paid_until TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')));
    CREATE TABLE IF NOT EXISTS platform_users(id INTEGER PRIMARY KEY, username TEXT UNIQUE NOT NULL COLLATE NOCASE, pw_hash TEXT NOT NULL, salt TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS platform_sessions(token TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES platform_users(id) ON DELETE CASCADE, expires INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS platform_audit(id INTEGER PRIMARY KEY, actor TEXT NOT NULL, action TEXT NOT NULL, target_subdomain TEXT, details TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')));
    CREATE TABLE IF NOT EXISTS impersonate_tokens(token TEXT PRIMARY KEY, subdomain TEXT NOT NULL, expires INTEGER NOT NULL, created_by TEXT NOT NULL);`);

  const schoolCols = new Set(reg.prepare('PRAGMA table_info(schools)').all().map(c => c.name));
  if (!schoolCols.has('plan')) reg.exec("ALTER TABLE schools ADD COLUMN plan TEXT NOT NULL DEFAULT 'standard'");
  if (!schoolCols.has('max_students')) reg.exec('ALTER TABLE schools ADD COLUMN max_students INTEGER');
  if (!schoolCols.has('grace_days')) reg.exec('ALTER TABLE schools ADD COLUMN grace_days INTEGER NOT NULL DEFAULT 7');
  if (!schoolCols.has('auto_suspend')) reg.exec('ALTER TABLE schools ADD COLUMN auto_suspend INTEGER NOT NULL DEFAULT 0');

  const regAll = (sql, ...p) => reg.prepare(sql).all(...p);
  const regOne = (sql, ...p) => reg.prepare(sql).get(...p);
  const regRun = (sql, ...p) => reg.prepare(sql).run(...p);
  const pfAudit = (actor, action, target, details) => {
    try { regRun('INSERT INTO platform_audit(actor,action,target_subdomain,details) VALUES(?,?,?,?)', actor, action, target || null, details || null); } catch { /* ignore */ }
  };

  function pfSetPassword(userId, pw, keepToken) {
    const salt = crypto.randomBytes(16).toString('hex');
    regRun('UPDATE platform_users SET salt=?, pw_hash=? WHERE id=?', salt, hashPw(pw, salt), userId);
    if (keepToken) regRun('DELETE FROM platform_sessions WHERE user_id=? AND token<>?', userId, keepToken);
    else regRun('DELETE FROM platform_sessions WHERE user_id=?', userId);
  }
  if (!regOne('SELECT 1 FROM platform_users')) {
    const given = opts.platformPassword || env.PLATFORM_PASSWORD;
    const pw = given || genPassword(12);
    regRun('INSERT INTO platform_users(username,pw_hash,salt) VALUES(?,?,?)', 'owner', 'x', 'x');
    pfSetPassword(Number(regOne('SELECT id FROM platform_users WHERE username=?', 'owner').id), pw);
    if (given) log('Platform owner account created. Username: owner');
    else {
      const msg = `\n  Platform owner account created\n  Username: owner\n  Password: ${pw}\n  (sign in at the platform address, then use "Change my password")\n`;
      log(msg);
      try { fs.writeFileSync(path.join(dataDir, 'FIRST_PLATFORM_LOGIN.txt'), msg + '\n  Delete this file after you have logged in.\n'); } catch { /* ignore */ }
    }
  }

  /* ----- a single-school install being upgraded ----- */
  const legacyFile = path.join(dataDir, 'school.db');
  if (fs.existsSync(legacyFile) && !regOne('SELECT 1 FROM schools')) {
    const sub = String(opts.legacySubdomain || env.LEGACY_SUBDOMAIN || 'main').toLowerCase();
    if (!SUBDOMAIN_RE.test(sub)) throw new Error(`LEGACY_SUBDOMAIN "${sub}" is not a valid address`);
    const old = openSchoolDb(legacyFile);
    let name = 'School';
    try { const r = old.prepare("SELECT value FROM settings WHERE key='schoolName'").get(); if (r && r.value) name = r.value; } catch { /* keep default */ }
    old.close();
    regRun('INSERT INTO schools(subdomain,name,db_file,status) VALUES(?,?,?,?)', sub, name, 'school.db', 'active');
    log(`Existing school data found and kept: it is now the school "${sub}" (address ${sub}.${baseDomain}).`);
  }

  /* ----- school databases are opened once and kept ----- */
  const dbs = new Map();
  const fileOf = s => { const f = path.resolve(dataDir, s.db_file); if (!f.startsWith(dataDir + path.sep)) throw new Error('Bad database path'); return f; };
  function schoolDb(s) { let db = dbs.get(s.subdomain); if (!db) { db = openSchoolDb(fileOf(s)); dbs.set(s.subdomain, db); } return db; }
  const findSchool = sub => regOne('SELECT * FROM schools WHERE subdomain=?', sub);
  for (const s of regAll('SELECT * FROM schools')) { try { schoolDb(s); } catch (e) { console.error(`Could not open school "${s.subdomain}":`, e.message); } }

  function dbFileBytes(s) {
    let total = 0;
    try {
      const base = fileOf(s);
      for (const ext of ['', '-wal', '-shm']) {
        if (fs.existsSync(base + ext)) total += fs.statSync(base + ext).size;
      }
    } catch { /* ignore */ }
    return total;
  }

  function createSchool({ subdomain, name, paid_until, plan, max_students, grace_days, auto_suspend }, actor = 'owner') {
    const sub = String(subdomain || '').trim().toLowerCase();
    if (!SUBDOMAIN_RE.test(sub) || sub.includes('--')) throw bad('The address must be 2 to 30 letters, numbers or single dashes, and cannot start or end with a dash');
    if (RESERVED.has(sub) || `${sub}.${baseDomain}` === platformHost) throw bad(`"${sub}" is reserved. Choose another address`);
    const schoolName = needStr(name, 'School name');
    const paid = nv(paid_until);
    if (paid && !validDate(paid)) throw bad('Paid-until date must be a valid YYYY-MM-DD date');
    const maxStu = nv(max_students) === null ? null : Math.max(1, parseInt(max_students, 10));
    if (maxStu !== null && !Number.isInteger(maxStu)) throw bad('Student limit must be a positive whole number');
    const grace = nv(grace_days) === null ? 7 : Math.max(0, parseInt(grace_days, 10));
    if (!Number.isInteger(grace)) throw bad('Grace days must be 0 or more');
    const planName = nv(plan) ? String(plan).trim().slice(0, 40) : 'standard';
    const autoSusp = auto_suspend ? 1 : 0;

    if (findSchool(sub)) throw new HttpError(409, 'That address is already used by another school');
    const rel = `schools/${sub}.db`, file = path.join(dataDir, rel);
    if (fs.existsSync(file)) throw new HttpError(409, 'A database file for that address already exists');
    let db;
    try {
      db = openSchoolDb(file);
      const admin = tenant.run({ db, school: { subdomain: sub } }, () => { seedSchool(schoolName); return ensureAdmin(); });
      regRun('INSERT INTO schools(subdomain,name,db_file,status,paid_until,plan,max_students,grace_days,auto_suspend) VALUES(?,?,?,?,?,?,?,?,?)',
        sub, schoolName, rel, 'active', paid || null, planName, maxStu, grace, autoSusp);
      dbs.set(sub, db);
      pfAudit(actor, 'create_school', sub, `${schoolName} (${planName})`);
      return { subdomain: sub, name: schoolName, admin: { username: admin.username, password: admin.password } };
    } catch (e) {
      try { if (db) db.close(); } catch { /* ignore */ }
      for (const ext of ['', '-wal', '-shm']) fs.rmSync(file + ext, { force: true });
      throw e;
    }
  }

  /* support impersonation exchange on the school domain */
  function consumeImpersonate(token, req) {
    regRun('DELETE FROM impersonate_tokens WHERE expires<?', Date.now());
    const row = regOne('SELECT * FROM impersonate_tokens WHERE token=?', String(token || ''));
    const s = cur().school;
    if (!row || row.subdomain !== s.subdomain || row.expires < Date.now()) throw new HttpError(401, 'Invalid or expired support session link');
    regRun('DELETE FROM impersonate_tokens WHERE token=?', row.token);
    const admin = one("SELECT * FROM users WHERE role='admin' AND active=1 ORDER BY id LIMIT 1");
    if (!admin) throw new HttpError(404, 'No active administrator account found');
    const sid = crypto.randomBytes(32).toString('hex');
    run('INSERT INTO sessions(token,user_id,expires) VALUES(?,?,?)', sid, admin.id, Date.now() + 2 * 3600e3);
    logAudit({ id: admin.id, name: `Platform Support (${row.created_by})`, role: 'platform_owner' }, 'support_impersonate', admin.username, 'Platform owner opened support session');
    const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
    return { __send: true, body: { ok: true, support: true }, headers: { 'Set-Cookie': `sid=${sid}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${2 * 3600}${secure}` } };
  }

  /* ----- backups ----- */
  function runBackup() {
    const items = [{ name: 'registry', db: reg }];
    for (const s of regAll('SELECT * FROM schools ORDER BY subdomain')) { try { items.push({ name: s.subdomain, db: schoolDb(s) }); } catch (e) { console.error(`Backup skipped "${s.subdomain}":`, e.message); } }
    const out = backupDatabases(items, backupRoot);
    pruneBackups(backupRoot, backupKeep);
    return out;
  }
  function backupDue(hours) {
    if (!fs.existsSync(backupRoot)) return true;
    const times = fs.readdirSync(backupRoot, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => fs.statSync(path.join(backupRoot, e.name)).mtimeMs);
    return !times.length || Date.now() - Math.max(...times) > hours * 3600e3 * 0.9;
  }
  function runDueFeeRemindersForSchool(subdomain, todayStr = todayUtc()) {
    const s = findSchool(subdomain);
    if (!s || s.status !== 'active') return { notified_parents: 0, reminded_students: 0 };
    const db = schoolDb(s);
    const host = `${s.subdomain}.${baseDomain}`;
    return tenant.run({ db, school: s, host }, () => {
      const rows = all(`
        SELECT DISTINCT f.student_id, f.session, f.due_date, s.first_name, s.last_name, s.parent_id
        FROM fee_items f
        JOIN students s ON s.id = f.student_id
        WHERE f.due_date IS NOT NULL AND f.due_date <> ''
          AND s.status != 'withdrawn' AND s.parent_id IS NOT NULL
      `);
      const todayMs = Date.parse(todayStr + 'T00:00:00Z');
      const groups = new Map();
      for (const r of rows) {
        const dueMs = Date.parse(r.due_date + 'T00:00:00Z');
        if (!Number.isFinite(dueMs)) continue;
        const daysLeft = Math.round((dueMs - todayMs) / 86400000);
        let kind = null;
        if (daysLeft >= 0 && daysLeft <= 3) kind = 'upcoming';
        else if (daysLeft < 0) kind = 'overdue';
        if (!kind) continue;
        if (one('SELECT 1 FROM fee_due_reminders WHERE student_id=? AND session=? AND due_date=? AND kind=?', r.student_id, r.session, r.due_date, kind)) continue;
        const bal = feeBalance(r.student_id, r.session).balance;
        if (bal <= 0) continue;
        const gKey = `${r.parent_id}|${r.session}|${r.due_date}|${kind}`;
        if (!groups.has(gKey)) groups.set(gKey, { parent_id: r.parent_id, session: r.session, due_date: r.due_date, kind, daysLeft, kids: [] });
        groups.get(gKey).kids.push({ student_id: r.student_id, name: `${r.first_name} ${r.last_name}`, balance: bal });
      }
      if (!groups.size) return { notified_parents: 0, reminded_students: 0 };
      let notifiedParents = 0, remindedStudents = 0;
      tx(() => {
        for (const g of groups.values()) {
          const uids = all("SELECT id FROM users WHERE role='parent' AND active=1 AND ref_id=?", g.parent_id).map(r => r.id);
          for (const k of g.kids) {
            run('INSERT OR IGNORE INTO fee_due_reminders(student_id,session,due_date,kind) VALUES(?,?,?,?)', k.student_id, g.session, g.due_date, g.kind);
            remindedStudents++;
          }
          if (!uids.length) continue;
          notifiedParents++;
          const totalDue = r2(g.kids.reduce((sum, k) => sum + k.balance, 0));
          const names = g.kids.map(k => k.name).join(', ');
          const title = g.kind === 'overdue' ? 'Overdue School Fees' : 'School Fees Due Soon';
          const when = g.kind === 'overdue'
            ? `was due on ${g.due_date}`
            : (g.daysLeft === 0 ? `is due today (${g.due_date})` : `is due on ${g.due_date}`);
          const msg = `School fees of ${naira(totalDue)} for ${names} (${g.session}) ${when}.`;
          notifyUsers(uids, title, msg, '#myfees', 'fee');
        }
      });
      return { notified_parents: notifiedParents, reminded_students: remindedStudents };
    });
  }

  function runDueFeeRemindersAll() {
    for (const s of regAll("SELECT subdomain FROM schools WHERE status='active'")) {
      try { runDueFeeRemindersForSchool(s.subdomain); } catch (e) { console.error(`Fee due reminder skipped "${s.subdomain}":`, e.message); }
    }
  }

  const timers = [];
  if (opts.autoBackup) {
    const hours = +env.BACKUP_EVERY_HOURS || 24;
    const check = () => { try { if (backupDue(hours)) log(`Backup written to ${runBackup().dir}`); } catch (e) { console.error('Backup failed:', e.message); } };
    timers.push(setTimeout(check, 30e3), setInterval(check, 3600e3));
    timers.push(setTimeout(runDueFeeRemindersAll, 45e3), setInterval(runDueFeeRemindersAll, 3600e3));
    timers.forEach(t => t.unref());
  }

  /* ----- which school does this web address belong to? ----- */
  const hostOf = req => String(req.headers.host || '').toLowerCase().replace(/:\d+$/, '').replace(/\.$/, '');
  function resolveTarget(req) {
    const host = hostOf(req);
    if (host === platformHost) return { kind: 'platform' };
    let sub = null;
    if (host.endsWith('.' + baseDomain)) { const label = host.slice(0, -(baseDomain.length + 1)); if (/^[a-z0-9-]+$/.test(label)) sub = label; }
    else if (defaultSchool) sub = defaultSchool;
    const school = sub && findSchool(sub);
    return school ? { kind: 'school', school } : { kind: 'none' };
  }
  function tlsAsk(req, res, url) {
    if (!isLoopback(req.socket.remoteAddress || '') || req.headers['x-forwarded-for']) return send(res, 404, { error: 'Not found' });
    const d = String(url.searchParams.get('domain') || '').toLowerCase();
    let ok = d === platformHost;
    if (!ok && d.endsWith('.' + baseDomain)) ok = !!findSchool(d.slice(0, -(baseDomain.length + 1)));
    res.writeHead(ok ? 200 : 404, { 'Content-Type': 'text/plain' });
    res.end(ok ? 'ok' : 'no');
  }

  /* ----- one school's pages and API ----- */
  async function handleSchool(req, res, url) {
    if (req.method === 'GET' && url.pathname === '/verify') {
      const q = Object.fromEntries(url.searchParams);
      const v = verifyDocument(q);
      const escH = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
      const badge = v.valid
        ? `<div style="display:inline-block;padding:6px 14px;border-radius:99px;background:#dcfce7;color:#166534;font-weight:700;margin-bottom:12px">VERIFIED &amp; AUTHENTIC</div>`
        : `<div style="display:inline-block;padding:6px 14px;border-radius:99px;background:#fee2e2;color:#991b1b;font-weight:700;margin-bottom:12px">NOT VERIFIED</div>`;
      const details = !v.valid
        ? `<p style="color:#64748b">${escH(v.reason)}</p>`
        : v.kind === 'receipt'
          ? `<h2 style="margin:0 0 8px;font-size:18px">${escH(v.school)}</h2><p><b>Official Fee Receipt:</b> ${escH(v.receipt_no)}</p><p><b>Student:</b> ${escH(v.student)}</p><p><b>Session:</b> ${escH(v.session)}</p><p><b>Amount Paid:</b> ${escH(naira(v.amount))}</p><p><b>Date:</b> ${escH(v.paid_on || '')}</p>`
          : `<h2 style="margin:0 0 8px;font-size:18px">${escH(v.school)}</h2><p><b>Official Result Sheet</b></p><p><b>Student:</b> ${escH(v.student)}</p><p><b>Class:</b> ${escH(v.class_name)} · ${escH(v.session)} Term ${escH(v.term)}</p><p><b>Average:</b> ${escH(v.average)}% (${escH(v.grade)})</p>`;
      return send(res, v.valid ? 200 : 400, `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Document Verification</title><style>body{font-family:system-ui,-apple-system,"Segoe UI",sans-serif;background:#f8fafc;color:#0f172a;display:grid;place-items:center;min-height:100vh;margin:0;padding:16px}.card{background:#fff;border:1px solid #e2e8f0;border-radius:14px;max-width:440px;width:100%;padding:28px;box-shadow:0 4px 20px rgba(15,23,42,.06);text-align:center}p{margin:6px 0;color:#334155}</style></head><body><div class="card">${badge}${details}<div style="margin-top:18px"><a href="/" style="color:#0f766e;font-weight:600;text-decoration:none">Open School Portal &rarr;</a></div></div></body></html>`);
    }
    if (!url.pathname.startsWith('/api/')) return serveSchoolStatic(req, res, url);
    if (req.method === 'POST' && url.pathname === '/api/impersonate') {
      const body = await readBody(req);
      const out = consumeImpersonate(body.token, req);
      return send(res, 200, out.body, out.headers);
    }
    let matched = null, params = {};
    for (const r of routes) { if (r.method !== req.method) continue; const m = r.re.exec(url.pathname); if (m) { matched = r; params = m.groups || {}; break; } }
    if (!matched) return send(res, 404, { error: 'Not found' });
    const user = sessionUser(req);
    if (matched.roles) {
      if (!user) throw new HttpError(401, 'Please log in');
      if (!matched.roles.includes('*') && !matched.roles.includes(user.role)) throw new HttpError(403, 'You do not have access to this');
    }
    let body = {};
    if (req.method !== 'GET') {
      if (!(req.headers['content-type'] || '').includes('application/json') && Number(req.headers['content-length'] || 0) > 0) throw bad('Content-Type must be application/json');
      body = await readBody(req);
    }
    const query = Object.fromEntries(url.searchParams);
    const out = matched.fn({ user, params, body, query, req, res });
    if (out && out.__send) return send(res, out.status || 200, out.body, out.headers);
    send(res, 200, out === undefined ? { ok: true } : out);
  }

  /* ----- the platform owner's page and API ----- */
  const proutes = [];
  const proute = (method, pattern, authed, fn) => proutes.push({ method, authed, fn, re: compile(pattern) });
  const platformUser = req => {
    const tok = parseCookies(req.headers.cookie).psid; if (!tok) return null;
    return regOne('SELECT u.id,u.username,s.token FROM platform_sessions s JOIN platform_users u ON u.id=s.user_id WHERE s.token=? AND s.expires>?', tok, Date.now()) || null;
  };
  const schoolById = id => regOne('SELECT * FROM schools WHERE id=?', +id) || (() => { throw new HttpError(404, 'School not found'); })();

  proute('POST', '/platform-api/login', false, ({ body, req }) => {
    const username = String(body.username || '').trim(), pw = String(body.password || '');
    const ip = clientIp(req), uKey = `platform|u|${ip}|${username.toLowerCase()}`, ipKey = `platform|ip|${ip}`;
    if (throttled(uKey, 8) || throttled(ipKey, 20)) throw new HttpError(429, 'Too many attempts. Please wait 15 minutes.');
    const u = regOne('SELECT * FROM platform_users WHERE username=?', username);
    if (!u || !checkPassword(u, pw)) { noteFail(uKey); noteFail(ipKey); throw new HttpError(401, 'Wrong username or password'); }
    attempts.delete(uKey);
    const token = crypto.randomBytes(32).toString('hex');
    regRun('DELETE FROM platform_sessions WHERE expires<?', Date.now());
    regRun('INSERT INTO platform_sessions(token,user_id,expires) VALUES(?,?,?)', token, u.id, Date.now() + 3 * 864e5);
    const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
    return { __send: true, body: { ok: true }, headers: { 'Set-Cookie': `psid=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${3 * 86400}${secure}` } };
  });
  proute('POST', '/platform-api/logout', false, ({ req }) => {
    const u = platformUser(req); if (u) regRun('DELETE FROM platform_sessions WHERE token=?', u.token);
    return { __send: true, body: { ok: true }, headers: { 'Set-Cookie': 'psid=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0' } };
  });
  proute('GET', '/platform-api/me', false, ({ req }) => {
    const u = platformUser(req);
    return u ? { username: u.username, baseDomain, platformHost } : { __send: true, status: 401, body: { error: 'Not logged in' } };
  });
  proute('POST', '/platform-api/password', true, ({ user, body }) => {
    const key = `platform|pw|${user.id}`;
    if (throttled(key, 8)) throw new HttpError(429, 'Too many attempts. Please wait 15 minutes.');
    const u = regOne('SELECT * FROM platform_users WHERE id=?', user.id);
    const current = String(body.current_password ?? ''), next = String(body.new_password ?? '');
    if (!checkPassword(u, current)) { noteFail(key); throw bad('Your current password is not correct'); }
    if (next.length < 8) throw bad('The new password must be at least 8 characters');
    attempts.delete(key);
    pfSetPassword(u.id, next, user.token);
    pfAudit(user.username, 'change_owner_password', null, null);
  });
  proute('GET', '/platform-api/schools', true, () => regAll('SELECT * FROM schools ORDER BY subdomain').map(s => {
    let name = s.name, students = null, teachers = null;
    try {
      const db = schoolDb(s);
      const n = db.prepare("SELECT value FROM settings WHERE key='schoolName'").get(); if (n && n.value) name = n.value;
      students = db.prepare("SELECT COUNT(*) n FROM students WHERE status='active'").get().n;
      teachers = db.prepare('SELECT COUNT(*) n FROM teachers').get().n;
    } catch { /* shown as unknown */ }
    return {
      id: s.id, subdomain: s.subdomain, name, status: s.status, paid_until: s.paid_until,
      plan: s.plan || 'standard', max_students: s.max_students, grace_days: s.grace_days ?? 7,
      auto_suspend: !!s.auto_suspend, billing: subscriptionState(s),
      storage_bytes: dbFileBytes(s), created_at: s.created_at, students, teachers
    };
  }));
  proute('POST', '/platform-api/schools', true, ({ body, user }) => createSchool(body, user.username));
  proute('PUT', '/platform-api/schools/:id', true, ({ params, body, user }) => {
    const s = schoolById(params.id);
    const status = body.status === undefined ? s.status : body.status;
    if (!['active', 'suspended'].includes(status)) throw bad('Status must be active or suspended');
    const paid = body.paid_until === undefined ? s.paid_until : nv(body.paid_until);
    if (paid && !validDate(paid)) throw bad('Paid-until date must be a valid YYYY-MM-DD date');
    const plan = body.plan === undefined ? (s.plan || 'standard') : (nv(body.plan) || 'standard').slice(0, 40);
    let maxStu = s.max_students;
    if (body.max_students !== undefined) {
      maxStu = nv(body.max_students) === null ? null : parseInt(body.max_students, 10);
      if (maxStu !== null && (!Number.isInteger(maxStu) || maxStu < 1)) throw bad('Student limit must be a positive whole number');
    }
    let grace = s.grace_days ?? 7;
    if (body.grace_days !== undefined) {
      grace = parseInt(body.grace_days, 10);
      if (!Number.isInteger(grace) || grace < 0) throw bad('Grace days must be 0 or more');
    }
    const autoSusp = body.auto_suspend === undefined ? s.auto_suspend : (body.auto_suspend ? 1 : 0);
    regRun('UPDATE schools SET status=?, paid_until=?, plan=?, max_students=?, grace_days=?, auto_suspend=? WHERE id=?',
      status, paid || null, plan, maxStu, grace, autoSusp, s.id);
    pfAudit(user.username, 'update_school', s.subdomain, `status=${status}, paid_until=${paid || 'none'}, plan=${plan}`);
  });
  proute('POST', '/platform-api/schools/:id/reset-admin', true, ({ params, user }) => {
    const s = schoolById(params.id);
    return tenant.run({ db: schoolDb(s), school: s }, () => {
      const pw = genPassword(10);
      const admin = one("SELECT * FROM users WHERE role='admin' ORDER BY id LIMIT 1");
      if (!admin) { const c = createUser('admin', null, 'admin', pw); pfAudit(user.username, 'reset_school_admin', s.subdomain, c.username); return { username: c.username, password: pw }; }
      setPassword(admin.id, pw);
      run('UPDATE users SET active=1 WHERE id=?', admin.id);
      pfAudit(user.username, 'reset_school_admin', s.subdomain, admin.username);
      return { username: admin.username, password: pw };
    });
  });
  proute('POST', '/platform-api/schools/:id/impersonate', true, ({ params, user }) => {
    const s = schoolById(params.id);
    if (s.status !== 'active') throw bad('Reactivate this school before opening a support session');
    regRun('DELETE FROM impersonate_tokens WHERE expires<?', Date.now());
    const token = crypto.randomBytes(24).toString('hex');
    regRun('INSERT INTO impersonate_tokens(token,subdomain,expires,created_by) VALUES(?,?,?,?)', token, s.subdomain, Date.now() + 120e3, user.username);
    pfAudit(user.username, 'impersonate_school', s.subdomain, 'Generated 2-minute support login');
    return { token, subdomain: s.subdomain };
  });
  proute('GET', '/platform-api/audit', true, () => regAll('SELECT * FROM platform_audit ORDER BY id DESC LIMIT 100'));
  proute('POST', '/platform-api/backup', true, ({ user }) => {
    const out = runBackup();
    pfAudit(user.username, 'manual_backup', null, `${out.files.length} databases`);
    return { dir: out.dir, databases: out.files.length };
  });

  async function handlePlatform(req, res, url) {
    if (!url.pathname.startsWith('/platform-api/')) {
      if (req.method !== 'GET') return send(res, 405, { error: 'Not allowed' });
      return send(res, 200, fs.readFileSync(path.join(PUBLIC_DIR, 'platform.html')));
    }
    let matched = null, params = {};
    for (const r of proutes) { if (r.method !== req.method) continue; const m = r.re.exec(url.pathname); if (m) { matched = r; params = m.groups || {}; break; } }
    if (!matched) return send(res, 404, { error: 'Not found' });
    const user = platformUser(req);
    if (matched.authed && !user) throw new HttpError(401, 'Please log in');
    let body = {};
    if (req.method !== 'GET') {
      if (!(req.headers['content-type'] || '').includes('application/json') && Number(req.headers['content-length'] || 0) > 0) throw bad('Content-Type must be application/json');
      body = await readBody(req);
    }
    const out = matched.fn({ user, params, body, query: Object.fromEntries(url.searchParams), req, res });
    if (out && out.__send) return send(res, out.status || 200, out.body, out.headers);
    send(res, 200, out === undefined ? { ok: true } : out);
  }

  /* ----- the web server ----- */
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://x');
      if (url.pathname === '/__tls_ask') return tlsAsk(req, res, url);
      const t = resolveTarget(req);
      if (t.kind === 'platform') return await handlePlatform(req, res, url);
      if (t.kind === 'none') return unavailable(res, url, 404, 'No school portal is set up at this address.');
      if (t.school.status !== 'active') return unavailable(res, url, 503, 'This school portal is temporarily unavailable. Please contact the school.');
      if (t.school.auto_suspend && subscriptionState(t.school).state === 'expired') {
        return unavailable(res, url, 503, 'This school portal subscription has expired. Please contact the school administrator.');
      }
      return await tenant.run({ db: schoolDb(t.school), school: t.school }, () => handleSchool(req, res, url));
    } catch (e) { sendError(res, e); }
  });

  function close() {
    timers.forEach(t => { clearTimeout(t); clearInterval(t); });
    server.close();
    for (const db of dbs.values()) { try { db.close(); } catch { /* ignore */ } }
    try { reg.close(); } catch { /* ignore */ }
  }
  return { server, close, createSchool, runBackup, runDueFeeRemindersForSchool, dataDir, baseDomain, platformHost };
}

if (require.main === module) {
  const PORT = +process.env.PORT || 3000;
  const app = createApp({ autoBackup: true });
  app.server.listen(PORT, '0.0.0.0', () => {
    console.log(`School portal running on port ${PORT}`);
    console.log(`  Platform owner page : http://${app.platformHost}:${PORT}`);
    console.log(`  A school's address  : http://<school>.${app.baseDomain}:${PORT}`);
  });
}
module.exports = { createApp, openSchoolDb, SCHEMA_V1, buildResult, scoreSummary, gradeFor };
