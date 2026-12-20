// API tests: run with "npm test". Uses a temporary database, so blood.db is never touched.
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const dbFile = path.join(os.tmpdir(), `lifeline-test-${process.pid}.db`);
process.env.DB_FILE = dbFile;
const app = require('../server');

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
  assert.strictEqual(data.donors, 6);
  assert.strictEqual(data.available, 5);   // Ayesha donated 20 days ago
  assert.strictEqual(data.requests, 1);
});

test('register a donor, then find them', async () => {
  const r = await call('/api/donors', 'POST', donor());
  assert.strictEqual(r.status, 201);
  const { data } = await call('/api/donors?group=O-&city=multan');
  assert.ok(data.some((d) => d.name === 'Test Donor'));
});

test('the same phone number cannot register twice', async () => {
  const r = await call('/api/donors', 'POST', donor({ name: 'Copy Cat', phone: '0300 0000001' }));
  assert.strictEqual(r.status, 409);
});

test('bad input gets a clear JSON error, never a crash', async () => {
  assert.strictEqual((await call('/api/donors', 'POST', null, '{broken')).status, 400);
  assert.strictEqual((await call('/api/donors', 'POST', donor({ name: 5 }))).status, 400);
  assert.strictEqual((await call('/api/donors', 'POST', donor({ phone: 'abc' }))).status, 400);
  assert.strictEqual((await call('/api/donors', 'POST', donor({ blood_group: 'Z+' }))).status, 400);
  const badDate = await call('/api/donors', 'POST', donor({ phone: '0300-0000002', last_donation: '2026-02-31' }));
  assert.strictEqual(badDate.status, 400);
  assert.match(badDate.data.error, /not a valid date/);
  const future = await call('/api/donors', 'POST', donor({ phone: '0300-0000003', last_donation: '2999-01-01' }));
  assert.match(future.data.error, /future/);
  assert.strictEqual((await call('/api/nothing-here')).status, 404);
});

test('a donor who just donated is hidden from search for 90 days', async () => {
  const before = (await call('/api/donors?city=multan')).data;
  const id = before.find((d) => d.name === 'Test Donor').id;
  assert.strictEqual((await call(`/api/donors/${id}/donated`, 'PUT')).status, 200);
  const afterList = (await call('/api/donors?city=multan')).data;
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
  const r = await call('/api/requests', 'POST', { patient: 'P', blood_group: 'O+', city: 'Islamabad', hospital: 'H', phone: '0300-1112223' });
  assert.strictEqual(r.status, 201);
  const open = (await call('/api/requests')).data.find((x) => x.id === r.data.id);
  assert.strictEqual(open.helpers, 2);                        // Ahmed (O-) and Usman (O+) in Islamabad
  await call(`/api/requests/${r.data.id}/fulfill`, 'PUT');
  assert.ok((await call('/api/requests?status=fulfilled')).data.some((x) => x.id === r.data.id));
  await call(`/api/requests/${r.data.id}/reopen`, 'PUT');
  assert.ok((await call('/api/requests')).data.some((x) => x.id === r.data.id));
  assert.strictEqual((await call('/api/requests/99999/fulfill', 'PUT')).status, 404);
});

test('city suggestions have no duplicates', async () => {
  const { data } = await call('/api/cities');
  assert.ok(data.includes('Islamabad'));
  assert.strictEqual(new Set(data.map((c) => c.toLowerCase())).size, data.length);
});
