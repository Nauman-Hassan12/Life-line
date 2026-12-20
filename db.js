// ===== DATABASE: tables, safe upgrades, demo data and shared queries =====
const { DatabaseSync } = require('node:sqlite');
const path = require('path');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { seed, DONORS } = require('./seed');

// On Vercel only /tmp can be written to, so the database lives there (it resets when Vercel restarts the app).
const DB_FILE = process.env.DB_FILE || (process.env.VERCEL ? '/tmp/blood.db' : path.join(__dirname, 'blood.db'));
const db = new DatabaseSync(DB_FILE);
db.exec('PRAGMA foreign_keys = ON');

// ---------- 1. Original tables (unchanged, so old databases keep working) ----------
db.exec(`
  CREATE TABLE IF NOT EXISTS donors (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    name          TEXT NOT NULL,
    blood_group   TEXT NOT NULL,
    city          TEXT NOT NULL,
    phone         TEXT NOT NULL,
    last_donation TEXT,                       -- date like 2026-03-15, empty = never donated
    created_at    TEXT DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS requests (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    patient     TEXT NOT NULL,
    blood_group TEXT NOT NULL,
    city        TEXT NOT NULL,
    hospital    TEXT NOT NULL,
    phone       TEXT NOT NULL,
    note        TEXT,
    fulfilled   INTEGER DEFAULT 0,            -- 0 = still needed, 1 = done
    created_at  TEXT DEFAULT CURRENT_TIMESTAMP
  );
`);

// ---------- 2. Account tables ----------
db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,      -- the unique account ID
    name           TEXT NOT NULL CHECK (length(name) BETWEEN 3 AND 60),
    email          TEXT NOT NULL UNIQUE CHECK (length(email) <= 254),
    phone          TEXT UNIQUE,                            -- 0300-1234567 (admins may have none)
    password_hash  TEXT NOT NULL,                          -- bcrypt hash, never the password
    role           TEXT NOT NULL CHECK (role IN ('donor', 'requester', 'admin')),
    status         TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
    email_verified INTEGER NOT NULL DEFAULT 0 CHECK (email_verified IN (0, 1)),
    reviewed       INTEGER NOT NULL DEFAULT 0 CHECK (reviewed IN (0, 1)),
    token_version  INTEGER NOT NULL DEFAULT 0,             -- +1 logs the user out everywhere
    verify_hash    TEXT,                                   -- sha256 of the email verification code
    reset_hash     TEXT,                                   -- sha256 of the password reset code
    reset_expires  TEXT,
    created_at     TEXT DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS donations (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    donor_id   INTEGER NOT NULL REFERENCES donors(id) ON DELETE CASCADE,
    date       TEXT NOT NULL,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (donor_id, date)
  );
  CREATE TABLE IF NOT EXISTS responses (                   -- a donor accepts / declines a request
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    request_id INTEGER NOT NULL REFERENCES requests(id) ON DELETE CASCADE,
    donor_id   INTEGER NOT NULL REFERENCES donors(id) ON DELETE CASCADE,
    status     TEXT NOT NULL CHECK (status IN ('accepted', 'declined')),
    updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (request_id, donor_id)
  );
  CREATE TABLE IF NOT EXISTS notifications (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    message    TEXT NOT NULL,
    is_read    INTEGER NOT NULL DEFAULT 0,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS reports (                     -- complaints about a request or a donor
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    reporter_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    target_type TEXT NOT NULL CHECK (target_type IN ('request', 'donor')),
    target_id   INTEGER NOT NULL,
    reason      TEXT NOT NULL CHECK (length(reason) BETWEEN 5 AND 300),
    status      TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved')),
    created_at  TEXT DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS outbox (                      -- emails the app would send (no mail server in this demo)
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    to_email   TEXT NOT NULL,
    subject    TEXT NOT NULL,
    body       TEXT NOT NULL,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`);

// ---------- 3. Upgrade older databases (adding a column that exists just throws, so it is ignored) ----------
const addColumn = (sql) => { try { db.exec(sql); } catch (e) { /* already there */ } };
addColumn('ALTER TABLE requests ADD COLUMN fulfilled_at TEXT');
addColumn('ALTER TABLE donors ADD COLUMN user_id INTEGER REFERENCES users(id)');
addColumn('ALTER TABLE donors ADD COLUMN available INTEGER NOT NULL DEFAULT 1');   // donor can pause
addColumn('ALTER TABLE requests ADD COLUMN user_id INTEGER REFERENCES users(id)');
addColumn('ALTER TABLE requests ADD COLUMN cancelled INTEGER NOT NULL DEFAULT 0');
db.exec('CREATE UNIQUE INDEX IF NOT EXISTS donors_user ON donors(user_id)');        // one donor profile per account
try { db.exec('CREATE UNIQUE INDEX IF NOT EXISTS donors_phone ON donors(phone)'); } catch (e) {
  console.warn('Note: some donors share a phone number, so the unique phone index was skipped.');
}

// ---------- 4. Demo data on an empty database ----------
if (db.prepare('SELECT COUNT(*) AS n FROM donors').get().n === 0) seed(db);

// Keep the donation history: every existing last_donation becomes a donation record (never twice)
db.exec(`INSERT OR IGNORE INTO donations (donor_id, date)
         SELECT id, last_donation FROM donors WHERE last_donation IS NOT NULL AND last_donation != ''`);

// ---------- 5. Shared helpers ----------
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const randomCode = () => crypto.randomBytes(32).toString('hex');
const today = () => db.prepare(`SELECT date('now', 'localtime') AS d`).get().d;

// Eligible = never donated OR last donation was 90+ days ago (local date, not UTC)
const ELIGIBLE = `(last_donation IS NULL OR last_donation = '' OR last_donation <= date('now', 'localtime', '-90 days'))`;
// Shown in search = eligible, not paused by the donor, and not a suspended account
const SEARCHABLE = `(${ELIGIBLE} AND available = 1 AND
  (user_id IS NULL OR user_id NOT IN (SELECT id FROM users WHERE status = 'suspended')))`;

// Add a donation and move last_donation to the newest date. Only the server decides eligibility.
function recordDonation(donorId, date) {
  db.prepare('INSERT OR IGNORE INTO donations (donor_id, date) VALUES (?, ?)').run(donorId, date);
  db.prepare(`UPDATE donors SET last_donation = (SELECT MAX(date) FROM donations WHERE donor_id = ?) WHERE id = ?`)
    .run(donorId, donorId);
}

function notify(userId, message) {
  if (userId) db.prepare('INSERT INTO notifications (user_id, message) VALUES (?, ?)').run(userId, message);
}

// There is no mail server in this project, so "sent" emails are stored in the outbox table
// (admins can read them) and printed in the server log.
function sendEmail(to, subject, body) {
  db.prepare('INSERT INTO outbox (to_email, subject, body) VALUES (?, ?, ?)').run(to, subject, body);
  if (!process.env.QUIET_EMAIL) console.log(`[email to ${to}] ${subject}\n${body}\n`);
}

// Run several statements as one: all succeed or none do
function transaction(work) {
  db.exec('BEGIN');
  try { const result = work(); db.exec('COMMIT'); return result; } catch (e) { db.exec('ROLLBACK'); throw e; }
}

// ---------- 6. Demo accounts (only on a brand new database) and the admin account ----------
const DEMO_PASSWORD = 'Demo@1234';
function createUser({ name, email, phone, password, role, verified = 1 }) {
  return Number(db.prepare(`INSERT INTO users (name, email, phone, password_hash, role, email_verified)
    VALUES (?, ?, ?, ?, ?, ?)`).run(name, email, phone, bcrypt.hashSync(password, 10), role, verified).lastInsertRowid);
}

if (db.prepare('SELECT COUNT(*) AS n FROM users').get().n === 0) {
  // Demo donor: takes over the existing "Ahmed Raza" donor record (no duplicate donor is created)
  const ahmed = DONORS[0];
  const donorUser = createUser({ name: ahmed[0], email: 'ahmed@lifeline.test', phone: ahmed[3], password: DEMO_PASSWORD, role: 'donor' });
  db.prepare('UPDATE donors SET user_id = ? WHERE phone = ? AND user_id IS NULL').run(donorUser, ahmed[3]);

  // Demo requester: owns the existing PIMS Hospital request
  const reqUser = createUser({ name: 'Farooq Ahmed', email: 'requester@lifeline.test', phone: '0300-5551234', password: DEMO_PASSWORD, role: 'requester' });
  db.prepare(`UPDATE requests SET user_id = ? WHERE phone = '0300-5551234' AND user_id IS NULL`).run(reqUser);

  // Local demo admin. On a public server (Vercel) set ADMIN_EMAIL and ADMIN_PASSWORD instead.
  if (!process.env.VERCEL && !process.env.ADMIN_EMAIL) {
    createUser({ name: 'LifeLine Admin', email: 'admin@lifeline.test', phone: null, password: 'Admin@12345', role: 'admin' });
  }
}

// Admin from environment variables: the only way to get admin rights on a deployed site
if (process.env.ADMIN_EMAIL && process.env.ADMIN_PASSWORD) {
  const adminEmail = process.env.ADMIN_EMAIL.trim().toLowerCase();
  const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(adminEmail);
  if (existing) db.prepare(`UPDATE users SET role = 'admin', status = 'active' WHERE id = ?`).run(existing.id);
  else createUser({ name: 'LifeLine Admin', email: adminEmail, phone: null, password: process.env.ADMIN_PASSWORD, role: 'admin' });
}

module.exports = {
  db, DB_FILE, ELIGIBLE, SEARCHABLE, DEMO_PASSWORD,
  today, sha256, randomCode, recordDonation, notify, sendEmail, transaction,
};
