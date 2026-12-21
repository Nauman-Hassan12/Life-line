// FILE: test/helpers.js  -  shared tools for the tests
// ---------------------------------------------------
// What this file contains: starts the app on a temporary database, client() (a pretend browser
// that keeps its own login cookie), ready-made sign-up and request forms, signUp(), logIn() and admin().
//
// Starts the app on a temporary database (blood.db is never touched) and gives each test
// "user" its own cookie jar, like separate browsers.
const fs = require('fs');
const os = require('os');
const path = require('path');

const dbFile = path.join(os.tmpdir(), `lifeline-test-${process.pid}-${Date.now()}.db`);
process.env.DB_FILE = dbFile;
process.env.QUIET_EMAIL = '1';
process.env.LIMIT_REGISTER = '1000';      // the tests create many accounts from one IP
delete process.env.VERCEL;
delete process.env.ADMIN_EMAIL;

const app = require('../server');
const { db } = require('../db');

let server;
let base;
const start = () => new Promise((ok) => { server = app.listen(0, () => { base = `http://localhost:${server.address().port}`; ok(); }); });
const stop = () => { server.close(); try { fs.unlinkSync(dbFile); } catch { /* already gone */ } };

// client() = a new browser. call(url, method, body, { raw, contentType }) keeps its login cookie.
function client() {
  let cookie = '';
  const call = async (url, method = 'GET', body, { raw, contentType = 'application/json' } = {}) => {
    const headers = {};
    if (contentType) headers['Content-Type'] = contentType;
    if (cookie) headers.Cookie = cookie;
    const res = await fetch(base + url, { method, headers, body: raw ?? (body !== undefined ? JSON.stringify(body) : undefined) });
    const set = res.headers.get('set-cookie');
    if (set) { const m = set.match(/ll_session=([^;]*)/); cookie = m && m[1] ? `ll_session=${m[1]}` : ''; }
    let data = {};
    try { data = await res.json(); } catch { /* empty body */ }
    return { status: res.status, data, setCookie: set };
  };
  call.cookie = () => cookie;
  call.setCookie = (c) => { cookie = c; };
  return call;
}

let n = 0;
const PASSWORD = 'Strong@123';
const unique = () => ++n;
// A valid donor / requester sign-up form; override any field with extra
const donorForm = (extra = {}) => {
  const i = unique();
  return { role: 'donor', name: 'Test Donor', email: `donor${i}@test.pk`, phone: `0345-${1000000 + i}`,
           password: PASSWORD, confirm: PASSWORD, blood_group: 'O-', city: 'Multan', date_of_birth: '1995-06-15', ...extra };
};
const requesterForm = (extra = {}) => {
  const i = unique();
  return { role: 'requester', name: 'Test Requester', email: `req${i}@test.pk`, phone: `0333-${2000000 + i}`,
           password: PASSWORD, confirm: PASSWORD, ...extra };
};
const requestForm = (extra = {}) => ({ patient: 'Test Patient', blood_group: 'O+', city: 'Islamabad',
  hospital: 'PIMS Hospital', phone: '0300-1112223', note: '1 bag', ...extra });

// Sign up a new account in a fresh browser and return that browser
async function signUp(form) {
  const c = client();
  const r = await c('/api/auth/register', 'POST', form);
  if (r.status !== 201) throw new Error(`sign up failed: ${JSON.stringify(r.data)}`);
  c.user = r.data.user;
  c.verifyLink = r.data.demo_verify_link;
  return c;
}
async function logIn(email, password) {
  const c = client();
  const r = await c('/api/auth/login', 'POST', { email, password });
  if (r.status !== 200) throw new Error(`login failed: ${JSON.stringify(r.data)}`);
  c.user = r.data.user;
  return c;
}
const admin = () => logIn('admin@lifeline.test', 'Admin@12345');

const baseUrl = () => base;
module.exports = { start, stop, base: baseUrl, client, db, PASSWORD, donorForm, requesterForm, requestForm, signUp, logIn, admin };
