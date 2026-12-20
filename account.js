// ===== ACCOUNTS: register, login, passwords, email verification, dashboards =====
const express = require('express');
const { db, ELIGIBLE, today, sha256, randomCode, recordDonation, notify, sendEmail, transaction } = require('./db');
const v = require('./validate');
const { hashPassword, checkPassword, startSession, endSession, requireUser, requireRole, limit, publicUser } = require('./auth');

const router = express.Router();
// Express 4 does not catch errors from async functions by itself
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const siteUrl = (req) => `${req.protocol}://${req.get('host')}`;

// Email verification: store only a hash of the code, "send" the link (see sendEmail in db.js)
function sendVerification(req, user) {
  const code = randomCode();
  db.prepare('UPDATE users SET verify_hash = ?, email_verified = 0 WHERE id = ?').run(sha256(code), user.id);
  const link = `${siteUrl(req)}/#verify=${code}`;
  sendEmail(user.email, 'Verify your LifeLine email', `Hello ${user.name}, open this link to verify your email: ${link}`);
  return link;
}

// The donor profile that belongs to an account (with eligibility worked out by the server)
const donorOf = (userId) => db.prepare(`
  SELECT id, name, blood_group, city, phone, last_donation, available,
         CASE WHEN ${ELIGIBLE} THEN 1 ELSE 0 END AS eligible,
         date(last_donation, '+90 days') AS next_date
  FROM donors WHERE user_id = ?`).get(userId);

// ---------- register ----------
router.post('/auth/register', limit('register', 20, 60), wrap(async (req, res) => {
  const b = req.body || {};
  // Only donor or requester can be chosen here. Admin rights are given on the server only.
  if (!['donor', 'requester'].includes(b.role)) v.fail('Please choose an account type: donor or requester.');
  const role = b.role;
  const name = v.name(b.name, 'Full name');
  const email = v.email(b.email);
  const phone = v.phone(b.phone);
  v.password(b.password, b.confirm);
  let donor = null;
  if (role === 'donor') {
    donor = { group: v.group(b.blood_group), city: v.city(b.city),
              last: v.pastDate(b.last_donation, today(), { optional: true, label: 'Last donation date' }) };
  }

  if (db.prepare('SELECT 1 FROM users WHERE email = ?').get(email)) v.fail('An account with this email already exists. Try logging in.', 409);
  if (db.prepare('SELECT 1 FROM users WHERE phone = ?').get(phone)) v.fail('An account with this phone number already exists.', 409);
  // An old donor record (from before accounts existed) with the same phone is taken over, not duplicated
  const oldDonor = role === 'donor' ? db.prepare('SELECT * FROM donors WHERE phone = ?').get(phone) : null;
  if (oldDonor && oldDonor.user_id) v.fail('A donor with this phone number is already registered.', 409);

  const hash = await hashPassword(b.password);
  const user = transaction(() => {
    const id = Number(db.prepare('INSERT INTO users (name, email, phone, password_hash, role) VALUES (?,?,?,?,?)')
      .run(name, email, phone, hash, role).lastInsertRowid);
    if (role === 'donor') {
      let donorId;
      if (oldDonor) {
        donorId = oldDonor.id;
        db.prepare('UPDATE donors SET user_id = ?, name = ?, blood_group = ?, city = ? WHERE id = ?')
          .run(id, name, donor.group, donor.city, donorId);
      } else {
        donorId = Number(db.prepare('INSERT INTO donors (name, blood_group, city, phone, user_id) VALUES (?,?,?,?,?)')
          .run(name, donor.group, donor.city, phone, id).lastInsertRowid);
      }
      if (donor.last) recordDonation(donorId, donor.last);
    }
    notify(id, 'Welcome to LifeLine! Please verify your email address.');
    return db.prepare('SELECT * FROM users WHERE id = ?').get(id);
  });

  const link = sendVerification(req, user);
  startSession(req, res, user);
  // No mail server in this project: the verification link is also returned so it can be opened in the demo
  res.status(201).json({ ok: true, user: publicUser(user), demo_verify_link: link });
}));

// ---------- login / logout ----------
router.post('/auth/login',
  limit('login', 10, 15, (req) => `${req.ip}:${String(req.body?.email || '').toLowerCase()}`),  // per account
  limit('login_ip', 50, 15),                                                                     // per visitor
  wrap(async (req, res) => {
    const b = req.body || {};
    const email = typeof b.email === 'string' ? b.email.trim().toLowerCase().slice(0, 254) : '';
    const user = email ? db.prepare('SELECT * FROM users WHERE email = ?').get(email) : null;
    const ok = await checkPassword(typeof b.password === 'string' ? b.password.slice(0, 100) : '', user?.password_hash);
    // Same message whether the email or the password is wrong, so accounts cannot be discovered
    if (!user || !ok) return res.status(401).json({ error: 'Email or password is incorrect.' });
    if (user.status !== 'active') return res.status(403).json({ error: 'This account is suspended. Please contact LifeLine support.' });
    startSession(req, res, user);
    res.json({ ok: true, user: publicUser(user) });
  }));

router.post('/auth/logout', (req, res) => { endSession(res); res.json({ ok: true }); });

router.get('/auth/me', (req, res) => res.json({ user: publicUser(req.user) }));

// ---------- email verification ----------
router.post('/auth/verify', limit('verify', 20, 15), (req, res) => {
  const code = typeof req.body?.token === 'string' ? req.body.token : '';
  if (!/^[a-f0-9]{64}$/.test(code)) v.fail('This verification link is not valid.');
  const user = db.prepare('SELECT id FROM users WHERE verify_hash = ?').get(sha256(code));
  if (!user) v.fail('This verification link is not valid or was already used.');
  db.prepare('UPDATE users SET email_verified = 1, verify_hash = NULL WHERE id = ?').run(user.id);
  res.json({ ok: true });
});

router.post('/auth/resend-verification', requireUser, limit('resend', 5, 15), (req, res) => {
  if (req.user.email_verified) return res.json({ ok: true, already: true });
  res.json({ ok: true, demo_verify_link: sendVerification(req, req.user) });
});

// ---------- forgotten password ----------
// Always the same answer, so nobody can test which emails have accounts.
// The reset link is only "emailed" (server log + admin outbox), never shown to whoever asked.
router.post('/auth/forgot', limit('forgot', 5, 15), (req, res) => {
  let email = '';
  try { email = v.email(req.body?.email); } catch (e) { /* same answer below */ }
  const user = email && db.prepare(`SELECT * FROM users WHERE email = ? AND status = 'active'`).get(email);
  if (user) {
    const code = randomCode();
    db.prepare(`UPDATE users SET reset_hash = ?, reset_expires = datetime('now', '+1 hour') WHERE id = ?`).run(sha256(code), user.id);
    sendEmail(user.email, 'Reset your LifeLine password', `Open this link within 1 hour to choose a new password: ${siteUrl(req)}/#reset=${code}`);
  }
  res.json({ ok: true, message: 'If an account exists for that email, a reset link has been sent.' });
});

router.post('/auth/reset', limit('reset', 10, 15), wrap(async (req, res) => {
  const b = req.body || {};
  const code = typeof b.token === 'string' ? b.token : '';
  const user = /^[a-f0-9]{64}$/.test(code) &&
    db.prepare(`SELECT * FROM users WHERE reset_hash = ? AND reset_expires > datetime('now')`).get(sha256(code));
  if (!user) v.fail('This reset link is not valid or has expired. Please ask for a new one.');
  v.password(b.password, b.confirm, 'New password');
  // token_version + 1 logs out every old session
  db.prepare(`UPDATE users SET password_hash = ?, reset_hash = NULL, reset_expires = NULL,
              token_version = token_version + 1 WHERE id = ?`).run(await hashPassword(b.password), user.id);
  res.json({ ok: true });
}));

// ---------- change password (logged in) ----------
router.post('/auth/password', requireUser, limit('password', 10, 15), wrap(async (req, res) => {
  const b = req.body || {};
  if (!(await checkPassword(typeof b.current === 'string' ? b.current : '', req.user.password_hash)))
    v.fail('Your current password is incorrect.');
  v.password(b.password, b.confirm, 'New password');
  if (b.password === b.current) v.fail('The new password must be different from the current one.');
  db.prepare('UPDATE users SET password_hash = ?, token_version = token_version + 1 WHERE id = ?')
    .run(await hashPassword(b.password), req.user.id);
  startSession(req, res, db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id));   // stay logged in here
  res.json({ ok: true });
}));

// ---------- edit own profile ----------
router.put('/me/profile', requireUser, (req, res) => {
  const b = req.body || {};
  const u = req.user;
  const name = v.name(b.name, 'Full name');
  const email = v.email(b.email);
  const phone = u.role === 'admin' && !b.phone ? null : v.phone(b.phone);
  if (db.prepare('SELECT 1 FROM users WHERE email = ? AND id != ?').get(email, u.id)) v.fail('Another account already uses this email.', 409);
  if (phone && db.prepare('SELECT 1 FROM users WHERE phone = ? AND id != ?').get(phone, u.id)) v.fail('Another account already uses this phone number.', 409);

  let donorFields = null;
  if (u.role === 'donor') {
    donorFields = { group: v.group(b.blood_group), city: v.city(b.city) };
    if (db.prepare('SELECT 1 FROM donors WHERE phone = ? AND (user_id IS NULL OR user_id != ?)').get(phone, u.id))
      v.fail('Another donor already uses this phone number.', 409);
  }
  transaction(() => {
    db.prepare('UPDATE users SET name = ?, email = ?, phone = ? WHERE id = ?').run(name, email, phone, u.id);
    if (donorFields) db.prepare('UPDATE donors SET name = ?, phone = ?, blood_group = ?, city = ? WHERE user_id = ?')
      .run(name, phone, donorFields.group, donorFields.city, u.id);
  });
  const changedEmail = email !== u.email;
  const link = changedEmail ? sendVerification(req, { ...u, email, name }) : undefined;
  if (changedEmail) startSession(req, res, { ...u, email });     // the login cookie is tied to the email
  res.json({ ok: true, email_changed: changedEmail, demo_verify_link: link });
});

// ---------- donor only ----------
// Pause or resume showing up in search (e.g. while ill). The 90-day rule still applies.
router.put('/me/availability', requireRole('donor'), (req, res) => {
  if (typeof req.body?.available !== 'boolean') v.fail('available must be true or false.');
  db.prepare('UPDATE donors SET available = ? WHERE user_id = ?').run(req.body.available ? 1 : 0, req.user.id);
  res.json({ ok: true });
});

// Add a donation to your history. last_donation and eligibility are recalculated by the server.
router.post('/me/donations', requireRole('donor'), (req, res) => {
  const date = v.pastDate(req.body?.date, today(), { label: 'Donation date' });
  const donor = donorOf(req.user.id);
  if (!donor) v.fail('Donor profile not found.', 404);
  recordDonation(donor.id, date);
  res.status(201).json({ ok: true });
});

// Accept or decline a blood request you can give to
router.post('/requests/:id/respond', requireRole('donor'), (req, res) => {
  const status = req.body?.status;
  if (!['accepted', 'declined'].includes(status)) v.fail('Answer must be accepted or declined.');
  const r = db.prepare('SELECT * FROM requests WHERE id = ?').get(v.id(req.params.id, 'request id'));
  if (!r) v.fail('Request not found.', 404);
  if (r.fulfilled || r.cancelled) v.fail('This request is no longer open.');
  const donor = donorOf(req.user.id);
  if (!donor) v.fail('Donor profile not found.', 404);
  if (!v.COMPAT[r.blood_group].includes(donor.blood_group)) v.fail(`Your blood group (${donor.blood_group}) cannot be given to a ${r.blood_group} patient.`);
  if (status === 'accepted' && !donor.eligible) v.fail('You donated less than 90 days ago, so you cannot accept yet.');

  db.prepare(`INSERT INTO responses (request_id, donor_id, status) VALUES (?, ?, ?)
              ON CONFLICT (request_id, donor_id) DO UPDATE SET status = excluded.status, updated_at = CURRENT_TIMESTAMP`)
    .run(r.id, donor.id, status);
  if (status === 'accepted') notify(r.user_id, `${donor.name} (${donor.blood_group}) can donate for ${r.patient}. Call ${donor.phone}.`);
  res.json({ ok: true });
});

// ---------- notifications ----------
router.post('/me/notifications/read', requireUser, (req, res) => {
  db.prepare('UPDATE notifications SET is_read = 1 WHERE user_id = ?').run(req.user.id);
  res.json({ ok: true });
});

// ---------- dashboard: everything for the logged-in user in one call ----------
router.get('/me/dashboard', requireUser, (req, res) => {
  const u = req.user;
  const out = {
    user: publicUser(u),
    notifications: db.prepare('SELECT id, message, is_read, created_at FROM notifications WHERE user_id = ? ORDER BY id DESC LIMIT 20').all(u.id),
  };

  if (u.role === 'donor') {
    const donor = donorOf(u.id);
    out.donor = donor;
    out.donations = donor ? db.prepare('SELECT date FROM donations WHERE donor_id = ? ORDER BY date DESC').all(donor.id) : [];
    if (donor) {
      // Open requests in my city whose patient can receive my blood group
      const groups = Object.keys(v.COMPAT).filter((g) => v.COMPAT[g].includes(donor.blood_group));
      out.incoming = db.prepare(`
        SELECT r.id, r.patient, r.blood_group, r.city, r.hospital, r.phone, r.note, r.created_at, s.status AS my_response
        FROM requests r LEFT JOIN responses s ON s.request_id = r.id AND s.donor_id = ?
        WHERE r.fulfilled = 0 AND r.cancelled = 0 AND r.city = ? AND r.blood_group IN (${groups.map(() => '?').join(',')})
        ORDER BY r.id DESC`).all(donor.id, donor.city, ...groups);
      out.responses = db.prepare(`
        SELECT s.status, s.updated_at, r.id, r.patient, r.blood_group, r.city, r.hospital, r.fulfilled, r.cancelled
        FROM responses s JOIN requests r ON r.id = s.request_id
        WHERE s.donor_id = ? ORDER BY s.updated_at DESC`).all(donor.id);
    }
  }

  if (u.role === 'requester') {
    const requests = db.prepare('SELECT * FROM requests WHERE user_id = ? ORDER BY id DESC').all(u.id);
    const answers = db.prepare(`SELECT s.status, s.updated_at, d.name, d.blood_group, d.phone
      FROM responses s JOIN donors d ON d.id = s.donor_id WHERE s.request_id = ? ORDER BY s.updated_at DESC`);
    out.requests = requests.map(({ user_id, ...r }) => {
      const list = answers.all(r.id);
      return { ...r, accepted: list.filter((a) => a.status === 'accepted'), declined: list.filter((a) => a.status === 'declined').length };
    });
  }
  res.json(out);
});

module.exports = router;
