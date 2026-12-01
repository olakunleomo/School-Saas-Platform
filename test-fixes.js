'use strict';
// Checks for the review fixes. Run with: node test-fixes.js
const os = require('node:os'), path = require('node:path'), fs = require('node:fs'), http = require('node:http');
const assert = require('node:assert/strict');
const { createApp } = require('./server.js');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fixes-test-'));
const BASE = 'portal.test';
const app = createApp({ dataDir: dir, baseDomain: BASE, platformPassword: 'ownerpass1', quiet: true });
let port;
function client(host) {
  let cookie = '';
  return (method, url, body) => new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const headers = { Host: host, 'Content-Type': 'application/json', ...(data ? { 'Content-Length': Buffer.byteLength(data) } : {}), ...(cookie ? { Cookie: cookie } : {}) };
    const req = http.request({ host: '127.0.0.1', port, method, path: url, headers }, res => {
      const ch = []; res.on('data', c => ch.push(c));
      res.on('end', () => { const sc = res.headers['set-cookie']; if (sc) { const c = sc[0].split(';')[0]; cookie = /=$/.test(c) ? '' : c; }
        let d = null; try { d = JSON.parse(Buffer.concat(ch).toString('utf8')); } catch { /* not json */ } resolve({ status: res.statusCode, data: d }); });
    });
    req.on('error', reject); if (data) req.write(data); req.end();
  });
}
let passed = 0, failed = 0;
const check = (cond, msg) => { if (cond) { passed++; console.log('  ok -', msg); } else { failed++; console.log('  FAIL -', msg); } };
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const today = new Date().toISOString().slice(0, 10);

app.server.listen(0, async () => {
  port = app.server.address().port;
  try {
    const school = app.createSchool({ subdomain: 'alpha', name: 'Alpha' });
    const A = 'alpha.' + BASE, admin = client(A), bursar = client(A), parent = client(A), parent2 = client(A);
    await admin('POST', '/api/login', { username: school.admin.username, password: school.admin.password });
    const classes = (await admin('GET', '/api/classes')).data, cls = classes[8];
    const pa = (await admin('POST', '/api/parents', { name: 'Parent A', phone: '0801' })).data;
    const pb = (await admin('POST', '/api/parents', { name: 'Parent B', phone: '0802' })).data;
    const kid = (await admin('POST', '/api/students', { first_name: 'Kid', last_name: 'A', class_id: cls.id, parent_id: pa.id })).data;
    const kid2 = (await admin('POST', '/api/students', { first_name: 'Kid', last_name: 'B', class_id: cls.id, parent_id: pb.id })).data;
    await admin('POST', '/api/users', { role: 'bursar', username: 'bursar1', password: 'bursarpw1' });
    await bursar('POST', '/api/login', { username: 'bursar1', password: 'bursarpw1' });
    await parent('POST', '/api/login', { username: pa.credentials.username, password: pa.credentials.password });
    await parent2('POST', '/api/login', { username: pb.credentials.username, password: pb.credentials.password });
    await bursar('POST', '/api/fees/items', { class_id: cls.id, term: 1, title: 'Tuition', amount: 100000 });
    let r;

    console.log('Fix 1: a student with payment records cannot be deleted');
    r = await parent('POST', '/api/fees/payments', { student_id: kid.id, amount: 40000, paid_on: today, image: PNG }); const payId = r.data.id;
    await bursar('POST', `/api/fees/payments/${payId}/confirm`, {});
    r = await admin('DELETE', `/api/students/${kid.id}`); check(r.status === 409, 'deleting a student who has payments is refused');
    r = await bursar('GET', `/api/fees/students/${kid.id}`); check(r.status === 200 && r.data.payments.length === 1, 'their payment record and receipt are still there');
    r = await admin('DELETE', `/api/students/${kid2.id}`); check(r.status === 200, 'a student with no payments can still be deleted');

    console.log('Fix 2: tiny amounts give a clear message, not a server error');
    r = await parent('POST', '/api/fees/payments', { student_id: kid.id, amount: 0.001, image: PNG }); check(r.status === 400, 'amount 0.001 is refused with a 400');
    r = await bursar('POST', '/api/fees/payments/record', { student_id: kid.id, amount: 0.004, note: 'cash' }); check(r.status === 400, 'recording 0.004 is refused with a 400');

    console.log('Fix 3: importing never joins two families by name alone');
    const cn = cls.name;
    r = await admin('POST', '/api/students/import', { rows: [{ first_name: 'A', last_name: 'One', class_name: cn, parent_name: 'Mrs Okafor' }, { first_name: 'B', last_name: 'Two', class_name: cn, parent_name: 'Mrs Okafor' }] });
    const list = (await admin('GET', '/api/parents')).data.filter(p => p.name === 'Mrs Okafor'); check(list.length === 2, 'two rows with the same parent name and no phone make two parent records');
    r = await admin('POST', '/api/students/import', { rows: [{ first_name: 'C', last_name: 'Three', class_name: cn, parent_name: 'Mr Bello', parent_phone: '0803' }, { first_name: 'D', last_name: 'Four', class_name: cn, parent_name: 'Mr Bello', parent_phone: '0803' }] });
    const list2 = (await admin('GET', '/api/parents')).data.filter(p => p.name === 'Mr Bello'); check(list2.length === 1, 'siblings with the same parent name AND phone share one parent record');

    console.log('Fix 4: the uploaded file must really be a picture');
    const junk = 'data:image/png;base64,' + Buffer.from('<html><script>alert(1)</script>' + 'A'.repeat(200)).toString('base64');
    r = await parent('POST', '/api/fees/payments', { student_id: kid.id, amount: 1000, image: junk }); check(r.status === 400, 'text pretending to be a PNG is refused');
    r = await parent('POST', '/api/fees/payments', { student_id: kid.id, amount: 1000, paid_on: today, image: PNG }); check(r.status === 200, 'a real PNG is accepted');
    await parent('DELETE', `/api/fees/payments/${r.data.id}`);

    console.log('Fix 5: an issued receipt never changes');
    const before = (await parent('GET', `/api/fees/payments/${payId}/receipt`)).data;
    await bursar('POST', '/api/fees/items', { student_ids: [kid.id], term: 2, title: 'Excursion', amount: 5000 });
    await bursar('POST', '/api/fees/waivers', { student_id: kid.id, title: 'Discount', amount: 2000, reason: 'sibling' });
    const after = (await parent('GET', `/api/fees/payments/${payId}/receipt`)).data;
    check(before.balance_after === 60000 && after.balance_after === 60000, 'balance on the receipt stays 60000 after a new fee and a discount');
    check(after.paid_to_date === 40000 && after.total === 100000, 'total and paid-to-date on the receipt are unchanged');
    r = await bursar('POST', '/api/fees/payments/record', { student_id: kid.id, amount: 10000, note: 'cash at office' });
    const rec = (await parent('GET', `/api/fees/payments/${r.data.id}/receipt`)).data; check(rec.paid_to_date === 50000, 'a receipt for a recorded (cash) payment is frozen too');

    console.log('Fix 6: a wrong confirmation can be cancelled');
    const sumBefore = (await bursar('GET', `/api/fees/students/${kid.id}`)).data;
    r = await parent('POST', `/api/fees/payments/${r.data.id}/void`, { reason: 'x' }); check(r.status === 403, 'a parent cannot cancel a receipt');
    const recId = rec.payment.id;
    r = await bursar('POST', `/api/fees/payments/${recId}/void`, {}); check(r.status === 400, 'a reason is required');
    r = await bursar('POST', `/api/fees/payments/${recId}/void`, { reason: 'Entered for the wrong child' }); check(r.status === 200, 'the bursar cancels the receipt with a reason');
    const sumAfter = (await bursar('GET', `/api/fees/students/${kid.id}`)).data; check(Math.round((sumAfter.balance - sumBefore.balance) * 100) === 1000000, 'the 10,000 goes back onto the balance');
    r = await parent('GET', `/api/fees/payments/${recId}/receipt`); check(r.status === 409, 'a cancelled receipt can no longer be printed');
    const mine = (await parent('GET', '/api/my/fees')).data.children[0].payments.find(p => p.id === recId); check(mine && mine.status === 'rejected' && /Cancelled after confirmation/.test(mine.reject_reason), 'the parent sees it as cancelled, with the reason');
    r = await bursar('POST', `/api/fees/payments/${recId}/void`, { reason: 'again' }); check(r.status === 409, 'it cannot be cancelled twice');
    r = await bursar('POST', `/api/fees/payments/${payId}/void`, { reason: 'test' }); check(r.status === 200, 'another confirmed payment can be cancelled');
    r = await admin('GET', '/api/audit'); check(r.data.filter(a => a.action === 'void_payment').length === 2, 'both cancellations are in the audit log');
    const n = (await parent('GET', '/api/notifications')).data; check(n.items.some(i => i.title === 'Receipt cancelled'), 'the parent is notified');
    const old = (await parent2('GET', '/api/fees/payments/' + payId + '/receipt')); check(old.status === 403, "another family still cannot open the receipt");

    console.log(`\n${failed ? 'FAILED' : 'All'} ${passed} checks passed${failed ? `, ${failed} failed` : ''}.`);
    process.exitCode = failed ? 1 : 0;
  } catch (e) { console.error('\nCRASHED:', e.stack); process.exitCode = 1; }
  finally { app.close(); fs.rmSync(dir, { recursive: true, force: true }); process.exit(process.exitCode); }
});
