// API tests: run with "npm test". Uses a temporary database, so blood.db is never touched.
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const dbFile = path.join(os.tmpdir(), `lifeline-test-${process.pid}.db`);
process.env.DB_FILE = dbFile;
const app = require('../server');
const { CITIES, DONORS, REQUESTS } = require('../seed');

let server, base;
before(() => new Promise((ok) => { server = app.listen(0, () => { base = `http://localhost:${server.address().port}`; ok(); }); }));
after(() => { server.close(); try { fs.unlinkSync(dbFile); } catch {} });

const call = async (url, method = 'GET', body, raw) => {
  const res = await fetch(base + url, {
    method, headers: { 'Content-Type': 'application/json' },
    body: raw ?? (body ? JSON.stringify(body) : undefined),
  });
  return { status: res.status, data: await res.json() };
};
const donor = (extra = {}) => ({ name: 'Test Donor', blood_group: 'O-', city: 'Multan', phone: '0300-0000001', ...extra });

test('demo data is created and stats add up', async () => {
  const { data } = await call('/api/stats');
  assert.strictEqual(data.donors, DONORS.length);
  assert.strictEqual(data.available, DONORS.filter((d) => d[4] === null || d[4] >= 90).length);
  assert.strictEqual(data.requests, REQUESTS.filter((r) => !r[6]).length);
  for (const city of CITIES) {
    const count = DONORS.filter((d) => d[2] === city).length;
    assert.ok(count >= 3 && count <= 4, `${city} has ${count} demo donors`);
  }
});

test('register a donor, then find them', async () => {
  const r = await call('/api/donors', 'POST', donor());
  assert.strictEqual(r.status, 201);
  const { data } = await call('/api/donors?group=O-&city=Multan');
  assert.ok(data.some((d) => d.name === 'Test Donor'));
});

test('the same phone number cannot register twice', async () => {
  const r = await call('/api/donors', 'POST', donor({ name: 'Copy Cat', phone: '0300 0000001' }));
  assert.strictEqual(r.status, 409);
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
    const r = await call('/api/donors', 'POST', donor({ phone }));
    assert.strictEqual(r.status, 400, phone);
    assert.match(r.data.error, msg, phone);
  }
  const ok = await call('/api/donors', 'POST', donor({ name: 'Plus Format', phone: '+92 345 9998887' }));
  assert.strictEqual(ok.status, 201);
  assert.strictEqual(ok.data.phone, '0345-9998887');
  const ok2 = await call('/api/donors', 'POST', donor({ name: 'No Dash', phone: '03459998886' }));
  assert.strictEqual(ok2.data.phone, '0345-9998886');
  // the same number typed differently is still a duplicate
  assert.strictEqual((await call('/api/donors', 'POST', donor({ name: 'Copy', phone: '0092-345-9998887' }))).status, 409);
});

test('names, cities, hospitals and requests are checked', async () => {
  assert.match((await call('/api/donors', 'POST', donor({ name: 'Ali123', phone: '0300-7000001' }))).data.error, /no numbers/);
  assert.match((await call('/api/donors', 'POST', donor({ name: 'Al', phone: '0300-7000002' }))).data.error, /3-60/);
  assert.match((await call('/api/donors', 'POST', donor({ city: 'Atlantis', phone: '0300-7000003' }))).data.error, /city from the list/);
  assert.match((await call('/api/donors', 'POST', donor({ phone: '0300-7000004', last_donation: '1900-01-01' }))).data.error, /too far/);
  const req = { patient: 'Test Patient', blood_group: 'A+', city: 'Lahore', hospital: 'Mayo Hospital', phone: '0300-7000005' };
  assert.strictEqual((await call('/api/requests', 'POST', req)).status, 201);
  assert.strictEqual((await call('/api/requests', 'POST', { ...req, phone: '12345' })).status, 400);
  assert.strictEqual((await call('/api/requests', 'POST', { ...req, city: 'Nowhere' })).status, 400);
  assert.strictEqual((await call('/api/requests', 'POST', { ...req, hospital: 'X' })).status, 400);
  assert.strictEqual((await call('/api/requests', 'POST', { ...req, blood_group: '' })).status, 400);
});

test('bad input gets a clear JSON error, never a crash', async () => {
  assert.strictEqual((await call('/api/donors', 'POST', null, '{broken')).status, 400);
  assert.strictEqual((await call('/api/donors', 'POST', donor({ name: 5 }))).status, 400);
  assert.strictEqual((await call('/api/donors', 'POST', donor({ phone: 'abc' }))).status, 400);
  assert.strictEqual((await call('/api/donors', 'POST', donor({ blood_group: 'Z+' }))).status, 400);
  const badDate = await call('/api/donors', 'POST', donor({ phone: '0300-0000002', last_donation: '2025-02-31' }));
  assert.strictEqual(badDate.status, 400);
  assert.match(badDate.data.error, /not a valid date/);
  const future = await call('/api/donors', 'POST', donor({ phone: '0300-0000003', last_donation: '2999-01-01' }));
  assert.match(future.data.error, /future/);
  assert.strictEqual((await call('/api/nothing-here')).status, 404);
});

test('a donor who just donated is hidden from search for 90 days', async () => {
  const before = (await call('/api/donors?city=Multan')).data;
  const id = before.find((d) => d.name === 'Test Donor').id;
  assert.strictEqual((await call(`/api/donors/${id}/donated`, 'PUT')).status, 200);
  const afterList = (await call('/api/donors?city=Multan')).data;
  assert.ok(!afterList.some((d) => d.id === id));
  const all = (await call('/api/donors/all')).data.find((d) => d.id === id);
  assert.strictEqual(all.eligible, 0);
  assert.ok(all.next_date);
  assert.strictEqual((await call('/api/donors/99999/donated', 'PUT')).status, 404);
});

test('compatible search: an AB+ patient can receive from every group', async () => {
  const exact = (await call('/api/donors?group=AB%2B&compatible=0')).data;
  const compat = (await call('/api/donors?group=AB%2B&compatible=1')).data;
  assert.ok(compat.length > exact.length);
  assert.strictEqual(compat[0].blood_group, 'AB+');          // exact matches come first
});

test('requests: post, count helpers, fulfil and reopen', async () => {
  const r = await call('/api/requests', 'POST', { patient: 'Test Patient', blood_group: 'O+', city: 'Islamabad', hospital: 'PIMS Hospital', phone: '0300-1112223' });
  assert.strictEqual(r.status, 201);
  const open = (await call('/api/requests')).data.find((x) => x.id === r.data.id);
  assert.strictEqual(open.helpers, 2);                        // Ahmed (O-) and Usman (O+) in Islamabad
  await call(`/api/requests/${r.data.id}/fulfill`, 'PUT');
  assert.ok((await call('/api/requests?status=fulfilled')).data.some((x) => x.id === r.data.id));
  await call(`/api/requests/${r.data.id}/reopen`, 'PUT');
  assert.ok((await call('/api/requests')).data.some((x) => x.id === r.data.id));
  assert.strictEqual((await call('/api/requests/99999/fulfill', 'PUT')).status, 404);
});

test('city list is served for the dropdowns', async () => {
  const { data } = await call('/api/cities');
  assert.deepStrictEqual(data, CITIES);
});
