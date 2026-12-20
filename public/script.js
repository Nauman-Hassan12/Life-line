// ===== LIFELINE - BLOOD DONOR FINDER - FRONTEND LOGIC =====
const GROUPS = ['A+', 'A-', 'B+', 'B-', 'AB+', 'AB-', 'O+', 'O-'];
const TABS = ['find', 'requests', 'donors', 'register'];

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

const errorBox = (msg) => `<div class="empty">${esc(msg)}</div>`;

// ---------- TABS: the URL hash (#find, #requests...) decides which tab shows ----------
function route() {
  let tab = location.hash.slice(1);
  if (!TABS.includes(tab)) tab = 'find';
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
  $('reqBadge').textContent = s.requests;
  $('segOpen').textContent = s.requests;
  $('segDone').textContent = s.fulfilled;
}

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
              <button data-act="donated" data-id="${d.id}" data-name="${esc(d.name)}">Donated today</button>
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
function shareText(r) {
  return `URGENT: ${r.blood_group} blood needed for ${r.patient} at ${r.hospital}, ${r.city}.` +
    `${r.note ? ' ' + r.note + '.' : ''} Contact: ${r.phone}. Please share. (LifeLine)`;
}

let openRequests = [];       // kept so the Share button can build its message
let requestNo = 0;
async function loadRequests() {
  const mine = ++requestNo;
  const status = reqStatus;
  try {
    const reqs = await api('/api/requests?status=' + status);
    if (mine !== requestNo) return;  // the Open/Fulfilled switch changed meanwhile
    const open = status === 'open';
    if (open) openRequests = reqs;
    $('requestList').innerHTML = reqs.length
      ? reqs.map((r) => `
        <article class="tag ${open ? '' : 'done'}">
          <div class="big"><b>${esc(r.blood_group)}</b></div>
          <div>
            <h3>${esc(r.patient)}</h3>
            <p>${esc(r.hospital)}, ${esc(r.city)}</p>
            ${r.note ? `<p>${esc(r.note)}</p>` : ''}
            ${open
              ? `<span class="badge urgent">Urgent · ${timeAgo(r.created_at)}</span><span class="badge ${r.helpers ? 'ok' : 'wait'}">${
                  r.helpers ? plural(r.helpers, 'donor') + ' can help' : 'No matching donors yet'}</span>`
              : `<span class="badge done">Fulfilled · ${timeAgo(r.fulfilled_at || r.created_at)}</span>`}
            <div class="actions">
              ${open ? `
                <a class="call" href="tel:${esc(r.phone)}">Call ${esc(r.phone)}</a>
                <button data-act="find" data-group="${esc(r.blood_group)}" data-city="${esc(r.city)}">Find donors</button>
                <button data-act="share" data-id="${r.id}">Share</button>
                <button data-act="fulfill" data-id="${r.id}">Mark fulfilled</button>`
              : `<button data-act="reopen" data-id="${r.id}">Reopen</button>`}
            </div>
          </div>
        </article>`).join('')
      : open ? '<div class="empty">No open requests right now. That is good news.</div>'
             : '<div class="empty">No fulfilled requests yet.</div>';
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
    if (act === 'share') return shareRequest(openRequests.find((r) => String(r.id) === id));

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
    if (act === 'reopen') {
      await api(`/api/requests/${id}/reopen`, 'PUT');
      toast('Request reopened.');
      reqStatus = 'open';
      syncSeg();
    }
    refreshAll();
  } catch (err) { toast(err.message, true); }
});

// Share a request: phone share sheet if available, otherwise copy the text
async function shareRequest(r) {
  if (!r) return;
  const message = shareText(r);
  try {
    if (navigator.share) {
      await navigator.share({ title: 'Urgent blood request', text: message });
    } else {
      await navigator.clipboard.writeText(message);
      toast('Request copied. Paste it in WhatsApp or anywhere else.');
    }
  } catch (err) {
    if (err.name !== 'AbortError') toast('Could not share. Please copy the details by hand.', true);
  }
}

function syncSeg() {
  document.querySelectorAll('.seg button').forEach((x) => x.classList.toggle('on', x.dataset.status === reqStatus));
}
document.querySelector('.seg').onclick = (e) => {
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
$('donorForm').onsubmit = (e) => {
  e.preventDefault();
  const button = e.submitter || e.target.querySelector('button');
  busy(button, async () => {
    try {
      await api('/api/donors', 'POST', {
        name: $('d_name').value, phone: $('d_phone').value, blood_group: $('d_group').value,
        city: $('d_city').value, last_donation: $('d_last').value,
      });
      e.target.reset();
      $('eligHint').textContent = '';
      toast('You are registered. Thank you for saving lives!');
      refreshAll();
      $('allFilter').value = '';
      location.hash = 'donors';
    } catch (err) { toast(err.message, true); }
  });
};

$('requestForm').onsubmit = (e) => {
  e.preventDefault();
  const button = e.submitter || e.target.querySelector('button:last-child');
  busy(button, async () => {
    try {
      await api('/api/requests', 'POST', {
        patient: $('r_patient').value, blood_group: $('r_group').value, hospital: $('r_hospital').value,
        city: $('r_city').value, phone: $('r_phone').value, note: $('r_note').value,
      });
      e.target.reset();
      $('requestDialog').close();
      toast('Request posted to the urgent board.');
      reqStatus = 'open';
      syncSeg();
      location.hash = 'requests';
      refreshAll();
    } catch (err) { toast(err.message, true); }
  });
};

function openRequestDialog() {
  if (selectedGroup) $('r_group').value = selectedGroup;          // reuse what was searched
  if ($('cityInput').value.trim()) $('r_city').value = $('cityInput').value.trim();
  $('requestDialog').showModal();
  $('r_patient').focus();
}

$('openRequest').onclick = openRequestDialog;
$('closeRequest').onclick = () => $('requestDialog').close();
$('searchBtn').onclick = loadDonors;
$('compat').onchange = loadDonors;
$('cityInput').onchange = loadDonors;

function refreshAll() {
  loadStats().catch(() => toast('Cannot reach the server. Is it running?', true));
  loadDonors();
  loadRequests();
  loadAllDonors();
}
route();
loadCities().catch(() => toast('Cannot reach the server. Is it running?', true));
refreshAll();
