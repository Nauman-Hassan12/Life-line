// FILE: auth.js  -  login sessions, passwords, roles and rate limits
// -----------------------------------------------------------------
// What this file contains:
//   - hashPassword / checkPassword: passwords are stored as bcrypt hashes, never as text
//   - startSession: after "Log in" or "Create account" the browser gets an HttpOnly cookie:
//         userId.tokenVersion.expiry.emailCheck.signature
//     The signature (HMAC-SHA256 with a secret key) means nobody can edit the cookie.
//   - endSession: used by the "Log out" button
//   - loadUser: runs on every API call and finds the logged-in user from the cookie
//   - requireUser: route needs a login (otherwise 401)
//   - requireRole('donor' | 'requester' | 'admin'): route needs that role (otherwise 403)
//   - limit(): rate limiting, e.g. at most 10 login tries per 15 minutes (otherwise 429)
//   - publicUser: what the page may see about a user (never the password hash)

const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { db, getSessionSecret } = require('./db');

const COOKIE = 'll_session';
const WEEK = 7 * 24 * 60 * 60;

// the secret comes from SESSION_SECRET or the settings table (see db.js)
const sign = (data) => crypto.createHmac('sha256', getSessionSecret()).update(data).digest('base64url');
// Short fingerprint of the email: the cookie only works for the account it was made for, even if
// another copy of the database gave the same user id to someone else
const emailCheck = (email) => crypto.createHash('sha256').update(String(email)).digest('base64url').slice(0, 10);

// ---------- passwords ----------
const hashPassword = (pw) => bcrypt.hash(pw, 10);
const DUMMY_HASH = bcrypt.hashSync('not-a-real-password', 10);
// Always runs bcrypt, even for unknown emails, so the answer time does not reveal if an account exists
const checkPassword = (pw, hash) => bcrypt.compare(String(pw ?? ''), hash || DUMMY_HASH);

// ---------- cookie ----------
function startSession(req, res, user) {
  const data = `${user.id}.${user.token_version}.${Math.floor(Date.now() / 1000) + WEEK}.${emailCheck(user.email)}`;
  const secure = req.secure || process.env.VERCEL ? '; Secure' : '';
  res.setHeader('Set-Cookie', `${COOKIE}=${data}.${sign(data)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${WEEK}${secure}`);
}
function endSession(res) {
  res.setHeader('Set-Cookie', `${COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`);
}

function readToken(req) {
  const match = (req.headers.cookie || '').match(new RegExp(`(?:^|;\\s*)${COOKIE}=([^;]+)`));
  if (!match) return null;
  const parts = match[1].split('.');
  if (parts.length !== 5) return null;
  const [uid, version, expires, check, signature] = parts;
  const expected = sign(`${uid}.${version}.${expires}.${check}`);
  if (signature.length !== expected.length ||
      !crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) return null;
  if (Number(expires) < Date.now() / 1000) return null;
  return { uid: Number(uid), version: Number(version), check };
}

// Runs on every API call: sets req.user from the cookie (or null). Role and id always come from the
// database, never from what the browser sends.
async function loadUser(req, res, next) {
  req.user = null;
  const token = readToken(req);
  if (token) {
    const user = await db.get('SELECT * FROM users WHERE id = ?', token.uid);
    // a changed password, suspension or logout-everywhere bumps token_version, so old cookies stop working
    if (user && user.token_version === token.version && user.status === 'active' &&
        emailCheck(user.email) === token.check) req.user = user;
  }
  next();
}

const requireUser = (req, res, next) =>
  req.user ? next() : res.status(401).json({ error: 'Please log in first.' });

const requireRole = (...roles) => (req, res, next) => {
  if (!req.user) return res.status(401).json({ error: 'Please log in first.' });
  if (!roles.includes(req.user.role)) return res.status(403).json({ error: 'You do not have permission to do this.' });
  next();
};

// ---------- rate limiting (in memory) ----------
// limit('login', 10, 15) = at most 10 tries per 15 minutes for each key (by default the visitor's IP)
const hits = new Map();
function limit(name, max, minutes, keyOf = (req) => req.ip) {
  return (req, res, next) => {
    const allowed = Number(process.env[`LIMIT_${name.toUpperCase()}`]) || max;   // tests can raise it
    const key = `${name}:${keyOf(req)}`;
    const now = Date.now();
    let entry = hits.get(key);
    if (!entry || entry.reset < now) { entry = { count: 0, reset: now + minutes * 60000 }; hits.set(key, entry); }
    entry.count++;
    if (hits.size > 10000) for (const [k, e] of hits) if (e.reset < now) hits.delete(k);   // tidy up
    if (entry.count > allowed) {
      res.setHeader('Retry-After', Math.ceil((entry.reset - now) / 1000));
      return res.status(429).json({ error: 'Too many attempts. Please wait a few minutes and try again.' });
    }
    next();
  };
}

// What the browser may see about a user (never the password hash or codes)
const publicUser = (u) => u && ({
  id: u.id, account_id: `LL-${String(u.id).padStart(5, '0')}`, name: u.name, email: u.email, phone: u.phone,
  role: u.role, status: u.status, email_verified: !!u.email_verified, reviewed: !!u.reviewed, created_at: u.created_at,
});

module.exports = {
  hashPassword, checkPassword, startSession, endSession, loadUser, requireUser, requireRole, limit, publicUser,
};
