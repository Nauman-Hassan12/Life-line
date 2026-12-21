// FILE: admin.js  -  admin panel routes (every route here needs an admin account)
// -------------------------------------------------------------------------------
// What this file contains:
//   - GET /api/admin/overview -> everything the admin dashboard shows: statistics,
//     the Users / Requests / Reports / Email outbox tabs
//   - PUT /api/admin/users/:id/status -> "Suspend" / "Re-activate" buttons in the Users tab
//     (suspending also logs that user out everywhere)
//   - PUT /api/admin/users/:id/review -> "Mark reviewed" button in the Users tab
//   - PUT /api/admin/reports/:id      -> "Resolve" / "Reopen" buttons in the Reports tab
//   - PUT /api/admin/requests/:id/verify -> "Verify" / "Reject…" / "Back to pending" (Verify requests tab)
//   - PUT /api/admin/orgs/:id/approve -> "Approve" / "Withdraw approval" (Hospitals tab)
//   The overview also feeds the Shortage alerts tab (active hospital alerts), the Analytics tab (by blood group / city), Campaigns and the Audit log;
//   every admin action is written to the audit log.
// Admin rights are never given through the website, only by the server (see db.js).
//
// Admin rights are never given through the website: only by db.js (ADMIN_EMAIL / ADMIN_PASSWORD).
const express = require('express');
const { db, ELIGIBLE, notify, logEvent, audit } = require('./db');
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
      (SELECT COUNT(*) FROM reports WHERE status = 'open') AS open_reports,
      (SELECT COUNT(*) FROM requests WHERE verification = 'pending' AND cancelled = 0) AS pending_verification,
      (SELECT COUNT(*) FROM organizations WHERE approved = 0) AS pending_orgs,
      (SELECT COUNT(*) FROM donations WHERE verified_by IS NOT NULL) AS verified_donations`),
    // analytics: requests per blood group and donors per city (real counts from the database)
    by_group: await db.all('SELECT blood_group, COUNT(*) AS n FROM requests GROUP BY blood_group ORDER BY n DESC'),
    by_city: await db.all('SELECT city, COUNT(*) AS n FROM donors GROUP BY city ORDER BY n DESC'),
    campaigns: await db.all(`SELECT c.id, c.title, c.city, c.starts_at, u.name AS organizer,
      (SELECT COUNT(*) FROM campaign_signups WHERE campaign_id = c.id) AS signups
      FROM campaigns c JOIN users u ON u.id = c.organizer_id WHERE c.removed = 0 ORDER BY c.starts_at DESC`),
    shortages: await db.all(`SELECT a.id, a.groups, a.level, a.note, a.created_at, a.expires_at, u.name AS org_name, o.city
      FROM shortage_alerts a JOIN users u ON u.id = a.org_id JOIN organizations o ON o.user_id = a.org_id
      WHERE a.cancelled = 0 AND a.expires_at > datetime('now') ORDER BY a.level = 'critical' DESC, a.id DESC`),
    audit: await db.all(`SELECT a.action, a.details, a.created_at, u.name AS actor, u.role
      FROM audit_log a LEFT JOIN users u ON u.id = a.actor_id ORDER BY a.id DESC LIMIT 100`),
    users: await db.all(`
      SELECT u.id, u.name, u.email, u.phone, u.role, u.status, u.email_verified, u.reviewed, u.created_at,
             d.blood_group, d.city, d.last_donation, o.type AS org_type, o.city AS org_city, o.approved AS org_approved,
             CASE WHEN d.id IS NULL THEN NULL WHEN ${ELIGIBLE.replaceAll('last_donation', 'd.last_donation')} THEN 1 ELSE 0 END AS eligible
      FROM users u LEFT JOIN donors d ON d.user_id = u.id LEFT JOIN organizations o ON o.user_id = u.id
      ORDER BY u.id DESC`),
    requests: await db.all(`
      SELECT r.id, r.patient, r.blood_group, r.city, r.hospital, r.phone, r.fulfilled, r.cancelled, r.created_at,
             r.units, r.urgency, r.verification, r.verify_note, r.support_info,
             u.name AS owner,
             (SELECT COUNT(*) FROM responses WHERE request_id = r.id AND status = 'accepted') AS accepted
      FROM requests r LEFT JOIN users u ON u.id = r.user_id ORDER BY r.verification = 'pending' AND r.cancelled = 0 DESC, r.id DESC`),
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
  await audit(req.user.id, status === 'active' ? 'account activated' : 'account suspended', `${user.name} (${user.email})`);
  res.json({ ok: true });
});

// Mark a donor account as checked by an administrator
router.put('/users/:id/review', async (req, res) => {
  const user = await findUser(req.params.id);
  await db.run('UPDATE users SET reviewed = 1 WHERE id = ?', user.id);
  await notify(user.id, 'Your account was reviewed by a LifeLine administrator.');
  await audit(req.user.id, 'account reviewed', `${user.name} (${user.email})`);
  res.json({ ok: true });
});

// Close or reopen a complaint
router.put('/reports/:id', async (req, res) => {
  const status = req.body?.status;
  if (!['open', 'resolved'].includes(status)) v.fail('Status must be open or resolved.');
  const r = await db.run('UPDATE reports SET status = ? WHERE id = ?', status, v.id(req.params.id, 'report id'));
  if (!r.changes) v.fail('Report not found.', 404);
  await audit(req.user.id, `report ${status}`, `report #${req.params.id}`);
  res.json({ ok: true });
});

// Verify or reject a blood request (separate from fulfilled / cancelled). The note is shown to the requester.
router.put('/requests/:id/verify', async (req, res) => {
  const status = v.oneOf(req.body?.status, ['verified', 'pending', 'rejected'], 'verification status');
  const note = req.body?.note ? v.text(req.body.note, 3, 200, 'Note') : null;
  if (status === 'rejected' && !note) v.fail('Please give a reason when rejecting a request.');
  const r = await db.get('SELECT id, user_id, patient FROM requests WHERE id = ?', v.id(req.params.id, 'request id'));
  if (!r) v.fail('Request not found.', 404);
  await db.run('UPDATE requests SET verification = ?, verify_note = ? WHERE id = ?', status, note, r.id);
  const label = { verified: 'Verified by an administrator', pending: 'Set back to pending verification', rejected: 'Rejected by an administrator' }[status];
  await logEvent(r.id, req.user.id, label + (note ? `: ${note}` : ''));
  await notify(r.user_id, `Your request for ${r.patient}: ${label.toLowerCase()}${note ? ` (${note})` : ''}.`);
  await audit(req.user.id, `request ${status}`, `#${r.id} ${r.patient}`);
  res.json({ ok: true });
});

// Approve (or un-approve) a hospital / blood bank account
router.put('/orgs/:id/approve', async (req, res) => {
  if (typeof req.body?.approved !== 'boolean') v.fail('approved must be true or false.');
  const u = await db.get(`SELECT u.id, u.name FROM users u JOIN organizations o ON o.user_id = u.id WHERE u.id = ?`, v.id(req.params.id, 'user id'));
  if (!u) v.fail('Organization not found.', 404);
  await db.run('UPDATE organizations SET approved = ? WHERE user_id = ?', req.body.approved ? 1 : 0, u.id);
  await notify(u.id, req.body.approved ? 'Your organization was approved. Hospital tools are now open.' : 'Your organization approval was withdrawn by an administrator.');
  await audit(req.user.id, req.body.approved ? 'organization approved' : 'organization unapproved', u.name);
  res.json({ ok: true });
});

module.exports = router;
