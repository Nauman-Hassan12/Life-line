// FILE: account.js  -  sign up, log in, passwords and dashboards (backend routes)
// -----------------------------------------------------------------------------
// What this file contains (each route and the button that uses it):
//   - POST /api/auth/register  -> "Create account" button on the Sign up page (donor or requester)
//   - POST /api/auth/login     -> "Log in" button
//   - POST /api/auth/logout    -> "Log out" button in the top bar
//   - GET  /api/auth/me        -> checks who is logged in when the page opens
//   - POST /api/auth/verify    -> opening the "verify your email" link
//   - POST /api/auth/resend-verification -> "Send the link again" button on the dashboard
//   - POST /api/auth/forgot    -> "Send reset link" button (Forgot password?)
//   - POST /api/auth/reset     -> "Save new password" button (from the reset link)
//   - POST /api/auth/password  -> "Change password" form on the dashboard
//   - PUT  /api/me/profile     -> "Edit profile" form on the dashboard
//   - PUT  /api/me/availability -> donor's "Pause / Resume" availability button
//   - POST /api/me/donations   -> donor's "Add donation" form
//   - POST /api/requests/:id/respond -> donor's "I can donate" / "Decline" buttons
//   - POST /api/me/notifications/read -> "Mark all read" button
//   - POST /api/me/mode, /me/enable-requester, /me/enable-donor -> the top-bar menu: switch donor / requester
//     mode, "Also request blood", "Also become a donor" (one account, two modes)
//   - GET  /api/me/profile     -> the My profile page (own data only)
//   - PUT  /api/requests/:id/responses/:donorId/confirm -> requester's "Confirm donor" button
//   - GET  /api/me/dashboard   -> all data for the donor or requester dashboard (donor: eligibility reminder,
//     appointments, verified donations; requester: saved donors, recent searches, verification status)
//   Sign up also accepts role 'hospital' (organization type, city, address; waits for admin approval).
const express = require('express');
const { db, ELIGIBLE, AGE_OK, today, sha256, randomCode, recordDonation, notify, sendEmail, transaction, logEvent } = require('./db');
const v = require('./validate');
const { hashPassword, checkPassword, startSession, endSession, requireUser, requireRole, limit, publicUser } = require('./auth');

const router = express.Router();
const siteUrl = (req) => `${req.protocol}://${req.get('host')}`;

// Email verification: store only a hash of the code, "send" the link (see sendEmail in db.js)
async function sendVerification(req, user) {
  const code = randomCode();
  await db.run('UPDATE users SET verify_hash = ?, email_verified = 0 WHERE id = ?', sha256(code), user.id);
  const link = `${siteUrl(req)}/#verify=${code}`;
  await sendEmail(user.email, 'Verify your LifeLine email', `Hello ${user.name}, open this link to verify your email: ${link}`);
  return link;
}

// The donor profile that belongs to an account (with eligibility worked out by the server)
// age_status: 'ok' | 'missing' | 'too_young' | 'aged_out'. can_donate = right age AND 90 days passed.
async function donorOf(userId) {
  const d = await db.get(`
    SELECT id, name, blood_group, city, phone, last_donation, available, reminders, remind_days, reminded_for, date_of_birth, created_at,
           CASE WHEN ${ELIGIBLE} THEN 1 ELSE 0 END AS eligible,
           date(last_donation, '+90 days') AS next_date
    FROM donors WHERE user_id = ?`, userId);
  if (!d) return null;
  const age_status = v.ageStatus(d.date_of_birth, today());
  return { ...d, age_status, can_donate: d.eligible === 1 && age_status === 'ok' };
}

// Personal accounts can hold two modes: donor (has a donor profile) and requester (can_request).
// users.role is the ACTIVE mode, so every requireRole('donor' / 'requester') check follows the mode.
async function modesOf(u) {
  if (!['donor', 'requester'].includes(u.role)) return null;
  const donor = !!(await db.get('SELECT id FROM donors WHERE user_id = ?', u.id));
  return { donor, requester: u.role === 'requester' || !!u.can_request };
}
const userJson = async (u) => u && ({ ...publicUser(u), modes: await modesOf(u) });
// Donor tools that belong to the profile, not the active mode (pause alerts, certificate, profile editing)
async function ownDonor(req) {
  const d = await donorOf(req.user.id);
  if (!d) v.fail('You do not have a donor profile.', 403);
  return d;
}
const AGE_CHECK_MSG = { missing: 'Please add your date of birth to your profile first.', too_young: v.AGE_ERROR, aged_out: v.AGE_ERROR };

// ---------- register ----------
router.post('/auth/register', limit('register', 20, 60), async (req, res) => {
  const b = req.body || {};
  // Only donor or requester can be chosen here. Admin rights are given on the server only.
  if (!['donor', 'requester', 'hospital'].includes(b.role)) v.fail('Please choose an account type: donor, requester or hospital.');
  const role = b.role;
  const name = v.name(b.name, 'Full name');
  const email = v.email(b.email);
  const phone = v.phone(b.phone);
  v.password(b.password, b.confirm);
  // Hospitals / blood banks: they can only use hospital tools after an administrator approves them
  const org = role === 'hospital' ? {
    type: v.oneOf(b.org_type, ['hospital', 'blood_bank'], 'organization type'),
    city: v.city(b.city), address: v.text(b.address, 5, 120, 'Address'),
  } : null;
  let donor = null;
  if (role === 'donor') {
    donor = { group: v.group(b.blood_group), city: v.city(b.city), dob: v.dateOfBirth(b.date_of_birth, today()),
              last: v.pastDate(b.last_donation, today(), { optional: true, label: 'Last donation date' }) };
  }

  if (await db.get('SELECT id FROM users WHERE email = ?', email)) v.fail('An account with this email already exists. Try logging in.', 409);
  if (await db.get('SELECT id FROM users WHERE phone = ?', phone)) v.fail('An account with this phone number already exists.', 409);
  // An old donor record (from before accounts existed) with the same phone is taken over, not duplicated
  const oldDonor = role === 'donor' ? await db.get('SELECT * FROM donors WHERE phone = ?', phone) : null;
  if (oldDonor && oldDonor.user_id) v.fail('A donor with this phone number is already registered.', 409);

  const hash = await hashPassword(b.password);
  const user = await transaction(async (q) => {
    const id = (await q.run('INSERT INTO users (name, email, phone, password_hash, role, can_request) VALUES (?,?,?,?,?,?)',
      name, email, phone, hash, role, role === 'requester' ? 1 : 0)).lastInsertRowid;
    if (role === 'donor') {
      let donorId;
      if (oldDonor) {
        donorId = oldDonor.id;
        await q.run('UPDATE donors SET user_id = ?, name = ?, blood_group = ?, city = ?, date_of_birth = ? WHERE id = ?',
          id, name, donor.group, donor.city, donor.dob, donorId);
      } else {
        donorId = (await q.run('INSERT INTO donors (name, blood_group, city, phone, user_id, date_of_birth) VALUES (?,?,?,?,?,?)',
          name, donor.group, donor.city, phone, id, donor.dob)).lastInsertRowid;
      }
      if (donor.last) await recordDonation(donorId, donor.last, q);
    }
    if (org) await q.run('INSERT INTO organizations (user_id, type, city, address) VALUES (?, ?, ?, ?)', id, org.type, org.city, org.address);
    await notify(id, 'Welcome to LifeLine! Please verify your email address.', q);
    return q.get('SELECT * FROM users WHERE id = ?', id);
  });

  const link = await sendVerification(req, user);
  startSession(req, res, user);
  // No mail server in this project: the verification link is also returned so it can be opened in the demo
  res.status(201).json({ ok: true, user: await userJson(user), demo_verify_link: link });
});

// ---------- login / logout ----------
router.post('/auth/login',
  limit('login', 10, 15, (req) => `${req.ip}:${String(req.body?.email || '').toLowerCase()}`),  // per account
  limit('login_ip', 50, 15),                                                                     // per visitor
  async (req, res) => {
    const b = req.body || {};
    const email = typeof b.email === 'string' ? b.email.trim().toLowerCase().slice(0, 254) : '';
    const user = email ? await db.get('SELECT * FROM users WHERE email = ?', email) : null;
    const ok = await checkPassword(typeof b.password === 'string' ? b.password.slice(0, 100) : '', user?.password_hash);
    // Same message whether the email or the password is wrong, so accounts cannot be discovered
    if (!user || !ok) return res.status(401).json({ error: 'Email or password is incorrect.' });
    if (user.status !== 'active') return res.status(403).json({ error: 'This account is suspended. Please contact LifeLine support.' });
    startSession(req, res, user);
    res.json({ ok: true, user: await userJson(user) });
  });

router.post('/auth/logout', (req, res) => { endSession(res); res.json({ ok: true }); });

router.get('/auth/me', async (req, res) => res.json({ user: await userJson(req.user) }));

// ---------- email verification ----------
router.post('/auth/verify', limit('verify', 20, 15), async (req, res) => {
  const code = typeof req.body?.token === 'string' ? req.body.token : '';
  if (!/^[a-f0-9]{64}$/.test(code)) v.fail('This verification link is not valid.');
  const user = await db.get('SELECT id FROM users WHERE verify_hash = ?', sha256(code));
  if (!user) v.fail('This verification link is not valid or was already used.');
  await db.run('UPDATE users SET email_verified = 1, verify_hash = NULL WHERE id = ?', user.id);
  res.json({ ok: true });
});

router.post('/auth/resend-verification', requireUser, limit('resend', 5, 15), async (req, res) => {
  if (req.user.email_verified) return res.json({ ok: true, already: true });
  res.json({ ok: true, demo_verify_link: await sendVerification(req, req.user) });
});

// ---------- forgotten password ----------
// Always the same answer, so nobody can test which emails have accounts.
// The reset link is only "emailed" (server log + admin outbox), never shown to whoever asked.
router.post('/auth/forgot', limit('forgot', 5, 15), async (req, res) => {
  let email = '';
  try { email = v.email(req.body?.email); } catch (e) { /* same answer below */ }
  const user = email && await db.get(`SELECT * FROM users WHERE email = ? AND status = 'active'`, email);
  if (user) {
    const code = randomCode();
    await db.run(`UPDATE users SET reset_hash = ?, reset_expires = datetime('now', '+1 hour') WHERE id = ?`, sha256(code), user.id);
    await sendEmail(user.email, 'Reset your LifeLine password', `Open this link within 1 hour to choose a new password: ${siteUrl(req)}/#reset=${code}`);
  }
  res.json({ ok: true, message: 'If an account exists for that email, a reset link has been sent.' });
});

router.post('/auth/reset', limit('reset', 10, 15), async (req, res) => {
  const b = req.body || {};
  const code = typeof b.token === 'string' ? b.token : '';
  const user = /^[a-f0-9]{64}$/.test(code) &&
    await db.get(`SELECT * FROM users WHERE reset_hash = ? AND reset_expires > datetime('now')`, sha256(code));
  if (!user) v.fail('This reset link is not valid or has expired. Please ask for a new one.');
  v.password(b.password, b.confirm, 'New password');
  // token_version + 1 logs out every old session
  await db.run(`UPDATE users SET password_hash = ?, reset_hash = NULL, reset_expires = NULL,
              token_version = token_version + 1 WHERE id = ?`, await hashPassword(b.password), user.id);
  res.json({ ok: true });
});

// ---------- change password (logged in) ----------
router.post('/auth/password', requireUser, limit('password', 10, 15), async (req, res) => {
  const b = req.body || {};
  if (!(await checkPassword(typeof b.current === 'string' ? b.current : '', req.user.password_hash)))
    v.fail('Your current password is incorrect.');
  v.password(b.password, b.confirm, 'New password');
  if (b.password === b.current) v.fail('The new password must be different from the current one.');
  await db.run('UPDATE users SET password_hash = ?, token_version = token_version + 1 WHERE id = ?',
    await hashPassword(b.password), req.user.id);
  startSession(req, res, await db.get('SELECT * FROM users WHERE id = ?', req.user.id));   // stay logged in here
  res.json({ ok: true });
});

// ---------- edit own profile ----------
router.put('/me/profile', requireUser, async (req, res) => {
  const b = req.body || {};
  const u = req.user;
  const name = v.name(b.name, 'Full name');
  const email = v.email(b.email);
  const phone = u.role === 'admin' && !b.phone ? null : v.phone(b.phone);
  if (await db.get('SELECT id FROM users WHERE email = ? AND id != ?', email, u.id)) v.fail('Another account already uses this email.', 409);
  if (phone && await db.get('SELECT id FROM users WHERE phone = ? AND id != ?', phone, u.id)) v.fail('Another account already uses this phone number.', 409);

  let donorFields = null;
  const myDonor = await donorOf(u.id);
  if (myDonor) {
    donorFields = { group: v.group(b.blood_group), city: v.city(b.city), dob: v.dateOfBirth(b.date_of_birth, today(), myDonor.date_of_birth) };
    if (await db.get('SELECT id FROM donors WHERE phone = ? AND (user_id IS NULL OR user_id != ?)', phone, u.id))
      v.fail('Another donor already uses this phone number.', 409);
  }
  await transaction(async (q) => {
    await q.run('UPDATE users SET name = ?, email = ?, phone = ? WHERE id = ?', name, email, phone, u.id);
    if (donorFields) await q.run('UPDATE donors SET name = ?, phone = ?, blood_group = ?, city = ?, date_of_birth = ? WHERE user_id = ?',
      name, phone, donorFields.group, donorFields.city, donorFields.dob, u.id);
  });
  const changedEmail = email !== u.email;
  const link = changedEmail ? await sendVerification(req, { ...u, email, name }) : undefined;
  if (changedEmail) startSession(req, res, { ...u, email });     // the login cookie is tied to the email
  res.json({ ok: true, email_changed: changedEmail, demo_verify_link: link });
});

// ---------- donor only ----------
// Pause or resume showing up in search (e.g. while ill). The 90-day rule still applies.
router.put('/me/availability', requireUser, async (req, res) => {
  if (typeof req.body?.available !== 'boolean') v.fail('available must be true or false.');
  await ownDonor(req);
  await db.run('UPDATE donors SET available = ? WHERE user_id = ?', req.body.available ? 1 : 0, req.user.id);
  res.json({ ok: true });
});

// Add a donation to your history. last_donation and eligibility are recalculated by the server.
router.post('/me/donations', requireRole('donor'), async (req, res) => {
  const date = v.pastDate(req.body?.date, today(), { label: 'Donation date' });
  const donor = await donorOf(req.user.id);
  if (!donor) v.fail('Donor profile not found.', 404);
  await recordDonation(donor.id, date);
  res.status(201).json({ ok: true });
});

// Accept or decline a blood request you can give to
router.post('/requests/:id/respond', requireRole('donor'), async (req, res) => {
  const status = req.body?.status;
  if (!['accepted', 'declined'].includes(status)) v.fail('Answer must be accepted or declined.');
  const r = await db.get('SELECT * FROM requests WHERE id = ?', v.id(req.params.id, 'request id'));
  if (!r) v.fail('Request not found.', 404);
  if (r.fulfilled || r.cancelled || r.verification === 'rejected') v.fail('This request is no longer open.');
  // one account can be donor and requester: nobody may answer their own request
  if (r.user_id === req.user.id) v.fail('You cannot respond to your own request.', 403);
  const donor = await donorOf(req.user.id);
  if (!donor) v.fail('Donor profile not found.', 404);
  if (!v.COMPAT[r.blood_group].includes(donor.blood_group)) v.fail(`Your blood group (${donor.blood_group}) cannot be given to a ${r.blood_group} patient.`);
  if (status === 'accepted' && donor.age_status !== 'ok') v.fail(AGE_CHECK_MSG[donor.age_status]);
  if (status === 'accepted' && !donor.eligible) v.fail('You donated less than 90 days ago, so you cannot accept yet.');

  // answering again resets a confirmation (a donor who declines is no longer the confirmed donor)
  await db.run(`INSERT INTO responses (request_id, donor_id, status) VALUES (?, ?, ?)
              ON CONFLICT (request_id, donor_id) DO UPDATE SET status = excluded.status, updated_at = CURRENT_TIMESTAMP,
              confirmed_at = CASE WHEN excluded.status = 'accepted' THEN confirmed_at ELSE NULL END`,
    r.id, donor.id, status);
  await logEvent(r.id, req.user.id, `Donor ${donor.name} (${donor.blood_group}) ${status === 'accepted' ? 'can donate' : 'declined'}`);
  if (status === 'accepted') await notify(r.user_id, `${donor.name} (${donor.blood_group}) can donate for ${r.patient}. Call ${donor.phone}.`);
  res.json({ ok: true });
});

// The requester confirms a donor who said "I can donate". Only then does the donor get the contact number.
router.put('/requests/:id/responses/:donorId/confirm', requireUser, async (req, res) => {
  const r = await db.get('SELECT * FROM requests WHERE id = ?', v.id(req.params.id, 'request id'));
  if (!r) v.fail('Request not found.', 404);
  if (r.user_id !== req.user.id) v.fail('Only the person who posted this request can confirm a donor.', 403);
  if (r.fulfilled || r.cancelled) v.fail('This request is no longer open.');
  const s = await db.get(`SELECT s.status, s.confirmed_at, d.name, d.user_id FROM responses s JOIN donors d ON d.id = s.donor_id
    WHERE s.request_id = ? AND s.donor_id = ?`, r.id, v.id(req.params.donorId, 'donor id'));
  if (!s || s.status !== 'accepted') v.fail('This donor has not said they can donate.', 404);
  if (!s.confirmed_at) {
    await db.run('UPDATE responses SET confirmed_at = CURRENT_TIMESTAMP WHERE request_id = ? AND donor_id = ?', r.id, req.params.donorId);
    await logEvent(r.id, req.user.id, `Donor ${s.name} confirmed by the requester`);
    if (s.user_id) await notify(s.user_id, `Confirmed: please donate for ${r.patient} at ${r.hospital}, ${r.city}. Contact ${r.phone}.`);
  }
  res.json({ ok: true });
});

// ---------- one account, two modes ----------
// Switch the active mode. Only modes this account really has can be chosen (never admin / hospital).
router.post('/me/mode', requireUser, async (req, res) => {
  const mode = v.oneOf(req.body?.mode, ['donor', 'requester'], 'mode');
  const modes = await modesOf(req.user);
  if (!modes) v.fail('This account type cannot switch modes.', 403);
  if (!modes[mode]) v.fail(mode === 'donor' ? 'Please create your donor profile first.' : 'Please turn on requester mode first.', 403);
  await db.run('UPDATE users SET role = ? WHERE id = ?', mode, req.user.id);
  res.json({ ok: true, user: await userJson({ ...req.user, role: mode }) });
});

// A donor who also needs blood: one click, same account, email and phone
router.post('/me/enable-requester', requireRole('donor'), async (req, res) => {
  await db.run(`UPDATE users SET can_request = 1, role = 'requester' WHERE id = ?`, req.user.id);
  res.json({ ok: true, user: await userJson({ ...req.user, can_request: 1, role: 'requester' }) });
});

// A requester who wants to donate: adds a donor profile to the same account
router.post('/me/enable-donor', requireRole('requester'), async (req, res) => {
  const b = req.body || {};
  const u = req.user;
  if (await donorOf(u.id)) v.fail('You already have a donor profile.', 409);
  const d = { group: v.group(b.blood_group), city: v.city(b.city), dob: v.dateOfBirth(b.date_of_birth, today()),
              last: v.pastDate(b.last_donation, today(), { optional: true, label: 'Last donation date' }) };
  const old = await db.get('SELECT * FROM donors WHERE phone = ?', u.phone);
  if (old && old.user_id) v.fail('A donor with this phone number is already registered.', 409);
  await transaction(async (q) => {
    let donorId;
    if (old) {               // a donor record from before accounts existed, with the same phone: taken over
      donorId = old.id;
      await q.run('UPDATE donors SET user_id = ?, name = ?, blood_group = ?, city = ?, date_of_birth = ? WHERE id = ?', u.id, u.name, d.group, d.city, d.dob, old.id);
    } else {
      donorId = (await q.run('INSERT INTO donors (name, blood_group, city, phone, user_id, date_of_birth) VALUES (?,?,?,?,?,?)',
        u.name, d.group, d.city, u.phone, u.id, d.dob)).lastInsertRowid;
    }
    if (d.last) await recordDonation(donorId, d.last, q);
    await q.run(`UPDATE users SET role = 'donor', can_request = 1 WHERE id = ?`, u.id);
  });
  res.status(201).json({ ok: true, user: await userJson({ ...u, role: 'donor', can_request: 1 }) });
});

// ---------- my profile page ----------
// Own data only (the date of birth is shown to its owner and nobody else)
router.get('/me/profile', requireUser, async (req, res) => {
  const donor = await donorOf(req.user.id);
  res.json({
    user: await userJson(req.user),
    donor,
    donations: donor ? await db.all(`SELECT d.date, u.name AS verified_by FROM donations d
      LEFT JOIN users u ON u.id = d.verified_by WHERE d.donor_id = ? ORDER BY d.date DESC`, donor.id) : [],
  });
});

// ---------- notifications ----------
router.post('/me/notifications/read', requireUser, async (req, res) => {
  await db.run('UPDATE notifications SET is_read = 1 WHERE user_id = ?', req.user.id);
  res.json({ ok: true });
});

// ---------- dashboard: everything for the logged-in user in one call ----------
router.get('/me/dashboard', requireUser, async (req, res) => {
  const u = req.user;
  // Donation eligibility reminder: uses the same 90-day calculation (next_date). Sent once per date.
  let reminder = null;
  const me = u.role === 'donor' ? await donorOf(u.id) : null;
  if (me?.next_date && me.reminders && !me.eligible) {
    const days = Math.round((Date.parse(me.next_date) - Date.parse(today())) / 864e5);
    if (days <= me.remind_days) {
      reminder = { date: me.next_date, days };
      if (me.reminded_for !== me.next_date) {
        await notify(u.id, `Reminder: you can donate blood again from ${me.next_date} (${days} day${days === 1 ? '' : 's'} to go).`);
        await db.run('UPDATE donors SET reminded_for = ? WHERE id = ?', me.next_date, me.id);
      }
    }
  }
  const out = {
    reminder,
    user: await userJson(u),
    notifications: await db.all('SELECT id, message, is_read, created_at FROM notifications WHERE user_id = ? ORDER BY id DESC LIMIT 20', u.id),
  };

  if (u.role === 'donor') {
    const donor = await donorOf(u.id);
    out.donor = donor;
    out.donations = donor ? await db.all(`SELECT d.date, u.name AS verified_by FROM donations d
      LEFT JOIN users u ON u.id = d.verified_by WHERE d.donor_id = ? ORDER BY d.date DESC`, donor.id) : [];
    out.appointments = donor ? await db.all(`SELECT a.id, a.date, a.status, u.name AS org_name, o.city, o.address
      FROM appointments a JOIN users u ON u.id = a.org_id JOIN organizations o ON o.user_id = a.org_id
      WHERE a.donor_id = ? ORDER BY a.date DESC`, donor.id) : [];
    if (donor) {
      // Open requests in my city whose patient can receive my blood group
      const groups = Object.keys(v.COMPAT).filter((g) => v.COMPAT[g].includes(donor.blood_group));
      out.incoming = await db.all(`
        SELECT r.id, r.patient, r.blood_group, r.city, r.hospital, r.phone, r.note, r.units, r.urgency, r.verification, r.created_at,
               s.status AS my_response, s.confirmed_at
        FROM requests r LEFT JOIN responses s ON s.request_id = r.id AND s.donor_id = ?
        WHERE r.fulfilled = 0 AND r.cancelled = 0 AND r.verification != 'rejected' AND r.city = ? AND r.blood_group IN (${groups.map(() => '?').join(',')})
          AND (r.user_id IS NULL OR r.user_id != ?)
        ORDER BY r.id DESC`, donor.id, donor.city, ...groups, u.id);
      // the requester's contact number only after they confirmed this donor
      out.incoming = out.incoming.map(({ phone, ...r }) => (r.confirmed_at ? { ...r, phone } : r));
      out.responses = (await db.all(`
        SELECT s.status, s.updated_at, s.confirmed_at, r.id, r.patient, r.blood_group, r.city, r.hospital, r.phone, r.fulfilled, r.cancelled
        FROM responses s JOIN requests r ON r.id = s.request_id
        WHERE s.donor_id = ? ORDER BY s.updated_at DESC`, donor.id)).map(({ phone, ...r }) => (r.confirmed_at ? { ...r, phone } : r));
      // active hospital shortage alerts in my city that my blood group can help with
      out.shortages = (await db.all(`SELECT a.id, a.groups, a.level, a.note, a.created_at, u.name AS org_name
        FROM shortage_alerts a JOIN users u ON u.id = a.org_id JOIN organizations o ON o.user_id = a.org_id
        WHERE a.cancelled = 0 AND a.expires_at > datetime('now') AND o.city = ? ORDER BY a.level = 'critical' DESC, a.id DESC`, donor.city))
        .filter((a) => a.groups.split(',').some((g) => v.COMPAT[g].includes(donor.blood_group)));
    }
  }

  if (u.role === 'requester') {
    const requests = await db.all('SELECT * FROM requests WHERE user_id = ? ORDER BY id DESC', u.id);
    // all answers to my requests in one query, then grouped per request
    const answers = await db.all(`SELECT s.request_id, s.status, s.updated_at, s.confirmed_at, s.donor_id, d.name, d.blood_group, d.phone
      FROM responses s JOIN donors d ON d.id = s.donor_id JOIN requests r ON r.id = s.request_id
      WHERE r.user_id = ? ORDER BY s.updated_at DESC`, u.id);
    out.requests = requests.map(({ user_id, ...r }) => {
      const list = answers.filter((a) => a.request_id === r.id).map(({ request_id, ...a }) => a);
      return { ...r, accepted: list.filter((a) => a.status === 'accepted'), declined: list.filter((a) => a.status === 'declined').length };
    });
    // Saved donors with their CURRENT status; the phone number is only given while they can donate
    const saved = await db.all(`SELECT d.id, d.name, d.blood_group, d.city, d.phone, d.available,
        CASE WHEN ${ELIGIBLE} AND ${AGE_OK} THEN 1 ELSE 0 END AS eligible, date(d.last_donation, '+90 days') AS next_date,
        CASE WHEN d.user_id IN (SELECT id FROM users WHERE status = 'suspended') THEN 1 ELSE 0 END AS suspended
      FROM saved_donors s JOIN donors d ON d.id = s.donor_id WHERE s.user_id = ? ORDER BY s.created_at DESC`, u.id);
    out.saved = saved.map((d) => {
      const contactable = d.available && d.eligible && !d.suspended;
      return { ...d, contactable: !!contactable, phone: contactable ? d.phone : undefined };
    });
    out.searches = await db.all('SELECT id, blood_group, city, compatible, created_at FROM search_history WHERE user_id = ? ORDER BY id DESC LIMIT 15', u.id);
  }
  res.json(out);
});

module.exports = router;
