'use strict';
// End-to-end checks: run with `node test.js` (uses throwaway databases in a temp folder).
const os = require('node:os'), path = require('node:path'), fs = require('node:fs'), http = require('node:http'), crypto = require('node:crypto');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { createApp, openSchoolDb, SCHEMA_V1 } = require('./server.js');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'portal-test-'));
const BASE = 'portal.test', PLATFORM = 'platform.portal.test';
const app = createApp({ dataDir: path.join(dir, 'main'), baseDomain: BASE, platformPassword: 'ownerpass1', quiet: true });
const { server } = app;

let port;
/* Talks to the running server over a real HTTP connection, choosing the web address with the Host header. */
function client(host, xff, portOverride) {
  let cookie = '';
  return function call(method, url, body, extra = {}) {
    return new Promise((resolve, reject) => {
      const data = body ? JSON.stringify(body) : null;
      const headers = { Host: host, 'Content-Type': 'application/json', ...(data ? { 'Content-Length': Buffer.byteLength(data) } : {}), ...(cookie ? { Cookie: cookie } : {}), ...(xff ? { 'X-Forwarded-For': xff } : {}), ...extra };
      const req = http.request({ host: '127.0.0.1', port: portOverride || port, method, path: url, headers }, res => {
        const chunks = []; res.on('data', c => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          const sc = res.headers['set-cookie']; if (sc) { const c = sc[0].split(';')[0]; cookie = /=$/.test(c) ? '' : c; }
          let d = null; try { d = JSON.parse(text); } catch { /* not json */ }
          resolve({ status: res.statusCode, data: d, text, headers: res.headers });
        });
      });
      req.on('error', reject); if (data) req.write(data); req.end();
    });
  };
}
let passed = 0;
const ok = (cond, msg) => { assert.ok(cond, msg); passed++; console.log('  ok -', msg); };
const eq = (a, b, msg) => { assert.deepEqual(a, b, msg); passed++; console.log('  ok -', msg); };

server.listen(0, async () => {
  port = server.address().port;
  try {
    const A = 'alpha.' + BASE, B = 'beta.' + BASE;
    const owner = client(PLATFORM), anonPlatform = client(PLATFORM);
    let r;

    /* ===== platform owner ===== */
    r = await anonPlatform('GET', '/platform-api/schools'); eq(r.status, 401, 'platform pages need the owner to log in');
    r = await anonPlatform('POST', '/platform-api/login', { username: 'owner', password: 'wrong' }); eq(r.status, 401, 'wrong platform password refused');
    r = await owner('POST', '/platform-api/login', { username: 'owner', password: 'ownerpass1' }); eq(r.status, 200, 'owner can log in');
    r = await owner('GET', '/'); ok(r.status === 200 && r.text.includes('platform'), 'platform address serves the owner page');
    r = await owner('POST', '/platform-api/schools', { subdomain: 'Bad Name!', name: 'X' }); eq(r.status, 400, 'invalid school address rejected');
    r = await owner('POST', '/platform-api/schools', { subdomain: 'www', name: 'X' }); eq(r.status, 400, 'reserved address rejected');
    r = await owner('POST', '/platform-api/schools', { subdomain: 'a--b', name: 'X' }); eq(r.status, 400, 'double dash rejected');
    r = await owner('POST', '/platform-api/schools', { subdomain: 'alpha', name: 'Alpha College', paid_until: '2027-13-45' }); eq(r.status, 400, 'impossible paid-until date rejected');
    r = await owner('POST', '/platform-api/schools', { subdomain: 'alpha', name: 'Alpha College', paid_until: '2026-02-30' }); eq(r.status, 400, 'calendar-rollover date like 2026-02-30 rejected');
    r = await owner('POST', '/platform-api/schools', { subdomain: 'alpha', name: 'Alpha College', paid_until: '2027-01-31' }); eq(r.status, 200, 'school Alpha created');
    const alphaAdmin = r.data.admin; ok(alphaAdmin.username === 'admin' && alphaAdmin.password.length >= 10, 'Alpha gets an admin login with a generated password');
    r = await owner('POST', '/platform-api/schools', { subdomain: 'alpha', name: 'Again' }); eq(r.status, 409, 'duplicate address refused');
    r = await owner('POST', '/platform-api/schools', { subdomain: 'beta', name: 'Beta Academy' }); eq(r.status, 200, 'school Beta created');
    const betaAdmin = r.data.admin;
    ok(fs.existsSync(path.join(dir, 'main', 'schools', 'alpha.db')) && fs.existsSync(path.join(dir, 'main', 'schools', 'beta.db')), 'each school has its own database file');
    r = await owner('GET', '/platform-api/schools'); eq(r.data.map(s => [s.subdomain, s.name, s.status]), [['alpha', 'Alpha College', 'active'], ['beta', 'Beta Academy', 'active']], 'owner sees both schools');

    /* ===== addresses ===== */
    r = await client('nobody.' + BASE)('GET', '/api/public'); eq(r.status, 404, 'unknown school address gives 404');
    r = await client('example.org')('GET', '/'); eq(r.status, 404, 'unrelated address gives 404');
    r = await client(A)('GET', '/platform.html'); ok(!r.text.includes('Platform owner'), "owner page is never served on a school's address");
    r = await client(A)('GET', '/api/public'); eq(r.data.schoolName, 'Alpha College', "school address shows that school's settings");

    /* ===== the original portal checks, now running inside school Alpha ===== */
    const admin = client(A), teacher = client(A), parent1 = client(A), parent2 = client(A), anon = client(A);
    r = await anon('POST', '/api/login', { username: 'admin', password: 'nope' });
    eq(r.status, 401, 'wrong password is refused');
    r = await anon('GET', '/api/students'); eq(r.status, 401, 'data needs login');
    r = await admin('POST', '/api/login', { username: alphaAdmin.username, password: alphaAdmin.password }); eq(r.status, 200, 'admin can log in');

    r = await admin('PUT', '/api/settings', { schoolName: 'Test Academy', tagline: 'Hello', logoText: 'TA', primaryColor: '#112233', session: '2026/2027', term: '1' });
    eq(r.data.schoolName, 'Test Academy', 'header settings are editable');
    r = await admin('PUT', '/api/settings', { primaryColor: 'red' }); eq(r.status, 400, 'bad colour rejected');

    const classes = (await admin('GET', '/api/classes')).data;
    const subjects = (await admin('GET', '/api/subjects')).data;
    const jss1 = classes.find(c => c.name === 'JSS 1'), jss2 = classes.find(c => c.name === 'JSS 2');
    const math = subjects.find(s => s.name === 'Mathematics'), eng = subjects.find(s => s.name === 'English Language');

    r = await admin('POST', '/api/parents', { name: 'Mrs Ada Obi', phone: '0800', username: 'ada.obi', password: 'parentpw1' });
    const p1 = r.data.id; eq(r.data.credentials.username, 'ada.obi', 'parent registered with login');
    r = await admin('POST', '/api/parents', { name: 'Mr Bayo Lawal' }); const p2 = r.data.id;
    ok(r.data.credentials.password.length >= 8, 'password auto-generated when left blank');
    const p2cred = r.data.credentials;

    r = await admin('POST', '/api/students', { first_name: 'Chidi', last_name: 'Obi', gender: 'Male', class_id: jss1.id, parent_id: p1, password: 'studentpw1' });
    const sA = r.data.id; ok(r.data.admission_no.startsWith('STU-'), 'admission number auto-generated');
    r = await admin('POST', '/api/students', { first_name: 'Dayo', last_name: 'Lawal', gender: 'Female', class_id: jss1.id, parent_id: p2, admission_no: 'ADM-77' });
    const sB = r.data.id;
    r = await admin('POST', '/api/students', { first_name: 'X', last_name: 'Y', class_id: jss1.id, admission_no: 'ADM-77' }); eq(r.status, 409, 'duplicate admission number rejected');

    r = await admin('PUT', '/api/students/' + sA, { last_name: 'Obiora' });
    r = await admin('GET', '/api/students/' + sA); eq([r.data.last_name, r.data.first_name, r.data.parent_id], ['Obiora', 'Chidi', p1], 'edit one field, others stay');

    r = await admin('POST', '/api/teachers', { name: 'Mr Tunde Ade', username: 'tunde', password: 'teachpw1', assignments: [{ class_id: jss1.id, subject_id: math.id }] });
    const tId = r.data.id; eq(r.status, 200, 'teacher registered with assignment');

    r = await teacher('POST', '/api/login', { username: 'tunde', password: 'teachpw1' }); eq(r.status, 200, 'teacher logs in');
    r = await teacher('GET', '/api/students'); eq(r.status, 403, 'teacher cannot open the student register');
    r = await teacher('GET', `/api/gradesheet?class_id=${jss1.id}&subject_id=${eng.id}&term=1`); eq(r.status, 403, 'teacher blocked from unassigned subject');
    r = await teacher('GET', `/api/gradesheet?class_id=${jss1.id}&subject_id=${math.id}&term=2`); eq(r.status, 403, 'term 2 locked until admin opens it');
    r = await admin('GET', `/api/gradesheet?class_id=${jss1.id}&subject_id=${math.id}&term=1`); eq(r.status, 403, 'admin cannot open grade entry');
    r = await admin('PUT', '/api/gradesheet', { class_id: jss1.id, subject_id: math.id, term: 1, rows: [{ student_id: sA, ca: 10, exam: 20 }] }); eq(r.status, 403, 'admin cannot enter grades');
    r = await teacher('PUT', '/api/gradesheet', { class_id: jss1.id, subject_id: math.id, term: 1, rows: [{ student_id: sA, ca: 31, exam: 50 }] }); eq(r.status, 400, 'CA above 30 rejected');
    r = await teacher('PUT', '/api/gradesheet', { class_id: jss1.id, subject_id: math.id, term: 1, rows: [{ student_id: sA, ca: 20, exam: 71 }] }); eq(r.status, 400, 'exam above 70 rejected');

    const put = (term, a, b) => teacher('PUT', '/api/gradesheet', { class_id: jss1.id, subject_id: math.id, term, rows: [{ student_id: sA, ca: a[0], exam: a[1] }, { student_id: sB, ca: b[0], exam: b[1] }] });
    r = await put(1, [20, 50], [10, 30]); eq(r.status, 200, 'term 1 grades saved');
    await admin('PUT', '/api/settings', { term: '2' }); r = await put(2, [25, 40], [15, 35]); eq(r.status, 200, 'term 2 grades saved after admin opens term 2');
    await admin('PUT', '/api/settings', { term: '3' }); r = await put(3, [30, 60], [20, 45]); eq(r.status, 200, 'term 3 grades saved');
    r = await put(3, [28, 60], [20, 45]);
    r = await teacher('GET', `/api/gradesheet?class_id=${jss1.id}&subject_id=${math.id}&term=3`);
    eq(r.data.students.find(s => s.id === sA).ca, 28, 'grades can be corrected in place');
    await put(3, [30, 60], [20, 45]);

    r = await parent1('POST', '/api/login', { username: 'ada.obi', password: 'parentpw1' }); eq(r.status, 200, 'parent logs in');
    r = await parent1('GET', `/api/results/${sA}?session=2026/2027&term=1`); eq(r.status, 403, 'unpublished results are hidden from parents');
    for (const t of [1, 2, 3]) {
      r = await admin('POST', '/api/results/publish', { class_id: jss1.id, session: '2026/2027', term: t, published: true });
      eq(r.status, 200, `admin publishes JSS 1 term ${t} results`);
    }
    r = await parent1('GET', '/api/notifications'); ok(r.data.unread >= 3, 'parent receives notifications when results are published');
    r = await parent1('GET', `/api/results/${sA}?session=2026/2027&term=1`);
    eq([r.data.subjects[0].ca, r.data.subjects[0].exam, r.data.subjects[0].total, r.data.subjects[0].grade], [20, 50, 70, 'A'], 'term 1 result: CA 20 + Exam 50 = 70 (A)');
    ok(r.data.cumulative === undefined, 'term 1 carries no cumulative');
    r = await parent1('GET', `/api/results/${sA}?session=2026/2027&term=2`); ok(r.data.cumulative === undefined && r.data.subjects[0].total === 65, 'term 2 carries no cumulative');
    r = await parent1('GET', `/api/results/${sA}?session=2026/2027&term=3`);
    const m = r.data.subjects[0];
    eq([m.t1, m.t2, m.t3, m.cumulative, m.average, m.grade], [70, 65, 90, 225, 75, 'A'], 'term 3 carries cumulative of all three terms');
    eq([r.data.cumulative.total, r.data.cumulative.average, r.data.cumulative.position, r.data.summary.position], [225, 75, 1, 1], 'cumulative total, average and position');
    r = await parent1('GET', `/api/results/${sB}?session=2026/2027&term=3`); eq(r.status, 403, 'parent cannot see another family\'s child');
    r = await parent2('POST', '/api/login', { username: p2cred.username, password: p2cred.password });
    r = await parent2('GET', `/api/results/${sB}?session=2026/2027&term=3`);
    eq([r.data.cumulative.position, r.data.subjects[0].average], [2, 51.67], 'second child ranked 2nd with average 51.67');
    r = await parent1('PUT', '/api/students/' + sA, { class_id: jss2.id }); eq(r.status, 403, 'parent cannot edit anything');
    r = await parent1('POST', `/api/users/1/reset`, { password: 'hacked123' }); eq(r.status, 403, 'parent cannot reset passwords');
    r = await teacher('POST', `/api/users/1/reset`, { password: 'hacked123' }); eq(r.status, 403, 'teacher cannot reset passwords');

    r = await admin('POST', '/api/promote', { student_ids: [sA, sB], to_class_id: jss2.id }); eq(r.data.moved, 2, 'promote two students to JSS 2');
    r = await admin('GET', '/api/students/' + sA); eq(r.data.class_name, 'JSS 2', 'student is now in JSS 2');
    r = await parent1('GET', `/api/results/${sA}?session=2026/2027&term=3`);
    eq([r.data.class_name, r.data.cumulative.total], ['JSS 1', 225], 'old results still show JSS 1 after promotion');
    r = await admin('GET', `/api/results/class/${jss1.id}?session=2026/2027&term=3`); eq(r.data.length, 2, 'admin can pull a whole class for printing');
    r = await admin('POST', '/api/promote', { student_ids: [sB], graduate: true }); eq(r.data.moved, 1, 'graduate a student');

    const users = (await admin('GET', '/api/users')).data;
    const pu = users.find(u => u.username === 'ada.obi');
    r = await admin('POST', `/api/users/${pu.id}/reset`, { password: 'newsecret9' }); eq(r.data.password, 'newsecret9', 'admin resets a password');
    r = await parent1('GET', '/api/my/children'); eq(r.status, 401, 'old session ends after reset');
    r = await anon('POST', '/api/login', { username: 'ada.obi', password: 'parentpw1' }); eq(r.status, 401, 'old password no longer works');
    r = await anon('POST', '/api/login', { username: 'ADA.OBI', password: 'newsecret9' }); eq(r.status, 200, 'new password works (username not case sensitive)');
    r = await admin('PUT', '/api/users/' + pu.id, { active: false });
    r = await anon('POST', '/api/login', { username: 'ada.obi', password: 'newsecret9' }); eq(r.status, 401, 'deactivated account cannot log in');

    r = await admin('DELETE', '/api/classes/' + jss1.id); eq(r.status, 409, 'class with grades cannot be deleted');
    r = await admin('DELETE', '/api/students/' + sA); eq(r.status, 200, 'admin can delete a student');

    /* ===== schools cannot see each other ===== */
    const adminB = client(B);
    r = await adminB('POST', '/api/login', { username: 'admin', password: betaAdmin.password }); eq(r.status, 200, 'Beta admin logs in (both schools have a user called "admin")');
    r = await adminB('GET', '/api/students'); eq(r.data.length, 0, "Beta sees none of Alpha's students");
    r = await adminB('GET', '/api/teachers'); eq(r.data.length, 0, "Beta sees none of Alpha's teachers");
    r = await adminB('GET', '/api/public'); eq(r.data.schoolName, 'Beta Academy', 'Beta has its own settings');
    r = await admin('GET', '/api/public'); eq(r.data.schoolName, 'Test Academy', "Alpha's settings are untouched by Beta");
    r = await admin('GET', '/api/students', null, { Host: B }); eq(r.status, 401, "an Alpha login cookie does not work on Beta's address");
    const betaClasses = (await adminB('GET', '/api/classes')).data;
    r = await adminB('POST', '/api/students', { first_name: 'Zed', last_name: 'Beta', class_id: betaClasses[0].id, admission_no: 'ADM-77' }); eq(r.status, 200, 'Beta can use admission number ADM-77 although Alpha already has it');
    r = await adminB('POST', '/api/teachers', { name: 'Mr Tunde Beta', username: 'tunde', password: 'teachpw2' }); eq(r.status, 200, 'Beta can have its own "tunde" login');
    r = await admin('GET', '/api/students?q=Zed'); eq(r.data.length, 0, "Beta's new student does not appear in Alpha");

    /* ===== school fees: bursar, instalments, screenshots, receipts ===== */
    const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==';
    const bursar = client(A), feeParent = client(A), otherParent = client(A);
    r = await admin('POST', '/api/users', { role: 'bursar' }); eq(r.status, 400, 'a bursar login needs a username');
    r = await admin('POST', '/api/users', { role: 'bursar', username: 'bursar1', password: 'bursarpw1' }); eq(r.status, 200, 'admin creates a bursar login');
    r = await bursar('POST', '/api/login', { username: 'bursar1', password: 'bursarpw1' }); eq(r.status, 200, 'bursar logs in');
    r = await bursar('GET', '/api/me'); eq([r.data.role, r.data.name], ['bursar', 'Bursar'], 'bursar sees their own role');
    r = await bursar('GET', '/api/students'); eq(r.status, 403, 'bursar cannot open the student register');
    r = await bursar('POST', '/api/users/1/reset', { password: 'hacked123' }); eq(r.status, 403, 'bursar cannot reset passwords');
    r = await bursar('GET', '/api/results/class/' + jss1.id + '?session=2026/2027&term=1'); eq(r.status, 403, 'bursar cannot see results');
    r = await admin('POST', '/api/parents', { name: 'Mrs Fee Payer', username: 'feepayer', password: 'feepw123' }); const pf = r.data.id;
    r = await admin('POST', '/api/parents', { name: 'Mr Other Parent', username: 'otherpay', password: 'otherpw1' }); const po = r.data.id;
    r = await admin('POST', '/api/students', { first_name: 'Femi', last_name: 'Payer', class_id: jss2.id, parent_id: pf }); const sF = r.data.id;
    r = await admin('POST', '/api/students', { first_name: 'Ola', last_name: 'Other', class_id: jss2.id, parent_id: po }); const sO = r.data.id;
    r = await feeParent('POST', '/api/login', { username: 'feepayer', password: 'feepw123' }); eq(r.status, 200, 'fee parent logs in');
    r = await otherParent('POST', '/api/login', { username: 'otherpay', password: 'otherpw1' });

    r = await bursar('PUT', '/api/fees/account', { bankName: 'GTBank', accountName: 'Test Academy', accountNumber: '0123456789', payNote: 'Use child name' }); eq(r.status, 200, 'bursar saves the school account');
    r = await bursar('PUT', '/api/fees/account', { accountNumber: 'abc' }); eq(r.status, 400, 'a non-numeric account number is refused');
    r = await feeParent('PUT', '/api/fees/account', { accountNumber: '1' }); eq(r.status, 403, 'parent cannot change the account');
    r = await feeParent('GET', '/api/fees/account'); eq(r.data.accountNumber, '0123456789', 'parent sees where to pay');
    r = await anon('GET', '/api/fees/account'); eq(r.status, 401, 'account details are not public');
    r = await anon('GET', '/api/public'); ok(!('accountNumber' in r.data), 'account number is not exposed on the public settings');
    r = await teacher('GET', '/api/fees/students'); eq(r.status, 403, 'teacher cannot open fees');

    r = await feeParent('POST', '/api/fees/payments', { student_id: sF, session: '2026/2027', amount: 1000, image: PNG }); eq(r.status, 400, 'cannot pay before any fee is set');
    r = await bursar('POST', '/api/fees/items', { class_id: jss2.id, session: '2026/2027', term: 0, title: 'Tuition', amount: 100000 }); ok(r.status === 200 && r.data.added >= 2, 'bursar adds a fee to a whole class');
    r = await bursar('POST', '/api/fees/items', { student_ids: [sF], session: '2026/2027', term: 1, title: 'Uniform', amount: 20000 }); eq(r.data.added, 1, 'bursar adds a fee for one student');
    r = await bursar('POST', '/api/fees/items', { student_ids: [sF], session: '2026/2027', title: 'Bad', amount: -5 }); eq(r.status, 400, 'negative fee refused');
    r = await feeParent('POST', '/api/fees/items', { student_ids: [sF], session: '2026/2027', title: 'Free', amount: 1 }); eq(r.status, 403, 'parent cannot set fees');
    r = await feeParent('GET', '/api/my/fees?session=2026/2027');
    eq(r.data.children.map(c => [c.first_name, c.total, c.paid, c.balance]), [['Femi', 120000, 0, 120000]], 'parent sees only their own child with total 120,000');
    eq(r.data.children[0].items.map(i => i.title), ['Tuition', 'Uniform'], 'parent sees each fee item');

    r = await feeParent('POST', '/api/fees/payments', { student_id: sO, session: '2026/2027', amount: 1000, image: PNG }); eq(r.status, 403, 'parent cannot pay for someone else\'s child');
    r = await feeParent('POST', '/api/fees/payments', { student_id: sF, session: '2026/2027', amount: 1000 }); eq(r.status, 400, 'a screenshot is required');
    r = await feeParent('POST', '/api/fees/payments', { student_id: sF, session: '2026/2027', amount: 1000, image: 'data:text/html;base64,PGI+' }); eq(r.status, 400, 'only images are accepted');
    r = await feeParent('POST', '/api/fees/payments', { student_id: sF, session: '2026/2027', amount: 0, image: PNG }); eq(r.status, 400, 'zero amount refused');
    r = await feeParent('POST', '/api/fees/payments', { student_id: sF, session: '2026/2027', amount: 50000, paid_on: '2026-11-20', note: 'TRF123', image: PNG });
    eq([r.status, r.data.status], [200, 'pending'], 'parent submits a payment screenshot, it starts as pending');
    const pay1 = r.data.id;
    r = await feeParent('GET', '/api/my/fees?session=2026/2027'); eq([r.data.children[0].paid, r.data.children[0].pending, r.data.children[0].balance], [0, 50000, 120000], 'a pending payment does NOT reduce the balance');
    r = await feeParent('GET', `/api/fees/payments/${pay1}/receipt`); eq(r.status, 409, 'no receipt while the payment is pending');

    r = await bursar('GET', '/api/fees/payments?session=2026/2027&status=pending'); eq(r.data.map(p => [p.first_name, p.amount, p.parent_name]), [['Femi', 50000, 'Mrs Fee Payer']], 'bursar sees the pending queue');
    r = await bursar('GET', `/api/fees/payments/${pay1}/image`); ok(r.status === 200 && r.headers['content-type'] === 'image/png', 'bursar can open the screenshot');
    r = await feeParent('GET', `/api/fees/payments/${pay1}/image`); eq(r.status, 200, 'parent can open their own screenshot');
    r = await otherParent('GET', `/api/fees/payments/${pay1}/image`); eq(r.status, 403, "another parent cannot open the screenshot");
    r = await otherParent('GET', `/api/fees/payments/${pay1}/receipt`); eq(r.status, 403, "another parent cannot open the receipt");
    r = await bursar('POST', `/api/fees/payments/${pay1}/confirm`, { amount: 999999 }); eq(r.status, 400, 'bursar cannot confirm more than the balance');
    r = await feeParent('POST', `/api/fees/payments/${pay1}/confirm`, {}); eq(r.status, 403, 'parent cannot confirm their own payment');
    r = await bursar('POST', `/api/fees/payments/${pay1}/confirm`, {}); eq([r.status, r.data.status, r.data.receipt_no], [200, 'confirmed', 'RC-' + String(pay1).padStart(5, '0')], 'bursar confirms the payment');
    r = await bursar('POST', `/api/fees/payments/${pay1}/confirm`, {}); eq(r.status, 409, 'a payment cannot be confirmed twice');
    r = await feeParent('GET', '/api/my/fees?session=2026/2027'); eq([r.data.children[0].paid, r.data.children[0].pending, r.data.children[0].balance], [50000, 0, 70000], 'after confirmation 50,000 is paid and 70,000 is still owed (instalment)');

    r = await feeParent('POST', '/api/fees/payments', { student_id: sF, session: '2026/2027', amount: 30000, image: PNG }); const pay2 = r.data.id;
    r = await bursar('POST', `/api/fees/payments/${pay2}/reject`, {}); eq(r.status, 400, 'rejecting needs a reason');
    r = await bursar('POST', `/api/fees/payments/${pay2}/reject`, { reason: 'Amount not in our account' }); eq(r.data.status, 'rejected', 'bursar rejects a payment with a reason');
    r = await feeParent('GET', '/api/my/fees?session=2026/2027'); eq([r.data.children[0].paid, r.data.children[0].balance, r.data.children[0].payments.find(p => p.id === pay2).reject_reason], [50000, 70000, 'Amount not in our account'], 'a rejected payment changes nothing and the parent sees why');
    r = await feeParent('GET', `/api/fees/payments/${pay2}/receipt`); eq(r.status, 409, 'no receipt for a rejected payment');

    r = await feeParent('POST', '/api/fees/payments', { student_id: sF, session: '2026/2027', amount: 20000, image: PNG }); const pay3 = r.data.id;
    r = await feeParent('DELETE', `/api/fees/payments/${pay3}`); eq(r.status, 200, 'parent can withdraw a payment that is still pending');
    r = await feeParent('DELETE', `/api/fees/payments/${pay1}`); eq(r.status, 409, 'parent cannot withdraw a confirmed payment');
    r = await feeParent('POST', '/api/fees/payments', { student_id: sF, session: '2026/2027', amount: 70000, image: PNG }); const pay4 = r.data.id;
    r = await bursar('POST', `/api/fees/payments/${pay4}/confirm`, { amount: 40000 }); eq([r.data.amount, r.data.status, r.data.receipt_no], [40000, 'confirmed', 'RC-00002'], 'bursar can correct amount and receipt numbers have no gaps');
    r = await feeParent('GET', `/api/fees/payments/${pay1}/receipt`); eq([r.data.payment.amount, r.data.total, r.data.paid_to_date, r.data.balance_after, r.data.student.first_name], [50000, 120000, 50000, 70000, 'Femi'], 'receipt 1: paid 50,000 of 120,000, balance 70,000');
    r = await feeParent('GET', `/api/fees/payments/${pay4}/receipt`); eq([r.data.payment.amount, r.data.paid_to_date, r.data.balance_after], [40000, 90000, 30000], 'receipt 2 (instalment): paid to date 90,000, balance 30,000');
    r = await bursar('GET', `/api/fees/students?session=2026/2027&class_id=${jss2.id}`); eq(r.data.find(s => s.id === sF).balance, 30000, 'bursar sees the student balance');
    r = await bursar('GET', `/api/fees/students/${sO}?session=2026/2027`); eq([r.data.total, r.data.paid, r.data.balance], [100000, 0, 100000], 'the other child is unaffected');
    r = await otherParent('GET', '/api/my/fees?session=2026/2027'); eq(r.data.children.map(c => c.first_name), ['Ola'], "the other parent sees only their own child's fees");

    r = await bursar('POST', `/api/fees/payments/${pay4}/confirm`, {}); eq(r.status, 409, 'confirmed payments are final');
    const tuitionId = (await bursar('GET', `/api/fees/students/${sF}?session=2026/2027`)).data.items.find(i => i.title === 'Tuition').id;
    r = await bursar('DELETE', '/api/fees/items/' + tuitionId); eq(r.status, 409, 'cannot delete a fee already covered by confirmed payments');
    const itemId = (await bursar('GET', `/api/fees/students/${sF}?session=2026/2027`)).data.items.find(i => i.title === 'Uniform').id;
    r = await bursar('PUT', '/api/fees/items/' + itemId, { amount: 25000 }); eq(r.status, 200, 'bursar edits a fee');
    r = await bursar('GET', `/api/fees/students/${sF}?session=2026/2027`); eq(r.data.total, 125000, 'edited fee changes the total');
    r = await adminB('GET', '/api/fees/students'); ok(r.data.length === 1 && r.data[0].total === 0 && r.data[0].paid === 0, "Beta sees only its own student, with none of Alpha's fees");
    r = await adminB('GET', `/api/fees/payments/${pay1}/image`); eq(r.status, 404, "Beta cannot open Alpha's screenshots");

    /* ===== people can change their own password ===== */
    const fresh = client(A), teacher2 = client(A);
    r = await teacher2('POST', '/api/login', { username: 'tunde', password: 'teachpw1' }); eq(r.status, 200, 'the same teacher signs in on a second device');
    r = await fresh('POST', '/api/me/password', { current_password: 'teachpw1', new_password: 'brandnew1' }); eq(r.status, 401, 'changing a password needs a login');
    r = await teacher('POST', '/api/me/password', { current_password: 'wrongpw', new_password: 'brandnew1' }); eq(r.status, 400, 'wrong current password refused');
    r = await teacher('POST', '/api/me/password', { current_password: 'teachpw1', new_password: 'abc' }); eq(r.status, 400, 'too-short new password refused');
    r = await teacher('POST', '/api/me/password', { current_password: 'teachpw1', new_password: 'teachpw1' }); eq(r.status, 400, 'new password must be different');
    r = await teacher('POST', '/api/me/password', { current_password: 'teachpw1', new_password: 'brandnew1' }); eq(r.status, 200, 'teacher changes their own password');
    r = await teacher('GET', '/api/my/assignments'); eq(r.status, 200, 'the device that changed it stays signed in');
    r = await teacher2('GET', '/api/my/assignments'); eq(r.status, 401, 'other devices are signed out');
    r = await fresh('POST', '/api/login', { username: 'tunde', password: 'teachpw1' }); eq(r.status, 401, 'old password no longer works');
    r = await fresh('POST', '/api/login', { username: 'tunde', password: 'brandnew1' }); eq(r.status, 200, 'new password works');
    r = await adminB('POST', '/api/login', { username: 'tunde', password: 'brandnew1' }); eq(r.status, 401, "Alpha's teacher password does not open Beta's \"tunde\" account");

    /* ===== login throttling behind a proxy ===== */
    const attacker = client(A, '203.0.113.9'), neighbour = client(A, '198.51.100.7'), spoofer = client(A, '9.9.9.9, 203.0.113.9');
    for (let i = 0; i < 8; i++) { r = await attacker('POST', '/api/login', { username: 'tunde', password: 'guess' + i }); assert.equal(r.status, 401); }
    ok(true, 'eight wrong guesses are answered normally');
    r = await attacker('POST', '/api/login', { username: 'tunde', password: 'brandnew1' }); eq(r.status, 429, 'the ninth attempt is blocked even with the right password');
    r = await neighbour('POST', '/api/login', { username: 'tunde', password: 'brandnew1' }); eq(r.status, 200, "a different visitor is not locked out by someone else's guesses");
    r = await spoofer('POST', '/api/login', { username: 'tunde', password: 'brandnew1' }); eq(r.status, 429, 'inventing an earlier X-Forwarded-For entry does not escape the block');

    /* ===== suspending and reactivating a school ===== */
    const list = (await owner('GET', '/platform-api/schools')).data, betaId = list.find(s => s.subdomain === 'beta').id;
    eq(list.map(s => [s.subdomain, s.students]), [['alpha', 2], ['beta', 1]], "owner list shows each school's own active-student count");
    r = await owner('PUT', '/platform-api/schools/' + betaId, { status: 'banana' }); eq(r.status, 400, 'invalid status rejected');
    r = await owner('PUT', '/platform-api/schools/' + betaId, { status: 'suspended' }); eq(r.status, 200, 'owner suspends Beta');
    r = await adminB('GET', '/api/students'); eq(r.status, 503, "Beta's API is unavailable while suspended");
    r = await client(B)('GET', '/'); eq(r.status, 503, "Beta's page says it is unavailable");
    r = await client(A)('GET', '/api/public'); eq(r.status, 200, 'Alpha is unaffected');
    r = await owner('PUT', '/platform-api/schools/' + betaId, { status: 'active', paid_until: '2027-06-30' }); eq(r.status, 200, 'owner reactivates Beta');
    r = await adminB('GET', '/api/students'); eq(r.data.length, 1, "Beta works again with its data intact");
    r = await owner('POST', `/platform-api/schools/${betaId}/reset-admin`); const betaNew = r.data; eq(betaNew.username, 'admin', "owner can reset a school's admin password");
    r = await adminB('GET', '/api/students'); eq(r.status, 401, 'the old admin session is signed out by the reset');
    r = await client(B)('POST', '/api/login', { username: 'admin', password: betaAdmin.password }); eq(r.status, 401, 'old admin password stops working');
    r = await client(B)('POST', '/api/login', { username: 'admin', password: betaNew.password }); eq(r.status, 200, 'new admin password works');

    /* ===== backups ===== */
    const bk = app.runBackup();
    eq(fs.readdirSync(bk.dir).sort(), ['alpha.db', 'beta.db', 'registry.db'], 'a backup holds the registry and every school');
    const copy = new DatabaseSync(path.join(bk.dir, 'beta.db'));
    eq(copy.prepare('SELECT COUNT(*) n FROM students').get().n, 1, "the backup contains data written moments before (WAL-safe)");
    eq(copy.prepare('PRAGMA integrity_check').get().integrity_check, 'ok', 'the backup copy is intact');
    copy.close();
    r = await owner('POST', '/platform-api/backup'); eq([r.status, r.data.databases], [200, 3], 'owner can back up from the platform page');
    const backupRoot = path.join(dir, 'main', 'backups');
    eq(fs.readdirSync(backupRoot).length, 2, 'two backup folders exist');
    require('./backup.js').pruneBackups(backupRoot, 1); eq(fs.readdirSync(backupRoot).length, 1, 'old backups are pruned, newest kept');

    /* ===== HTTPS certificate check used by Caddy ===== */
    r = await client('127.0.0.1')('GET', '/__tls_ask?domain=alpha.' + BASE); eq(r.status, 200, 'a real school address may get a certificate');
    r = await client('127.0.0.1')('GET', '/__tls_ask?domain=' + PLATFORM); eq(r.status, 200, 'the platform address may get a certificate');
    r = await client('127.0.0.1')('GET', '/__tls_ask?domain=ghost.' + BASE); eq(r.status, 404, 'an unregistered address is refused a certificate');
    r = await client('127.0.0.1', '8.8.8.8')('GET', '/__tls_ask?domain=alpha.' + BASE); eq(r.status, 404, 'the certificate check is not reachable from the public internet');

    /* ===== the platform owner can change their own password ===== */
    r = await owner('POST', '/platform-api/password', { current_password: 'bad', new_password: 'newownerpass' }); eq(r.status, 400, 'owner password change needs the current password');
    r = await owner('POST', '/platform-api/password', { current_password: 'ownerpass1', new_password: 'short' }); eq(r.status, 400, 'owner password must be 8+ characters');
    r = await owner('POST', '/platform-api/password', { current_password: 'ownerpass1', new_password: 'newownerpass' }); eq(r.status, 200, 'owner changes their password');
    r = await owner('GET', '/platform-api/schools'); eq(r.status, 200, 'owner stays signed in');
    r = await client(PLATFORM)('POST', '/platform-api/login', { username: 'owner', password: 'ownerpass1' }); eq(r.status, 401, 'old owner password refused');

    /* ===== upgrading an existing single-school install ===== */
    const legacyDir = path.join(dir, 'legacy'); fs.mkdirSync(legacyDir, { recursive: true });
    const raw = new DatabaseSync(path.join(legacyDir, 'school.db'));
    raw.exec(SCHEMA_V1);
    raw.exec("INSERT INTO settings(key,value) VALUES('schoolName','Legacy High'),('seeded','1')");
    raw.exec("INSERT INTO classes(name,position) VALUES('JSS 1',1)");
    raw.exec("INSERT INTO students(admission_no,first_name,last_name,class_id) VALUES('OLD-1','Old','Student',1)");
    raw.close();
    const app2 = createApp({ dataDir: legacyDir, baseDomain: BASE, platformPassword: 'ownerpass2', quiet: true, defaultSchool: 'main' });
    await new Promise(res => app2.server.listen(0, res));
    const port2 = app2.server.address().port;
    r = await client('main.' + BASE, null, port2)('GET', '/api/public'); eq(r.data.schoolName, 'Legacy High', 'an old single-school database becomes the school "main", data kept');
    r = await client('localhost', null, port2)('GET', '/api/public'); eq(r.data.schoolName, 'Legacy High', 'DEFAULT_SCHOOL lets plain "localhost" open it');
    const owner2 = client(PLATFORM, null, port2); await owner2('POST', '/platform-api/login', { username: 'owner', password: 'ownerpass2' });
    r = await owner2('GET', '/platform-api/schools'); eq([r.data[0].subdomain, r.data[0].students], ['main', 1], 'the old school is listed with its student count');
    const chk = new DatabaseSync(path.join(legacyDir, 'school.db'));
    eq(chk.prepare('PRAGMA user_version').get().user_version, 7, 'the old database is now tracked for future structure updates');
    chk.close(); app2.close();

    /* ===== new features: PWA, remarks, broadsheet, CSV import, templates, waivers, announcements, reset requests, quotas, impersonation ===== */
    // PWA & frontend receipt check
    ok(!fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8').includes('esc(ipt_no)'), 'receipt template typo ipt_no is fixed');
    r = await client(A)('GET', '/manifest.webmanifest'); ok(r.status === 200 && r.data.name === 'Test Academy' && r.data.display === 'standalone', 'dynamic PWA manifest served per school');
    r = await client(A)('GET', '/sw.js'); eq(r.status, 200, 'service worker served');
    r = await client(A)('GET', '/icon-192.png'); ok(r.status === 200 && r.headers['content-type'] === 'image/png', 'dynamic 192x192 PNG icon generated');

    // Direct parent/teacher endpoints & withdrawn student login revocation
    r = await admin('GET', `/api/parents/${p2}`); eq(r.status, 200, 'single parent endpoint works');
    r = await admin('GET', `/api/teachers/${tId}`); eq(r.status, 200, 'single teacher endpoint works');
    const stLogin = client(A);
    r = await admin('POST', '/api/students', { first_name: 'Kemi', last_name: 'Ojo', class_id: jss2.id, username: 'kemi.ojo', password: 'kemipw123' }); const sK = r.data.id;
    r = await stLogin('POST', '/api/login', { username: 'kemi.ojo', password: 'kemipw123' }); eq(r.status, 200, 'student logs in');
    r = await admin('PUT', `/api/students/${sK}`, { status: 'withdrawn' }); eq(r.status, 200, 'student marked withdrawn');
    r = await stLogin('GET', '/api/me'); eq(r.status, 401, 'withdrawn student session is revoked');
    r = await stLogin('POST', '/api/login', { username: 'kemi.ojo', password: 'kemipw123' }); eq(r.status, 401, 'withdrawn student cannot log in again');

    // Remarks, attendance, skills, and broadsheet
    r = await admin('PUT', '/api/teachers/' + tId, { name: 'Mr Tunde Ade', assignments: [{ class_id: jss1.id, subject_id: math.id }, { class_id: jss2.id, subject_id: math.id }] }); eq(r.status, 200, 'teacher assigned to JSS 2');
    r = await teacher('PUT', '/api/gradesheet', { class_id: jss2.id, subject_id: math.id, term: 3, rows: [{ student_id: sF, ca: 24, exam: 56 }] }); eq(r.status, 200, 'teacher enters JSS 2 grades');
    r = await teacher('PUT', '/api/remarks', { class_id: jss2.id, session: '2026/2027', term: 3, rows: [{ student_id: sF, times_opened: 60, times_present: 58, teacher_comment: 'Very focused', principal_comment: 'Hack', skills: { Punctuality: 5, Neatness: 4 } }] }); eq(r.status, 200, 'teacher saves attendance and remarks');
    r = await admin('PUT', '/api/remarks', { class_id: jss2.id, session: '2026/2027', term: 3, rows: [{ student_id: sF, principal_comment: 'Well done' }] }); eq(r.status, 200, 'admin saves principal remark');
    r = await admin('GET', `/api/results/${sF}?session=2026/2027&term=3`);
    eq([r.data.remarks.times_present, r.data.remarks.teacher_comment, r.data.remarks.principal_comment, r.data.remarks.skills.Punctuality], [58, 'Very focused', 'Well done', 5], 'result carries attendance, skills, teacher remark, and principal remark (teacher could not overwrite principal comment)');
    r = await admin('GET', `/api/results/broadsheet/${jss2.id}?session=2026/2027&term=3`);
    ok(r.status === 200 && r.data.subjects.includes('Mathematics') && r.data.rows.some(x => x.student.id === sF), 'broadsheet returns class subject matrix');

    // Fee templates (auto-apply on CSV import) + waivers + full payment blocking
    r = await bursar('POST', '/api/fees/templates', { class_id: jss2.id, session: '2026/2027', term: 0, title: 'Lab Fee', amount: 15000, auto_apply: true, apply_existing: false }); eq(r.status, 200, 'fee template created');
    r = await admin('POST', '/api/students/import', { rows: [{ first_name: 'Ngozi', last_name: 'Eze', gender: 'Female', class_name: 'JSS 2', parent_name: 'Mr Eze', parent_phone: '080555' }] });
    eq(r.data.imported, 1, 'CSV bulk import creates student and parent');
    const ngoziId = (await admin('GET', '/api/students?q=Ngozi')).data[0].id;
    r = await bursar('GET', `/api/fees/students/${ngoziId}?session=2026/2027`);
    eq(r.data.total, 15000, 'auto-apply fee template attaches Lab Fee to newly imported student');

    r = await bursar('POST', '/api/fees/waivers', { student_id: sF, session: '2026/2027', title: 'Scholarship', amount: 35000 }); eq(r.status, 200, 'waiver applied to reduce remaining 35,000 balance to 0');
    r = await feeParent('POST', '/api/fees/payments', { student_id: sF, session: '2026/2027', amount: 1000, image: PNG }); eq(r.status, 400, 'cannot submit payment when balance is 0 after waiver');
    r = await bursar('GET', '/api/fees/summary?session=2026/2027'); ok(r.data.waivers_total >= 35000 && r.data.collected >= 90000, 'fee summary aggregates gross, waivers, and collections');

    // Announcements & notifications & password reset requests & audit log
    r = await admin('POST', '/api/announcements', { title: 'Resumption Notice', body: 'School resumes Monday', audience: 'parents', pinned: true }); eq(r.status, 200, 'admin posts announcement');
    r = await feeParent('GET', '/api/announcements'); ok(r.data.some(a => a.title === 'Resumption Notice'), 'parent sees parent-targeted announcement');
    r = await teacher('GET', '/api/announcements'); ok(!r.data.some(a => a.title === 'Resumption Notice'), 'teacher does not see parent-only announcement');
    r = await feeParent('GET', '/api/notifications'); ok(r.data.unread >= 1, 'parent receives notification for announcement and payments');
    r = await feeParent('POST', '/api/notifications/read', { all: true }); eq(r.data.unread, 0, 'mark all notifications read works');

    r = await anon('POST', '/api/password-requests', { username: 'feepayer', note: 'Forgot' }); eq(r.status, 200, 'forgot password request accepted');
    const pwReqs = (await admin('GET', '/api/password-requests')).data;
    const req1 = pwReqs.find(x => x.username === 'feepayer'); ok(!!req1, 'admin sees password reset request');
    r = await admin('POST', `/api/password-requests/${req1.id}/resolve`, { action: 'reset' }); ok(r.status === 200 && r.data.password.length >= 6, 'admin resolves password reset request');
    r = await admin('GET', '/api/audit'); ok(r.data.length > 0, 'school audit log records actions');

    // Platform quotas, subscription expiry, impersonation, and audit log
    r = await owner('PUT', `/platform-api/schools/${betaId}`, { max_students: 1, paid_until: '2020-01-01', grace_days: 0, auto_suspend: false }); eq(r.status, 200, 'owner sets quota and past paid_until');
    r = await client(B)('POST', '/api/login', { username: 'admin', password: betaNew.password }); eq(r.status, 200, 'Beta admin logs in');
    r = await adminB('POST', '/api/login', { username: 'admin', password: betaNew.password });
    const meB = (await adminB('GET', '/api/me')).data; eq(meB.billing.state, 'expired', 'school admin sees expired billing warning');
    r = await adminB('POST', '/api/students', { first_name: 'Over', last_name: 'Limit', class_id: betaClasses[0].id }); eq(r.status, 403, 'student quota enforces max_students');
    r = await owner('PUT', `/platform-api/schools/${betaId}`, { auto_suspend: true });
    r = await adminB('GET', '/api/students'); eq(r.status, 503, 'auto_suspend locks expired school portal');
    r = await owner('PUT', `/platform-api/schools/${betaId}`, { paid_until: '2028-01-01', auto_suspend: false });
    r = await owner('POST', `/platform-api/schools/${betaId}/impersonate`); eq(r.status, 200, 'owner generates support impersonation token');
    const sup = client(B);
    r = await sup('POST', '/api/impersonate', { token: r.data.token }); eq(r.status, 200, 'support token exchanges for admin session');
    r = await sup('GET', '/api/me'); eq(r.data.role, 'admin', 'support session acts as school admin');
    r = await owner('GET', '/platform-api/audit'); ok(r.data.some(x => x.action === 'impersonate_school'), 'platform audit log records impersonation');

    // Web Push VAPID notifications & fee reminders
    const pushParentRes = (await admin('POST', '/api/parents', { name: 'Push Parent', phone: '080999', password: 'pushparent1' })).data;
    const pushStu = (await admin('POST', '/api/students', { first_name: 'Tobi', last_name: 'Push', class_id: jss2.id, parent_id: pushParentRes.id })).data;
    const pushParent = client(A);
    r = await pushParent('POST', '/api/login', { username: pushParentRes.credentials.username, password: 'pushparent1' });
    eq(r.status, 200, 'push test parent logs in');

    r = await pushParent('GET', '/api/push/vapid-key');
    eq(r.status, 200, 'VAPID public key endpoint works');
    const vapidKey = r.data.publicKey;
    ok(Buffer.from(vapidKey, 'base64url').length === 65, 'VAPID public key is 65-byte uncompressed P-256');

    const pushReceived = [];
    let pushReturnStatus = 201;
    const mockPush = http.createServer((req, res) => {
      const ch = []; req.on('data', c => ch.push(c));
      req.on('end', () => {
        pushReceived.push({
          encoding: req.headers['content-encoding'],
          auth: req.headers['authorization'] || '',
          body: Buffer.concat(ch)
        });
        res.writeHead(pushReturnStatus); res.end();
      });
    });
    await new Promise(resolve => mockPush.listen(0, '127.0.0.1', resolve));
    const pushPort = mockPush.address().port;
    const clientEcdh = crypto.createECDH('prime256v1'); clientEcdh.generateKeys();
    const p256dh = clientEcdh.getPublicKey().toString('base64url');
    const authSec = crypto.randomBytes(16).toString('base64url');

    r = await pushParent('POST', '/api/push/subscribe', {
      endpoint: `http://127.0.0.1:${pushPort}/push/sub1`,
      keys: { p256dh, auth: authSec }
    });
    eq(r.status, 200, 'parent subscribes for Web Push');

    r = await pushParent('POST', '/api/push/test', {});
    eq(r.status, 200, 'test push endpoint succeeds');
    await new Promise(r => setTimeout(r, 150));
    ok(pushReceived.length === 1 && pushReceived[0].encoding === 'aes128gcm' && pushReceived[0].auth.startsWith('vapid t='), 'mock push server receives encrypted aes128gcm payload with VAPID JWT');

    // Trigger push via results publish, announcement, and fee reminder
    await admin('POST', '/api/results/publish', { class_id: jss2.id, session: '2026/2027', term: 1, published: true });
    await admin('POST', '/api/announcements', { title: 'PTA Meeting', body: 'Saturday 10am', audience: 'parents' });
    await bursar('POST', '/api/fees/items', { student_ids: [pushStu.id], session: '2026/2027', term: 1, title: 'Exam Fee', amount: 5000 });
    r = await bursar('POST', '/api/fees/remind', { session: '2026/2027', student_id: pushStu.id });
    eq(r.status, 200, 'bursar sends fee reminders');
    ok(r.data.notified_parents === 1 && r.data.reminded_students === 1, 'fee reminder reports notified parents');
    await new Promise(r => setTimeout(r, 200));
    ok(pushReceived.length === 5, 'background push delivered for test, results, announcement, fee added, and fee reminder');

    // Gone (410) removes expired subscription
    pushReturnStatus = 410;
    await pushParent('POST', '/api/push/test', {});
    await new Promise(r => setTimeout(r, 150));
    r = await pushParent('POST', '/api/push/test', {});
    eq(r.status, 400, 'expired 410 push subscription is automatically cleaned up');
    mockPush.close();

    // Automatic fee due-date reminders
    r = await bursar('POST', '/api/fees/items', { student_ids: [pushStu.id], session: '2026/2027', term: 2, title: 'Bad Due', amount: 1000, due_date: '2026-02-30' });
    eq(r.status, 400, 'invalid fee due date rejected');
    r = await bursar('POST', '/api/fees/items', { student_ids: [pushStu.id], session: '2026/2027', term: 2, title: 'Term 2 Tuition', amount: 25000, due_date: '2026-12-10' });
    eq(r.status, 200, 'fee item with due date added');
    eq(app.runDueFeeRemindersForSchool('alpha', '2026-12-01').notified_parents, 0, 'no due reminder sent more than 3 days before due date');
    eq(app.runDueFeeRemindersForSchool('alpha', '2026-12-08').notified_parents, 1, 'upcoming due-date reminder sent within 3 days');
    eq(app.runDueFeeRemindersForSchool('alpha', '2026-12-09').notified_parents, 0, 'upcoming due-date reminder is not duplicated');
    eq(app.runDueFeeRemindersForSchool('alpha', '2026-12-11').notified_parents, 1, 'overdue reminder sent after due date passes');
    eq(app.runDueFeeRemindersForSchool('alpha', '2026-12-12').notified_parents, 0, 'overdue reminder is not duplicated');
    const dueNotifs = (await pushParent('GET', '/api/notifications')).data.items;
    ok(dueNotifs.some(n => n.title === 'School Fees Due Soon') && dueNotifs.some(n => n.title === 'Overdue School Fees'), 'parent received both upcoming and overdue fee notifications');

    // Feature 3: Daily attendance roll call + instant absence alert + remarks sync
    r = await teacher('PUT', '/api/attendance/daily', {
      class_id: jss2.id, date: '2026-12-01', session: '2026/2027', term: 1,
      rows: [{ student_id: pushStu.id, status: 'absent' }]
    });
    eq(r.status, 200, 'teacher marks daily attendance');
    eq(r.data.alerted_parents, 1, 'marking absent triggers parent alert');
    const attNotifs = (await pushParent('GET', '/api/notifications')).data.items;
    ok(attNotifs.some(n => n.title === 'Attendance Alert'), 'parent receives instant absence notification');

    // Feature 4: QR / Verification code on results & receipts
    r = await pushParent('GET', `/api/results/${pushStu.id}?session=2026/2027&term=1`);
    ok(r.status === 200 && r.data.verify_code && r.data.qr_svg.includes('<svg'), 'published result includes verification code and QR SVG');
    r = await anon('GET', `/api/verify?t=result&s=${pushStu.id}&ses=2026%2F2027&term=1&c=${r.data.verify_code}`);
    ok(r.status === 200 && r.data.valid === true, 'public verification confirms authentic result');
    r = await anon('GET', `/api/verify?t=result&s=${pushStu.id}&ses=2026%2F2027&term=1&c=tampered`);
    eq(r.data.valid, false, 'tampered verification code is rejected');

    // Feature 5: Academic calendar & exam timetable
    r = await admin('POST', '/api/calendar', { title: 'Mid-Term Break', kind: 'holiday', event_date: '2026-12-15', end_date: '2026-12-16' });
    eq(r.status, 200, 'admin adds calendar event');
    r = await pushParent('GET', '/api/calendar');
    ok(r.data.some(e => e.title === 'Mid-Term Break'), 'parent sees calendar event');

    // Feature 6: Visual analytics endpoint
    r = await admin('GET', '/api/analytics?session=2026/2027&term=1');
    ok(r.status === 200 && Array.isArray(r.data.fees_by_class) && r.data.attendance.absent >= 1, 'analytics endpoint returns fee, subject, and attendance metrics');

    // Feature 7: Two-way parent inquiries
    r = await pushParent('POST', '/api/inquiries', { category: 'fees', subject: 'Tuition Query', message: 'Can I pay in two instalments?' });
    eq(r.status, 200, 'parent creates inquiry');
    const inqId = r.data.id;
    r = await bursar('GET', '/api/inquiries');
    ok(r.data.some(i => i.id === inqId), 'bursar sees fee inquiry');
    r = await bursar('POST', `/api/inquiries/${inqId}/reply`, { message: 'Yes, two instalments are allowed.' });
    eq(r.status, 200, 'bursar replies to inquiry');
    const inqNotifs = (await pushParent('GET', '/api/notifications')).data.items;
    ok(inqNotifs.some(n => n.title.includes('School Reply: Tuition Query')), 'parent receives notification on school reply');
    r = await bursar('POST', `/api/inquiries/${inqId}/close`, {});
    eq(r.status, 200, 'inquiry can be closed');

    console.log(`\nAll ${passed} checks passed.`);
    process.exitCode = 0;
  } catch (e) {
    console.error('\nFAILED:', e.stack || e.message); process.exitCode = 1;
  } finally { try { app.close(); } catch { /* ignore */ } fs.rmSync(dir, { recursive: true, force: true }); process.exit(process.exitCode); }
});
