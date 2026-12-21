// FILE: db.js  -  everything about the database
// ---------------------------------------------
// What this file contains:
//   - Connection: uses the blood.db file on your computer, or a Turso database (hosted SQLite)
//     when TURSO_DATABASE_URL is set (on Vercel). Both are used the same way:
//       db.get(sql, ...values)  -> one row       db.all(sql, ...values) -> all rows
//       db.run(sql, ...values)  -> insert/update db.exec(sql)          -> several statements
//   - transaction(work): runs several statements so that all succeed or none do
//   - The tables: users, donors, requests, donations, responses (accept/decline),
//     notifications, reports, outbox (emails), settings, and for the newer features: organizations,
//     appointments, shortage_alerts, request_events (timeline), saved_donors, search_history, campaigns,
//     campaign_signups, audit_log. Rebuilds the users table once so the 'hospital' role is allowed
//   - Upgrades older databases (adds new columns) without losing or duplicating data
//   - Adds the demo data and the demo accounts on a new database (demo donors get demo dates of birth;
//     one demo donor is over 60 and is hidden from search):
//       donor     ahmed@lifeline.test     / Demo@1234
//       requester requester@lifeline.test / Demo@1234
//       hospital  hospital@lifeline.test  / Demo@1234 (Shifa International Hospital, approved, with a campaign)
//       admin     admin@lifeline.test     / Admin@12345 (only on your own computer)
//   - Creates the admin from ADMIN_EMAIL / ADMIN_PASSWORD (the only way to get an admin online)
//   - Shared helpers: ELIGIBLE / SEARCHABLE (the 90-day rule in SQL), today(), recordDonation(),
//     notify() (dashboard notifications), sendEmail() (saves the email in the outbox table),
//     logEvent() (request timeline) and audit() (admin audit log)
//   - ready(): every request waits for the database to be set up first (retries if it fails)
const path = require('path');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { seedStatements, DONORS, AGED_OUT_DONOR, demoBirthDate } = require('./seed');
const { MIN_DONOR_AGE, MAX_DONOR_AGE } = require('./validate');

const TURSO_URL = process.env.TURSO_DATABASE_URL;
const DB_FILE = process.env.DB_FILE || (process.env.VERCEL ? '/tmp/blood.db' : path.join(__dirname, 'blood.db'));
if (process.env.VERCEL && !TURSO_URL) {
  console.warn('No TURSO_DATABASE_URL set: using a temporary database, accounts will not be kept.');
}

// ---------- the same small API for both databases ----------
function localApi(file) {
  const { DatabaseSync } = require('node:sqlite');
  const sqlite = new DatabaseSync(file);
  sqlite.exec('PRAGMA foreign_keys = ON');
  return {
    get: async (sql, ...args) => sqlite.prepare(sql).get(...args),
    all: async (sql, ...args) => sqlite.prepare(sql).all(...args),
    run: async (sql, ...args) => {
      const r = sqlite.prepare(sql).run(...args);
      return { lastInsertRowid: Number(r.lastInsertRowid), changes: Number(r.changes) };
    },
    exec: async (sql) => { sqlite.exec(sql); },
    many: async (list) => { for (const [sql, args] of list) sqlite.prepare(sql).run(...args); },
  };
}

// conn = the Turso client, or an open transaction (both have execute and batch)
function tursoApi(conn) {
  const rowsOf = (rs) => rs.rows.map((row) => Object.fromEntries(rs.columns.map((col, i) => [col, row[i]])));
  const execute = (sql, args) => conn.execute({ sql, args });
  return {
    get: async (sql, ...args) => rowsOf(await execute(sql, args))[0],
    all: async (sql, ...args) => rowsOf(await execute(sql, args)),
    run: async (sql, ...args) => {
      const r = await execute(sql, args);
      return { lastInsertRowid: Number(r.lastInsertRowid ?? 0), changes: r.rowsAffected };
    },
    exec: async (sql) => { await conn.executeMultiple(sql); },
    many: async (list) => { await conn.batch(list.map(([sql, args]) => ({ sql, args }))); },
  };
}

let turso = null;
if (TURSO_URL) {
  const { createClient } = require('@libsql/client/web');      // pure JavaScript, talks to Turso over HTTPS
  turso = createClient({ url: TURSO_URL, authToken: process.env.TURSO_AUTH_TOKEN });
}
const db = turso ? tursoApi(turso) : localApi(DB_FILE);

// Run several statements as one: all succeed or none do.
// work(q) gets its own q (same functions as db) to use inside the transaction.
async function transaction(work) {
  if (turso) {
    const tx = await turso.transaction('write');
    try {
      const result = await work(tursoApi(tx));
      await tx.commit();
      return result;
    } catch (e) {
      await tx.rollback().catch(() => {});
      throw e;
    } finally {
      tx.close();
    }
  }
  // The local database answers instantly, so no other request can run in the middle of this
  await db.exec('BEGIN');
  try { const result = await work(db); await db.exec('COMMIT'); return result; } catch (e) { await db.exec('ROLLBACK'); throw e; }
}

// ---------- tables ----------
// role 'hospital' = hospital or blood bank account (details in the organizations table)
const usersTable = (name) => `CREATE TABLE IF NOT EXISTS ${name} (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,      -- the unique account ID
    name           TEXT NOT NULL CHECK (length(name) BETWEEN 3 AND 60),
    email          TEXT NOT NULL UNIQUE CHECK (length(email) <= 254),
    phone          TEXT UNIQUE,                            -- 0300-1234567 (admins may have none)
    password_hash  TEXT NOT NULL,                          -- bcrypt hash, never the password
    role           TEXT NOT NULL CHECK (role IN ('donor', 'requester', 'hospital', 'admin')),
    status         TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
    email_verified INTEGER NOT NULL DEFAULT 0 CHECK (email_verified IN (0, 1)),
    reviewed       INTEGER NOT NULL DEFAULT 0 CHECK (reviewed IN (0, 1)),
    token_version  INTEGER NOT NULL DEFAULT 0,             -- +1 logs the user out everywhere
    verify_hash    TEXT,                                   -- sha256 of the email verification code
    reset_hash     TEXT,                                   -- sha256 of the password reset code
    reset_expires  TEXT,
    created_at     TEXT DEFAULT CURRENT_TIMESTAMP
  );`;
const SCHEMA = `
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
  ${usersTable('users')}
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

  -- hospital / blood bank details (one row per hospital account); admins approve them
  CREATE TABLE IF NOT EXISTS organizations (
    user_id    INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    type       TEXT NOT NULL CHECK (type IN ('hospital', 'blood_bank')),
    city       TEXT NOT NULL,
    address    TEXT NOT NULL,
    approved   INTEGER NOT NULL DEFAULT 0 CHECK (approved IN (0, 1)),
    created_at TEXT DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS appointments (                -- donor books a donation at a hospital
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    donor_id   INTEGER NOT NULL REFERENCES donors(id) ON DELETE CASCADE,
    org_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    date       TEXT NOT NULL,
    status     TEXT NOT NULL DEFAULT 'booked' CHECK (status IN ('booked', 'completed', 'cancelled', 'missed')),
    created_at TEXT DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS shortage_alerts (             -- a hospital urgently needs some blood groups
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    org_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    groups     TEXT NOT NULL,                             -- e.g. "O-,B+"
    level      TEXT NOT NULL CHECK (level IN ('low', 'critical')),
    note       TEXT,
    cancelled  INTEGER NOT NULL DEFAULT 0,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP,
    expires_at TEXT NOT NULL                              -- UTC, like created_at
  );
  CREATE TABLE IF NOT EXISTS request_events (              -- activity timeline (written only by the server)
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    request_id INTEGER NOT NULL REFERENCES requests(id) ON DELETE CASCADE,
    actor_id   INTEGER REFERENCES users(id),
    event      TEXT NOT NULL,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS saved_donors (                -- a requester's favourite donors
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    donor_id   INTEGER NOT NULL REFERENCES donors(id) ON DELETE CASCADE,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (user_id, donor_id)                        -- no duplicates
  );
  CREATE TABLE IF NOT EXISTS search_history (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    blood_group TEXT NOT NULL,
    city        TEXT NOT NULL,
    compatible  INTEGER NOT NULL DEFAULT 0,
    created_at  TEXT DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS campaigns (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    organizer_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    title        TEXT NOT NULL,
    description  TEXT NOT NULL,
    groups       TEXT NOT NULL,                           -- e.g. "O-,O+,B+"
    starts_at    TEXT NOT NULL,                           -- e.g. 2027-01-15T09:30
    venue        TEXT NOT NULL,
    city         TEXT NOT NULL,
    contact      TEXT NOT NULL,
    instructions TEXT NOT NULL,
    removed      INTEGER NOT NULL DEFAULT 0,              -- 1 = taken down by an admin
    created_at   TEXT DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS campaign_signups (            -- donors interested in a campaign
    campaign_id INTEGER NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
    user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at  TEXT DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (campaign_id, user_id)
  );
  CREATE TABLE IF NOT EXISTS audit_log (                   -- admin and hospital actions
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    actor_id   INTEGER REFERENCES users(id),
    action     TEXT NOT NULL,
    details    TEXT,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP
  );
`;

// Columns added after the first version: older databases get them added once
const NEW_COLUMNS = {
  requests: {
    fulfilled_at: 'TEXT', user_id: 'INTEGER REFERENCES users(id)', cancelled: 'INTEGER NOT NULL DEFAULT 0',
    // checked by an admin; separate from fulfilled / cancelled
    verification: "TEXT NOT NULL DEFAULT 'pending' CHECK (verification IN ('pending', 'verified', 'rejected'))",
    verify_note: 'TEXT', support_info: 'TEXT',
    units: 'INTEGER NOT NULL DEFAULT 1',
    urgency: "TEXT NOT NULL DEFAULT 'urgent' CHECK (urgency IN ('critical', 'urgent', 'normal'))",
  },
  donors: {
    user_id: 'INTEGER REFERENCES users(id)', available: 'INTEGER NOT NULL DEFAULT 1',   // available: donor can pause
    reminders: 'INTEGER NOT NULL DEFAULT 1', remind_days: 'INTEGER NOT NULL DEFAULT 7', // eligibility reminders
    reminded_for: 'TEXT',                                                               // date already reminded about
    date_of_birth: 'TEXT',                                       // YYYY-MM-DD, private; empty = hidden from search
  },
  users: { can_request: 'INTEGER NOT NULL DEFAULT 0' },          // donor accounts that also turned on requester mode
  responses: { confirmed_at: 'TEXT' },                           // requester confirmed this donor (shares contact)
  donations: { verified_by: 'INTEGER REFERENCES users(id)' },   // hospital that confirmed it (empty = self-reported)
};

// ---------- shared helpers ----------
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const randomCode = () => crypto.randomBytes(32).toString('hex');
// Today's date as YYYY-MM-DD (local date, not UTC)
const today = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

// Eligible = never donated OR last donation was 90+ days ago (local date, not UTC)
const ELIGIBLE = `(last_donation IS NULL OR last_donation = '' OR last_donation <= date('now', 'localtime', '-90 days'))`;
// Age 18-60 today (completed years, local date), checked whenever a query runs, so a donor who turns 61
// disappears from search by itself. No date of birth = not shown.
const AGE_OK = `(date_of_birth IS NOT NULL AND date_of_birth <= date('now', 'localtime', '-${MIN_DONOR_AGE} years')
  AND date_of_birth > date('now', 'localtime', '-${MAX_DONOR_AGE + 1} years'))`;
// Shown in search / alerted = right age, eligible, not paused by the donor, and not a suspended account
const SEARCHABLE = `(${AGE_OK} AND ${ELIGIBLE} AND available = 1 AND
  (user_id IS NULL OR user_id NOT IN (SELECT id FROM users WHERE status = 'suspended')))`;

// Add a donation and move last_donation to the newest date. Only the server decides eligibility.
// q = db, or the q of a transaction
async function recordDonation(donorId, date, q = db) {
  await q.run('INSERT OR IGNORE INTO donations (donor_id, date) VALUES (?, ?)', donorId, date);
  await q.run('UPDATE donors SET last_donation = (SELECT MAX(date) FROM donations WHERE donor_id = ?) WHERE id = ?', donorId, donorId);
}

// Activity timeline of a request. Only the server writes these; there is no route to edit or delete them.
async function logEvent(requestId, actorId, event, q = db) {
  await q.run('INSERT INTO request_events (request_id, actor_id, event) VALUES (?, ?, ?)', requestId, actorId || null, event);
}
// Audit log of admin and hospital actions
async function audit(actorId, action, details = '', q = db) {
  await q.run('INSERT INTO audit_log (actor_id, action, details) VALUES (?, ?, ?)', actorId, action, details);
}

async function notify(userId, message, q = db) {
  if (userId) await q.run('INSERT INTO notifications (user_id, message) VALUES (?, ?)', userId, message);
}

// There is no mail server in this project, so "sent" emails are stored in the outbox table
// (admins can read them) and printed in the server log.
async function sendEmail(to, subject, body) {
  await db.run('INSERT INTO outbox (to_email, subject, body) VALUES (?, ?, ?)', to, subject, body);
  if (!process.env.QUIET_EMAIL) console.log(`[email to ${to}] ${subject}\n${body}\n`);
}

// ---------- start-up: tables, upgrades, demo data, accounts ----------
const DEMO_PASSWORD = 'Demo@1234';
const createUser = async (q, { name, email, phone, password, role }) => (await q.run(
  `INSERT INTO users (name, email, phone, password_hash, role, email_verified) VALUES (?, ?, ?, ?, ?, 1)`,
  name, email, phone, bcrypt.hashSync(password, 10), role)).lastInsertRowid;

let sessionSecret = '';

async function setUp() {
  // Older databases: the users table must also allow the 'hospital' role. SQLite cannot change a CHECK rule,
  // so the table is copied into a new one (same ids and data), then swapped in.
  const usersSql = (await db.get(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'users'`))?.sql;
  if (usersSql && !usersSql.includes("'hospital'")) {
    await db.exec(`PRAGMA foreign_keys = OFF; BEGIN;
      DROP TABLE IF EXISTS users_new; ${usersTable('users_new')}
      INSERT INTO users_new SELECT * FROM users; DROP TABLE users; ALTER TABLE users_new RENAME TO users;
      COMMIT; PRAGMA foreign_keys = ON;`);
  }
  await db.exec(SCHEMA);
  for (const [table, columns] of Object.entries(NEW_COLUMNS)) {
    const have = (await db.all(`PRAGMA table_info(${table})`)).map((c) => c.name);
    for (const [name, type] of Object.entries(columns)) {
      if (have.includes(name)) continue;
      try { await db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`); } catch (e) {
        if (!/duplicate column/i.test(e.message)) throw e;        // another copy of the app just added it
      }
    }
  }
  await db.exec('CREATE UNIQUE INDEX IF NOT EXISTS donors_user ON donors(user_id)');   // one donor profile per account
  try { await db.exec('CREATE UNIQUE INDEX IF NOT EXISTS donors_phone ON donors(phone)'); } catch (e) {
    console.warn('Note: some donors share a phone number, so the unique phone index was skipped.');
  }

  // In one transaction, so two copies of the app starting together never add the demo data twice
  await transaction(async (q) => {
    if ((await q.get('SELECT COUNT(*) AS n FROM donors')).n === 0) await q.many(seedStatements());

    // Keep the donation history: every existing last_donation becomes a donation record (never twice)
    await q.run(`INSERT OR IGNORE INTO donations (donor_id, date)
                 SELECT id, last_donation FROM donors WHERE last_donation IS NOT NULL AND last_donation != ''`);

    // Personal accounts: requester accounts can always use requester mode (repeatable, changes nothing twice)
    await q.run(`UPDATE users SET can_request = 1 WHERE role = 'requester' AND can_request = 0`);
    // Demo donors get their demo date of birth (only the demo phone numbers, never real sign-ups)
    for (const [i, d] of DONORS.entries()) await q.run('UPDATE donors SET date_of_birth = ? WHERE phone = ? AND date_of_birth IS NULL', demoBirthDate(i), d[3]);
    if (await q.get('SELECT id FROM donors WHERE phone = ?', DONORS[0][3]) && !(await q.get('SELECT id FROM donors WHERE phone = ?', AGED_OUT_DONOR[3]))) {
      const [name, group, city, phone, dob] = AGED_OUT_DONOR;
      await q.run('INSERT INTO donors (name, blood_group, city, phone, date_of_birth) VALUES (?, ?, ?, ?, ?)', name, group, city, phone, dob);
    }

    // Every request gets its first timeline entry (older requests too, only once)
    await q.run(`INSERT INTO request_events (request_id, actor_id, event, created_at)
                 SELECT id, user_id, 'Request posted', created_at FROM requests
                 WHERE id NOT IN (SELECT request_id FROM request_events)`);

    if ((await q.get('SELECT COUNT(*) AS n FROM users')).n === 0) {
      // Demo donor: takes over the existing "Ahmed Raza" donor record (no duplicate donor is created)
      const ahmed = DONORS[0];
      const donorUser = await createUser(q, { name: ahmed[0], email: 'ahmed@lifeline.test', phone: ahmed[3], password: DEMO_PASSWORD, role: 'donor' });
      await q.run('UPDATE donors SET user_id = ? WHERE phone = ? AND user_id IS NULL', donorUser, ahmed[3]);
      // Demo requester: owns the existing PIMS Hospital request
      const reqUser = await createUser(q, { name: 'Farooq Ahmed', email: 'requester@lifeline.test', phone: '0300-5551234', password: DEMO_PASSWORD, role: 'requester' });
      await q.run('UPDATE users SET can_request = 1 WHERE id = ?', reqUser);
      await q.run(`UPDATE requests SET user_id = ? WHERE phone = '0300-5551234' AND user_id IS NULL`, reqUser);
      // Local demo admin. On a public server (Vercel) set ADMIN_EMAIL and ADMIN_PASSWORD instead.
      if (!process.env.VERCEL && !process.env.ADMIN_EMAIL) {
        await createUser(q, { name: 'LifeLine Admin', email: 'admin@lifeline.test', phone: null, password: 'Admin@12345', role: 'admin' });
      }
    }

    // Demo hospital (approved) with one upcoming campaign, whenever the demo accounts exist
    if (await q.get(`SELECT id FROM users WHERE email = 'ahmed@lifeline.test'`) &&
        !(await q.get(`SELECT id FROM users WHERE email = 'hospital@lifeline.test'`))) {
      const hid = await createUser(q, { name: 'Shifa International Hospital', email: 'hospital@lifeline.test', phone: '0300-5550001', password: DEMO_PASSWORD, role: 'hospital' });
      await q.run(`INSERT INTO organizations (user_id, type, city, address, approved) VALUES (?, 'hospital', 'Islamabad', 'H-8/4, Pitras Bukhari Road', 1)`, hid);
      const when = new Date(Date.now() + 10 * 864e5).toISOString().slice(0, 10) + 'T09:00';
      await q.run(`INSERT INTO campaigns (organizer_id, title, description, groups, starts_at, venue, city, contact, instructions)
        VALUES (?, 'Winter Blood Drive', 'Blood stocks drop every winter. Help us refill them for thalassemia and surgery patients.',
        'O-,O+,B+,A+', ?, 'Shifa International Hospital, main hall', 'Islamabad', '0300-5550001',
        'Eat a light meal, bring your CNIC and drink plenty of water before you come.')`, hid, when);
    }

    // Admin from environment variables: the only way to get admin rights on a deployed site
    if (process.env.ADMIN_EMAIL && process.env.ADMIN_PASSWORD) {
      const adminEmail = process.env.ADMIN_EMAIL.trim().toLowerCase();
      const existing = await q.get('SELECT id FROM users WHERE email = ?', adminEmail);
      if (existing) await q.run(`UPDATE users SET role = 'admin', status = 'active' WHERE id = ?`, existing.id);
      else await createUser(q, { name: 'LifeLine Admin', email: adminEmail, phone: null, password: process.env.ADMIN_PASSWORD, role: 'admin' });
    }

    // Secret for signing login cookies: SESSION_SECRET if set, else made once and kept in the database
    // (with Turso every copy of the app reads the same one)
    if (process.env.SESSION_SECRET) sessionSecret = process.env.SESSION_SECRET;
    else if (process.env.VERCEL && !turso) {
      // temporary database on Vercel: each copy has its own, so all copies use this shared value instead
      const parts = ['lifeline', process.env.ADMIN_PASSWORD, process.env.VERCEL_PROJECT_ID, process.env.VERCEL_GIT_REPO_ID];
      sessionSecret = sha256(parts.join('|'));
    } else {
      await q.run('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)', 'session_secret', randomCode());
      sessionSecret = (await q.get(`SELECT value FROM settings WHERE key = 'session_secret'`)).value;
    }
  });
}

// Every request waits for ready() before it runs (see server.js).
// If start-up fails (for example two copies of the app starting at the same moment), it is tried again,
// so one bad moment never leaves the app broken.
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
let starting = null;
function ready() {
  if (!starting) {
    starting = (async () => {
      for (let attempt = 1; ; attempt++) {
        try { return await setUp(); } catch (e) {
          if (attempt === 4) throw e;
          await sleep(300 * attempt);
        }
      }
    })().catch((e) => {
      console.error('Database start-up failed:', e.message);
      starting = null;                                            // the next request tries again
      throw e;
    });
  }
  return starting;
}
ready().catch(() => {});                                          // start straight away

module.exports = {
  db, DB_FILE, ready, ELIGIBLE, SEARCHABLE, AGE_OK, DEMO_PASSWORD, getSessionSecret: () => sessionSecret,
  today, sha256, randomCode, recordDonation, notify, sendEmail, transaction, logEvent, audit,
};
