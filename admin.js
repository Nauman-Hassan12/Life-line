// ===== ADMINISTRATOR ROUTES (all need an admin account) =====
// Admin rights are never given through the website: only by db.js (ADMIN_EMAIL / ADMIN_PASSWORD).
const express = require('express');
const { db, ELIGIBLE, notify } = require('./db');
const v = require('./validate');
const { requireRole } = require('./auth');

const router = express.Router();
router.use(requireRole('admin'));

// Everything the admin page shows, in one call
router.get('/overview', (req, res) => {
  const count = (sql, ...args) => db.prepare(sql).get(...args).n;
  res.json({
    stats: {
      donors: count('SELECT COUNT(*) AS n FROM donors'),
      donor_accounts: count(`SELECT COUNT(*) AS n FROM users WHERE role = 'donor'`),
      requesters: count(`SELECT COUNT(*) AS n FROM users WHERE role = 'requester'`),
      suspended: count(`SELECT COUNT(*) AS n FROM users WHERE status = 'suspended'`),
      unverified: count(`SELECT COUNT(*) AS n FROM users WHERE email_verified = 0`),
      open_requests: count('SELECT COUNT(*) AS n FROM requests WHERE fulfilled = 0 AND cancelled = 0'),
      fulfilled: count('SELECT COUNT(*) AS n FROM requests WHERE fulfilled = 1'),
      cancelled: count('SELECT COUNT(*) AS n FROM requests WHERE cancelled = 1'),
      donations: count('SELECT COUNT(*) AS n FROM donations'),
      open_reports: count(`SELECT COUNT(*) AS n FROM reports WHERE status = 'open'`),
    },
    users: db.prepare(`
      SELECT u.id, u.name, u.email, u.phone, u.role, u.status, u.email_verified, u.reviewed, u.created_at,
             d.blood_group, d.city, d.last_donation,
             CASE WHEN d.id IS NULL THEN NULL WHEN ${ELIGIBLE.replaceAll('last_donation', 'd.last_donation')} THEN 1 ELSE 0 END AS eligible
      FROM users u LEFT JOIN donors d ON d.user_id = u.id
      ORDER BY u.id DESC`).all(),
    requests: db.prepare(`
      SELECT r.id, r.patient, r.blood_group, r.city, r.hospital, r.phone, r.fulfilled, r.cancelled, r.created_at,
             u.name AS owner,
             (SELECT COUNT(*) FROM responses WHERE request_id = r.id AND status = 'accepted') AS accepted
      FROM requests r LEFT JOIN users u ON u.id = r.user_id ORDER BY r.id DESC`).all(),
    reports: db.prepare(`
      SELECT p.id, p.target_type, p.target_id, p.reason, p.status, p.created_at, u.name AS reporter, u.email AS reporter_email
      FROM reports p JOIN users u ON u.id = p.reporter_id ORDER BY p.status = 'open' DESC, p.id DESC LIMIT 100`).all(),
    outbox: db.prepare('SELECT to_email, subject, body, created_at FROM outbox ORDER BY id DESC LIMIT 20').all(),
  });
});

function findUser(id) {
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(v.id(id, 'user id'));
  if (!user) v.fail('User not found.', 404);
  if (user.role === 'admin') v.fail('Administrator accounts cannot be changed here.', 403);
  return user;
}

// Suspend or re-activate an account. Suspending also logs the user out everywhere.
router.put('/users/:id/status', (req, res) => {
  const status = req.body?.status;
  if (!['active', 'suspended'].includes(status)) v.fail('Status must be active or suspended.');
  const user = findUser(req.params.id);
  db.prepare('UPDATE users SET status = ?, token_version = token_version + 1 WHERE id = ?').run(status, user.id);
  if (status === 'active') notify(user.id, 'Your account was re-activated by an administrator.');
  res.json({ ok: true });
});

// Mark a donor account as checked by an administrator
router.put('/users/:id/review', (req, res) => {
  const user = findUser(req.params.id);
  db.prepare('UPDATE users SET reviewed = 1 WHERE id = ?').run(user.id);
  notify(user.id, 'Your account was reviewed by a LifeLine administrator.');
  res.json({ ok: true });
});

// Close or reopen a complaint
router.put('/reports/:id', (req, res) => {
  const status = req.body?.status;
  if (!['open', 'resolved'].includes(status)) v.fail('Status must be open or resolved.');
  const r = db.prepare('UPDATE reports SET status = ? WHERE id = ?').run(status, v.id(req.params.id, 'report id'));
  if (!r.changes) v.fail('Report not found.', 404);
  res.json({ ok: true });
});

module.exports = router;
