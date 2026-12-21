// FILE: test/auth.test.js  -  automated tests for accounts and security (run with "npm test")
// -----------------------------------------------------------------------------------------
// What this file contains: tests for sign up (all input rules), password hashing, login errors,
// rate limiting, the login cookie, pages that need a login (401), roles (403), owning your own
// requests, fake cookies, password change and reset, email verification, profile editing,
// the donor dashboard and the admin tools.
//
// Tests for accounts: registration, validation, login, sessions, permissions, dashboards and admin.
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const h = require('./helpers');

after(h.stop);
const guest = h.client();
// donor and request lists need a login, so reading is done as the demo requester
let viewer;
before(async () => {
  await h.start();
  viewer = await h.logIn('requester@lifeline.test', 'Demo@1234');
});
const register = (form) => guest('/api/auth/register', 'POST', form);
const errorOf = async (form) => (await register(form)).data.error || '';

test('donor registration: valid account, unique ID, hashed password', async () => {
  const donor = await h.signUp(h.donorForm({ name: "Zara O'Neil", email: '  Zara.Khan@Example.COM ', last_donation: '2024-01-15' }));
  assert.match(donor.user.account_id, /^LL-\d{5}$/);
  assert.strictEqual(donor.user.email, 'zara.khan@example.com');        // trimmed + lower case
  assert.strictEqual(donor.user.role, 'donor');
  assert.strictEqual(donor.user.email_verified, false);
  assert.ok(!('password_hash' in donor.user));
  const row = (await h.db.get('SELECT password_hash FROM users WHERE id = ?', donor.user.id));
  assert.match(row.password_hash, /^\$2[aby]\$10\$/);                     // bcrypt
  assert.ok(!row.password_hash.includes(h.PASSWORD));
  const dash = (await donor('/api/me/dashboard')).data;
  assert.strictEqual(dash.donor.blood_group, 'O-');
  assert.deepStrictEqual(dash.donations.map((d) => d.date), ['2024-01-15']);   // donation history
});

test('requester registration', async () => {
  const r = await h.signUp(h.requesterForm({ blood_group: 'A+', city: 'Lahore' }));   // donor fields are ignored
  assert.strictEqual(r.user.role, 'requester');
  assert.strictEqual((await r('/api/me/dashboard')).data.donor, undefined);
  assert.strictEqual((await h.db.get('SELECT COUNT(*) AS n FROM donors WHERE phone = ?', r.user.phone)).n, 0);
});

test('nobody can make themselves an administrator', async () => {
  assert.match(await errorOf(h.donorForm({ role: 'admin' })), /account type/);
  assert.match(await errorOf(h.donorForm({ role: '' })), /account type/);
  const r = await h.signUp(h.requesterForm({ is_admin: true, status: 'active', email_verified: 1 }));
  assert.strictEqual(r.user.role, 'requester');
  assert.strictEqual((await r('/api/admin/overview')).status, 403);
});

test('name validation', async () => {
  for (const name of ['', '   ', 'Al', 'Ali123', '<script>alert(1)</script>', "Robert'); DROP TABLE users;--", 'A'.repeat(61), 'Ali  @Khan', '-Ali'])
    assert.match(await errorOf(h.donorForm({ name })), /Full name/, JSON.stringify(name));
  const ok = await h.signUp(h.donorForm({ name: '  Abdul-Wahab   Khan  ' }));
  assert.strictEqual(ok.user.name, 'Abdul-Wahab Khan');                 // extra spaces removed
});

test('email validation and duplicates', async () => {
  for (const email of ['', 'ali', 'ali@', '@x.com', 'ali@x', 'a b@x.com', 'ali..k@x.com', `${'a'.repeat(65)}@x.com`, `a@${'b'.repeat(250)}.com`, 42])
    assert.match(await errorOf(h.donorForm({ email })), /email/i, JSON.stringify(email));
  await h.signUp(h.donorForm({ email: 'same@test.pk' }));
  const dup = await register(h.donorForm({ email: 'SAME@test.pk' }));
  assert.strictEqual(dup.status, 409);
  assert.match(dup.data.error, /already exists/);
});

test('phone duplicates across accounts', async () => {
  await h.signUp(h.donorForm({ phone: '0312-5550001' }));
  assert.strictEqual((await register(h.donorForm({ phone: '+92 312 5550001' }))).status, 409);
  assert.strictEqual((await register(h.requesterForm({ phone: '03125550001' }))).status, 409);
  // an old donor record (made before accounts existed) is taken over, not duplicated
  const before = (await h.db.get('SELECT COUNT(*) AS n FROM donors')).n;
  const sara = await h.signUp(h.donorForm({ name: 'Sara Khan', phone: '0312-7654321', blood_group: 'A+', city: 'Islamabad' }));
  assert.strictEqual((await h.db.get('SELECT COUNT(*) AS n FROM donors')).n, before);
  assert.strictEqual((await h.db.get('SELECT user_id FROM donors WHERE phone = ?', '0312-7654321')).user_id, sara.user.id);
});

test('password rules', async () => {
  const bad = { '': /required/, 'Ab1@': /at least 8/, 'abcdefg1@': /upper case/, 'ABCDEFG1@': /upper case/,
    'Abcdefgh@': /upper case/, 'Abcdefgh1': /upper case/, [`Aa1@${'x'.repeat(70)}`]: /at most 64/ };
  for (const [password, msg] of Object.entries(bad))
    assert.match(await errorOf(h.donorForm({ password, confirm: password })), msg, password);
  assert.match(await errorOf(h.donorForm({ confirm: 'Different@123' })), /do not match/);
});

test('blood group, city and donation date must be real values', async () => {
  assert.match(await errorOf(h.donorForm({ blood_group: 'C+' })), /blood group/);
  assert.match(await errorOf(h.donorForm({ blood_group: undefined })), /blood group/);
  assert.match(await errorOf(h.donorForm({ city: 'Atlantis' })), /city from the list/);
  assert.match(await errorOf(h.donorForm({ city: "Lahore' OR 1=1" })), /city from the list/);
  assert.match(await errorOf(h.donorForm({ last_donation: '2024-02-30' })), /not a valid date/);
  assert.match(await errorOf(h.donorForm({ last_donation: '15/01/2024' })), /not a valid date/);
  assert.match(await errorOf(h.donorForm({ last_donation: '2999-01-01' })), /future/);
  assert.match(await errorOf(h.donorForm({ last_donation: '1900-01-01' })), /too far/);
});

test('login: generic errors, session cookie, logout', async () => {
  const form = h.donorForm();
  await h.signUp(form);
  const c = h.client();
  const wrongPw = await c('/api/auth/login', 'POST', { email: form.email, password: 'Wrong@1234' });
  const noUser = await c('/api/auth/login', 'POST', { email: 'nobody@test.pk', password: 'Wrong@1234' });
  assert.strictEqual(wrongPw.status, 401);
  assert.strictEqual(noUser.status, 401);
  assert.strictEqual(wrongPw.data.error, noUser.data.error);              // does not reveal which accounts exist
  assert.strictEqual((await c('/api/auth/me')).data.user, null);

  const ok = await c('/api/auth/login', 'POST', { email: form.email.toUpperCase(), password: form.password });
  assert.strictEqual(ok.status, 200);
  assert.match(ok.setCookie, /HttpOnly/);
  assert.match(ok.setCookie, /SameSite=Lax/);
  assert.strictEqual((await c('/api/auth/me')).data.user.email, form.email);
  await c('/api/auth/logout', 'POST');
  assert.strictEqual((await c('/api/auth/me')).data.user, null);
});

test('login is rate limited', async () => {
  const form = h.donorForm();
  await h.signUp(form);
  const c = h.client();
  let last;
  for (let i = 0; i < 11; i++) last = await c('/api/auth/login', 'POST', { email: form.email, password: 'Wrong@1234' });
  assert.strictEqual(last.status, 429);
  assert.match(last.data.error, /Too many attempts/);
});

test('protected endpoints (including donor and request lists) need a login', async () => {
  const calls = [['/api/donors?group=O%2B'], ['/api/donors/all'], ['/api/requests'], ['/api/me/dashboard'], ['/api/requests', 'POST', h.requestForm()], ['/api/me/availability', 'PUT', { available: false }],
    ['/api/me/donations', 'POST', { date: '2024-01-01' }], ['/api/admin/overview'], ['/api/reports', 'POST', { target_type: 'request', target_id: 1, reason: 'Fake request' }],
    ['/api/auth/password', 'POST', {}], ['/api/requests/1/fulfill', 'PUT'], ['/api/requests/1/respond', 'POST', { status: 'accepted' }]];
  for (const [url, method, body] of calls) assert.strictEqual((await guest(url, method, body)).status, 401, url);
});

test('forged or tampered cookies are ignored', async () => {
  const donor = await h.signUp(h.donorForm());
  const [uid, version, expires, sig] = donor.cookie().replace('ll_session=', '').split('.');
  const fake = h.client();
  fake.setCookie(`ll_session=1.${version}.${expires}.${sig}`);           // someone else's id, same signature
  assert.strictEqual((await fake('/api/me/dashboard')).status, 401);
  fake.setCookie(`ll_session=${uid}.${version}.9999999999.${sig}`);      // longer expiry
  assert.strictEqual((await fake('/api/me/dashboard')).status, 401);
  fake.setCookie('ll_session=garbage');
  assert.strictEqual((await fake('/api/me/dashboard')).status, 401);
});

test('roles: each account can only use its own features', async () => {
  const donor = await h.signUp(h.donorForm());
  const requester = await h.signUp(h.requesterForm());
  assert.strictEqual((await donor('/api/requests', 'POST', h.requestForm())).status, 403);       // donors cannot post requests
  assert.strictEqual((await requester('/api/me/availability', 'PUT', { available: false })).status, 403);
  assert.strictEqual((await requester('/api/requests/1/respond', 'POST', { status: 'accepted' })).status, 403);
  assert.strictEqual((await donor('/api/admin/overview')).status, 403);
  assert.strictEqual((await requester('/api/admin/users/1/status', 'PUT', { status: 'suspended' })).status, 403);
});

test("a requester cannot touch another requester's requests", async () => {
  const alice = await h.signUp(h.requesterForm());
  const bob = await h.signUp(h.requesterForm());
  const id = (await alice('/api/requests', 'POST', h.requestForm())).data.id;
  for (const [url, method, body] of [[`/api/requests/${id}`, 'PUT', h.requestForm({ patient: 'Hacked Name' })],
    [`/api/requests/${id}/cancel`, 'PUT'], [`/api/requests/${id}/fulfill`, 'PUT'], [`/api/requests/${id}/reopen`, 'PUT']])
    assert.strictEqual((await bob(url, method, body)).status, 403, url);
  assert.strictEqual((await h.db.get('SELECT patient FROM requests WHERE id = ?', id)).patient, 'Test Patient');
  assert.ok(!(await bob('/api/me/dashboard')).data.requests.some((r) => r.id === id));   // not in Bob's list

  assert.strictEqual((await alice(`/api/requests/${id}`, 'PUT', h.requestForm({ patient: 'Edited Name' }))).status, 200);
  assert.strictEqual((await alice('/api/me/dashboard')).data.requests.find((r) => r.id === id).patient, 'Edited Name');
  const admin = await h.admin();
  assert.strictEqual((await admin(`/api/requests/${id}/cancel`, 'PUT')).status, 200);       // admins may manage requests
  assert.strictEqual((await alice(`/api/requests/${id}`, 'PUT', h.requestForm())).status, 400);   // cancelled: no more edits
});

test("a donor cannot change another donor's record", async () => {
  const a = await h.signUp(h.donorForm());
  const b = await h.signUp(h.donorForm());
  const bId = (await b('/api/me/dashboard')).data.donor.id;
  assert.strictEqual((await a(`/api/donors/${bId}/donated`, 'PUT')).status, 403);
  assert.strictEqual((await h.db.get('SELECT last_donation FROM donors WHERE id = ?', bId)).last_donation, null);
  const aDash = (await a('/api/me/dashboard')).data;
  assert.notStrictEqual(aDash.donor.id, bId);                                              // only your own profile
});

test('IDs in URLs are checked', async () => {
  const admin = await h.admin();
  assert.strictEqual((await admin('/api/requests/abc/fulfill', 'PUT')).status, 400);
  assert.strictEqual((await admin('/api/requests/1%20OR%201=1/fulfill', 'PUT')).status, 400);
  assert.strictEqual((await admin('/api/requests/-1/fulfill', 'PUT')).status, 400);
  assert.strictEqual((await admin('/api/requests/99999/fulfill', 'PUT')).status, 404);
  assert.strictEqual((await admin('/api/admin/users/0/status', 'PUT', { status: 'suspended' })).status, 400);
});

test('donor dashboard: incoming requests, accept/decline, availability, donations', async () => {
  const donor = await h.signUp(h.donorForm({ blood_group: 'O-', city: 'Peshawar' }));
  const requester = await h.signUp(h.requesterForm());
  const reqId = (await requester('/api/requests', 'POST', h.requestForm({ blood_group: 'B+', city: 'Peshawar', patient: 'Need Help' }))).data.id;

  let dash = (await donor('/api/me/dashboard')).data;
  assert.ok(dash.incoming.some((r) => r.id === reqId));                                     // O- can give to B+
  assert.ok(dash.notifications.some((n) => n.message.includes('Need Help')));

  assert.strictEqual((await donor(`/api/requests/${reqId}/respond`, 'POST', { status: 'maybe' })).status, 400);
  assert.strictEqual((await donor(`/api/requests/${reqId}/respond`, 'POST', { status: 'accepted' })).status, 200);
  const rDash = (await requester('/api/me/dashboard')).data;
  const mine = rDash.requests.find((r) => r.id === reqId);
  assert.strictEqual(mine.accepted.length, 1);
  assert.strictEqual(mine.accepted[0].phone, donor.user.phone);
  assert.ok(rDash.notifications.some((n) => n.message.includes('can donate')));
  assert.strictEqual((await donor(`/api/requests/${reqId}/respond`, 'POST', { status: 'declined' })).status, 200);
  dash = (await donor('/api/me/dashboard')).data;
  assert.strictEqual(dash.responses.find((r) => r.id === reqId).status, 'declined');

  // a B+ donor cannot accept an O- request
  const bPlus = await h.signUp(h.donorForm({ blood_group: 'B+', city: 'Peshawar' }));
  const oNeg = (await requester('/api/requests', 'POST', h.requestForm({ blood_group: 'O-', city: 'Peshawar' }))).data.id;
  assert.match((await bPlus(`/api/requests/${oNeg}/respond`, 'POST', { status: 'accepted' })).data.error, /cannot be given/);

  // pause availability -> hidden from search
  const id = dash.donor.id;
  assert.strictEqual((await donor('/api/me/availability', 'PUT', { available: 'no' })).status, 400);
  await donor('/api/me/availability', 'PUT', { available: false });
  assert.ok(!(await viewer('/api/donors?city=Peshawar')).data.some((d) => d.id === id));
  await donor('/api/me/availability', 'PUT', { available: true });
  assert.ok((await viewer('/api/donors?city=Peshawar')).data.some((d) => d.id === id));

  // record a donation -> the server works out eligibility
  assert.strictEqual((await donor('/api/me/donations', 'POST', { date: '2999-01-01' })).status, 400);
  const today = (await h.db.get(`SELECT date('now','localtime') AS d`)).d;
  assert.strictEqual((await donor('/api/me/donations', 'POST', { date: today })).status, 201);
  dash = (await donor('/api/me/dashboard')).data;
  assert.strictEqual(dash.donor.eligible, 0);
  assert.ok(dash.donor.next_date > today);
  assert.match((await donor(`/api/requests/${reqId}/respond`, 'POST', { status: 'accepted' })).data.error, /90 days/);
});

test('password change logs out other sessions', async () => {
  const form = h.donorForm();
  const first = await h.signUp(form);
  const second = await h.logIn(form.email, form.password);
  assert.match((await first('/api/auth/password', 'POST', { current: 'Wrong@1234', password: 'Newpass@123', confirm: 'Newpass@123' })).data.error, /current password/);
  assert.match((await first('/api/auth/password', 'POST', { current: form.password, password: 'weak', confirm: 'weak' })).data.error, /at least 8/);
  assert.strictEqual((await first('/api/auth/password', 'POST', { current: form.password, password: 'Newpass@123', confirm: 'Newpass@123' })).status, 200);
  assert.strictEqual((await first('/api/me/dashboard')).status, 200);          // this browser stays logged in
  assert.strictEqual((await second('/api/me/dashboard')).status, 401);         // the other one is logged out
  await h.logIn(form.email, 'Newpass@123');
});

test('forgot password and reset link', async () => {
  const form = h.requesterForm();
  await h.signUp(form);
  const known = await guest('/api/auth/forgot', 'POST', { email: form.email });
  const unknown = await guest('/api/auth/forgot', 'POST', { email: 'nobody@test.pk' });
  assert.deepStrictEqual(known.data, unknown.data);                             // same answer either way
  assert.ok(!JSON.stringify(known.data).includes('#reset='));                  // the link is never shown to the asker

  const mail = (await h.db.get('SELECT body FROM outbox WHERE to_email = ? ORDER BY id DESC', form.email));
  const code = mail.body.match(/#reset=([a-f0-9]{64})/)[1];
  assert.match((await guest('/api/auth/reset', 'POST', { token: code, password: 'weak', confirm: 'weak' })).data.error, /at least 8/);
  assert.strictEqual((await guest('/api/auth/reset', 'POST', { token: code, password: 'Reset@1234', confirm: 'Reset@1234' })).status, 200);
  assert.strictEqual((await guest('/api/auth/reset', 'POST', { token: code, password: 'Again@1234', confirm: 'Again@1234' })).status, 400);  // used once
  await h.logIn(form.email, 'Reset@1234');
});

test('email verification', async () => {
  const donor = await h.signUp(h.donorForm());
  const code = donor.verifyLink.split('#verify=')[1];
  assert.strictEqual((await guest('/api/auth/verify', 'POST', { token: 'f'.repeat(64) })).status, 400);
  assert.strictEqual((await guest('/api/auth/verify', 'POST', { token: code })).status, 200);
  assert.strictEqual((await donor('/api/auth/me')).data.user.email_verified, true);
  assert.strictEqual((await guest('/api/auth/verify', 'POST', { token: code })).status, 400);              // used once
  // changing the email makes it unverified again
  const dash = (await donor('/api/me/dashboard')).data;
  const res = await donor('/api/me/profile', 'PUT', { name: 'New Name', email: 'changed@test.pk', phone: dash.user.phone, blood_group: 'O-', city: 'Multan', date_of_birth: '1995-06-15' });
  assert.strictEqual(res.data.email_changed, true);
  assert.strictEqual((await donor('/api/auth/me')).data.user.email_verified, false);
});

test('profile editing is validated and kept unique', async () => {
  const a = await h.signUp(h.donorForm());
  const b = await h.signUp(h.donorForm());
  const edit = (c, extra) => c('/api/me/profile', 'PUT', { name: 'Edited Person', email: c.user.email, phone: c.user.phone, blood_group: 'A+', city: 'Quetta', date_of_birth: '1995-06-15', ...extra });
  assert.strictEqual((await edit(a, { email: b.user.email })).status, 409);
  assert.strictEqual((await edit(a, { phone: b.user.phone })).status, 409);
  assert.strictEqual((await edit(a, { phone: '0423-1234567' })).status, 400);
  assert.strictEqual((await edit(a, { name: '<b>x</b>' })).status, 400);
  assert.strictEqual((await edit(a, { city: 'Gotham' })).status, 400);
  assert.strictEqual((await edit(a, {})).status, 200);
  const found = (await viewer('/api/donors?city=Quetta&group=A%2B')).data.find((d) => d.name === 'Edited Person');
  assert.ok(found, 'the edited donor shows up in the new city');
});

test('admin: statistics, suspend, review, reports', async () => {
  const admin = await h.admin();
  const donorForm = h.donorForm({ city: 'Gujranwala' });
  const donor = await h.signUp(donorForm);
  const requester = await h.signUp(h.requesterForm());
  const overview = (await admin('/api/admin/overview')).data;
  assert.ok(overview.stats.donors >= 42 && overview.stats.requesters >= 1);
  assert.ok(overview.users.every((u) => !('password_hash' in u)));

  // suspend: logged out, cannot log in, hidden from search
  assert.strictEqual((await admin(`/api/admin/users/${donor.user.id}/status`, 'PUT', { status: 'banned' })).status, 400);
  assert.strictEqual((await admin(`/api/admin/users/${donor.user.id}/status`, 'PUT', { status: 'suspended' })).status, 200);
  assert.strictEqual((await donor('/api/me/dashboard')).status, 401);
  const login = await h.client()('/api/auth/login', 'POST', { email: donorForm.email, password: donorForm.password });
  assert.strictEqual(login.status, 403);
  assert.ok(!(await viewer('/api/donors?city=Gujranwala')).data.some((d) => d.name === donorForm.name && d.phone === donor.user.phone));
  await admin(`/api/admin/users/${donor.user.id}/status`, 'PUT', { status: 'active' });
  await h.logIn(donorForm.email, donorForm.password);

  // review, and admins cannot be changed through the API
  assert.strictEqual((await admin(`/api/admin/users/${donor.user.id}/review`, 'PUT')).status, 200);
  const adminId = (await h.db.get(`SELECT id FROM users WHERE role = 'admin'`)).id;
  assert.strictEqual((await admin(`/api/admin/users/${adminId}/status`, 'PUT', { status: 'suspended' })).status, 403);

  // complaints
  const reqId = (await viewer('/api/requests')).data[0].id;
  assert.strictEqual((await requester('/api/reports', 'POST', { target_type: 'request', target_id: reqId, reason: 'no' })).status, 400);
  assert.strictEqual((await requester('/api/reports', 'POST', { target_type: 'request', target_id: 99999, reason: 'Fake request' })).status, 404);
  assert.strictEqual((await requester('/api/reports', 'POST', { target_type: 'request', target_id: reqId, reason: 'Phone number does not work' })).status, 201);
  const report = (await admin('/api/admin/overview')).data.reports.find((r) => r.reason === 'Phone number does not work');
  assert.strictEqual(report.status, 'open');
  assert.strictEqual((await admin(`/api/admin/reports/${report.id}`, 'PUT', { status: 'resolved' })).status, 200);
  assert.ok((await admin('/api/admin/overview')).data.outbox.length > 0);       // the demo email outbox
});

test('a login cookie only works for the account it was made for', async () => {
  const c = await h.signUp(h.requesterForm());
  assert.strictEqual((await c('/api/auth/me')).data.user.id, c.user.id);
  // if this user id belonged to someone else (another copy of the database), the cookie must not work
  (await h.db.run('UPDATE users SET email = ? WHERE id = ?', `other${c.user.id}@test.pk`, c.user.id));
  assert.strictEqual((await c('/api/auth/me')).data.user, null);
  assert.strictEqual((await c('/api/me/dashboard')).status, 401);
});

test('changing your own email keeps you logged in', async () => {
  const form = h.requesterForm();
  const c = await h.signUp(form);
  const r = await c('/api/me/profile', 'PUT', { name: form.name, phone: form.phone, email: `new${c.user.id}@test.pk` });
  assert.strictEqual(r.status, 200);
  assert.strictEqual((await c('/api/auth/me')).data.user.email, `new${c.user.id}@test.pk`);
});
