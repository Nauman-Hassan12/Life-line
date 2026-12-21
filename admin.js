// FILE: admin.js  -  admin panel routes (every route here needs an admin account)
// -------------------------------------------------------------------------------
// What this file contains:
//   - GET /api/admin/overview -> everything the admin dashboard shows: statistics,
//     the Users / Requests / Reports / Email outbox tabs
//   - PUT /api/admin/users/:id/status -> "Suspend" / "Re-activate" buttons in the Users tab
//     (suspending also logs that user out everywhere)
//   - PUT /api/admin/users/:id/review -> "Mark reviewed" button in the Users tab
//   - PUT /api/admin/reports/:id      -> "Resolve" / "Reopen" buttons in the Reports tab
// Admin rights are never given through the website, only by the server (see db.js).
//
// Admin rights are never given through the website: only by db.js (ADMIN_EMAIL / ADMIN_PASSWORD).
const express = require('express');
const { db, ELIGIBLE, notify } = require('./db');
const v = require('./validate');
const { requireRole } = require('./auth');

const router = express.Router();
router.use(requireRole('admin'));

// Everything the admin page shows, in one call
router.get('/overview', async (req, res) => {
  res.json({
    stats: await db.get(`SELECT
      (SELECT COUNT(*) FROM donors) AS donors,
      (SELECT COUNT(*) FROM users WHERE role = 'donor') AS donor_accounts,
      (SELECT COUNT(*) FROM users WHERE role = 'requester') AS requesters,
      (SELECT COUNT(*) FROM users WHERE status = 'suspended') AS suspended,
      (SELECT COUNT(*) FROM users WHERE email_verified = 0) AS unverified,
      (SELECT COUNT(*) FROM requests WHERE fulfilled = 0 AND cancelled = 0) AS open_requests,
      (SELECT COUNT(*) FROM requests WHERE fulfilled = 1) AS fulfilled,
      (SELECT COUNT(*) FROM requests WHERE cancelled = 1) AS cancelled,
      (SELECT COUNT(*) FROM donations) AS donations,
      (SELECT COUNT(*) FROM reports WHERE status = 'open') AS open_reports`),
    users: await db.all(`
      SELECT u.id, u.name, u.email, u.phone, u.role, u.status, u.email_verified, u.reviewed, u.created_at,
             d.blood_group, d.city, d.last_donation,
             CASE WHEN d.id IS NULL THEN NULL WHEN ${ELIGIBLE.replaceAll('last_donation', 'd.last_donation')} THEN 1 ELSE 0 END AS eligible
      FROM users u LEFT JOIN donors d ON d.user_id = u.id
      ORDER BY u.id DESC`),
    requests: await db.all(`
      SELECT r.id, r.patient, r.blood_group, r.city, r.hospital, r.phone, r.fulfilled, r.cancelled, r.created_at,
             u.name AS owner,
             (SELECT COUNT(*) FROM responses WHERE request_id = r.id AND status = 'accepted') AS accepted
      FROM requests r LEFT JOIN users u ON u.id = r.user_id ORDER BY r.id DESC`),
    reports: await db.all(`
      SELECT p.id, p.target_type, p.target_id, p.reason, p.status, p.created_at, u.name AS reporter, u.email AS reporter_email
      FROM reports p JOIN users u ON u.id = p.reporter_id ORDER BY p.status = 'open' DESC, p.id DESC LIMIT 100`),
    outbox: await db.all('SELECT to_email, subject, body, created_at FROM outbox ORDER BY id DESC LIMIT 20'),
  });
});

async function findUser(id) {
  const user = await db.get('SELECT * FROM users WHERE id = ?', v.id(id, 'user id'));
  if (!user) v.fail('User not found.', 404);
  if (user.role === 'admin') v.fail('Administrator accounts cannot be changed here.', 403);
  return user;
}

// Suspend or re-activate an account. Suspending also logs the user out everywhere.
router.put('/users/:id/status', async (req, res) => {
  const status = req.body?.status;
  if (!['active', 'suspended'].includes(status)) v.fail('Status must be active or suspended.');
  const user = await findUser(req.params.id);
  await db.run('UPDATE users SET status = ?, token_version = token_version + 1 WHERE id = ?', status, user.id);
  if (status === 'active') await notify(user.id, 'Your account was re-activated by an administrator.');
  res.json({ ok: true });
});

// Mark a donor account as checked by an administrator
router.put('/users/:id/review', async (req, res) => {
  const user = await findUser(req.params.id);
  await db.run('UPDATE users SET reviewed = 1 WHERE id = ?', user.id);
  await notify(user.id, 'Your account was reviewed by a LifeLine administrator.');
  res.json({ ok: true });
});

// Close or reopen a complaint
router.put('/reports/:id', async (req, res) => {
  const status = req.body?.status;
  if (!['open', 'resolved'].includes(status)) v.fail('Status must be open or resolved.');
  const r = await db.run('UPDATE reports SET status = ? WHERE id = ?', status, v.id(req.params.id, 'report id'));
  if (!r.changes) v.fail('Report not found.', 404);
  res.json({ ok: true });
});

module.exports = router;
