// FILE: public/script.js  -  frontend logic for the main pages (runs in the browser)
// ---------------------------------------------------------------------------------
// What this file contains:
//   - Helpers used everywhere: api() (talks to the server), esc() (stops HTML injection),
//     toast() (the small message at the bottom), busy() (disables a button while working),
//     formOk() (checks a form before sending)
//   - route(): switches pages by the address (#find, #requests ...). Visitors only get
//     Log in / Sign up; logged-in users start on their dashboard
//   - Find blood page:
//       * blood group buttons (A+ ... O-), City dropdown, "Also show compatible groups" checkbox
//       * "Search donors" button, the donor cards with "Call" and "WhatsApp" buttons,
//         "Report" button, and "Donated today" (admin only)
//       * the "Who can give blood to whom?" chart
//   - Requests page:
//       * "Open" / "Fulfilled" buttons, the request cards
//       * "Find donors", "Share", "Edit", "Mark fulfilled", "Reopen", "Cancel", "Report" buttons
//       * "Post a request" button and the request form (pop-up) with "Save" and "Close"
//   - All donors page: the list of every donor and the filter box
//   - Sign up page: "next donation date" hint under the last donation date
//   - progressSteps(): the "Posted -> Donor found -> Fulfilled" tracker on request cards
//   - Request cards also show the R-00001 code, units, urgency and verification badges; "Share" and
//     "Timeline" open pop-ups from features.js; requesters get a "☆ Save" button on donor cards
//   - Requests tab follows the active mode: requester = "My requests" (own requests, Confirm donor),
//     donor = the public board without phone numbers, matching requests first, "I can donate";
//     hospital / admin = every request with "Call". loadCounts() sets the red count for the mode.
//   - setDobLimits(): date of birth fields only allow ages 18-60
//   - refreshAll(): reloads the lists after something changes
const GROUPS = ['A+', 'A-', 'B+', 'B-', 'AB+', 'AB-', 'O+', 'O-'];
const TABS = ['find', 'requests', 'donors', 'campaigns', 'profile', 'register', 'login', 'dashboard'];

// Who can give blood to whom (patient group -> donor groups). Same table as server.js.
const COMPAT = {
  'A+': ['A+', 'A-', 'O+', 'O-'], 'A-': ['A-', 'O-'],
  'B+': ['B+', 'B-', 'O+', 'O-'], 'B-': ['B-', 'O-'],
  'AB+': GROUPS, 'AB-': ['A-', 'B-', 'AB-', 'O-'],
  'O+': ['O+', 'O-'], 'O-': ['O-'],
};

let selectedGroup = '';      // '' means "any group"
let reqStatus = 'open';      // which request list is shown: 'open' or 'fulfilled'
let allDonors = [];          // kept so the "All donors" filter works without asking the server again
let me = null;               // the logged-in user (set by account.js), null for visitors

const $ = (id) => document.getElementById(id);

// Stop users from injecting HTML into the page
const esc = (t) => String(t ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// Small helper to talk to the backend. Always throws an Error with a readable message.
async function api(url, method = 'GET', body) {
  let res;
  try {
    res = await fetch(url, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new Error('Cannot reach the server. Is it running?');
  }
  const data = await res.json().catch(() => ({}));
  // Session ended (expired, password changed, suspended): go back to the login page
  if (res.status === 401 && me && !url.startsWith('/api/auth/')) {
    me = null;
    updateNav();
    location.hash = 'login';
    toast('Please log in again.', true);
  }
  if (!res.ok) throw new Error(data.error || 'Something went wrong. Please try again.');
  return data;
}

let toastTimer;
function toast(msg, isError = false) {
  const t = $('toast');
  t.textContent = msg;
  t.className = 'show' + (isError ? ' err' : '');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.className = ''), 3200);
}

// Today's date as YYYY-MM-DD in the user's own time zone
const localToday = () => {
  const d = new Date();
  return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
};
const fmtDate = (d) => new Date(d + 'T00:00:00').toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

function timeAgo(dateStr) {
  const mins = Math.floor((Date.now() - new Date(dateStr.replace(' ', 'T') + 'Z')) / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return mins + ' min ago';
  if (mins < 1440) return Math.floor(mins / 60) + ' h ago';
  return Math.floor(mins / 1440) + ' d ago';
}

// WhatsApp link from a Pakistani number: 0300-1234567 -> https://wa.me/923001234567
function waLink(phone, message = '') {
  let n = phone.replace(/\D/g, '');
  if (n.startsWith('00')) n = n.slice(2);
  else if (n.startsWith('0')) n = '92' + n.slice(1);
  return `https://wa.me/${n}${message ? '?text=' + encodeURIComponent(message) : ''}`;
}

// While a form is being sent, disable its button so it can't be sent twice
async function busy(button, work) {
  const label = button.textContent;
  button.disabled = true;
  button.textContent = 'Please wait…';
  try { await work(); } finally { button.disabled = false; button.textContent = label; }
}

// Progress of a request: Posted -> Donor found -> Fulfilled (used on the board and the dashboard)
const progressSteps = (accepted, fulfilled) => `<ol class="steps">
  <li class="done">Posted</li><li class="${accepted || fulfilled ? 'done' : ''}">Donor found</li><li class="${fulfilled ? 'done' : ''}">Fulfilled</li></ol>`;

const errorBox = (msg) => `<div class="empty">${esc(msg)}</div>`;

// ---------- TABS: the URL hash (#find, #requests...) decides which tab shows ----------
// Visitors only see Log in and Sign up. After login, the dashboard for the user's role opens first.
const GUEST_TABS = ['login', 'register'];
function route() {
  const hash = location.hash.slice(1);
  let tab = hash.split('=')[0];
  if (tab === 'verify' || tab === 'reset') tab = openAccountLink(hash);   // links from emails (account.js)
  if (!TABS.includes(tab)) tab = me ? 'dashboard' : 'login';
  if (!me && !GUEST_TABS.includes(tab)) tab = 'login';                    // must log in first
  if (me && GUEST_TABS.includes(tab)) tab = 'dashboard';                  // already logged in
  if (location.hash.slice(1) !== tab && !hash.includes('=')) history.replaceState(null, '', '#' + tab);
  if (tab === 'dashboard') loadDashboard();
  if (tab === 'requests' && me) loadRequests();                           // always show the newest data
  if (tab === 'donors' && me) loadAllDonors();
  if (tab === 'campaigns' && me) loadCampaigns();                         // features.js
  if (tab === 'profile' && me) loadProfile();                             // account.js
  document.querySelectorAll('[data-view]').forEach((el) => (el.hidden = el.dataset.view !== tab));
  document.querySelectorAll('nav a').forEach((a) => a.classList.toggle('active', a.dataset.tab === tab));
  window.scrollTo(0, 0);
}
window.addEventListener('hashchange', route);

// ---------- Blood group buttons and dropdowns ----------
function setGroup(g) {
  selectedGroup = g;
  document.querySelectorAll('#groupPicker button').forEach((x) => {
    x.classList.toggle('on', x.textContent === g);
    x.setAttribute('aria-pressed', x.textContent === g);
  });
}
['d_group', 'r_group'].forEach((id) => $(id).add(new Option('Choose blood group', '')));
GROUPS.forEach((g) => {
  const b = document.createElement('button');
  b.type = 'button';
  b.textContent = g;
  b.setAttribute('aria-pressed', 'false');
  b.onclick = () => { setGroup(selectedGroup === g ? '' : g); loadDonors(); };   // click again to clear
  $('groupPicker').appendChild(b);
  ['d_group', 'r_group'].forEach((id) => $(id).add(new Option(g, g)));
});

// ---------- Compatibility chart (built once from COMPAT) ----------
$('compatTable').innerHTML =
  `<tr><th>Donor ↓ / Patient →</th>${GROUPS.map((g) => `<th>${g}</th>`).join('')}</tr>` +
  GROUPS.map((donor) => `<tr><th>${donor}</th>${GROUPS.map((patient) =>
    COMPAT[patient].includes(donor) ? '<td class="yes">✓</td>' : '<td></td>').join('')}</tr>`).join('');

// ---------- Stats + city suggestions ----------
async function loadStats() {
  const s = await api('/api/stats');
  $('statDonors').textContent = s.donors;
  $('statAvail').textContent = s.available;
  $('statReq').textContent = s.requests;
}

// Counts on the Requests tab for the ACTIVE mode (the server decides): requester = my open requests,
// donor = open requests I can help with and have not answered, hospital / admin = all open requests
async function loadCounts() {
  if (!me) return;
  try {
    const c = await api('/api/requests/counts');
    $('reqBadge').textContent = c.badge;
    $('reqBadge').hidden = !c.badge;
    $('segOpen').textContent = c.open;
    $('segDone').textContent = c.fulfilled;
  } catch { /* the counts are only a hint */ }
}

// Date of birth fields: only ages 18-60 can be picked (the server checks again, the browser is only a help)
function setDobLimits() {
  const t = new Date();
  const shift = (years, days = 0) => { const d = new Date(t); d.setFullYear(d.getFullYear() - years); d.setDate(d.getDate() + days);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
  document.querySelectorAll('input[data-dob]').forEach((el) => { el.max = shift(18); el.min = shift(61, 1); });
}
setDobLimits();

// Fill every city dropdown (they have a data-cities attribute holding the first, empty choice)
async function loadCities() {
  const cities = await api('/api/cities');
  document.querySelectorAll('select[data-cities]').forEach((sel) => {
    const keep = sel.value;
    sel.innerHTML = `<option value="">${esc(sel.dataset.cities)}</option>` +
      cities.map((c) => `<option>${esc(c)}</option>`).join('');
    sel.value = keep;
  });
}

// ---------- Tab 1: search donors ----------
let searchNo = 0;            // only the newest search may draw its results
async function loadDonors() {
  const mine = ++searchNo;
  $('donorList').innerHTML = '<div class="skeleton"></div><div class="skeleton"></div><div class="skeleton"></div>';
  try {
    const q = new URLSearchParams({ group: selectedGroup, city: $('cityInput').value, compatible: $('compat').checked ? 1 : 0 });
    const donors = await api('/api/donors?' + q);
    if (mine !== searchNo) return;   // a newer search started meanwhile: ignore this old answer
    $('resultCount').textContent = plural(donors.length, 'donor') + ' found';

    $('donorList').innerHTML = donors.length
      ? donors.map((d) => `
        <article class="tag">
          <div class="big"><b>${esc(d.blood_group)}</b></div>
          <div>
            <h3>${esc(d.name)}</h3>
            <p>${esc(d.city)}</p>
            <span class="badge ok">Can donate today</span>${selectedGroup ? (d.blood_group === selectedGroup
              ? '<span class="badge match">Exact match</span>' : '<span class="badge match">Compatible</span>') : ''}
            <div class="actions">
              <a class="call" href="tel:${esc(d.phone)}">Call ${esc(d.phone)}</a>
              <a class="wa" href="${esc(waLink(d.phone, `Assalam o Alaikum ${d.name}, I found you on LifeLine. We need ${selectedGroup || d.blood_group} blood in ${d.city}. Can you help?`))}" target="_blank" rel="noopener">WhatsApp</a>
              ${me?.role === 'admin' ? `<button data-act="donated" data-id="${d.id}" data-name="${esc(d.name)}">Donated today</button>` : ''}
              ${me?.role === 'requester' ? `<button data-fact="save" data-id="${d.id}">☆ Save</button>` : ''}
              ${me && me.role !== 'admin' ? `<button class="quiet" data-act="report" data-type="donor" data-id="${d.id}" data-name="${esc(d.name)}">Report</button>` : ''}
            </div>
          </div>
        </article>`).join('')
      : `<div class="empty">No available donors match this search.<br>
           <button class="link" data-act="post">Post an urgent request</button> so donors can find you.</div>`;
  } catch (err) {
    if (mine !== searchNo) return;
    $('resultCount').textContent = '';
    $('donorList').innerHTML = errorBox(err.message);
  }
}

// ---------- Tab 2: requests (open / fulfilled) ----------
let openRequests = [];       // kept so the Edit button can fill in the form
let requestNo = 0;
async function loadRequests() {
  const mine = ++requestNo;
  const status = reqStatus;
  const open = status === 'open';
  try {
    // Requester mode: my own requests only, with the donors who answered (same cards as the dashboard)
    if (me?.role === 'requester') {
      const d = await api('/api/me/dashboard');
      if (mine !== requestNo) return;
      const list = d.requests.filter((r) => !r.cancelled && (open ? !r.fulfilled : r.fulfilled));
      dash = d;                                                        // requestCard reads the same data
      $('requestList').innerHTML = list.length ? list.map((r) => `<div class="card">${requestCard(r)}</div>`).join('')
        : open ? '<div class="empty">You have no open requests. <button class="link" data-act="post">Post a request</button></div>'
               : '<div class="empty">No fulfilled requests yet.</div>';
      loadCounts();
      return;
    }
    const reqs = await api('/api/requests?status=' + status);
    if (mine !== requestNo) return;  // the Open/Fulfilled switch changed meanwhile
    if (open) openRequests = reqs;
    const donorMode = me?.role === 'donor';
    $('requestList').innerHTML = reqs.length
      ? reqs.map((r) => `
        <article class="tag req-card ${open ? '' : 'done'}">
          <header>
            <div class="big"><b>${esc(r.blood_group)}</b></div>
            <div>
              <h3>${esc(r.patient)}</h3>
              <p>${esc(r.hospital)}, ${esc(r.city)}</p>
              <p class="small">${open ? `Posted ${timeAgo(r.created_at)}` : `Fulfilled ${timeAgo(r.fulfilled_at || r.created_at)}`}</p>
            </div>
          </header>
          <div>
            ${r.note ? `<p class="note">${esc(r.note)}</p>` : ''}
            <p class="small">${code('R', r.id)} · ${unitsText(r)} needed</p>
            ${progressSteps(r.accepted, !open)}
            <div class="badges">${verifyBadge(r)}${open
              ? `${urgencyBadge(r)}<span class="badge ${r.helpers ? 'ok' : 'wait'}">${
                  r.helpers ? plural(r.helpers, 'donor') + ' can help' : 'No matching donors yet'}</span>${
                  r.accepted ? `<span class="badge match">${plural(r.accepted, 'donor')} accepted</span>` : ''}${
                  r.mine ? '<span class="badge mine">Your request</span>' : ''}${
                  donorMode && r.match ? '<span class="badge match">Matches you</span>' : ''}${
                  r.my_response ? `<span class="badge ${r.my_response === 'accepted' ? 'ok' : 'wait'}">You ${r.my_response}</span>` : ''}`
              : '<span class="badge done">Fulfilled</span>'}</div>
            <div class="actions">
              ${open ? `
                ${r.phone ? `<a class="call" href="tel:${esc(r.phone)}">Call ${esc(r.phone)}</a>` : ''}
                ${donorMode && r.match && r.my_response !== 'accepted' ? `<button data-dact="respond" data-id="${r.id}" data-status="accepted">I can donate</button>` : ''}
                ${!donorMode ? `<button data-act="find" data-group="${esc(r.blood_group)}" data-city="${esc(r.city)}">Find donors</button>` : ''}
                <button data-fact="share" data-id="${r.id}">Share</button>
                ${r.can_manage ? `<button data-fact="timeline" data-id="${r.id}">Timeline</button>` : ''}
                ${r.can_manage ? `
                  <button data-act="edit" data-id="${r.id}">Edit</button>
                  <button data-act="fulfill" data-id="${r.id}">Mark fulfilled</button>
                  <button data-act="cancel" data-id="${r.id}">Cancel request</button>` : ''}
                ${me && !r.mine && me.role !== 'admin' ? `<button class="quiet" data-act="report" data-type="request" data-id="${r.id}" data-name="${esc(r.patient)}">Report</button>` : ''}`
              : r.can_manage ? `<button data-act="reopen" data-id="${r.id}">Reopen</button>` : ''}
            </div>
            ${donorMode && open && r.match && !r.my_response ? '<p class="small muted">Tap "I can donate": the requester sees your name and number, confirms you, and then you get their contact.</p>' : ''}
          </div>
        </article>`).join('')
      : open ? '<div class="empty">No open requests right now. That is good news.</div>'
             : '<div class="empty">No fulfilled requests yet.</div>';
    loadCounts();
  } catch (err) {
    $('requestList').innerHTML = errorBox(err.message);
  }
}

// ---------- Tab 3: all donors with their status (+ quick filter) ----------
async function loadAllDonors() {
  try {
    allDonors = await api('/api/donors/all');
    renderAllDonors();
  } catch (err) {
    $('allCount').textContent = '';
    $('allDonors').innerHTML = errorBox(err.message);
  }
}

function renderAllDonors() {
  const f = $('allFilter').value.trim().toLowerCase();
  const list = !f ? allDonors : allDonors.filter((d) =>
    d.name.toLowerCase().includes(f) || d.city.toLowerCase().includes(f) || d.blood_group.toLowerCase() === f);
  $('allCount').textContent = f ? `${list.length} of ${plural(allDonors.length, 'donor')}` : plural(allDonors.length, 'donor');
  $('allDonors').innerHTML = list.length
    ? list.map((d) => `
      <article class="tag ${d.eligible ? '' : 'wait'}">
        <div class="big"><b>${esc(d.blood_group)}</b></div>
        <div>
          <h3>${esc(d.name)}</h3>
          <p>${esc(d.city)}</p>
          ${d.eligible
            ? '<span class="badge ok">Can donate today</span>'
            : `<span class="badge wait">Available again ${fmtDate(d.next_date)}</span>`}
          ${d.last_donation ? `<p class="small">Last donated ${fmtDate(d.last_donation)}</p>` : '<p class="small">Has not donated yet</p>'}
        </div>
      </article>`).join('')
    : `<div class="empty">${allDonors.length ? 'No donors match this filter.' : 'No donors registered yet.'}</div>`;
}
$('allFilter').addEventListener('input', renderAllDonors);

// ---------- Buttons inside cards (one listener for all of them) ----------
document.addEventListener('click', async (e) => {
  const b = e.target.closest('[data-act]');
  if (!b) return;
  const { act, id, group, city, name } = b.dataset;
  try {
    if (act === 'post') return openRequestDialog();
    if (act === 'find') {              // jump to search with this request's details filled in
      setGroup(group);
      $('cityInput').value = city;
      $('compat').checked = true;
      location.hash = 'find';
      return loadDonors();
    }
    if (act === 'edit') return openRequestDialog(openRequests.find((r) => String(r.id) === id));
    if (act === 'report') return openReport(b.dataset.type, id, name);    // account.js

    if (act === 'donated') {
      if (!confirm(`Mark ${name} as having donated today? They will be hidden from search for 90 days.`)) return;
      await api(`/api/donors/${id}/donated`, 'PUT');
      toast('Thank you! Donor hidden from search for 90 days.');
    }
    if (act === 'fulfill') {
      if (!confirm('Mark this request as fulfilled?')) return;
      await api(`/api/requests/${id}/fulfill`, 'PUT');
      toast('Request marked as fulfilled. Thank you, donors!');
    }
    if (act === 'cancel') {
      if (!confirm('Cancel this request? It will be removed from the board.')) return;
      await api(`/api/requests/${id}/cancel`, 'PUT');
      toast('Request cancelled.');
    }
    if (act === 'reopen') {
      await api(`/api/requests/${id}/reopen`, 'PUT');
      toast('Request reopened.');
      reqStatus = 'open';
      syncSeg();
    }
    refreshAll();
  } catch (err) { toast(err.message, true); }
});


function syncSeg() {
  document.querySelectorAll('[data-view=requests] .seg button').forEach((x) => x.classList.toggle('on', x.dataset.status === reqStatus));
}
document.querySelector('[data-view=requests] .seg').onclick = (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  reqStatus = b.dataset.status;
  syncSeg();
  loadRequests();
};

// ---------- Register form: show when the donor can give blood next ----------
$('d_last').max = localToday();
$('d_last').addEventListener('input', () => {
  const v = $('d_last').value;
  const hint = $('eligHint');
  if (!v) { hint.textContent = ''; hint.className = 'hint'; return; }
  if (v > localToday()) { hint.textContent = 'This date is in the future.'; hint.className = 'hint bad'; return; }
  const next = new Date(v + 'T00:00:00');
  next.setDate(next.getDate() + 90);
  const nextStr = new Date(next.getTime() - next.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
  if (nextStr <= localToday()) {
    hint.textContent = 'Great, you can donate again today. You will show up in search right away.';
    hint.className = 'hint good';
  } else {
    hint.textContent = `You can donate again on ${fmtDate(nextStr)}. Until then you are hidden from search.`;
    hint.className = 'hint';
  }
});

// ---------- Forms ----------
// Checks every field of a form in the browser and shows the first problem (the server checks again)
function formOk(form, errorBox) {
  errorBox.textContent = '';
  for (const el of form.elements) {
    if (!el.willValidate || el.checkValidity()) continue;
    const label = form.querySelector(`label[for="${el.id}"]`)?.firstChild?.textContent.trim() || 'This field';
    errorBox.textContent = el.validity.valueMissing ? `${label} is required.`
      : el.validity.customError ? el.validationMessage
      : el.validity.patternMismatch ? `${label}: ${el.title}.`
      : `${label}: ${el.validationMessage}`;
    el.focus();
    return false;
  }
  return true;
}

// Post a new request, or save changes to one (r_id is set when editing)
$('requestForm').onsubmit = (e) => {
  e.preventDefault();
  if (!formOk(e.target, $('requestError'))) return;
  const id = $('r_id').value;
  busy($('requestSave'), async () => {
    try {
      const body = {
        patient: $('r_patient').value, blood_group: $('r_group').value, hospital: $('r_hospital').value,
        city: $('r_city').value, phone: $('r_phone').value, note: $('r_note').value,
        units: Number($('r_units').value), urgency: $('r_urgency').value,
      };
      if (id) await api(`/api/requests/${id}`, 'PUT', body);
      else await api('/api/requests', 'POST', body);
      e.target.reset();
      $('requestDialog').close();
      toast(id ? 'Request updated.' : 'Request posted to the urgent board.');
      reqStatus = 'open';
      syncSeg();
      if (!id) location.hash = 'requests';
      refreshAll();
    } catch (err) { $('requestError').textContent = err.message; }
  });
};

// New request (only requester accounts), or edit an existing one
function openRequestDialog(r) {
  if (!me) { toast('Please log in with a requester account to post a request.', true); location.hash = 'login'; return; }
  if (!r && me.role !== 'requester') {
    toast(me.modes?.requester ? 'Switch to Requester mode (account menu, top right) to post a request.'
      : me.modes ? 'Choose "Also request blood" in the account menu (top right) to post a request.'
      : 'Only personal accounts can post blood requests.', true);
    return;
  }
  $('requestForm').reset();
  $('requestError').textContent = '';
  $('r_id').value = r ? r.id : '';
  $('requestTitle').textContent = r ? 'Edit request' : 'Post an urgent request';
  $('requestSave').textContent = r ? 'Save changes' : 'Post request';
  if (r) {
    for (const f of ['patient', 'blood_group', 'hospital', 'city', 'phone', 'note', 'units', 'urgency']) $('r_' + (f === 'blood_group' ? 'group' : f)).value = r[f] || '';
  } else {
    if (selectedGroup) $('r_group').value = selectedGroup;          // reuse what was searched
    if ($('cityInput').value) $('r_city').value = $('cityInput').value;
    $('r_phone').value = me.phone || '';
  }
  $('requestDialog').showModal();
  $('r_patient').focus();
}

$('openRequest').onclick = () => openRequestDialog();
$('closeRequest').onclick = () => $('requestDialog').close();
$('searchBtn').onclick = loadDonors;
$('compat').onchange = loadDonors;
$('cityInput').onchange = loadDonors;

function refreshAll() {
  if (!me) return;                     // nothing to load until someone logs in
  loadStats().catch(() => toast('Cannot reach the server. Is it running?', true));
  loadDonors();
  loadRequests();
  loadAllDonors();
  if (me && location.hash === '#dashboard') loadDashboard();
}
// The app starts at the end of account.js, after it has checked who is logged in.
