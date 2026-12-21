// FILE: test/roles.test.js  -  donor age rule, one account with two modes, request privacy (run with "npm test")
// -------------------------------------------------------------------------------------------------------
// What this file contains: the 18-60 age boundaries, donors without a date of birth or who age out,
// switching between donor and requester mode, "never match your own request", who sees which requests
// and when the contact number is shared, the public login-page list, and the Requests tab counts.
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const h = require('./helpers');

// Local date, like the server ("today" is never UTC)
const local = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const today = local(new Date());
// date of birth for someone who turns `years` old today, moved by `days`
const born = (years, days = 0) => { const d = new Date(); d.setFullYear(d.getFullYear() - years); d.setDate(d.getDate() + days); return local(d); };

let admin;
before(async () => { await h.start(); admin = await h.admin(); });
after(h.stop);

test('age rule at sign up: 18 to 60 inclusive, real past dates only', async () => {
  const guest = h.client();
  const reg = (dob) => guest('/api/auth/register', 'POST', h.donorForm({ date_of_birth: dob }));
  const young = await reg(born(18, 1));                                  // 17 years and 364 days
  assert.strictEqual(young.status, 400);
  assert.strictEqual(young.data.error, 'Donors must be between 18 and 60 years old.');
  assert.strictEqual((await reg(born(18))).status, 201);                 // turns 18 today
  assert.strictEqual((await reg(born(60))).status, 201);                 // turns 60 today: still eligible
  assert.strictEqual((await reg(born(61))).status, 400);                 // turns 61 today
  assert.strictEqual((await reg(born(-1))).status, 400);                 // in the future
  assert.strictEqual((await reg('2001-02-30')).status, 400);             // impossible date
  assert.strictEqual((await reg('15/06/1995')).status, 400);             // wrong format
  assert.strictEqual((await reg('')).status, 400);                       // missing
});

test('donors without a date of birth or over 60 are kept but hidden; turning 61 hides a donor by itself', async () => {
  const d = await h.signUp(h.donorForm({ blood_group: 'AB-', city: 'Sialkot' }));
  const r = await h.signUp(h.requesterForm());
  const found = async () => (await r('/api/donors?group=AB-&city=Sialkot')).data.some((x) => x.phone === d.user.phone);
  assert.ok(await found());
  // ages out: same record, a birthday 61 years ago today -> gone from search, matching and "All donors"
  await h.db.run('UPDATE donors SET date_of_birth = ? WHERE user_id = ?', born(61), d.user.id);
  assert.ok(!(await found()));
  assert.ok(!(await r('/api/donors/all')).data.some((x) => x.phone === d.user.phone));
  const req = (await r('/api/requests', 'POST', h.requestForm({ blood_group: 'AB-', city: 'Sialkot' }))).data.id;
  assert.ok(!(await d('/api/me/dashboard')).data.notifications.some((n) => n.message.includes('Sialkot')));
  assert.strictEqual((await d(`/api/requests/${req}/respond`, 'POST', { status: 'accepted' })).status, 400);
  const prof = (await d('/api/me/profile')).data;
  assert.strictEqual(prof.donor.age_status, 'aged_out');               // account kept, still usable
  assert.strictEqual((await fetch(`${h.base()}/api/me/certificate`, { headers: { Cookie: d.cookie() } })).status, 200);
  // an aged-out donor can still edit their name (the saved date of birth is accepted unchanged)
  assert.strictEqual((await d('/api/me/profile', 'PUT', { name: 'Older Donor', email: d.user.email, phone: d.user.phone,
    blood_group: 'AB-', city: 'Sialkot', date_of_birth: born(61) })).status, 200);
  // missing date (older account): preserved, hidden, asked to add it; adding a valid one brings them back
  await h.db.run('UPDATE donors SET date_of_birth = NULL WHERE user_id = ?', d.user.id);
  assert.strictEqual((await d('/api/me/profile')).data.donor.age_status, 'missing');
  assert.ok(!(await found()));
  assert.strictEqual((await d('/api/me/profile', 'PUT', { name: 'Older Donor', email: d.user.email, phone: d.user.phone,
    blood_group: 'AB-', city: 'Sialkot', date_of_birth: born(65) })).status, 400);      // a new date must be 18-60
  await d('/api/me/profile', 'PUT', { name: 'Older Donor', email: d.user.email, phone: d.user.phone, blood_group: 'AB-', city: 'Sialkot', date_of_birth: born(40) });
  assert.ok(await found());
  // the demo donor over the age limit is not searchable, and nobody else ever gets a date of birth
  const all = (await r('/api/donors')).data;
  assert.ok(!all.some((x) => x.name === 'Bashir Ahmed'));
  assert.ok(all.every((x) => !('date_of_birth' in x)));
  assert.ok((await admin('/api/admin/overview')).data.users.every((u) => !('date_of_birth' in u)));
});

test('booking and campaigns need the right age', async () => {
  const d = await h.signUp(h.donorForm());
  await h.db.run('UPDATE donors SET date_of_birth = NULL WHERE user_id = ?', d.user.id);
  const shifa = (await d('/api/hospitals')).data[0].id;
  const booked = await d('/api/appointments', 'POST', { org_id: shifa, date: today });
  assert.strictEqual(booked.status, 400);
  assert.match(booked.data.error, /date of birth/);
  const camp = (await d('/api/campaigns')).data[0].id;
  assert.strictEqual((await d(`/api/campaigns/${camp}/signup`, 'POST')).status, 400);
});

test('one account, two modes: switch safely, never with modes you do not have', async () => {
  const d = await h.signUp(h.donorForm({ blood_group: 'O+', city: 'Peshawar' }));
  assert.deepStrictEqual(d.user.modes, { donor: true, requester: false });
  assert.strictEqual((await d('/api/me/mode', 'POST', { mode: 'requester' })).status, 403);   // not turned on yet
  assert.strictEqual((await d('/api/me/mode', 'POST', { mode: 'admin' })).status, 400);
  assert.strictEqual((await d('/api/requests', 'POST', h.requestForm())).status, 403);      // donor mode cannot post
  const on = await d('/api/me/enable-requester', 'POST');
  assert.deepStrictEqual([on.data.user.role, on.data.user.modes], ['requester', { donor: true, requester: true }]);
  assert.strictEqual((await d('/api/requests', 'POST', h.requestForm())).status, 201);      // same account, no second sign up
  assert.strictEqual((await d('/api/me/mode', 'POST', { mode: 'donor' })).data.user.role, 'donor');
  assert.strictEqual((await d('/api/auth/me')).data.user.role, 'donor');                    // kept after reload

  // requester -> also a donor: needs a valid profile, then one donor record under the same account
  const r = await h.signUp(h.requesterForm());
  assert.strictEqual((await r('/api/me/mode', 'POST', { mode: 'donor' })).status, 403);
  assert.strictEqual((await r('/api/me/enable-donor', 'POST', { blood_group: 'A+', city: 'Lahore', date_of_birth: born(17) })).status, 400);
  const made = await r('/api/me/enable-donor', 'POST', { blood_group: 'A+', city: 'Lahore', date_of_birth: born(30) });
  assert.strictEqual(made.status, 201);
  assert.deepStrictEqual(made.data.user.modes, { donor: true, requester: true });
  assert.strictEqual((await r('/api/me/enable-donor', 'POST', { blood_group: 'A+', city: 'Lahore', date_of_birth: born(30) })).status, 403);  // now in donor mode
  await r('/api/me/mode', 'POST', { mode: 'requester' });
  assert.strictEqual((await r('/api/me/enable-donor', 'POST', { blood_group: 'A+', city: 'Lahore', date_of_birth: born(30) })).status, 409);  // only one profile
  assert.strictEqual((await h.db.get('SELECT COUNT(*) AS n FROM donors WHERE user_id = ?', r.user.id)).n, 1);
  assert.strictEqual((await h.db.get('SELECT COUNT(*) AS n FROM users WHERE email = ?', r.user.email)).n, 1);
  // hospitals and admins cannot switch
  const hosp = await h.logIn('hospital@lifeline.test', 'Demo@1234');
  assert.strictEqual((await hosp('/api/me/mode', 'POST', { mode: 'donor' })).status, 403);
  assert.strictEqual((await admin('/api/me/mode', 'POST', { mode: 'requester' })).status, 403);
});

test('a person is never matched with their own request', async () => {
  const me = await h.signUp(h.donorForm({ blood_group: 'O-', city: 'Gujranwala' }));
  await me('/api/me/enable-requester', 'POST');
  const id = (await me('/api/requests', 'POST', h.requestForm({ blood_group: 'O+', city: 'Gujranwala' }))).data.id;
  await me('/api/me/mode', 'POST', { mode: 'donor' });
  const dash = (await me('/api/me/dashboard')).data;
  assert.ok(!dash.incoming.some((r) => r.id === id));
  assert.ok(!dash.notifications.some((n) => n.message.includes('Gujranwala')));
  const own = await me(`/api/requests/${id}/respond`, 'POST', { status: 'accepted' });
  assert.strictEqual(own.status, 403);
  assert.strictEqual(own.data.error, 'You cannot respond to your own request.');
  assert.strictEqual((await me('/api/requests')).data.find((r) => r.id === id).match, false);
});

test('who sees which requests, and the contact number only after the requester confirms', async () => {
  const owner = await h.signUp(h.requesterForm());
  const other = await h.signUp(h.requesterForm());
  const d = await h.signUp(h.donorForm({ blood_group: 'O-', city: 'Abbottabad' }));
  const id = (await owner('/api/requests', 'POST', h.requestForm({ city: 'Abbottabad', phone: '0300-7778889', note: 'Ward 7' }))).data.id;
  // requesters: own requests only
  assert.ok((await owner('/api/requests')).data.some((r) => r.id === id));
  assert.ok(!(await other('/api/requests')).data.some((r) => r.id === id));
  assert.ok((await other('/api/requests')).data.every((r) => r.mine));
  // donors: the public board without any phone number, matching requests first
  const board = (await d('/api/requests')).data;
  assert.ok(board.every((r) => !('phone' in r) && !('user_id' in r)));
  assert.strictEqual(board[0].id, id);
  assert.strictEqual(board[0].match, true);
  assert.ok(!(await d('/api/me/dashboard')).data.incoming.find((r) => r.id === id).phone);
  const share = (await d(`/api/requests/${id}/share`)).data.text;
  assert.ok(!share.includes('0300-7778889') && share.includes('I can donate'));
  assert.ok((await owner(`/api/requests/${id}/share`)).data.text.includes('0300-7778889'));
  // hospitals and admins keep the wider view
  const hosp = await h.logIn('hospital@lifeline.test', 'Demo@1234');
  assert.strictEqual((await hosp('/api/requests')).data.find((r) => r.id === id).phone, '0300-7778889');
  assert.strictEqual((await admin('/api/requests')).data.find((r) => r.id === id).phone, '0300-7778889');

  // donor says yes -> requester sees the donor's number; donor still not the requester's
  await d(`/api/requests/${id}/respond`, 'POST', { status: 'accepted' });
  const mine = (await owner('/api/me/dashboard')).data.requests.find((r) => r.id === id);
  assert.strictEqual(mine.accepted[0].phone, d.user.phone);
  assert.ok(!(await d('/api/me/dashboard')).data.incoming.find((r) => r.id === id).phone);
  const donorId = mine.accepted[0].donor_id;
  // only the owner can confirm
  assert.strictEqual((await other(`/api/requests/${id}/responses/${donorId}/confirm`, 'PUT')).status, 403);
  assert.strictEqual((await d(`/api/requests/${id}/responses/${donorId}/confirm`, 'PUT')).status, 403);
  assert.strictEqual((await owner(`/api/requests/${id}/responses/999999/confirm`, 'PUT')).status, 404);
  assert.strictEqual((await owner(`/api/requests/${id}/responses/${donorId}/confirm`, 'PUT')).status, 200);
  const after = (await d('/api/me/dashboard')).data;
  assert.strictEqual(after.incoming.find((r) => r.id === id).phone, '0300-7778889');
  assert.ok(after.notifications.some((n) => n.message.startsWith('Confirmed:') && n.message.includes('0300-7778889')));
  assert.match((await owner(`/api/requests/${id}/timeline`)).data.map((e) => e.event).join('|'), /confirmed by the requester/);
  assert.ok((await d('/api/requests')).data.every((r) => !('phone' in r)));            // the board itself never shows it
});

test('login page list: newest 3 open requests with group, city and time only', async () => {
  const list = (await h.client()('/api/public/urgent')).data;
  assert.ok(list.length > 0 && list.length <= 3);
  for (const r of list) assert.deepStrictEqual(Object.keys(r).sort(), ['blood_group', 'city', 'created_at']);
});

test('Requests tab count follows the active mode', async () => {
  const r = await h.signUp(h.requesterForm());
  assert.deepStrictEqual((await r('/api/requests/counts')).data, { open: 0, fulfilled: 0, badge: 0 });
  await r('/api/requests', 'POST', h.requestForm({ blood_group: 'B+', city: 'Faisalabad' }));
  assert.strictEqual((await r('/api/requests/counts')).data.badge, 1);
  const d = await h.signUp(h.donorForm({ blood_group: 'B-', city: 'Faisalabad' }));
  const before = (await d('/api/requests/counts')).data;
  const matching = (await d('/api/requests')).data.filter((x) => x.match && !x.my_response).length;
  assert.strictEqual(before.badge, matching);
  assert.ok(before.badge >= 1 && before.badge < before.open);
  const id = (await d('/api/requests')).data.find((x) => x.match).id;
  await d(`/api/requests/${id}/respond`, 'POST', { status: 'accepted' });
  assert.strictEqual((await d('/api/requests/counts')).data.badge, before.badge - 1);    // answered: no longer waiting
});

test('cross-account access is refused by the server', async () => {
  const d = await h.signUp(h.donorForm());
  const r = await h.signUp(h.requesterForm());
  for (const [c, url, method, body] of [
    [d, '/api/admin/overview', 'GET'], [r, '/api/admin/overview', 'GET'],
    [d, '/api/org/dashboard', 'GET'], [r, '/api/org/alerts', 'POST', { groups: ['O+'], level: 'low' }],
    [d, '/api/admin/users/1/status', 'PUT', { status: 'suspended' }],
    [r, '/api/me/reminders', 'PUT', { enabled: false, days: 7 }],
  ]) assert.strictEqual((await c(url, method, body)).status, 403, url);
  assert.strictEqual((await r('/api/me/profile')).data.donor, null);                     // own data only, no id to change
  assert.strictEqual((await r('/api/me/availability', 'PUT', { available: false })).status, 403);
});
