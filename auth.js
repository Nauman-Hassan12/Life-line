// ===== LOGIN SESSIONS, ROLES AND RATE LIMITS =====
// After login the browser gets an HttpOnly cookie holding a signed token:
//   userId.tokenVersion.expiry.emailCheck.signature
// The signature (HMAC-SHA256 with a server secret) means nobody can change the user id inside it.
// JavaScript in the page cannot read the cookie, so an XSS bug could not steal it.

const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { db } = require('./db');

const COOKIE = 'll_session';
const WEEK = 7 * 24 * 60 * 60;

// Secret for signing: from the SESSION_SECRET setting, else made once and kept in the database
function getSecret() {
  if (process.env.SESSION_SECRET) return process.env.SESSION_SECRET;
  // On Vercel every running copy of the app has its own /tmp database, so a random secret would be
  // different in each copy and logins would randomly stop working. All copies share this one instead.
  if (process.env.VERCEL) {
    const parts = ['lifeline', process.env.ADMIN_PASSWORD, process.env.VERCEL_PROJECT_ID, process.env.VERCEL_GIT_REPO_ID];
    return crypto.createHash('sha256').update(parts.join('|')).digest('hex');
  }
  const row = db.prepare(`SELECT value FROM settings WHERE key = 'session_secret'`).get();
  if (row) return row.value;
  const secret = crypto.randomBytes(32).toString('hex');
  db.prepare(`INSERT INTO settings (key, value) VALUES ('session_secret', ?)`).run(secret);
  return secret;
}
const SECRET = getSecret();
const sign = (data) => crypto.createHmac('sha256', SECRET).update(data).digest('base64url');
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
function loadUser(req, res, next) {
  req.user = null;
  const token = readToken(req);
  if (token) {
    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(token.uid);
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
