// FILE: test/features.test.js  -  tests for the newer features and the role permissions (run with "npm test")
// ---------------------------------------------------------------------------------------------------------
// What this file contains: request verification + timeline, saved donors, search history, sharing,
// the donor certificate, eligibility reminders, hospitals (approval, shortage alerts, appointments, verified
// donations), campaigns, the admin audit log, and "attack" checks: changing ids, calling other roles'
// routes, registering as admin. Uses a temporary database, so blood.db is never touched.
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const h = require('./helpers');

let admin, hospital, requester, donor;
before(async () => {
  await h.start();
  admin = await h.admin();
  hospital = await h.logIn('hospital@lifeline.test', 'Demo@1234');
  requester = await h.signUp(h.requesterForm());
  donor = await h.signUp(h.donorForm({ blood_group: 'O-', city: 'Islamabad' }));
});
after(h.stop);

const hospitalForm = (extra = {}) => {
  const f = h.requesterForm({ role: 'hospital', name: 'City Blood Bank', org_type: 'blood_bank', city: 'Lahore', address: 'Main Boulevard, Gulberg', ...extra });
  return f;
};
const post = async (c, form = h.requestForm()) => (await c('/api/requests', 'POST', form)).data.id;

test('nobody can register as admin; hospitals start unapproved and are locked out', async () => {
  const guest = h.client();
  assert.strictEqual((await guest('/api/auth/register', 'POST', h.requesterForm({ role: 'admin' }))).status, 400);
  const bank = await h.signUp(hospitalForm());
  assert.strictEqual(bank.user.role, 'hospital');
  const alert = { groups: ['O+'], level: 'low' };
  assert.strictEqual((await bank('/api/org/alerts', 'POST', alert)).status, 403);
  assert.match((await bank('/api/org/alerts', 'POST', alert)).data.error, /waiting for approval/);
  assert.strictEqual((await bank('/api/campaigns', 'POST', {})).status, 403);
  // only an admin can approve, never the hospital itself or another user
  assert.strictEqual((await bank(`/api/admin/orgs/${bank.user.id}/approve`, 'PUT', { approved: true })).status, 403);
  assert.strictEqual((await requester(`/api/admin/orgs/${bank.user.id}/approve`, 'PUT', { approved: true })).status, 403);
  assert.strictEqual((await admin(`/api/admin/orgs/${bank.user.id}/approve`, 'PUT', { approved: true })).status, 200);
  assert.strictEqual((await bank('/api/org/alerts', 'POST', alert)).status, 201);
  // bad hospital sign-ups
  assert.strictEqual((await guest('/api/auth/register', 'POST', hospitalForm({ org_type: 'clinic' }))).status, 400);
  assert.strictEqual((await guest('/api/auth/register', 'POST', hospitalForm({ address: '<b>x</b>' }))).status, 400);
});

test('request verification is separate from status and only admins can change it', async () => {
  const id = await post(requester, h.requestForm({ units: 3, urgency: 'critical' }));
  const board = async () => (await donor('/api/requests')).data.find((r) => r.id === id);
  assert.strictEqual((await board()).verification, 'pending');
  assert.strictEqual((await board()).units, 3);
  assert.strictEqual((await board()).support_info, undefined);                       // private fields hidden from others
  assert.strictEqual((await requester(`/api/admin/requests/${id}/verify`, 'PUT', { status: 'verified' })).status, 403);
  assert.strictEqual((await donor(`/api/admin/requests/${id}/verify`, 'PUT', { status: 'verified' })).status, 403);
  // the owner cannot sneak a status in through an edit
  await requester(`/api/requests/${id}`, 'PUT', h.requestForm({ verification: 'verified' }));
  assert.strictEqual((await board()).verification, 'pending');
  assert.strictEqual((await admin(`/api/admin/requests/${id}/verify`, 'PUT', { status: 'rejected' })).status, 400);   // reason needed
  await admin(`/api/admin/requests/${id}/verify`, 'PUT', { status: 'rejected', note: 'Hospital could not confirm' });
  assert.strictEqual(await board(), undefined);                                       // rejected: not on the board
  assert.strictEqual((await donor(`/api/requests/${id}/respond`, 'POST', { status: 'accepted' })).status, 400);
  // supporting details send it back for review
  assert.strictEqual((await requester(`/api/requests/${id}/support`, 'PUT', { info: 'short' })).status, 400);
  assert.strictEqual((await requester(`/api/requests/${id}/support`, 'PUT', { info: 'Admission number 4471, ward 6, Dr. Saleem' })).status, 200);
  assert.strictEqual((await board()).verification, 'pending');
  await admin(`/api/admin/requests/${id}/verify`, 'PUT', { status: 'verified' });
  assert.strictEqual((await board()).verification, 'verified');
  assert.strictEqual((await board()).fulfilled, 0);                                   // still open: separate from status
  // editing a verified request sends it back to pending
  await requester(`/api/requests/${id}`, 'PUT', h.requestForm({ note: 'now 2 bags' }));
  assert.strictEqual((await board()).verification, 'pending');
});

test('timeline: written by the server, visible only to the owner and admins, cannot be edited', async () => {
  const id = await post(requester);
  await donor(`/api/requests/${id}/respond`, 'POST', { status: 'accepted' });
  await admin(`/api/admin/requests/${id}/verify`, 'PUT', { status: 'verified' });
  await requester(`/api/requests/${id}/fulfill`, 'PUT');
  const t = (await requester(`/api/requests/${id}/timeline`)).data;
  const events = t.map((e) => e.event).join(' | ');
  assert.match(events, /^Request posted \| \d+ matching donors? alerted \| Donor .* can donate \| Verified by an administrator \| Marked fulfilled$/);
  assert.ok(t.every((e) => e.created_at));
  assert.strictEqual((await admin(`/api/requests/${id}/timeline`)).status, 200);
  const other = await h.signUp(h.requesterForm());
  assert.strictEqual((await other(`/api/requests/${id}/timeline`)).status, 403);
  assert.strictEqual((await donor(`/api/requests/${id}/timeline`)).status, 403);
  assert.strictEqual((await h.client()(`/api/requests/${id}/timeline`)).status, 401);
  assert.strictEqual((await requester(`/api/requests/${id}/timeline`, 'DELETE')).status, 404);   // no such route
  assert.strictEqual((await other(`/api/requests/${id}/support`, 'PUT', { info: 'trying to change it' })).status, 403);
});

test('saved donors: own list only, no duplicates, contact only while the donor can donate', async () => {
  const target = (await requester('/api/donors?group=O-&city=Islamabad')).data.find((d) => d.name === donor.user.name);
  assert.strictEqual((await requester('/api/me/saved', 'POST', { donor_id: target.id })).status, 201);
  assert.strictEqual((await requester('/api/me/saved', 'POST', { donor_id: target.id })).status, 200);   // already saved
  assert.strictEqual((await requester('/api/me/saved', 'POST', { donor_id: 999999 })).status, 404);
  assert.strictEqual((await donor('/api/me/saved', 'POST', { donor_id: target.id })).status, 403);
  let saved = (await requester('/api/me/dashboard')).data.saved;
  assert.strictEqual(saved.length, 1);
  assert.ok(saved[0].contactable && saved[0].phone);
  await donor('/api/me/availability', 'PUT', { available: false });                  // donor pauses
  saved = (await requester('/api/me/dashboard')).data.saved;
  assert.ok(!saved[0].contactable && saved[0].phone === undefined);
  await donor('/api/me/availability', 'PUT', { available: true });
  const other = await h.signUp(h.requesterForm());
  assert.strictEqual((await other('/api/me/dashboard')).data.saved.length, 0);       // private list
  assert.strictEqual((await other(`/api/me/saved/${target.id}`, 'DELETE')).status, 404);   // cannot remove from someone else's
  assert.strictEqual((await requester(`/api/me/saved/${target.id}`, 'DELETE')).status, 200);
  assert.strictEqual((await requester('/api/me/dashboard')).data.saved.length, 0);
});

test('search history: requesters only, private, no repeats, can be cleared', async () => {
  const r = await h.signUp(h.requesterForm());
  await r('/api/donors?group=A%2B&city=Lahore&compatible=1');
  await r('/api/donors?group=A%2B&city=Lahore&compatible=1');                        // same search again: not repeated
  await r('/api/donors?group=B-&city=');
  await r('/api/donors');                                                             // no criteria: not saved
  const list = (await r('/api/me/dashboard')).data.searches;
  assert.deepStrictEqual(list.map((s) => `${s.blood_group}/${s.city}/${s.compatible}`), ['B-//0', 'A+/Lahore/1']);
  await donor('/api/donors?group=O-&city=Multan');
  assert.strictEqual((await donor('/api/me/dashboard')).data.searches, undefined);
  assert.strictEqual((await donor('/api/me/searches', 'DELETE')).status, 403);
  assert.strictEqual((await r('/api/me/searches', 'DELETE')).status, 200);
  assert.strictEqual((await r('/api/me/dashboard')).data.searches.length, 0);
});

test('sharing: fresh summary with id, units, urgency and status, no account details', async () => {
  const id = await post(requester, h.requestForm({ units: 2, urgency: 'critical', hospital: 'Holy Family Hospital' }));
  let s = (await donor(`/api/requests/${id}/share`)).data;
  assert.match(s.text, new RegExp(`R-${String(id).padStart(5, '0')}`));
  assert.match(s.text, /CRITICAL.*O\+/);
  assert.match(s.text, /2 units/);
  assert.match(s.text, /Holy Family Hospital, Islamabad/);
  assert.match(s.text, /Status: OPEN/);
  assert.ok(!s.text.includes(requester.user.email) && !s.text.includes(requester.user.phone));
  await requester(`/api/requests/${id}/fulfill`, 'PUT');
  s = (await donor(`/api/requests/${id}/share`)).data;
  assert.match(s.text, /FULFILLED/);
  assert.ok(!/please call/i.test(s.text));
  await requester(`/api/requests/${id}/reopen`, 'PUT');
  await requester(`/api/requests/${id}/cancel`, 'PUT');
  assert.strictEqual((await donor(`/api/requests/${id}/share`)).status, 404);         // cancelled: hidden from others
});

test('certificate: donors only, with the right details and the medical disclaimer', async () => {
  const res = await fetch(h.base() + '/api/me/certificate', { headers: { Cookie: donor.cookie() } });
  assert.strictEqual(res.status, 200);
  const html = await res.text();
  assert.match(html, new RegExp(`D-${String((await donor('/api/me/dashboard')).data.donor.id).padStart(5, '0')}`));
  assert.match(html, /O-/);
  assert.match(html, /Islamabad/);
  assert.match(html, /NOT a medical/);
  assert.strictEqual((await requester('/api/me/certificate')).status, 403);
  assert.strictEqual((await hospital('/api/me/certificate')).status, 403);
  assert.strictEqual((await h.client()('/api/me/certificate')).status, 401);
});

test('reminders: shown before the next eligible date, sent once, can be switched off', async () => {
  const last = new Date(Date.now() - 85 * 864e5).toISOString().slice(0, 10);
  const d = await h.signUp(h.donorForm({ last_donation: last }));
  const dash = (await d('/api/me/dashboard')).data;
  assert.ok(dash.reminder && dash.reminder.days >= 4 && dash.reminder.days <= 6, JSON.stringify(dash.reminder));
  const count = async () => (await d('/api/me/dashboard')).data.notifications.filter((n) => /Reminder/.test(n.message)).length;
  assert.strictEqual(await count(), 1);
  assert.strictEqual(await count(), 1);                                               // not sent again
  assert.strictEqual((await d('/api/me/reminders', 'PUT', { enabled: true, days: 5 })).status, 400);
  assert.strictEqual((await requester('/api/me/reminders', 'PUT', { enabled: false, days: 7 })).status, 403);
  await d('/api/me/reminders', 'PUT', { enabled: false, days: 7 });
  assert.strictEqual((await d('/api/me/dashboard')).data.reminder, null);
});

test('appointments: donors book, only that hospital confirms, which verifies the donation', async () => {
  const d = await h.signUp(h.donorForm());
  const hospitals = (await d('/api/hospitals')).data;
  const shifa = hospitals.find((x) => x.name === 'Shifa International Hospital');
  const local = (await h.db.get(`SELECT date('now','localtime') AS d`)).d;
  assert.strictEqual((await d('/api/appointments', 'POST', { org_id: shifa.id, date: '2000-01-01' })).status, 400);
  assert.strictEqual((await requester('/api/appointments', 'POST', { org_id: shifa.id, date: local })).status, 403);
  assert.strictEqual((await d('/api/appointments', 'POST', { org_id: shifa.id, date: local })).status, 201);
  assert.strictEqual((await d('/api/appointments', 'POST', { org_id: shifa.id, date: local })).status, 409);
  const appt = (await hospital('/api/org/dashboard')).data.appointments.find((a) => a.name === d.user.name);
  // another approved hospital and other roles cannot touch it
  const bank = await h.signUp(hospitalForm());
  await admin(`/api/admin/orgs/${bank.user.id}/approve`, 'PUT', { approved: true });
  assert.strictEqual((await bank(`/api/org/appointments/${appt.id}`, 'PUT', { status: 'completed' })).status, 404);
  assert.strictEqual((await d(`/api/org/appointments/${appt.id}`, 'PUT', { status: 'completed' })).status, 403);
  assert.strictEqual((await requester(`/api/org/appointments/${appt.id}`, 'PUT', { status: 'completed' })).status, 403);
  assert.strictEqual((await donor(`/api/appointments/${appt.id}/cancel`, 'PUT')).status, 404);   // not their appointment
  assert.strictEqual((await hospital(`/api/org/appointments/${appt.id}`, 'PUT', { status: 'completed' })).status, 200);
  const dash = (await d('/api/me/dashboard')).data;
  assert.strictEqual(dash.donations[0].date, local);
  assert.strictEqual(dash.donations[0].verified_by, 'Shifa International Hospital');
  assert.strictEqual(dash.donor.eligible, 0);                                         // 90-day rule applies
  assert.strictEqual((await hospital(`/api/org/appointments/${appt.id}`, 'PUT', { status: 'missed' })).status, 400);   // closed
  // a self-reported donation is never marked verified
  await d('/api/me/donations', 'POST', { date: '2024-01-10' });
  assert.strictEqual((await d('/api/me/dashboard')).data.donations.find((x) => x.date === '2024-01-10').verified_by, null);
});

test('shortage alerts: only approved hospitals, matching donors alerted, cancel and 72-hour expiry', async () => {
  const d = await h.signUp(h.donorForm({ blood_group: 'O-', city: 'Islamabad' }));       // O- can give to everyone
  const far = await h.signUp(h.donorForm({ blood_group: 'O-', city: 'Karachi' }));       // other city
  const ab = await h.signUp(h.donorForm({ blood_group: 'AB+', city: 'Islamabad' }));     // cannot give to B-
  const notes = async (c) => (await c('/api/me/dashboard')).data.notifications.filter((n) => /needs B- blood/.test(n.message)).length;
  assert.strictEqual((await hospital('/api/org/alerts', 'POST', { groups: [], level: 'low' })).status, 400);
  assert.strictEqual((await hospital('/api/org/alerts', 'POST', { groups: ['B-'], level: 'severe' })).status, 400);
  for (const c of [donor, requester, admin]) assert.strictEqual((await c('/api/org/alerts', 'POST', { groups: ['B-'], level: 'low' })).status, 403);
  const posted = await hospital('/api/org/alerts', 'POST', { groups: ['B-'], level: 'critical', note: 'Two surgeries today' });
  assert.strictEqual(posted.status, 201);
  assert.deepStrictEqual([await notes(d), await notes(far), await notes(ab)], [1, 0, 0]);
  assert.ok((await d('/api/me/dashboard')).data.shortages.some((a) => a.id === posted.data.id));
  assert.ok((await admin('/api/admin/overview')).data.shortages.some((a) => a.id === posted.data.id));
  assert.ok((await hospital('/api/org/dashboard')).data.alerts.some((a) => a.id === posted.data.id));
  assert.strictEqual((await hospital('/api/org/dashboard')).data.inventory, undefined);   // no stock tracking any more
  // another hospital cannot cancel it; the owner can, and then it is gone everywhere
  const bank = await h.signUp(hospitalForm());
  await admin(`/api/admin/orgs/${bank.user.id}/approve`, 'PUT', { approved: true });
  assert.strictEqual((await bank(`/api/org/alerts/${posted.data.id}/cancel`, 'PUT')).status, 404);
  assert.strictEqual((await hospital(`/api/org/alerts/${posted.data.id}/cancel`, 'PUT')).status, 200);
  assert.ok(!(await d('/api/me/dashboard')).data.shortages.some((a) => a.id === posted.data.id));
  assert.ok(!(await admin('/api/admin/overview')).data.shortages.some((a) => a.id === posted.data.id));
  // expiry: an alert older than 72 hours disappears by itself
  const second = (await hospital('/api/org/alerts', 'POST', { groups: ['A+'], level: 'low' })).data.id;
  const row = await h.db.get(`SELECT (julianday(expires_at) - julianday(created_at)) * 24 AS hours FROM shortage_alerts WHERE id = ?`, second);
  assert.strictEqual(Math.round(row.hours), 72);
  await h.db.run(`UPDATE shortage_alerts SET expires_at = datetime('now', '-1 minute') WHERE id = ?`, second);
  assert.ok(!(await hospital('/api/org/dashboard')).data.alerts.some((a) => a.id === second));
  assert.ok(!(await admin('/api/admin/overview')).data.shortages.some((a) => a.id === second));
});

test('campaigns: hospitals/admins create, donors register, organizers manage, status follows the date', async () => {
  const when = new Date(Date.now() + 5 * 864e5).toISOString().slice(0, 10) + 'T10:00';
  const form = { title: 'Ramadan Blood Drive', description: 'Help thalassemia children this month.', groups: ['O-', 'B+'],
    starts_at: when, venue: 'Community hall', city: 'Islamabad', contact: '0300-1112223', instructions: 'Bring your CNIC please.' };
  assert.strictEqual((await donor('/api/campaigns', 'POST', form)).status, 403);
  assert.strictEqual((await requester('/api/campaigns', 'POST', form)).status, 403);
  assert.strictEqual((await hospital('/api/campaigns', 'POST', { ...form, starts_at: '2001-01-01T10:00' })).status, 400);
  assert.strictEqual((await hospital('/api/campaigns', 'POST', { ...form, groups: [] })).status, 400);
  const id = (await hospital('/api/campaigns', 'POST', form)).data.id;
  assert.ok(id);
  assert.strictEqual((await donor(`/api/campaigns/${id}/signup`, 'POST')).status, 201);
  assert.strictEqual((await donor(`/api/campaigns/${id}/signup`, 'POST')).status, 201);   // still one registration
  assert.strictEqual((await requester(`/api/campaigns/${id}/signup`, 'POST')).status, 403);
  let c = (await donor('/api/campaigns')).data.find((x) => x.id === id);
  assert.deepStrictEqual([c.status, c.signups, c.registered, c.can_manage], ['upcoming', 1, true, false]);
  assert.strictEqual((await hospital(`/api/campaigns/${id}/signups`)).data.length, 1);
  const bank = await h.signUp(hospitalForm());
  await admin(`/api/admin/orgs/${bank.user.id}/approve`, 'PUT', { approved: true });
  assert.strictEqual((await bank(`/api/campaigns/${id}/signups`)).status, 403);       // another organizer
  assert.strictEqual((await bank(`/api/campaigns/${id}/remove`, 'PUT')).status, 403);
  assert.strictEqual((await hospital(`/api/campaigns/${id}/signups/${donor.user.id}/remove`, 'PUT')).status, 200);
  // a campaign whose date has passed becomes "completed" by itself and takes no more registrations
  const old = (await h.db.run(`INSERT INTO campaigns (organizer_id, title, description, groups, starts_at, venue, city, contact, instructions)
    VALUES (?, 'Old drive', 'Finished drive here', 'O+', '2020-01-01T09:00', 'Hall', 'Lahore', '0300-1112223', 'None needed')`, hospital.user.id)).lastInsertRowid;
  assert.strictEqual((await donor('/api/campaigns')).data.find((x) => x.id === old).status, 'completed');
  assert.strictEqual((await donor(`/api/campaigns/${old}/signup`, 'POST')).status, 400);
  // admins can remove any campaign
  assert.strictEqual((await admin(`/api/campaigns/${id}/remove`, 'PUT')).status, 200);
  assert.ok(!(await donor('/api/campaigns')).data.some((x) => x.id === id));
});

test('admin: analytics and audit log of admin and hospital actions; other roles get 403', async () => {
  const o = (await admin('/api/admin/overview')).data;
  assert.ok(o.by_group.length && o.by_city.length && o.stats.pending_verification >= 0);
  const actions = o.audit.map((a) => a.action);
  for (const a of ['organization approved', 'request verified', 'campaign created', 'campaign removed', 'appointment completed', 'shortage alert posted'])
    assert.ok(actions.includes(a), a);
  for (const c of [donor, requester, hospital]) {
    assert.strictEqual((await c('/api/admin/overview')).status, 403);
    assert.strictEqual((await c('/api/admin/users/1/status', 'PUT', { status: 'suspended' })).status, 403);
  }
});
