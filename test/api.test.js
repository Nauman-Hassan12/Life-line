// FILE: test/api.test.js  -  automated tests for the main features (run with "npm test")
// -------------------------------------------------------------------------------------
// What this file contains: tests for the demo data and stats, searching donors, the 90-day rule,
// compatible blood groups, phone number rules, bad input, the request board (post, edit, cancel,
// fulfil, reopen) and the city list. Uses a temporary database, so blood.db is never touched.
//
// Tests for the original features (search, 90-day rule, compatibility, requests, stats),
// now working with accounts. Run with "npm test".
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const h = require('./helpers');
const { CITIES, DONORS, REQUESTS } = require('../seed');

after(h.stop);
const guest = h.client();
// donor and request lists need a login, so reading is done as the demo requester
let viewer;
let board;      // a donor account: sees the public request board (requesters only see their own)
before(async () => {
  await h.start();
  viewer = await h.logIn('requester@lifeline.test', 'Demo@1234');
  board = await h.logIn('ahmed@lifeline.test', 'Demo@1234');
});

test('demo data is created and stats add up', async () => {
  const { data } = await guest('/api/stats');
  assert.strictEqual(data.donors, DONORS.length + 1);              // + the demo donor over the age limit
  assert.strictEqual(data.available, DONORS.filter((d) => d[4] === null || d[4] >= 90).length);
  assert.strictEqual(data.requests, REQUESTS.filter((r) => !r[6]).length);
  for (const city of CITIES) {
    const count = DONORS.filter((d) => d[2] === city).length;
    assert.ok(count >= 3 && count <= 4, `${city} has ${count} demo donors`);
  }
});

test('a donor who signs up can be found in search', async () => {
  await h.signUp(h.donorForm({ name: 'Search Me', blood_group: 'O-', city: 'Multan' }));
  const { data } = await viewer('/api/donors?group=O-&city=Multan');
  assert.ok(data.some((d) => d.name === 'Search Me'));
  assert.ok(!('user_id' in data[0]) && !('password_hash' in data[0]));
});

test('phone numbers: only valid Pakistani mobiles, saved in one format', async () => {
  const wrong = {
    '0300-12345678': /11 digits/,       // 12 digits
    '0300-123456': /11 digits/,         // 10 digits
    '0423-5551234': /start with 03/,    // landline
    '0390-1234567': /network code/,     // no such network
    '0300-12a4567': /only have digits/, // letters
    '+92 300 123456': /\+92/,           // too short after +92
  };
  for (const [phone, msg] of Object.entries(wrong)) {
    const r = await guest('/api/auth/register', 'POST', h.donorForm({ phone }));
    assert.strictEqual(r.status, 400, phone);
    assert.match(r.data.error, msg, phone);
  }
  const a = await h.signUp(h.donorForm({ phone: '+92 345 9998887' }));
  assert.strictEqual(a.user.phone, '0345-9998887');
  const b = await h.signUp(h.donorForm({ phone: '03459998886' }));
  assert.strictEqual(b.user.phone, '0345-9998886');
  // the same number typed differently is still a duplicate
  assert.strictEqual((await guest('/api/auth/register', 'POST', h.donorForm({ phone: '0092-345-9998887' }))).status, 409);
});

test('bad input gets a clear JSON error, never a crash', async () => {
  assert.strictEqual((await guest('/api/auth/register', 'POST', null, { raw: '{broken' })).status, 400);
  assert.strictEqual((await guest('/api/auth/register', 'POST', null, { raw: 'a=1', contentType: 'application/x-www-form-urlencoded' })).status, 415);
  assert.strictEqual((await guest('/api/auth/register', 'POST', h.donorForm({ name: 5 }))).status, 400);
  assert.strictEqual((await guest('/api/auth/register', 'POST', h.donorForm({ blood_group: 'Z+' }))).status, 400);
  const badDate = await guest('/api/auth/register', 'POST', h.donorForm({ last_donation: '2025-02-31' }));
  assert.match(badDate.data.error, /not a valid date/);
  const future = await guest('/api/auth/register', 'POST', h.donorForm({ last_donation: '2999-01-01' }));
  assert.match(future.data.error, /future/);
  assert.strictEqual((await guest('/api/nothing-here')).status, 404);
});

test('a donor who just donated is hidden from search for 90 days', async () => {
  const donor = await h.signUp(h.donorForm({ name: 'Just Gave', city: 'Sialkot' }));
  const id = (await donor('/api/me/dashboard')).data.donor.id;
  assert.ok((await viewer('/api/donors?city=Sialkot')).data.some((d) => d.id === id));

  assert.strictEqual((await guest(`/api/donors/${id}/donated`, 'PUT')).status, 401);        // visitors cannot
  assert.strictEqual((await donor(`/api/donors/${id}/donated`, 'PUT')).status, 200);        // the donor can
  assert.ok(!(await viewer('/api/donors?city=Sialkot')).data.some((d) => d.id === id));
  const all = (await viewer('/api/donors/all')).data.find((d) => d.id === id);
  assert.strictEqual(all.eligible, 0);
  assert.ok(all.next_date);
  const admin = await h.admin();
  assert.strictEqual((await admin('/api/donors/99999/donated', 'PUT')).status, 404);
});

test('compatible search: an AB+ patient can receive from every group', async () => {
  const exact = (await viewer('/api/donors?group=AB%2B&compatible=0')).data;
  const compat = (await viewer('/api/donors?group=AB%2B&compatible=1')).data;
  assert.ok(compat.length > exact.length);
  assert.strictEqual(compat[0].blood_group, 'AB+');          // exact matches come first
});

test('requests: post, count helpers, fulfil, reopen and cancel', async () => {
  const requester = await h.signUp(h.requesterForm());
  const r = await requester('/api/requests', 'POST', h.requestForm({ blood_group: 'O+', city: 'Islamabad' }));
  assert.strictEqual(r.status, 201);
  const open = (await board('/api/requests')).data.find((x) => x.id === r.data.id);
  assert.strictEqual(open.helpers, 2);                        // Ahmed (O-) and Usman (O+) in Islamabad
  assert.strictEqual(open.can_manage, false);                 // a visitor cannot manage it
  assert.strictEqual((await requester('/api/requests')).data.find((x) => x.id === r.data.id).can_manage, true);

  await requester(`/api/requests/${r.data.id}/fulfill`, 'PUT');
  assert.ok((await board('/api/requests?status=fulfilled')).data.some((x) => x.id === r.data.id));
  await requester(`/api/requests/${r.data.id}/reopen`, 'PUT');
  assert.ok((await board('/api/requests')).data.some((x) => x.id === r.data.id));
  await requester(`/api/requests/${r.data.id}/cancel`, 'PUT');
  assert.ok(!(await board('/api/requests')).data.some((x) => x.id === r.data.id));
});

test('request fields are checked', async () => {
  const requester = await h.signUp(h.requesterForm());
  const post = (extra) => requester('/api/requests', 'POST', h.requestForm(extra));
  assert.strictEqual((await post({})).status, 201);
  assert.strictEqual((await post({ phone: '12345' })).status, 400);
  assert.strictEqual((await post({ city: 'Nowhere' })).status, 400);
  assert.strictEqual((await post({ hospital: 'X' })).status, 400);
  assert.strictEqual((await post({ blood_group: '' })).status, 400);
  assert.strictEqual((await post({ patient: 'Ali 123' })).status, 400);
  assert.strictEqual((await post({ note: '<script>alert(1)</script>' })).status, 400);
});

test('city list is served for the dropdowns', async () => {
  assert.deepStrictEqual((await guest('/api/cities')).data, CITIES);
});
