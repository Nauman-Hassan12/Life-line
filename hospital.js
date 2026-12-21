// FILE: hospital.js  -  hospitals / blood banks, donation appointments and campaigns (backend routes)
// ---------------------------------------------------------------------------------------------------
// What this file contains (each route and the button that uses it):
//   Hospitals and blood banks (role 'hospital'; the tools work only after an admin approves the account):
//   - GET  /api/org/dashboard          -> the hospital dashboard (profile, active shortage alerts, appointments)
//   - PUT  /api/org/profile            -> "Save organization details" form
//   - POST /api/org/alerts             -> "Post shortage alert" (groups, Low / Critical, note); alerts matching donors
//   - PUT  /api/org/alerts/:id/cancel  -> "Cancel" on an active alert (alerts end by themselves after 72 hours)
//   - PUT  /api/org/appointments/:id   -> "Donation done" / "Missed" / "Cancel" buttons. "Donation done" is the
//                                         ONLY way a donation becomes verified (by this hospital, never by the donor)
//   Donors:
//   - GET  /api/hospitals              -> list of approved hospitals for the "Book a donation" form
//   - POST /api/appointments           -> "Book appointment" button (donor)
//   - PUT  /api/appointments/:id/cancel -> donor's "Cancel" button on their own appointment
//   Campaigns (Campaigns page):
//   - GET  /api/campaigns              -> every campaign: upcoming, today (active) and completed
//   - POST /api/campaigns              -> "Create campaign" form (admins and approved hospitals)
//   - PUT  /api/campaigns/:id/remove   -> "Remove" button (the organizer or an admin)
//   - POST /api/campaigns/:id/signup   -> donor's "I'm interested" button; PUT .../withdraw to undo
//   - GET  /api/campaigns/:id/signups  -> "Registrations" list (organizer or admin)
//   - PUT  /api/campaigns/:id/signups/:userId/remove -> remove a registration (organizer or admin)
// Every query is limited to the logged-in organization's own rows (org_id = the user's id).

const express = require('express');
const { db, today, recordDonation, notify, audit, SEARCHABLE } = require('./db');
const v = require('./validate');
const { requireUser, requireRole } = require('./auth');

const router = express.Router();

// A shortage alert stays active this long unless the hospital cancels it earlier
const SHORTAGE_ALERT_HOURS = 72;
const ACTIVE_ALERT = `a.cancelled = 0 AND a.expires_at > datetime('now')`;

// Donors must be 18-60 (date of birth on file) before they book a donation or join a campaign
async function ageCheckedDonor(req) {
  const d = await db.get('SELECT id, date_of_birth FROM donors WHERE user_id = ?', req.user.id);
  if (!d) v.fail('Donor profile not found.', 404);
  const age = v.ageStatus(d.date_of_birth, today());
  if (age === 'missing') v.fail('Please add your date of birth to your profile first.');
  if (age !== 'ok') v.fail(v.AGE_ERROR);
  return d;
}

// Hospital account that an administrator has approved (otherwise 403)
async function approvedOrg(req) {
  if (req.user.role !== 'hospital') v.fail('Only hospital and blood bank accounts can do this.', 403);
  const org = await db.get('SELECT * FROM organizations WHERE user_id = ?', req.user.id);
  if (!org?.approved) v.fail('Your organization is waiting for approval by an administrator.', 403);
  return org;
}
async function requireOrg(req, res, next) {
  if (!req.user) return res.status(401).json({ error: 'Please log in first.' });
  req.org = await approvedOrg(req);
  next();
}

// ---------- hospital dashboard + profile ----------
router.get('/org/dashboard', requireRole('hospital'), async (req, res) => {
  const id = req.user.id;
  const org = await db.get('SELECT type, city, address, approved FROM organizations WHERE user_id = ?', id);
  const out = { org };
  if (org?.approved) {
    out.alerts = await db.all(`SELECT a.id, a.groups, a.level, a.note, a.created_at, a.expires_at FROM shortage_alerts a
      WHERE a.org_id = ? AND ${ACTIVE_ALERT} ORDER BY a.id DESC`, id);
    out.appointments = await db.all(`SELECT a.id, a.date, a.status, d.name, d.blood_group, d.phone, d.city
      FROM appointments a JOIN donors d ON d.id = a.donor_id WHERE a.org_id = ? ORDER BY a.status = 'booked' DESC, a.date`, id);
  }
  res.json(out);
});

router.put('/org/profile', requireRole('hospital'), async (req, res) => {
  const b = req.body || {};
  const type = v.oneOf(b.type, ['hospital', 'blood_bank'], 'organization type');
  const city = v.city(b.city);
  const address = v.text(b.address, 5, 120, 'Address');
  await db.run('UPDATE organizations SET type = ?, city = ?, address = ? WHERE user_id = ?', type, city, address, req.user.id);
  res.json({ ok: true });
});

// ---------- shortage alerts (LifeLine does not track stock; hospitals say what they urgently need) ----------
// Posting one alerts eligible donors in the hospital's city whose blood can be given to a needed group
// (age, 90-day rule, availability and suspension are all in SEARCHABLE). Expired or cancelled alerts are never shown.
router.post('/org/alerts', requireOrg, async (req, res) => {
  const groups = v.groups(req.body?.groups);
  const level = v.oneOf(req.body?.level, ['low', 'critical'], 'alert level');
  const note = req.body?.note ? v.text(req.body.note, 3, 160, 'Note') : null;
  const id = (await db.run(`INSERT INTO shortage_alerts (org_id, groups, level, note, expires_at)
    VALUES (?, ?, ?, ?, datetime('now', '+${SHORTAGE_ALERT_HOURS} hours'))`, req.user.id, groups.join(','), level, note)).lastInsertRowid;
  const canGive = [...new Set(groups.flatMap((g) => v.COMPAT[g]))];
  const donors = await db.all(`SELECT user_id FROM donors WHERE user_id IS NOT NULL AND ${SEARCHABLE} AND city = ?
    AND blood_group IN (${canGive.map(() => '?').join(',')})`, req.org.city, ...canGive);
  for (const d of donors) await notify(d.user_id, `${req.user.name} (${req.org.city}) ${level === 'critical' ? 'critically' : 'urgently'} needs ${groups.join(', ')} blood. You can book a donation from your dashboard.`);
  await audit(req.user.id, 'shortage alert posted', `${groups.join(', ')} (${level}), ${donors.length} donors alerted`);
  res.status(201).json({ ok: true, id, alerted: donors.length });
});

router.put('/org/alerts/:id/cancel', requireOrg, async (req, res) => {
  const r = await db.run(`UPDATE shortage_alerts SET cancelled = 1 WHERE id = ? AND org_id = ? AND cancelled = 0`,
    v.id(req.params.id, 'alert id'), req.user.id);                         // only this hospital's own alerts
  if (!r.changes) v.fail('Alert not found.', 404);
  await audit(req.user.id, 'shortage alert cancelled', `#${req.params.id}`);
  res.json({ ok: true });
});

// ---------- appointments ----------
router.get('/hospitals', requireUser, async (req, res) => {
  res.json(await db.all(`SELECT u.id, u.name, o.type, o.city, o.address FROM organizations o JOIN users u ON u.id = o.user_id
    WHERE o.approved = 1 AND u.status = 'active' ORDER BY o.city, u.name`));
});

router.post('/appointments', requireRole('donor'), async (req, res) => {
  const donor = await ageCheckedDonor(req);
  const orgId = v.id(req.body?.org_id, 'hospital');
  const org = await db.get(`SELECT u.name FROM organizations o JOIN users u ON u.id = o.user_id
    WHERE o.user_id = ? AND o.approved = 1 AND u.status = 'active'`, orgId);
  if (!org) v.fail('Please choose an approved hospital.', 404);
  const date = v.futureDate(req.body?.date, today(), 'Appointment date');
  if (await db.get(`SELECT id FROM appointments WHERE donor_id = ? AND status = 'booked'`, donor.id))
    v.fail('You already have a booked appointment. Cancel it first to book another one.', 409);
  await db.run('INSERT INTO appointments (donor_id, org_id, date) VALUES (?, ?, ?)', donor.id, orgId, date);
  await notify(orgId, `New donation appointment booked for ${date}.`);
  res.status(201).json({ ok: true });
});

router.put('/appointments/:id/cancel', requireRole('donor'), async (req, res) => {
  const r = await db.run(`UPDATE appointments SET status = 'cancelled' WHERE id = ? AND status = 'booked'
    AND donor_id = (SELECT id FROM donors WHERE user_id = ?)`, v.id(req.params.id, 'appointment id'), req.user.id);
  if (!r.changes) v.fail('Appointment not found.', 404);
  res.json({ ok: true });
});

router.put('/org/appointments/:id', requireOrg, async (req, res) => {
  const status = v.oneOf(req.body?.status, ['completed', 'missed', 'cancelled'], 'status');
  const a = await db.get(`SELECT a.*, d.user_id AS donor_user, d.name FROM appointments a JOIN donors d ON d.id = a.donor_id
    WHERE a.id = ? AND a.org_id = ?`, v.id(req.params.id, 'appointment id'), req.user.id);   // only this hospital's own
  if (!a) v.fail('Appointment not found.', 404);
  if (a.status !== 'booked') v.fail('This appointment is already closed.');
  if (status === 'completed' && a.date > today()) v.fail('A donation can only be confirmed on or after the appointment date.');
  await db.run('UPDATE appointments SET status = ? WHERE id = ?', status, a.id);
  if (status === 'completed') {
    await recordDonation(a.donor_id, a.date);
    await db.run('UPDATE donations SET verified_by = ? WHERE donor_id = ? AND date = ?', req.user.id, a.donor_id, a.date);
    await notify(a.donor_user, `${req.user.name} confirmed your blood donation on ${a.date}. Thank you!`);
  }
  await audit(req.user.id, `appointment ${status}`, `${a.name} on ${a.date}`);
  res.json({ ok: true });
});

// ---------- campaigns ----------
// Status follows the date by itself: before the day = upcoming, on the day = active, after = completed
const STATUS = `CASE WHEN substr(c.starts_at, 1, 10) > date('now', 'localtime') THEN 'upcoming'
  WHEN substr(c.starts_at, 1, 10) = date('now', 'localtime') THEN 'active' ELSE 'completed' END`;

async function findCampaign(req) {
  const c = await db.get('SELECT * FROM campaigns WHERE id = ? AND removed = 0', v.id(req.params.id, 'campaign id'));
  if (!c) v.fail('Campaign not found.', 404);
  return c;
}
const canManage = (req, c) => req.user.role === 'admin' || c.organizer_id === req.user.id;

router.get('/campaigns', requireUser, async (req, res) => {
  const rows = await db.all(`SELECT c.*, ${STATUS} AS status, u.name AS organizer,
      (SELECT COUNT(*) FROM campaign_signups WHERE campaign_id = c.id) AS signups,
      EXISTS (SELECT 1 FROM campaign_signups WHERE campaign_id = c.id AND user_id = ?) AS registered
    FROM campaigns c JOIN users u ON u.id = c.organizer_id WHERE c.removed = 0
    ORDER BY ${STATUS} = 'completed', c.starts_at`, req.user.id);
  res.json(rows.map(({ organizer_id, ...c }) => ({ ...c, registered: !!c.registered, groups: c.groups.split(','),
    can_manage: req.user.role === 'admin' || organizer_id === req.user.id })));
});

router.post('/campaigns', requireUser, async (req, res) => {
  if (req.user.role !== 'admin') await approvedOrg(req);            // admins or approved hospitals only
  const b = req.body || {};
  const c = {
    title: v.text(b.title, 5, 80, 'Title'), description: v.text(b.description, 10, 500, 'Description'),
    groups: v.groups(b.groups).join(','), starts_at: v.futureDateTime(b.starts_at, 'Campaign date and time'),
    venue: v.text(b.venue, 3, 100, 'Hospital or venue'), city: v.city(b.city), contact: v.phone(b.contact),
    instructions: v.text(b.instructions, 5, 300, 'Registration instructions'),
  };
  const id = (await db.run(`INSERT INTO campaigns (organizer_id, title, description, groups, starts_at, venue, city, contact, instructions)
    VALUES (?,?,?,?,?,?,?,?,?)`, req.user.id, c.title, c.description, c.groups, c.starts_at, c.venue, c.city, c.contact, c.instructions)).lastInsertRowid;
  await audit(req.user.id, 'campaign created', c.title);
  res.status(201).json({ ok: true, id });
});

router.put('/campaigns/:id/remove', requireUser, async (req, res) => {
  const c = await findCampaign(req);
  if (!canManage(req, c)) v.fail('Only the organizer or an administrator can remove this campaign.', 403);
  await db.run('UPDATE campaigns SET removed = 1 WHERE id = ?', c.id);
  await audit(req.user.id, 'campaign removed', c.title);
  res.json({ ok: true });
});

router.post('/campaigns/:id/signup', requireRole('donor'), async (req, res) => {
  const c = await findCampaign(req);
  if (c.starts_at.slice(0, 10) < today()) v.fail('This campaign has already finished.');
  await ageCheckedDonor(req);
  await db.run('INSERT OR IGNORE INTO campaign_signups (campaign_id, user_id) VALUES (?, ?)', c.id, req.user.id);
  res.status(201).json({ ok: true });
});

router.put('/campaigns/:id/withdraw', requireRole('donor'), async (req, res) => {
  const c = await findCampaign(req);
  await db.run('DELETE FROM campaign_signups WHERE campaign_id = ? AND user_id = ?', c.id, req.user.id);
  res.json({ ok: true });
});

router.get('/campaigns/:id/signups', requireUser, async (req, res) => {
  const c = await findCampaign(req);
  if (!canManage(req, c)) v.fail('Only the organizer or an administrator can see the registrations.', 403);
  res.json(await db.all(`SELECT u.id, u.name, u.phone, d.blood_group, d.city, s.created_at FROM campaign_signups s
    JOIN users u ON u.id = s.user_id LEFT JOIN donors d ON d.user_id = u.id WHERE s.campaign_id = ? ORDER BY s.created_at`, c.id));
});

router.put('/campaigns/:id/signups/:userId/remove', requireUser, async (req, res) => {
  const c = await findCampaign(req);
  if (!canManage(req, c)) v.fail('Only the organizer or an administrator can change the registrations.', 403);
  const r = await db.run('DELETE FROM campaign_signups WHERE campaign_id = ? AND user_id = ?', c.id, v.id(req.params.userId, 'user id'));
  if (!r.changes) v.fail('Registration not found.', 404);
  res.json({ ok: true });
});

module.exports = router;
