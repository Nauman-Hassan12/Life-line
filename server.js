// ===== LIFELINE - BLOOD DONOR FINDER - BACKEND =====
// Express = web server, node:sqlite = database (stored in blood.db file)

const express = require('express');
const { DatabaseSync } = require('node:sqlite');
const path = require('path');
const { CITIES, seed } = require('./seed');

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

// Demo data (3-4 donors in every city + some requests) when the database is empty
if (db.prepare('SELECT COUNT(*) AS n FROM donors').get().n === 0) seed(db);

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
const text = (v, max = 60) => (typeof v === 'string' ? v.trim().replace(/\s+/g, ' ').slice(0, max) : '');
const today = () => db.prepare(`SELECT date('now', 'localtime') AS d`).get().d;
const validDate = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d) && new Date(d + 'T00:00:00Z').toISOString().startsWith(d);

// Names: letters, spaces, dots, apostrophes and hyphens (patients may also use brackets)
const NAME = /^[A-Za-z][A-Za-z .'-]{2,59}$/;
const PATIENT = /^[A-Za-z][A-Za-z .'()-]{2,59}$/;
const HOSPITAL = /^[A-Za-z0-9][A-Za-z0-9 .,'()-]{2,79}$/;

// Pakistani mobile numbers: 0300-1234567, 03001234567, 0300 1234567, +92 300 1234567 or 0092...
// Returns the number as 0300-1234567, or an error message.
function checkPhone(raw) {
  if (!raw) return { error: 'Please enter a phone number.' };
  if (!/^[+\d\s-]+$/.test(raw)) return { error: 'Phone number can only have digits, spaces, - and a leading +.' };
  let d = raw.replace(/\D/g, '');
  if (raw.trim().startsWith('+') || d.startsWith('0092')) {
    d = d.replace(/^(00)?92/, '');
    if (d.length !== 10) return { error: 'With +92 the number needs 10 more digits, like +92 300 1234567.' };
    d = '0' + d;
  }
  if (!d.startsWith('03')) return { error: 'Mobile numbers in Pakistan start with 03, like 0300-1234567.' };
  if (d.length !== 11) return { error: `Mobile number must have 11 digits, like 0300-1234567 (you entered ${d.length}).` };
  if (!/^03([0-4]\d|55)/.test(d)) return { error: `03${d.slice(2, 4)} is not a valid mobile network code.` };
  return { phone: `${d.slice(0, 4)}-${d.slice(4)}` };
}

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
    WHERE ${ELIGIBLE} AND blood_group IN (${marks}) AND (? = '' OR city = ?)
    ORDER BY (blood_group = ?) DESC, id DESC
  `).all(...groups, city, city, group);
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
  const name = text(body.name), city = text(body.city), group = body.blood_group;
  const last = text(body.last_donation, 10);

  if (!NAME.test(name)) return bad(res, 'Name must be 3-60 letters (spaces, dots and hyphens allowed, no numbers).');
  if (!GROUPS.includes(group)) return bad(res, 'Please choose a blood group.');
  if (!CITIES.includes(city)) return bad(res, 'Please choose a city from the list.');
  const { phone, error } = checkPhone(text(body.phone, 20));
  if (error) return bad(res, error);
  if (last && !validDate(last)) return bad(res, 'Last donation date is not a valid date.');
  if (last && last > today()) return bad(res, 'Last donation date cannot be in the future.');
  if (last && last < '1950-01-01') return bad(res, 'Last donation date is too far in the past.');

  // One profile per phone number (all numbers are saved in the same 0300-1234567 form)
  if (db.prepare('SELECT 1 FROM donors WHERE phone = ?').get(phone))
    return res.status(409).json({ error: 'A donor with this phone number is already registered.' });

  const result = db.prepare('INSERT INTO donors (name, blood_group, city, phone, last_donation) VALUES (?,?,?,?,?)')
    .run(name, group, city, phone, last || null);
  res.status(201).json({ ok: true, id: Number(result.lastInsertRowid), phone });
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
                              AND city = ?`).get(...groups, r.city).n;
    }
  }
  res.json(rows);
});

app.post('/api/requests', (req, res) => {
  const body = req.body || {};
  const patient = text(body.patient), city = text(body.city), hospital = text(body.hospital, 80);
  const note = text(body.note, 160), group = body.blood_group;

  if (!PATIENT.test(patient)) return bad(res, 'Patient name must be 3-60 letters (no numbers).');
  if (!GROUPS.includes(group)) return bad(res, 'Please choose a blood group.');
  if (!HOSPITAL.test(hospital)) return bad(res, 'Hospital name must be 3-80 characters.');
  if (!CITIES.includes(city)) return bad(res, 'Please choose a city from the list.');
  const { phone, error } = checkPhone(text(body.phone, 20));
  if (error) return bad(res, error);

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

// The list of cities used by every city dropdown
app.get('/api/cities', (req, res) => res.json(CITIES));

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
