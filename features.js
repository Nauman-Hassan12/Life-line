// FILE: features.js  -  extra features for donors and requesters (backend routes)
// --------------------------------------------------------------------------------
// What this file contains (each route and the button that uses it):
//   - POST   /api/me/saved            -> "☆ Save" button on a donor card (requesters only, no duplicates)
//   - DELETE /api/me/saved/:donorId   -> "Remove" button in the Saved donors list (only your own list)
//   - DELETE /api/me/searches         -> "Clear history" button under Recent searches (requesters)
//   - GET    /api/requests/:id/timeline -> "Timeline" button (the request owner or an admin)
//   - PUT    /api/requests/:id/support  -> "Add details for the admin" form (request owner only)
//   - GET    /api/requests/:id/share    -> "Share" button: a fresh summary with the latest status
//   - PUT    /api/me/reminders        -> donor's reminder settings (on/off, how many days before)
//   - GET    /api/me/certificate      -> "Download certificate" on the My profile page: a printable page
// The timeline is written only by the server; there is no route to change or delete it.

const express = require('express');
const { db, logEvent } = require('./db');
const v = require('./validate');
const { requireUser, requireRole } = require('./auth');

const router = express.Router();
const isAdmin = (req) => req.user?.role === 'admin';
const code = (prefix, id) => `${prefix}-${String(id).padStart(5, '0')}`;
const html = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

async function findRequest(id) {
  const r = await db.get('SELECT * FROM requests WHERE id = ?', v.id(id, 'request id'));
  if (!r) v.fail('Request not found.', 404);
  return r;
}

// ---------- saved donors (requesters) ----------
router.post('/me/saved', requireRole('requester'), async (req, res) => {
  const donorId = v.id(req.body?.donor_id, 'donor id');
  const donor = await db.get(`SELECT id FROM donors WHERE id = ?
    AND (user_id IS NULL OR user_id NOT IN (SELECT id FROM users WHERE status = 'suspended'))`, donorId);
  if (!donor) v.fail('Donor not found.', 404);
  const r = await db.run('INSERT OR IGNORE INTO saved_donors (user_id, donor_id) VALUES (?, ?)', req.user.id, donorId);
  res.status(r.changes ? 201 : 200).json({ ok: true, already: !r.changes });
});

router.delete('/me/saved/:donorId', requireRole('requester'), async (req, res) => {
  const r = await db.run('DELETE FROM saved_donors WHERE user_id = ? AND donor_id = ?', req.user.id, v.id(req.params.donorId, 'donor id'));
  if (!r.changes) v.fail('This donor is not in your saved list.', 404);
  res.json({ ok: true });
});

// ---------- search history (requesters) ----------
router.delete('/me/searches', requireRole('requester'), async (req, res) => {
  await db.run('DELETE FROM search_history WHERE user_id = ?', req.user.id);
  res.json({ ok: true });
});

// ---------- request timeline ----------
router.get('/requests/:id/timeline', requireUser, async (req, res) => {
  const r = await findRequest(req.params.id);
  if (!isAdmin(req) && r.user_id !== req.user.id) v.fail('You can only see the timeline of your own requests.', 403);
  res.json(await db.all(`SELECT e.event, e.created_at, u.name AS actor, u.role AS actor_role
    FROM request_events e LEFT JOIN users u ON u.id = e.actor_id WHERE e.request_id = ? ORDER BY e.id`, r.id));
});

// ---------- supporting details for verification (request owner) ----------
router.put('/requests/:id/support', requireRole('requester'), async (req, res) => {
  const r = await findRequest(req.params.id);
  if (r.user_id !== req.user.id) v.fail('You can only add details to your own requests.', 403);
  if (r.verification === 'verified') v.fail('This request is already verified.');
  const info = v.text(req.body?.info, 10, 300, 'Supporting details');
  // a rejected request goes back to the admins for another look
  await db.run(`UPDATE requests SET support_info = ?, verification = 'pending' WHERE id = ?`, info, r.id);
  await logEvent(r.id, req.user.id, 'Supporting details added for verification');
  res.json({ ok: true });
});

// ---------- share a request (always the latest status, no private account data) ----------
router.get('/requests/:id/share', requireUser, async (req, res) => {
  const r = await findRequest(req.params.id);
  const owner = isAdmin(req) || r.user_id === req.user.id;
  if ((r.cancelled || r.verification === 'rejected') && !owner) v.fail('Request not found.', 404);
  const status = r.cancelled ? 'CANCELLED - no longer needed' : r.fulfilled ? 'FULFILLED - thank you, no more donors needed'
    : r.verification === 'rejected' ? 'NOT VERIFIED' : 'OPEN';
  const lines = [
    `${r.urgency === 'critical' ? '🚨 CRITICAL' : r.urgency === 'urgent' ? '⚠️ URGENT' : 'Blood needed'}: ${r.blood_group} blood`,
    `Request ${code('R', r.id)} · ${r.units} unit${r.units === 1 ? '' : 's'}`,
    `Patient: ${r.patient}`,
    `Hospital: ${r.hospital}, ${r.city}`,
    r.note ? `Note: ${r.note}` : '',
    `Status: ${status}${r.verification === 'verified' ? ' · ✔ Verified by LifeLine' : r.verification === 'pending' ? ' · verification pending' : ''}`,
    // the contact number is only for people who may already see it; everyone else is sent through LifeLine,
    // where the requester confirms a donor before sharing it
    !r.cancelled && !r.fulfilled ? (owner || req.user.role === 'hospital'
      ? `Can you donate? Please call ${r.phone} (contact for this request).`
      : `Can you donate? Open LifeLine, find request ${code('R', r.id)} and tap "I can donate". The family confirms you and then shares their number.`) : '',
    'Shared from LifeLine',
  ].filter(Boolean);
  res.json({ id: r.id, code: code('R', r.id), text: lines.join('\n'), open: !r.cancelled && !r.fulfilled });
});

// ---------- donor reminder settings ----------
router.put('/me/reminders', requireRole('donor'), async (req, res) => {
  if (typeof req.body?.enabled !== 'boolean') v.fail('enabled must be true or false.');
  const days = v.oneOf(Number(req.body.days), [3, 7, 14], 'reminder time');
  await db.run('UPDATE donors SET reminders = ?, remind_days = ? WHERE user_id = ?', req.body.enabled ? 1 : 0, days, req.user.id);
  res.json({ ok: true });
});

// ---------- donor registration certificate (printable page, "Save as PDF" in the browser) ----------
// Any account with a donor profile (in either mode, and also donors who reached the age limit)
router.get('/me/certificate', requireUser, async (req, res) => {
  const d = await db.get(`SELECT d.id, d.name, d.blood_group, d.city, u.created_at FROM donors d JOIN users u ON u.id = d.user_id
    WHERE d.user_id = ?`, req.user.id);
  if (!d) v.fail('Only donors have a registration certificate.', 403);
  const issued = new Date().toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
  const since = new Date(d.created_at.replace(' ', 'T') + 'Z').toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
  res.type('html').send(`<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><title>LifeLine certificate ${code('D', d.id)}</title>
<style>
  @page{size:A4 landscape;margin:12mm}
  body{margin:0;font-family:Georgia,serif;background:#f4f4f6;color:#1a1d26}
  .bar{text-align:center;padding:14px;font-family:system-ui,sans-serif}
  .bar button{background:#C8102E;color:#fff;border:0;padding:10px 22px;border-radius:8px;font-weight:700;cursor:pointer}
  .cert{width:260mm;min-height:170mm;margin:0 auto 20px;background:#fff;border:3px solid #C8102E;outline:10px solid #fff;
        box-shadow:0 0 0 13px #C8102E22;padding:18mm 20mm;box-sizing:border-box;text-align:center;position:relative}
  .brand{font:800 26px system-ui,sans-serif;color:#C8102E;letter-spacing:.02em}
  h1{font-size:40px;margin:14px 0 4px;letter-spacing:.04em}
  .sub{color:#555;font-style:italic}
  .name{font-size:36px;margin:22px 0 6px;border-bottom:2px solid #ddd;display:inline-block;padding:0 30px 6px}
  .facts{display:flex;justify-content:center;gap:40px;margin:22px 0;font-family:system-ui,sans-serif}
  .facts div{display:flex;flex-direction:column}.facts b{font-size:22px;color:#C8102E}.facts span{font-size:12px;color:#666;text-transform:uppercase}
  .note{font:12px/1.5 system-ui,sans-serif;color:#555;max-width:200mm;margin:18px auto 0;border-top:1px solid #eee;padding-top:10px}
  @media print{body{background:#fff}.bar{display:none}.cert{margin:0;box-shadow:none}}
</style></head><body>
<div class="bar"><button onclick="window.print()">Download / Print (choose "Save as PDF")</button></div>
<div class="cert">
  <div class="brand">🩸 LifeLine</div>
  <h1>Certificate of Registration</h1>
  <p class="sub">This certifies that</p>
  <div class="name">${html(d.name)}</div>
  <p class="sub">is a registered blood donor on the LifeLine blood donor network.</p>
  <div class="facts">
    <div><b>${code('D', d.id)}</b><span>Donor ID</span></div>
    <div><b>${html(d.blood_group)}</b><span>Blood group</span></div>
    <div><b>${html(d.city)}</b><span>City</span></div>
    <div><b>${html(since)}</b><span>Registered on</span></div>
  </div>
  <p class="sub">Issued on ${html(issued)}</p>
  <p class="note">This is a platform registration certificate only. It is NOT a medical fitness certificate and does not
    show that the holder is eligible to donate blood. Eligibility is always decided by a doctor or blood bank at the time of donation.</p>
</div></body></html>`);
});

module.exports = router;
