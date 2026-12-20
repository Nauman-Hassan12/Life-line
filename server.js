// ===== LIFELINE - BLOOD DONOR FINDER - BACKEND =====
// Express = web server, node:sqlite = database (stored in blood.db file)
//   db.js       tables, upgrades, demo data      validate.js  every input rule
//   auth.js     login cookie, roles, rate limits account.js   register/login/dashboards
//   admin.js    administrator routes             seed.js      city list + demo data

const express = require('express');
const path = require('path');
const { db, ELIGIBLE, SEARCHABLE, today, recordDonation, notify, transaction } = require('./db');
const v = require('./validate');
const { loadUser, requireUser, requireRole } = require('./auth');

const app = express();
if (process.env.VERCEL) app.set('trust proxy', 1);           // real visitor IP behind Vercel's proxy

app.use(express.json({ limit: '20kb' }));                      // read JSON sent by the frontend
app.use(express.static(path.join(__dirname, 'public')));       // serve the website files

// Every change to data must be sent as JSON. Plain HTML forms from other websites cannot do that,
// which (with the SameSite cookie) blocks cross-site request forgery.
app.use('/api', (req, res, next) => {
  const json = (req.headers['content-type'] || '').toLowerCase().startsWith('application/json');
  if (req.method !== 'GET' && !json) return res.status(415).json({ error: 'Send data as JSON.' });
  next();
});
app.use('/api', loadUser);                                     // req.user = logged-in user or null

// ---------- helpers ----------
const isAdmin = (req) => req.user?.role === 'admin';

function findRequest(id) {
  const r = db.prepare('SELECT * FROM requests WHERE id = ?').get(v.id(id, 'request id'));
  if (!r) v.fail('Request not found.', 404);
  return r;
}
// Only the requester who posted it (or an admin) may change a request. Old requests without an owner: admin only.
function mustManage(req, r) {
  if (!req.user) v.fail('Please log in first.', 401);
  if (!isAdmin(req) && r.user_id !== req.user.id) v.fail('You can only change your own requests.', 403);
}

// ---------- search donors (logged-in users only: the list has phone numbers) ----------
// Only eligible, available donors are returned. compatible=1 adds groups that can safely give.
app.get('/api/donors', requireUser, (req, res) => {
  const group = v.GROUPS.includes(req.query.group) ? req.query.group : '';
  const city = v.CITIES.includes(req.query.city) ? req.query.city : '';
  const groups = group ? (req.query.compatible === '1' ? v.COMPAT[group] : [group]) : v.GROUPS;

  const rows = db.prepare(`
    SELECT id, name, blood_group, city, phone, last_donation FROM donors
    WHERE ${SEARCHABLE} AND blood_group IN (${groups.map(() => '?').join(',')}) AND (? = '' OR city = ?)
    ORDER BY (blood_group = ?) DESC, id DESC
  `).all(...groups, city, city, group);
  res.json(rows);
});

// Every donor with their status (shows the 90-day rule clearly). Suspended accounts are hidden.
app.get('/api/donors/all', requireUser, (req, res) => {
  res.json(db.prepare(`
    SELECT id, name, blood_group, city, phone, last_donation, available,
           CASE WHEN ${ELIGIBLE} THEN 1 ELSE 0 END AS eligible,
           date(last_donation, '+90 days') AS next_date
    FROM donors
    WHERE user_id IS NULL OR user_id NOT IN (SELECT id FROM users WHERE status = 'suspended')
    ORDER BY eligible DESC, id DESC
  `).all());
});

// Record that a donor gave blood today. Only that donor or an admin may do it,
// so nobody can hide someone else from search.
app.put('/api/donors/:id/donated', requireUser, (req, res) => {
  const donor = db.prepare('SELECT * FROM donors WHERE id = ?').get(v.id(req.params.id, 'donor id'));
  if (!donor) v.fail('Donor not found.', 404);
  if (!isAdmin(req) && donor.user_id !== req.user.id) v.fail('Only the donor or an administrator can record a donation.', 403);
  recordDonation(donor.id, today());
  res.json({ ok: true });
});

// ---------- PUBLIC: request board ----------
// ?status=open (default) or ?status=fulfilled. Cancelled requests are not shown.
// Open requests get "helpers" (eligible donors in that city who can give) and "accepted" (donors who said yes).
app.get('/api/requests', requireUser, (req, res) => {
  const done = req.query.status === 'fulfilled' ? 1 : 0;
  const rows = db.prepare(`
    SELECT r.*, (SELECT COUNT(*) FROM responses WHERE request_id = r.id AND status = 'accepted') AS accepted
    FROM requests r WHERE fulfilled = ? AND cancelled = 0
    ORDER BY ${done ? 'fulfilled_at' : 'id'} DESC`).all(done);

  res.json(rows.map((r) => {
    const groups = v.COMPAT[r.blood_group] || [r.blood_group];
    const helpers = done ? undefined : db.prepare(`SELECT COUNT(*) AS n FROM donors
      WHERE ${SEARCHABLE} AND blood_group IN (${groups.map(() => '?').join(',')}) AND city = ?`).get(...groups, r.city).n;
    const { user_id, ...shown } = r;                            // never send account ids to the page
    return { ...shown, helpers, mine: !!req.user && user_id === req.user.id,
             can_manage: !!req.user && (isAdmin(req) || user_id === req.user.id) };
  }));
});

function readRequest(body) {
  return {
    patient: v.patient(body.patient), blood_group: v.group(body.blood_group), city: v.city(body.city),
    hospital: v.hospital(body.hospital), phone: v.phone(body.phone), note: v.note(body.note),
  };
}

// Post a request: requester accounts only. The owner is taken from the login, never from the form.
app.post('/api/requests', requireRole('requester'), (req, res) => {
  const r = readRequest(req.body || {});
  const id = transaction(() => {
    const newId = Number(db.prepare(`INSERT INTO requests (patient, blood_group, city, hospital, phone, note, user_id)
      VALUES (?,?,?,?,?,?,?)`).run(r.patient, r.blood_group, r.city, r.hospital, r.phone, r.note, req.user.id).lastInsertRowid);
    // tell donors in that city who can give to this patient
    const donors = db.prepare(`SELECT user_id FROM donors WHERE user_id IS NOT NULL AND ${SEARCHABLE} AND city = ?
      AND blood_group IN (${v.COMPAT[r.blood_group].map(() => '?').join(',')})`).all(r.city, ...v.COMPAT[r.blood_group]);
    for (const d of donors) notify(d.user_id, `New ${r.blood_group} request in ${r.city}: ${r.patient} at ${r.hospital}.`);
    return newId;
  });
  res.status(201).json({ ok: true, id });
});

// Edit an open request (owner or admin)
app.put('/api/requests/:id', (req, res) => {
  const old = findRequest(req.params.id);
  mustManage(req, old);
  if (old.fulfilled || old.cancelled) v.fail('Only open requests can be edited.');
  const r = readRequest(req.body || {});
  db.prepare('UPDATE requests SET patient=?, blood_group=?, city=?, hospital=?, phone=?, note=? WHERE id=?')
    .run(r.patient, r.blood_group, r.city, r.hospital, r.phone, r.note, old.id);
  res.json({ ok: true });
});

app.put('/api/requests/:id/cancel', (req, res) => {
  const r = findRequest(req.params.id);
  mustManage(req, r);
  if (r.fulfilled) v.fail('A fulfilled request cannot be cancelled.');
  db.prepare('UPDATE requests SET cancelled = 1 WHERE id = ?').run(r.id);
  res.json({ ok: true });
});

app.put('/api/requests/:id/fulfill', (req, res) => {
  const r = findRequest(req.params.id);
  mustManage(req, r);
  if (r.cancelled) v.fail('This request was cancelled.');
  db.prepare('UPDATE requests SET fulfilled = 1, fulfilled_at = CURRENT_TIMESTAMP WHERE id = ?').run(r.id);
  res.json({ ok: true });
});

app.put('/api/requests/:id/reopen', (req, res) => {
  const r = findRequest(req.params.id);
  mustManage(req, r);
  if (r.cancelled) v.fail('This request was cancelled.');
  db.prepare('UPDATE requests SET fulfilled = 0, fulfilled_at = NULL WHERE id = ?').run(r.id);
  res.json({ ok: true });
});

// Report a request or a donor to the administrators
app.post('/api/reports', requireUser, (req, res) => {
  const body = req.body || {};
  const type = body.target_type === 'donor' ? 'donor' : body.target_type === 'request' ? 'request' : v.fail('Unknown report type.');
  const targetId = v.id(body.target_id, 'target');
  const table = type === 'donor' ? 'donors' : 'requests';
  if (!db.prepare(`SELECT 1 FROM ${table} WHERE id = ?`).get(targetId)) v.fail(`That ${type} does not exist.`, 404);
  const reason = v.clean(body.reason);
  if (reason.length < 5 || reason.length > 300) v.fail('Please describe the problem in 5-300 characters.');
  if (/[<>]/.test(reason)) v.fail('Reason cannot contain < or >.');
  db.prepare('INSERT INTO reports (reporter_id, target_type, target_id, reason) VALUES (?,?,?,?)').run(req.user.id, type, targetId, reason);
  res.status(201).json({ ok: true });
});

// Numbers for the top of the page
app.get('/api/stats', (req, res) => {
  res.json({
    donors: db.prepare('SELECT COUNT(*) AS n FROM donors').get().n,
    available: db.prepare(`SELECT COUNT(*) AS n FROM donors WHERE ${SEARCHABLE}`).get().n,
    requests: db.prepare('SELECT COUNT(*) AS n FROM requests WHERE fulfilled = 0 AND cancelled = 0').get().n,
    fulfilled: db.prepare('SELECT COUNT(*) AS n FROM requests WHERE fulfilled = 1 AND cancelled = 0').get().n,
  });
});

// The list of cities used by every city dropdown
app.get('/api/cities', (req, res) => res.json(v.CITIES));

// Accounts, dashboards and the admin area
app.use('/api', require('./account'));
app.use('/api/admin', require('./admin'));

// Unknown API address -> JSON error (not an HTML page)
app.use('/api', (req, res) => res.status(404).json({ error: 'Not found.' }));

// Errors -> friendly JSON, the server keeps running
app.use((err, req, res, next) => {
  if (err instanceof v.Invalid) return res.status(err.status).json({ error: err.message });
  if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'The data sent was not valid.' });
  if (err.type === 'entity.too.large') return res.status(413).json({ error: 'The data sent is too large.' });
  if (/UNIQUE constraint/.test(err.message)) return res.status(409).json({ error: 'This email or phone number is already registered.' });
  console.error(err);
  res.status(500).json({ error: 'Server error. Please try again.' });
});

// Start the server only when run directly (the tests and Vercel import the app instead)
if (require.main === module) {
  const PORT = process.env.PORT || 3000;
  app.listen(PORT, () => console.log(`LifeLine running at http://localhost:${PORT}`))
    .on('error', (e) => {
      console.error(e.code === 'EADDRINUSE' ? `Port ${PORT} is already in use. Close the other server or run with PORT=3001.` : e.message);
      process.exit(1);
    });
}

module.exports = app;
