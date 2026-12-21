// FILE: public/features.js  -  frontend for the newer features (runs in the browser, before account.js)
// ----------------------------------------------------------------------------------------------------
// What this file contains:
//   - badges: "✔ Verified / Pending verification / Rejected", urgency (Critical / Urgent / Normal), units
//   - "Share" pop-up: fresh request summary from the server with "Copy", "WhatsApp" and "Share…" buttons
//   - "Timeline" pop-up: every step of a request (owner and admin only, read-only)
//   - donor extras: eligibility reminder card + reminder settings, "Download certificate",
//     "Book a donation" form (hospital + date), my appointments with "Cancel"
//   - requester extras: "Add details for the admin" form, saved donors ("Remove"), recent searches
//     ("Search again", "Clear history"), and the "☆ Save" button on donor cards
//   - hospital / blood bank dashboard: waiting-for-approval notice, organization profile form,
//     blood stock table ("Save" per group), donor appointments ("Donation done", "Missed", "Cancel")
//   - Campaigns page: list by status, "I'm interested" / "Withdraw" (donors), "+ New campaign" form
//     (admins and approved hospitals), "Registrations" and "Remove" (organizer or admin)
//   - admin extras: verification queue ("Verify", "Reject", "Pending"), organization approval,
//     campaigns, audit log, analytics bars and "Download report (CSV)"
// The browser only shows or hides buttons; the server checks every permission again.
// Uses the helpers from script.js ($, api, esc, toast, busy, formOk, fmtDate, plural, timeAgo).

let orgData = null;          // hospital dashboard data (/api/org/dashboard)
let campaignsCache = [];

// ---------- badges ----------
const VERIFY = { verified: ['ok', '✔ Verified'], pending: ['wait', 'Pending verification'], rejected: ['urgent', 'Rejected'] };
const verifyBadge = (r) => { const [c, t] = VERIFY[r.verification] || VERIFY.pending; return `<span class="badge ${c}">${t}</span>`; };
const URGENCY = { critical: ['urgent', 'Critical'], urgent: ['urgent soft', 'Urgent'], normal: ['wait', 'Normal'] };
const urgencyBadge = (r) => { const [c, t] = URGENCY[r.urgency] || URGENCY.urgent; return `<span class="badge ${c}">${t}</span>`; };
const unitsText = (r) => plural(r.units || 1, 'unit');
const code = (p, id) => `${p}-${String(id).padStart(5, '0')}`;

function showInfo(title, html) {
  $('infoTitle').textContent = title;
  $('infoBody').innerHTML = html;
  $('infoDialog').showModal();
}

// ---------- share + timeline ----------
async function openShare(id) {
  const s = await api(`/api/requests/${id}/share`);
  window._shareText = s.text;
  showInfo(`Share request ${s.code}`, `
    <pre class="share-text">${esc(s.text)}</pre>
    <p class="small muted">Only the hospital contact number is shared, never your account details.</p>
    <div class="actions">
      <button data-fact="copy-share">Copy text</button>
      <a class="wa" target="_blank" rel="noopener" href="https://wa.me/?text=${encodeURIComponent(s.text)}">WhatsApp</a>
      ${navigator.share ? '<button data-fact="native-share">Share…</button>' : ''}
    </div>`);
}

async function openTimeline(id) {
  const list = await api(`/api/requests/${id}/timeline`);
  showInfo(`Timeline of request ${code('R', id)}`, list.length ? `<ol class="timeline">${list.map((e) => `
    <li><b>${esc(e.event)}</b><span class="muted">${dateTime(e.created_at)}${e.actor ? ` · ${esc(e.actor)} (${esc(e.actor_role)})` : ''}</span></li>`).join('')}</ol>
    <p class="small muted">The timeline is written by the system and cannot be edited.</p>` : '<p class="muted">No events yet.</p>');
}

// ---------- donor extras ----------
function donorExtras() {
  const d = dash.donor;
  if (!d) return '';
  const r = dash.reminder;
  const appts = dash.appointments || [];
  const booked = appts.find((a) => a.status === 'booked');
  return `
    ${r ? `<section class="card reminder"><h3>⏰ You can donate again ${r.days <= 0 ? 'today' : `in ${plural(r.days, 'day')}`}</h3>
      <p>Your next eligible date is <b>${fmtDate(r.date)}</b> (90 days after your last donation). Book a slot below to be ready.</p>
      <p class="small muted">This is a reminder only, not medical advice. A doctor or blood bank always confirms eligibility.</p></section>` : ''}
    <div class="dash-grid">
      <section class="card">
        <h3>Donate at a hospital</h3>
        ${booked ? `<p>Booked: <b>${fmtDate(booked.date)}</b> at ${esc(booked.org_name)}, ${esc(booked.address)}, ${esc(booked.city)}</p>
          <button data-fact="appt-cancel" data-id="${booked.id}">Cancel booking</button>` : `
          <form id="apptForm" class="form mini" novalidate>
            <label for="ap_org">Hospital or blood bank</label><select id="ap_org" required><option value="">Loading…</option></select>
            <label for="ap_date">Date</label><input id="ap_date" type="date" required min="${localToday()}">
            <p class="form-error" id="apptError" role="alert"></p>
            <button class="btn small">Book a donation</button>
          </form>`}
        ${appts.filter((a) => a.status !== 'booked').length ? `<h4>Past appointments</h4><ul class="list">${appts.filter((a) => a.status !== 'booked')
          .map((a) => `<li>${fmtDate(a.date)} · ${esc(a.org_name)} <span class="badge ${a.status === 'completed' ? 'ok' : 'wait'}">${esc(a.status)}</span></li>`).join('')}</ul>` : ''}
      </section>
      <section class="card">
        <h3>Certificate and reminders</h3>
        <p>Your LifeLine donor registration certificate (printable, or save it as a PDF).</p>
        <a class="btn small" href="/api/me/certificate" target="_blank" rel="noopener">Download certificate</a>
        <form id="reminderForm" class="form mini" novalidate>
          <label class="check"><input type="checkbox" id="rm_on" ${d.reminders ? 'checked' : ''}> Remind me before I can donate again</label>
          <label for="rm_days">How early</label>
          <select id="rm_days">${[3, 7, 14].map((n) => `<option value="${n}" ${d.remind_days === n ? 'selected' : ''}>${n} days before</option>`).join('')}</select>
          <p class="form-error" id="reminderError" role="alert"></p>
          <button class="btn small">Save reminder settings</button>
        </form>
      </section>
    </div>`;
}

async function fillHospitals() {
  const sel = $('ap_org');
  if (!sel) return;
  try {
    const list = await api('/api/hospitals');
    sel.innerHTML = list.length ? '<option value="">Choose one</option>' + list.map((h) =>
      `<option value="${h.id}">${esc(h.name)} · ${esc(h.city)}</option>`).join('') : '<option value="">No approved hospitals yet</option>';
  } catch { sel.innerHTML = '<option value="">Could not load</option>'; }
}

// ---------- requester extras ----------
function supportBox(r) {
  if (r.cancelled || r.fulfilled) return '';
  return `
    ${r.verification === 'rejected' && r.verify_note ? `<p class="small bad">Admin: ${esc(r.verify_note)}</p>` : ''}
    ${r.verification === 'pending' && r.verify_note ? `<p class="small">Admin: ${esc(r.verify_note)}</p>` : ''}
    ${r.verification !== 'verified' ? `
      <details class="support"><summary>${r.support_info ? 'Update details for the admin' : 'Add details for the admin (speeds up verification)'}</summary>
        <form class="form mini" data-support="${r.id}" novalidate>
          <textarea rows="2" minlength="10" maxlength="300" required placeholder="e.g. admission number, ward, doctor's name">${esc(r.support_info || '')}</textarea>
          <button class="btn small">Send for review</button>
        </form></details>` : ''}`;
}

function requesterExtras() {
  const saved = dash.saved || [];
  const searches = dash.searches || [];
  return `
    <div class="dash-grid">
      <section class="card">
        <h3>Saved donors</h3>
        ${saved.length ? `<ul class="list">${saved.map((d) => `<li>
          <b class="pill">${esc(d.blood_group)}</b> <b>${esc(d.name)}</b> · ${esc(d.city)}
          ${d.contactable ? '<span class="badge ok">Can donate today</span>'
            : d.suspended ? '<span class="badge wait">Not available</span>'
            : !d.available ? '<span class="badge wait">Paused</span>'
            : `<span class="badge wait">Can donate again ${d.next_date ? fmtDate(d.next_date) : 'later'}</span>`}
          <div class="actions">${d.contactable ? `<a class="call" href="tel:${esc(d.phone)}">Call ${esc(d.phone)}</a>` : ''}
            <button data-fact="unsave" data-id="${d.id}">Remove</button></div></li>`).join('')}</ul>`
          : '<p class="muted">Tap "☆ Save" on a donor in Find blood to keep them here. Numbers show only while the donor can donate.</p>'}
      </section>
      <section class="card">
        <div class="section-head small-head"><h3>Recent searches</h3>${searches.length ? '<button class="link" data-fact="clear-searches">Clear history</button>' : ''}</div>
        ${searches.length ? `<ul class="list">${searches.map((s) => `<li>
          <b>${esc(s.blood_group || 'Any group')}</b> · ${esc(s.city || 'All cities')}${s.compatible ? ' <span class="muted">(+ compatible)</span>' : ''}
          <span class="muted"> · ${timeAgo(s.created_at)}</span>
          <button class="link" data-fact="repeat-search" data-group="${esc(s.blood_group || '')}" data-city="${esc(s.city || '')}" data-compat="${s.compatible}">Search again</button></li>`).join('')}</ul>`
          : '<p class="muted">Your searches are private and appear here.</p>'}
      </section>
    </div>`;
}

// ---------- hospital / blood bank ----------
function hospitalSections() {
  const o = orgData?.org;
  if (!o) return '<p class="empty">Organization profile not found.</p>';
  const type = o.type === 'blood_bank' ? 'Blood bank' : 'Hospital';
  const profile = `
    <section class="card">
      <h3>Organization profile</h3>
      <p>${type} · ${esc(o.address)}, ${esc(o.city)} ${statusBadge(o.approved, 'Approved', 'Waiting for approval')}</p>
      <div class="actions"><button data-dact="toggle" data-target="orgForm">Edit profile</button></div>
      <form id="orgForm" class="form mini" novalidate hidden>
        <label for="og_type">Type</label><select id="og_type"><option value="hospital" ${o.type === 'hospital' ? 'selected' : ''}>Hospital</option><option value="blood_bank" ${o.type === 'blood_bank' ? 'selected' : ''}>Blood bank</option></select>
        <label for="og_city">City</label><select id="og_city" data-cities="Choose a city" data-value="${esc(o.city)}" required></select>
        <label for="og_address">Address</label><input id="og_address" value="${esc(o.address)}" required minlength="5" maxlength="120">
        <p class="form-error" id="orgError" role="alert"></p>
        <button class="btn small">Save</button>
      </form>
    </section>`;
  if (!o.approved) return `<div class="dash-grid">${profile}<section class="card notice">
    <h3>Waiting for approval</h3><p>An administrator checks every new hospital and blood bank. After approval you can manage blood stock, donor appointments and campaigns.</p></section></div>`;
  const stock = Object.fromEntries((orgData.inventory || []).map((x) => [x.blood_group, x.units]));
  const appts = orgData.appointments || [];
  const today = localToday();
  return `
    <div class="dash-grid">
      ${profile}
      <section class="card">
        <h3>Blood stock <span class="muted">(units)</span></h3>
        <div class="stock">${GROUPS.map((g) => `
          <form class="stock-row" data-stock="${g}" novalidate><b class="pill">${g}</b>
            <input type="number" min="0" max="10000" required value="${stock[g] ?? 0}" aria-label="${g} units" class="${(stock[g] ?? 0) < 3 ? 'low' : ''}">
            <button class="btn small">Save</button></form>`).join('')}</div>
        <p class="small muted">Fewer than 3 units is shown in red.</p>
      </section>
    </div>
    <section class="card">
      <div class="section-head small-head"><h3>Donor appointments</h3><a class="btn small" href="#campaigns">My campaigns</a></div>
      ${appts.length ? `<div class="table-wrap"><table class="data"><tr><th>Date</th><th>Donor</th><th>Group</th><th>Phone</th><th>Status</th><th></th></tr>
        ${appts.map((a) => `<tr><td>${fmtDate(a.date)}</td><td>${esc(a.name)}</td><td>${esc(a.blood_group)}</td><td>${esc(a.phone)}</td>
          <td><span class="badge ${a.status === 'completed' ? 'ok' : a.status === 'booked' ? 'match' : 'wait'}">${esc(a.status)}</span></td>
          <td class="actions">${a.status === 'booked' ? `
            ${a.date <= today ? `<button data-fact="appt-done" data-id="${a.id}" data-status="completed">Donation done</button>
            <button data-fact="appt-done" data-id="${a.id}" data-status="missed">Missed</button>` : ''}
            <button data-fact="appt-done" data-id="${a.id}" data-status="cancelled">Cancel</button>` : ''}</td></tr>`).join('')}</table></div>
        <p class="small muted">"Donation done" records a verified donation in the donor's history and starts their 90-day wait.</p>`
        : '<p class="muted">No appointments yet. Donors can book a slot from their dashboard.</p>'}
    </section>`;
}

// ---------- campaigns page ----------
async function loadCampaigns() {
  $('newCampaign').hidden = !(me && (me.role === 'admin' || (me.role === 'hospital' && orgData?.org?.approved)));
  try {
    campaignsCache = await api('/api/campaigns');
    const by = (st) => campaignsCache.filter((c) => c.status === st);
    const card = (c) => `
      <article class="card campaign ${c.status}">
        <div class="section-head small-head"><h3>${esc(c.title)}</h3><span class="badge ${c.status === 'active' ? 'urgent' : c.status === 'upcoming' ? 'match' : 'done'}">${c.status}</span></div>
        <p>${esc(c.description)}</p>
        <p class="small">📅 ${dateTimeLocal(c.starts_at)} · 📍 ${esc(c.venue)}, ${esc(c.city)} · ☎ ${esc(c.contact)}</p>
        <p class="small">Needed: ${c.groups.map((g) => `<b class="pill sm">${esc(g)}</b>`).join(' ')} · by ${esc(c.organizer)} · ${plural(c.signups, 'donor')} interested</p>
        <p class="small muted">${esc(c.instructions)}</p>
        <div class="actions">
          ${me?.role === 'donor' && c.status !== 'completed' ? (c.registered
            ? '<span class="badge ok">You are registered</span>' + `<button data-fact="withdraw" data-id="${c.id}">Withdraw</button>`
            : `<button data-fact="signup" data-id="${c.id}">I'm interested</button>`) : ''}
          ${c.can_manage ? `<button data-fact="signups" data-id="${c.id}">Registrations</button><button data-fact="camp-remove" data-id="${c.id}">Remove</button>` : ''}
        </div>
      </article>`;
    $('campaignList').innerHTML = campaignsCache.length ? ['active', 'upcoming', 'completed'].map((st) => by(st).length
      ? `<h3 class="group-title">${{ active: 'Happening today', upcoming: 'Upcoming', completed: 'Completed' }[st]}</h3><div class="grid">${by(st).map(card).join('')}</div>` : '').join('')
      : '<div class="empty">No campaigns yet.</div>';
  } catch (err) { $('campaignList').innerHTML = errorBox(err.message); }
}
const dateTimeLocal = (s) => new Date(s).toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });

async function openSignups(id) {
  const list = await api(`/api/campaigns/${id}/signups`);
  showInfo('Registered donors', list.length ? `<ul class="list">${list.map((s) => `<li><b class="pill">${esc(s.blood_group || '?')}</b> ${esc(s.name)} · ${esc(s.city || '')}
    <div class="actions"><a class="call" href="tel:${esc(s.phone)}">Call ${esc(s.phone)}</a><button data-fact="signup-remove" data-id="${id}" data-user="${s.id}">Remove</button></div></li>`).join('')}</ul>`
    : '<p class="muted">Nobody has registered yet.</p>');
}

$('newCampaign').onclick = () => {
  $('campaignForm').reset();
  $('campaignError').textContent = '';
  $('cp_groups').innerHTML = GROUPS.map((g) => `<label class="chip"><input type="checkbox" value="${g}">${g}</label>`).join('');
  $('cp_contact').value = me?.phone || '';
  $('campaignDialog').showModal();
};
$('campaignForm').onsubmit = (e) => {
  e.preventDefault();
  if (!formOk(e.target, $('campaignError'))) return;
  const groups = [...$('cp_groups').querySelectorAll('input:checked')].map((i) => i.value);
  if (!groups.length) { $('campaignError').textContent = 'Choose at least one blood group.'; return; }
  busy(e.submitter || e.target.querySelector('.btn:not(.ghost)'), async () => {
    try {
      await api('/api/campaigns', 'POST', { title: $('cp_title').value, description: $('cp_desc').value, groups, starts_at: $('cp_when').value,
        venue: $('cp_venue').value, city: $('cp_city').value, contact: $('cp_contact').value, instructions: $('cp_instr').value });
      $('campaignDialog').close();
      toast('Campaign published. Matching donors can now register.');
      loadCampaigns();
    } catch (err) { $('campaignError').textContent = err.message; }
  });
};

// ---------- admin extras ----------
function adminExtraTab(a, tab) {
  if (tab === 'verify') {
    const q = a.requests.filter((r) => !r.cancelled && !r.fulfilled);
    return q.length ? q.map((r) => `
      <div class="req"><b class="pill">${esc(r.blood_group)}</b><div>
        <b>${code('R', r.id)} · ${esc(r.patient)}</b> · ${esc(r.hospital)}, ${esc(r.city)} · ${unitsText(r)} ${urgencyBadge(r)} ${verifyBadge(r)}
        <p class="small">Posted by ${esc(r.owner || 'a visitor (before accounts)')} · contact ${esc(r.phone)}</p>
        ${r.support_info ? `<p class="small">Requester's details: <i>${esc(r.support_info)}</i></p>` : '<p class="small muted">No supporting details given.</p>'}
        ${r.verify_note ? `<p class="small">Note: ${esc(r.verify_note)}</p>` : ''}
        <div class="actions">
          ${r.verification !== 'verified' ? `<button data-fact="verify" data-id="${r.id}" data-status="verified">Verify</button>` : ''}
          ${r.verification !== 'rejected' ? `<button data-fact="verify" data-id="${r.id}" data-status="rejected">Reject…</button>` : ''}
          ${r.verification !== 'pending' ? `<button data-fact="verify" data-id="${r.id}" data-status="pending">Back to pending</button>` : ''}
          <button data-fact="timeline" data-id="${r.id}">Timeline</button>
        </div></div></div>`).join('') : '<p class="muted">No open requests to check.</p>';
  }
  if (tab === 'orgs') {
    const orgs = a.users.filter((u) => u.role === 'hospital');
    return orgs.length ? `<div class="table-wrap"><table class="data"><tr><th>Organization</th><th>Type, city</th><th>Contact</th><th>Status</th><th></th></tr>
      ${orgs.map((u) => `<tr><td>${esc(u.name)}</td><td>${u.org_type === 'blood_bank' ? 'Blood bank' : 'Hospital'}, ${esc(u.org_city || '')}</td>
        <td>${esc(u.email)}<br><span class="muted">${esc(u.phone || '')}</span></td><td>${statusBadge(u.org_approved, 'Approved', 'Waiting')}</td>
        <td class="actions"><button data-fact="org-approve" data-id="${u.id}" data-value="${u.org_approved ? 'false' : 'true'}">${u.org_approved ? 'Withdraw approval' : 'Approve'}</button></td></tr>`).join('')}</table></div>`
      : '<p class="muted">No hospitals or blood banks have signed up yet.</p>';
  }
  if (tab === 'campaigns') return a.campaigns.length ? `<ul class="list">${a.campaigns.map((c) => `<li><b>${esc(c.title)}</b> · ${esc(c.city)} · ${dateTimeLocal(c.starts_at)}
      <span class="muted">· by ${esc(c.organizer)} · ${plural(c.signups, 'donor')}</span>
      <div class="actions"><button data-fact="signups" data-id="${c.id}">Registrations</button><button data-fact="camp-remove" data-id="${c.id}">Remove</button></div></li>`).join('')}</ul>`
    : '<p class="muted">No campaigns.</p>';
  if (tab === 'audit') return a.audit.length ? `<div class="table-wrap"><table class="data"><tr><th>When</th><th>Who</th><th>Action</th><th>Details</th></tr>
      ${a.audit.map((x) => `<tr><td>${dateTime(x.created_at)}</td><td>${esc(x.actor || '-')} <span class="muted">${esc(x.role || '')}</span></td><td>${esc(x.action)}</td><td>${esc(x.details)}</td></tr>`).join('')}</table></div>`
    : '<p class="muted">Nothing logged yet.</p>';
  if (tab === 'analytics') {
    const bars = (rows, key) => { const max = Math.max(1, ...rows.map((r) => r.n)); return rows.map((r) => `
      <div class="bar-row"><span>${esc(r[key])}</span><i style="width:${Math.round((r.n / max) * 100)}%"></i><b>${r.n}</b></div>`).join(''); };
    return `<div class="dash-grid"><div><h4>Requests by blood group</h4>${bars(a.by_group, 'blood_group') || '<p class="muted">No data.</p>'}</div>
      <div><h4>Donors by city</h4>${bars(a.by_city, 'city') || '<p class="muted">No data.</p>'}</div></div>
      <button class="btn small" data-fact="csv">Download report (CSV)</button>`;
  }
  return '';
}

function downloadCsv() {
  const a = adminData;
  const rows = [['Section', 'Item', 'Value'], ...Object.entries(a.stats).map(([k, n]) => ['Statistics', k.replace(/_/g, ' '), n]),
    ...a.by_group.map((r) => ['Requests by blood group', r.blood_group, r.n]), ...a.by_city.map((r) => ['Donors by city', r.city, r.n]),
    ...a.requests.map((r) => ['Request', `${code('R', r.id)} ${r.blood_group} ${r.city}`, r.cancelled ? 'cancelled' : r.fulfilled ? 'fulfilled' : `open, ${r.verification}`])];
  const csv = rows.map((r) => r.map((x) => `"${String(x).replace(/"/g, '""')}"`).join(',')).join('\r\n');
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
  link.download = `lifeline-report-${localToday()}.csv`;
  link.click();
}

// ---------- buttons ----------
document.addEventListener('click', async (e) => {
  const b = e.target.closest('[data-fact]');
  if (!b) return;
  const { fact, id } = b.dataset;
  try {
    if (fact === 'copy-share') { await navigator.clipboard.writeText(window._shareText); return toast('Copied. Paste it anywhere.'); }
    if (fact === 'native-share') { try { await navigator.share({ title: 'Blood request', text: window._shareText }); } catch { /* closed */ } return; }
    if (fact === 'share') return await openShare(id);
    if (fact === 'timeline') return await openTimeline(id);
    if (fact === 'signups') return await openSignups(id);
    if (fact === 'csv') return downloadCsv();
    if (fact === 'repeat-search') {
      setGroup(b.dataset.group);
      $('cityInput').value = b.dataset.city;
      $('compat').checked = b.dataset.compat === '1';
      location.hash = 'find';
      return loadDonors();
    }
    if (fact === 'save') { const r = await api('/api/me/saved', 'POST', { donor_id: Number(id) }); return toast(r.already ? 'Already in your saved donors.' : 'Saved. See it on your dashboard.'); }
    if (fact === 'unsave') { await api(`/api/me/saved/${id}`, 'DELETE'); toast('Removed from saved donors.'); }
    if (fact === 'clear-searches') { if (!confirm('Clear your search history?')) return; await api('/api/me/searches', 'DELETE'); toast('Search history cleared.'); }
    if (fact === 'appt-cancel') { if (!confirm('Cancel this booking?')) return; await api(`/api/appointments/${id}/cancel`, 'PUT'); toast('Booking cancelled.'); }
    if (fact === 'appt-done') {
      if (b.dataset.status !== 'completed' && !confirm(`Mark this appointment as ${b.dataset.status}?`)) return;
      await api(`/api/org/appointments/${id}`, 'PUT', { status: b.dataset.status });
      toast(b.dataset.status === 'completed' ? 'Donation recorded and verified. Thank the donor!' : 'Appointment updated.');
    }
    if (fact === 'signup') { await api(`/api/campaigns/${id}/signup`, 'POST'); toast('You are registered. The organizer can see your name and number.'); }
    if (fact === 'withdraw') { await api(`/api/campaigns/${id}/withdraw`, 'PUT'); toast('Registration withdrawn.'); }
    if (fact === 'camp-remove') { if (!confirm('Remove this campaign? Registered donors will no longer see it.')) return; await api(`/api/campaigns/${id}/remove`, 'PUT'); toast('Campaign removed.'); }
    if (fact === 'signup-remove') { await api(`/api/campaigns/${id}/signups/${b.dataset.user}/remove`, 'PUT'); toast('Registration removed.'); await openSignups(id); }
    if (fact === 'verify') {
      let note = null;
      if (b.dataset.status === 'rejected') { note = prompt('Why is this request rejected? (the requester will see this)'); if (!note) return; }
      await api(`/api/admin/requests/${id}/verify`, 'PUT', { status: b.dataset.status, note });
      toast({ verified: 'Request verified.', rejected: 'Request rejected and hidden from donors.', pending: 'Back to pending.' }[b.dataset.status]);
    }
    if (fact === 'org-approve') { await api(`/api/admin/orgs/${id}/approve`, 'PUT', { approved: b.dataset.value === 'true' }); toast('Organization updated.'); }
    if (location.hash === '#campaigns') loadCampaigns();
    else await loadDashboard();
  } catch (err) { toast(err.message, true); }
});

// ---------- forms drawn inside the dashboard ----------
document.addEventListener('submit', async (e) => {
  const f = e.target;
  const kind = f.id === 'apptForm' ? 'appt' : f.id === 'reminderForm' ? 'reminder' : f.id === 'orgForm' ? 'org'
    : f.dataset.stock ? 'stock' : f.dataset.support ? 'support' : '';
  if (!kind) return;
  e.preventDefault();
  const errorBox = $(`${kind}Error`) || { textContent: '' };
  if (!formOk(f, errorBox)) { if (!$(`${kind}Error`)) toast(errorBox.textContent, true); return; }
  busy(f.querySelector('.btn'), async () => {
    try {
      if (kind === 'appt') { await api('/api/appointments', 'POST', { org_id: Number($('ap_org').value), date: $('ap_date').value }); toast('Booked! The hospital has been told.'); }
      if (kind === 'reminder') { await api('/api/me/reminders', 'PUT', { enabled: $('rm_on').checked, days: Number($('rm_days').value) }); toast('Reminder settings saved.'); }
      if (kind === 'org') { await api('/api/org/profile', 'PUT', { type: $('og_type').value, city: $('og_city').value, address: $('og_address').value }); toast('Profile saved.'); }
      if (kind === 'stock') { await api('/api/org/inventory', 'PUT', { blood_group: f.dataset.stock, units: Number(f.querySelector('input').value) }); toast(`${f.dataset.stock} stock saved.`); }
      if (kind === 'support') { await api(`/api/requests/${f.dataset.support}/support`, 'PUT', { info: f.querySelector('textarea').value }); toast('Sent. An admin will review your request.'); }
      await loadDashboard();
    } catch (err) { if ($(`${kind}Error`)) errorBox.textContent = err.message; else toast(err.message, true); }
  });
});
