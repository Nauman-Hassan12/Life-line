// ===== LIFELINE - BLOOD DONOR FINDER - BACKEND =====
// Express = web server, node:sqlite = database (stored in blood.db file)

const express = require('express');
const { DatabaseSync } = require('node:sqlite');
const path = require('path');

const app = express();
// On Vercel only /tmp can be written to, so the database lives there (it resets when Vercel restarts the app).
const DB_FILE = process.env.DB_FILE || (process.env.VERCEL ? '/tmp/blood.db' : path.join(__dirname, 'blood.db'));
const db = new DatabaseSync(DB_FILE);

app.use(express.json({ limit: '20kb' }));                  // read JSON sent by the frontend
app.use(express.static(path.join(__dirname, 'public')));   // serve the website files

// ---------- DATABASE: create 2 tables if they don't exist ----------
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

// Upgrade older databases: add the column that stores WHEN a request was fulfilled
try { db.exec('ALTER TABLE requests ADD COLUMN fulfilled_at TEXT'); } catch (e) { /* already exists */ }

// Demo data so the app doesn't look empty on first run.
// Dates are relative to today, so the demo always has one donor who must wait.
if (db.prepare('SELECT COUNT(*) AS n FROM donors').get().n === 0) {
  const add = db.prepare(`INSERT INTO donors (name, blood_group, city, phone, last_donation)
                          VALUES (?, ?, ?, ?, CASE WHEN ? IS NULL THEN NULL ELSE date('now', 'localtime', ?) END)`);
  const demo = [
    ['Ahmed Raza', 'O-', 'Islamabad', '0300-1234567', null],
    ['Sara Khan', 'A+', 'Islamabad', '0312-7654321', '-120 days'],
    ['Bilal Ahmad', 'B+', 'Lahore', '0333-9876543', null],
    ['Hira Malik', 'AB+', 'Rawalpindi', '0345-1112223', '-200 days'],
    ['Usman Tariq', 'O+', 'Islamabad', '0321-4445556', null],
    ['Ayesha Noor', 'A-', 'Karachi', '0301-7778889', '-20 days'],   // too recent -> hidden
  ];
  for (const [name, group, city, phone, ago] of demo) add.run(name, group, city, phone, ago, ago);

  db.prepare('INSERT INTO requests (patient, blood_group, city, hospital, phone, note) VALUES (?,?,?,?,?,?)')
    .run('Mr. Farooq (surgery)', 'O-', 'Islamabad', 'PIMS Hospital', '0300-5551234', '2 bags needed before tomorrow morning');
  db.prepare(`INSERT INTO requests (patient, blood_group, city, hospital, phone, note, fulfilled, fulfilled_at)
              VALUES ('Baby Zainab', 'B+', 'Lahore', 'Jinnah Hospital', '0333-1110000', 'Donor found within 2 hours', 1, CURRENT_TIMESTAMP)`).run();
}

// ---------- HELPERS ----------
const GROUPS = ['A+', 'A-', 'B+', 'B-', 'AB+', 'AB-', 'O+', 'O-'];

// Who can give blood to whom (recipient -> groups that can donate to them)
const COMPAT = {
  'A+': ['A+', 'A-', 'O+', 'O-'], 'A-': ['A-', 'O-'],
  'B+': ['B+', 'B-', 'O+', 'O-'], 'B-': ['B-', 'O-'],
  'AB+': GROUPS, 'AB-': ['A-', 'B-', 'AB-', 'O-'],
  'O+': ['O+', 'O-'], 'O-': ['O-'],
};

// Eligible = never donated OR last donation was 90+ days ago (local date, not UTC)
const ELIGIBLE = `(last_donation IS NULL OR last_donation = '' OR last_donation <= date('now', 'localtime', '-90 days'))`;

// Text from the user: must be a string, is trimmed, and is cut to a sensible length
const text = (v, max = 60) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const digits = (p) => p.replace(/\D/g, '');
const phoneOk = (p) => /^\+?[0-9\-\s]{7,16}$/.test(p) && digits(p).length >= 7;
const today = () => db.prepare(`SELECT date('now', 'localtime') AS d`).get().d;
const validDate = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d) && new Date(d + 'T00:00:00Z').toISOString().startsWith(d);

// Small helper: send a 400 error with a friendly message
const bad = (res, msg) => res.status(400).json({ error: msg });

// ---------- API ROUTES ----------

// Search donors (only eligible ones are returned!)
// compatible=1 also returns donors whose group can safely give to the searched group
app.get('/api/donors', (req, res) => {
  const group = text(req.query.group, 3);
  const city = text(req.query.city);
  let groups = GROUPS;
  if (GROUPS.includes(group)) groups = req.query.compatible === '1' ? COMPAT[group] : [group];
  const marks = groups.map(() => '?').join(',');

  const rows = db.prepare(`
    SELECT id, name, blood_group, city, phone, last_donation FROM donors
    WHERE ${ELIGIBLE} AND blood_group IN (${marks}) AND city LIKE ?
    ORDER BY (blood_group = ?) DESC, id DESC
  `).all(...groups, `%${city}%`, group);
  res.json(rows);
});

// Every donor, with their status (shows the 90-day rule clearly)
app.get('/api/donors/all', (req, res) => {
  res.json(db.prepare(`
    SELECT id, name, blood_group, city, phone, last_donation,
           CASE WHEN ${ELIGIBLE} THEN 1 ELSE 0 END AS eligible,
           date(last_donation, '+90 days') AS next_date
    FROM donors ORDER BY eligible DESC, id DESC
  `).all());
});

// Register a new donor
app.post('/api/donors', (req, res) => {
  const body = req.body || {};
  const name = text(body.name), city = text(body.city), phone = text(body.phone, 16);
  const group = body.blood_group;
  const last = text(body.last_donation, 10);

  if (!name || !city || !phone || !GROUPS.includes(group)) return bad(res, 'Please fill in all fields correctly.');
  if (name.length < 3) return bad(res, 'Please enter your full name.');
  if (!phoneOk(phone)) return bad(res, 'Enter a valid phone number, e.g. 0300-1234567.');
  if (last && !validDate(last)) return bad(res, 'Last donation date is not a valid date.');
  if (last && last > today()) return bad(res, 'Last donation date cannot be in the future.');

  // One profile per phone number (compare digits only, so 0300-123 and 0300 123 match)
  const taken = db.prepare('SELECT phone FROM donors').all().some((d) => digits(d.phone) === digits(phone));
  if (taken) return res.status(409).json({ error: 'A donor with this phone number is already registered.' });

  const result = db.prepare('INSERT INTO donors (name, blood_group, city, phone, last_donation) VALUES (?,?,?,?,?)')
    .run(name, group, city, phone, last || null);
  res.status(201).json({ ok: true, id: Number(result.lastInsertRowid) });
});

// Donor just donated -> set last donation to today (they disappear from search for 90 days)
app.put('/api/donors/:id/donated', (req, res) => {
  const r = db.prepare(`UPDATE donors SET last_donation = date('now', 'localtime') WHERE id = ?`).run(req.params.id);
  if (!r.changes) return res.status(404).json({ error: 'Donor not found.' });
  res.json({ ok: true });
});

// Urgent request board: ?status=open (default) or ?status=fulfilled
// Open requests also get "helpers": how many eligible donors in that city can give to that group.
app.get('/api/requests', (req, res) => {
  const done = req.query.status === 'fulfilled' ? 1 : 0;
  const rows = db.prepare(`SELECT * FROM requests WHERE fulfilled = ? ORDER BY ${done ? 'fulfilled_at' : 'id'} DESC`).all(done);
  if (!done) {
    for (const r of rows) {
      const groups = COMPAT[r.blood_group] || [r.blood_group];
      r.helpers = db.prepare(`SELECT COUNT(*) AS n FROM donors
                              WHERE ${ELIGIBLE} AND blood_group IN (${groups.map(() => '?').join(',')})
                              AND city LIKE ?`).get(...groups, r.city).n;
    }
  }
  res.json(rows);
});

app.post('/api/requests', (req, res) => {
  const body = req.body || {};
  const patient = text(body.patient), city = text(body.city), hospital = text(body.hospital, 80);
  const phone = text(body.phone, 16), note = text(body.note, 160), group = body.blood_group;

  if (!patient || !city || !hospital || !phone || !GROUPS.includes(group))
    return bad(res, 'Please fill in all fields correctly.');
  if (!phoneOk(phone)) return bad(res, 'Enter a valid phone number, e.g. 0300-1234567.');

  const result = db.prepare('INSERT INTO requests (patient, blood_group, city, hospital, phone, note) VALUES (?,?,?,?,?,?)')
    .run(patient, group, city, hospital, phone, note);
  res.status(201).json({ ok: true, id: Number(result.lastInsertRowid) });
});

app.put('/api/requests/:id/fulfill', (req, res) => {
  const r = db.prepare('UPDATE requests SET fulfilled = 1, fulfilled_at = CURRENT_TIMESTAMP WHERE id = ?').run(req.params.id);
  if (!r.changes) return res.status(404).json({ error: 'Request not found.' });
  res.json({ ok: true });
});

app.put('/api/requests/:id/reopen', (req, res) => {
  const r = db.prepare('UPDATE requests SET fulfilled = 0, fulfilled_at = NULL WHERE id = ?').run(req.params.id);
  if (!r.changes) return res.status(404).json({ error: 'Request not found.' });
  res.json({ ok: true });
});

// Numbers for the top of the page
app.get('/api/stats', (req, res) => {
  res.json({
    donors: db.prepare('SELECT COUNT(*) AS n FROM donors').get().n,
    available: db.prepare(`SELECT COUNT(*) AS n FROM donors WHERE ${ELIGIBLE}`).get().n,
    requests: db.prepare('SELECT COUNT(*) AS n FROM requests WHERE fulfilled = 0').get().n,
    fulfilled: db.prepare('SELECT COUNT(*) AS n FROM requests WHERE fulfilled = 1').get().n,
  });
});

// City names already in the database (used for the city suggestions in the forms)
app.get('/api/cities', (req, res) => {
  const rows = db.prepare('SELECT city FROM donors UNION SELECT city FROM requests ORDER BY city COLLATE NOCASE').all();
  const seen = new Set();
  res.json(rows.map((r) => r.city).filter((c) => !seen.has(c.toLowerCase()) && seen.add(c.toLowerCase())));
});

// Unknown API address -> JSON error (not an HTML page)
app.use('/api', (req, res) => res.status(404).json({ error: 'Not found.' }));

// Any other error (for example broken JSON) -> friendly JSON error, the server keeps running
app.use((err, req, res, next) => {
  if (err.type === 'entity.parse.failed') return bad(res, 'The data sent was not valid.');
  if (err.type === 'entity.too.large') return res.status(413).json({ error: 'The data sent is too large.' });
  console.error(err);
  res.status(500).json({ error: 'Server error. Please try again.' });
});

// Start the server only when run directly (the tests import the app instead)
if (require.main === module) {
  const PORT = process.env.PORT || 3000;
  app.listen(PORT, () => console.log(`LifeLine running at http://localhost:${PORT}`))
    .on('error', (e) => {
      console.error(e.code === 'EADDRINUSE' ? `Port ${PORT} is already in use. Close the other server or run with PORT=3001.` : e.message);
      process.exit(1);
    });
}

module.exports = app;
