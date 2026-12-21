// FILE: server.js  -  the main backend file (start the app with "npm start")
// --------------------------------------------------------------------------
// What this file contains:
//   - Creates the Express 5 web server and serves the website from the public/ folder
//   - Security checks run on every API call:
//       * data that changes something must be sent as JSON (blocks fake forms from other sites)
//       * reads the login cookie and finds the logged-in user (loadUser from auth.js)
//   - Donor routes (logged-in users only, because they show phone numbers):
//       GET  /api/donors              -> "Search donors" button on the Find blood page
//       GET  /api/donors/all          -> the "All donors" page
//       PUT  /api/donors/:id/donated  -> "Donated today" button (only that donor or an admin)
//   - Request routes:
//       GET  /api/requests                -> the Requests tab: own requests (requester mode), the board
//                                            without phone numbers (donor mode), everything (hospital / admin)
//       GET  /api/requests/counts         -> the red count on the Requests tab, for the active mode
//       GET  /api/public/urgent           -> login page: 3 newest open requests (group, city, time only)
//       POST /api/requests                -> "Post a request" button (requester accounts only)
//       PUT  /api/requests/:id            -> "Edit" button on a request (owner or admin)
//       PUT  /api/requests/:id/cancel     -> "Cancel" button
//       PUT  /api/requests/:id/fulfill    -> "Mark fulfilled" button
//       PUT  /api/requests/:id/reopen     -> "Reopen" button
//   - POST /api/reports  -> "Report" button on a donor or request card
//   - GET  /api/stats    -> the numbers at the top of the Find blood page
//   - GET  /api/cities   -> the city list for every city dropdown
//   - Requests also get units, urgency, a verification status (pending / verified / rejected; rejected ones
//     are hidden from the board) and timeline events; requesters' donor searches are saved as private history
//   - Connects account.js (sign up, login, dashboards), admin.js (admin panel), features.js
//     (saved donors, timeline, share, certificate, reminders) and hospital.js (hospitals, appointments, campaigns)
//   - Error handler: every mistake becomes a clear JSON message, the server never crashes
// Other files: db.js (database), auth.js (login cookie, roles), validate.js (input rules),
//              account.js (accounts), admin.js (admin), seed.js (demo data)

const express = require('express');
const path = require('path');
const { db, ready, ELIGIBLE, SEARCHABLE, AGE_OK, today, recordDonation, notify, transaction, logEvent } = require('./db');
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
app.use('/api', async (req, res, next) => { await ready(); next(); });   // database set up first
app.use('/api', loadUser);                                     // req.user = logged-in user or null

// ---------- helpers ----------
const isAdmin = (req) => req.user?.role === 'admin';
const marks = (list) => list.map(() => '?').join(',');     // "?,?,?" for an IN (...) list

async function findRequest(id) {
  const r = await db.get('SELECT * FROM requests WHERE id = ?', v.id(id, 'request id'));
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
app.get('/api/donors', requireUser, async (req, res) => {
  const group = v.GROUPS.includes(req.query.group) ? req.query.group : '';
  const city = v.CITIES.includes(req.query.city) ? req.query.city : '';
  const groups = group ? (req.query.compatible === '1' ? v.COMPAT[group] : [group]) : v.GROUPS;
  // Requesters get a private search history (only real searches, not the same one twice in a row)
  if (req.user.role === 'requester' && (group || city)) {
    const last = await db.get('SELECT blood_group, city, compatible FROM search_history WHERE user_id = ? ORDER BY id DESC LIMIT 1', req.user.id);
    const compat = req.query.compatible === '1' ? 1 : 0;
    if (!last || last.blood_group !== group || last.city !== city || last.compatible !== compat)
      await db.run('INSERT INTO search_history (user_id, blood_group, city, compatible) VALUES (?, ?, ?, ?)', req.user.id, group, city, compat);
  }

  res.json(await db.all(`
    SELECT id, name, blood_group, city, phone, last_donation FROM donors
    WHERE ${SEARCHABLE} AND blood_group IN (${marks(groups)}) AND (? = '' OR city = ?)
    ORDER BY (blood_group = ?) DESC, id DESC`, ...groups, city, city, group));
});

// Every donor with their status (shows the 90-day rule clearly). Suspended accounts and donors outside the age
// range (or without a date of birth) are hidden. The date of birth itself is never sent.
app.get('/api/donors/all', requireUser, async (req, res) => {
  res.json(await db.all(`
    SELECT id, name, blood_group, city, phone, last_donation, available,
           CASE WHEN ${ELIGIBLE} THEN 1 ELSE 0 END AS eligible,
           date(last_donation, '+90 days') AS next_date
    FROM donors
    WHERE ${AGE_OK} AND (user_id IS NULL OR user_id NOT IN (SELECT id FROM users WHERE status = 'suspended'))
    ORDER BY eligible DESC, id DESC`));
});

// Record that a donor gave blood today. Only that donor or an admin may do it,
// so nobody can hide someone else from search.
app.put('/api/donors/:id/donated', requireUser, async (req, res) => {
  const donor = await db.get('SELECT * FROM donors WHERE id = ?', v.id(req.params.id, 'donor id'));
  if (!donor) v.fail('Donor not found.', 404);
  if (!isAdmin(req) && donor.user_id !== req.user.id) v.fail('Only the donor or an administrator can record a donation.', 403);
  await recordDonation(donor.id, today());
  res.json({ ok: true });
});

// ---------- request board ----------
// What each person may see depends on the active mode, decided here on the server:
//   requester -> only their own requests (with everything)
//   donor     -> the public board WITHOUT phone numbers; requests they can help with come first.
//                The contact number is given only after the requester confirms them (see account.js)
//   hospital / admin -> every request with its contact number
async function requestView(req) {
  const role = req.user.role;
  const donor = role === 'donor' ? await db.get(`SELECT id, blood_group, city, CASE WHEN ${SEARCHABLE} THEN 1 ELSE 0 END AS ok
    FROM donors WHERE user_id = ?`, req.user.id) : null;
  const answers = donor ? await db.all('SELECT request_id, status FROM responses WHERE donor_id = ?', donor.id) : [];
  // can this donor help with this request right now? (group, city, age, 90 days, available; never their own)
  const matches = (r) => !!donor && donor.ok === 1 && r.user_id !== req.user.id && r.city === donor.city &&
    (v.COMPAT[r.blood_group] || []).includes(donor.blood_group);
  return { role, matches, answerOf: (id) => answers.find((a) => a.request_id === id)?.status || null };
}
const scopeSql = (role) => (role === 'requester' ? ' AND r.user_id = ?' : '');
const scopeArgs = (req) => (req.user.role === 'requester' ? [req.user.id] : []);

// ?status=open (default) or ?status=fulfilled. Cancelled and rejected requests are not shown.
app.get('/api/requests', requireUser, async (req, res) => {
  const done = req.query.status === 'fulfilled' ? 1 : 0;
  const view = await requestView(req);
  const rows = await db.all(`
    SELECT r.*, (SELECT COUNT(*) FROM responses WHERE request_id = r.id AND status = 'accepted') AS accepted
    FROM requests r WHERE fulfilled = ? AND cancelled = 0 AND verification != 'rejected'${scopeSql(view.role)}
    ORDER BY ${done ? 'fulfilled_at' : "urgency = 'critical' DESC, id"} DESC`, done, ...scopeArgs(req));
  // how many donors can give now, per city and group (one query, then counted for each request)
  const canGive = await db.all(`SELECT city, blood_group, COUNT(*) AS n FROM donors WHERE ${SEARCHABLE} GROUP BY city, blood_group`);

  const list = rows.map((r) => {
    const groups = v.COMPAT[r.blood_group] || [r.blood_group];
    const helpers = done ? undefined : canGive.filter((x) => x.city === r.city && groups.includes(x.blood_group))
      .reduce((sum, x) => sum + x.n, 0);
    // never send account ids; admin notes / supporting details only to the owner or an admin
    const { user_id, verify_note, support_info, phone, ...shown } = r;
    const mine = user_id === req.user.id;
    const manage = isAdmin(req) || mine;
    const out = { ...shown, helpers, mine, can_manage: manage, ...(manage ? { verify_note, support_info } : {}) };
    if (view.role !== 'donor') out.phone = phone;                  // donors never get it from the board
    else Object.assign(out, { match: view.matches(r), my_response: view.answerOf(r.id) });
    return out;
  });
  // donors: requests they can help with and have not answered yet first, then the rest
  if (view.role === 'donor') list.sort((a, b) => (b.match && !b.my_response) - (a.match && !a.my_response) || b.match - a.match);
  res.json(list);
});

// The counts on the Requests tab and its Open / Fulfilled buttons, for the active mode:
// requester = own open requests, donor = open requests they can help with, hospital / admin = all open
app.get('/api/requests/counts', requireUser, async (req, res) => {
  const view = await requestView(req);
  const rows = await db.all(`SELECT r.id, r.user_id, r.city, r.blood_group, r.fulfilled FROM requests r
    WHERE cancelled = 0 AND verification != 'rejected'${scopeSql(view.role)}`, ...scopeArgs(req));
  const open = rows.filter((r) => !r.fulfilled);
  res.json({
    open: open.length, fulfilled: rows.length - open.length,
    badge: view.role === 'donor' ? open.filter((r) => view.matches(r) && !view.answerOf(r.id)).length : open.length,
  });
});

// Public (login page): the 3 newest open requests, ONLY group, city and time. No names, phones, hospitals or notes.
app.get('/api/public/urgent', async (req, res) => {
  res.json(await db.all(`SELECT blood_group, city, created_at FROM requests
    WHERE fulfilled = 0 AND cancelled = 0 AND verification != 'rejected' ORDER BY id DESC LIMIT 3`));
});

function readRequest(body) {
  return {
    patient: v.patient(body.patient), blood_group: v.group(body.blood_group), city: v.city(body.city),
    hospital: v.hospital(body.hospital), phone: v.phone(body.phone), note: v.note(body.note),
    units: v.int(body.units ?? 1, 1, 20, 'Units needed'),
    urgency: v.oneOf(body.urgency ?? 'urgent', ['critical', 'urgent', 'normal'], 'urgency'),
  };
}

// Post a request: requester accounts only. The owner is taken from the login, never from the form.
app.post('/api/requests', requireRole('requester'), async (req, res) => {
  const r = readRequest(req.body || {});
  const id = await transaction(async (q) => {
    const newId = (await q.run(`INSERT INTO requests (patient, blood_group, city, hospital, phone, note, units, urgency, user_id)
      VALUES (?,?,?,?,?,?,?,?,?)`, r.patient, r.blood_group, r.city, r.hospital, r.phone, r.note, r.units, r.urgency, req.user.id)).lastInsertRowid;
    await logEvent(newId, req.user.id, 'Request posted', q);
    // tell donors in that city who can give to this patient
    // (never the person who posted it: one account can also be a donor)
    const donors = await q.all(`SELECT user_id FROM donors WHERE user_id IS NOT NULL AND user_id != ? AND ${SEARCHABLE} AND city = ?
      AND blood_group IN (${marks(v.COMPAT[r.blood_group])})`, req.user.id, r.city, ...v.COMPAT[r.blood_group]);
    for (const d of donors) await notify(d.user_id, `New ${r.blood_group} request in ${r.city}: ${r.patient} at ${r.hospital}.`, q);
    await logEvent(newId, null, `${donors.length} matching donor${donors.length === 1 ? '' : 's'} alerted`, q);
    return newId;
  });
  res.status(201).json({ ok: true, id });
});

// Edit an open request (owner or admin)
app.put('/api/requests/:id', async (req, res) => {
  const old = await findRequest(req.params.id);
  mustManage(req, old);
  if (old.fulfilled || old.cancelled) v.fail('Only open requests can be edited.');
  const r = readRequest(req.body || {});
  // changed details must be checked again, so a verified request goes back to "pending"
  await db.run(`UPDATE requests SET patient=?, blood_group=?, city=?, hospital=?, phone=?, note=?, units=?, urgency=?,
    verification = CASE WHEN ? THEN verification ELSE 'pending' END WHERE id=?`,
    r.patient, r.blood_group, r.city, r.hospital, r.phone, r.note, r.units, r.urgency, isAdmin(req) ? 1 : 0, old.id);
  await logEvent(old.id, req.user.id, isAdmin(req) ? 'Details edited by an administrator' : 'Details edited (verification checked again)');
  res.json({ ok: true });
});

app.put('/api/requests/:id/cancel', async (req, res) => {
  const r = await findRequest(req.params.id);
  mustManage(req, r);
  if (r.fulfilled) v.fail('A fulfilled request cannot be cancelled.');
  await db.run('UPDATE requests SET cancelled = 1 WHERE id = ?', r.id);
  await logEvent(r.id, req.user.id, 'Request cancelled');
  res.json({ ok: true });
});

app.put('/api/requests/:id/fulfill', async (req, res) => {
  const r = await findRequest(req.params.id);
  mustManage(req, r);
  if (r.cancelled) v.fail('This request was cancelled.');
  await db.run('UPDATE requests SET fulfilled = 1, fulfilled_at = CURRENT_TIMESTAMP WHERE id = ?', r.id);
  await logEvent(r.id, req.user.id, 'Marked fulfilled');
  res.json({ ok: true });
});

app.put('/api/requests/:id/reopen', async (req, res) => {
  const r = await findRequest(req.params.id);
  mustManage(req, r);
  if (r.cancelled) v.fail('This request was cancelled.');
  await db.run('UPDATE requests SET fulfilled = 0, fulfilled_at = NULL WHERE id = ?', r.id);
  await logEvent(r.id, req.user.id, 'Reopened');
  res.json({ ok: true });
});

// Report a request or a donor to the administrators
app.post('/api/reports', requireUser, async (req, res) => {
  const body = req.body || {};
  const type = body.target_type === 'donor' ? 'donor' : body.target_type === 'request' ? 'request' : v.fail('Unknown report type.');
  const targetId = v.id(body.target_id, 'target');
  const table = type === 'donor' ? 'donors' : 'requests';
  if (!(await db.get(`SELECT 1 AS found FROM ${table} WHERE id = ?`, targetId))) v.fail(`That ${type} does not exist.`, 404);
  const reason = v.clean(body.reason);
  if (reason.length < 5 || reason.length > 300) v.fail('Please describe the problem in 5-300 characters.');
  if (/[<>]/.test(reason)) v.fail('Reason cannot contain < or >.');
  await db.run('INSERT INTO reports (reporter_id, target_type, target_id, reason) VALUES (?,?,?,?)', req.user.id, type, targetId, reason);
  res.status(201).json({ ok: true });
});

// Numbers for the top of the page (one query)
app.get('/api/stats', async (req, res) => {
  res.json(await db.get(`SELECT
    (SELECT COUNT(*) FROM donors) AS donors,
    (SELECT COUNT(*) FROM donors WHERE ${SEARCHABLE}) AS available,
    (SELECT COUNT(*) FROM requests WHERE fulfilled = 0 AND cancelled = 0) AS requests,
    (SELECT COUNT(*) FROM requests WHERE fulfilled = 1 AND cancelled = 0) AS fulfilled`));
});

// The list of cities used by every city dropdown
app.get('/api/cities', (req, res) => res.json(v.CITIES));

// Accounts, dashboards and the admin area
app.use('/api', require('./account'));
app.use('/api/admin', require('./admin'));
app.use('/api', require('./features'));      // saved donors, searches, timeline, sharing, certificate, reminders
app.use('/api', require('./hospital'));      // hospitals / blood banks, appointments, campaigns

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
