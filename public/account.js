// FILE: public/account.js  -  frontend for accounts and dashboards (runs in the browser)
// -------------------------------------------------------------------------------------
// What this file contains:
//   - loadMe() / updateNav(): finds who is logged in and shows the right top-bar buttons,
//     plus the "who am I" chip (first letter, name and role) in the top bar
//   - Sign up page: "Donate blood" / "Request blood" choice, password strength check,
//     "Create account" button
//   - Log in page: "Log in" button, "Forgot password?" link, "Send reset link" button,
//     "Save new password" form, "Create an account" link, the "Quick demo login" buttons
//     (Donor / Requester / Hospital / Admin) and the newest open requests on the left (group, city, time)
//   - Top-bar account menu (keyboard and screen-reader friendly): "My profile", "Switch to Donor / Requester
//     mode" or "Also request blood" / "Also become a donor" (pop-up), "Log out"
//   - My profile page: details, eligibility, donation history, "Pause alerts", "Edit profile",
//     "Change password", "Download certificate"
//   - Report pop-up: "Send report" and "Cancel" buttons
//   - Dashboard (one page, different for each role):
//      * the same red banner for every role, with the most important news (donors: eligibility and
//        missing date of birth) and quick buttons ("See matching requests", "+ Post a request", ...)
//       * everyone: account details, notifications ("Mark all read"; donors also "⚙ Reminder settings"),
//         "Send the link again" (verify email)
//       * donor: eligibility, "Pause / Resume" availability button, "Add donation" form,
//         donation history, matching requests with "I can donate" / "Decline" buttons
//       * requester: "Post a request" button, my requests with accepted donors,
//         "Confirm donor", "Edit", "Mark fulfilled", "Reopen", "Cancel" buttons
//       * admin: statistics and the Users / Requests / Reports / Email outbox tabs with
//         "Suspend", "Re-activate", "Mark reviewed", "Resolve" buttons
//   - Hospital sign up and dashboard (teal) and the newer admin tabs (Verify requests, Hospitals,
//     Campaigns, Analytics, Audit log) are drawn with the helpers in features.js
//   - Live updates: every 15 seconds the page asks the server for news, so what one role does
//     shows up for the others without refreshing (with a 🔔 pop-up for new notifications)
//   - Starts the app when the page opens (at the bottom of the file)
// The browser only shows or hides buttons; the server decides what each user may really do.
//
// Uses the helpers from script.js ($, api, esc, toast, busy, formOk, fmtDate, plural, timeAgo, refreshAll).
// The browser only shows or hides buttons; the server decides what each user may really do.

let dash = null;            // last dashboard data
let adminData = null;       // last admin overview
let adminTab = 'verify';
let resetCode = '';         // code from a "reset password" email link

// ---------- who is logged in ----------
async function loadMe() {
  try { me = (await api('/api/auth/me')).user; } catch { me = null; }
  updateNav();
}

const ROLE_NAMES = { donor: 'Donor', requester: 'Requester', hospital: 'Hospital', admin: 'Admin' };
function updateNav() {
  document.querySelectorAll('.guest').forEach((el) => (el.hidden = !!me));
  document.querySelectorAll('.member').forEach((el) => (el.hidden = !me));
  // the user button in the top bar: first letter, first name and the ACTIVE mode; it opens the account menu
  $('userChip').innerHTML = me ? `<b class="avatar">${esc(me.name[0])}</b>
    <span>${esc(me.name.split(' ')[0])}<small>${ROLE_NAMES[me.role]}</small></span>` : '';
  $('userChip').setAttribute('aria-label', me ? `Account menu: ${me.name}, ${ROLE_NAMES[me.role]} mode` : 'Account menu');
  $('userMenu').innerHTML = me ? menuItems() : '';
  $('reqTabLabel').textContent = me?.role === 'requester' ? 'My requests' : me?.role === 'donor' ? 'Blood requests' : 'Requests';
  closeMenu(false);
  if (!me) lastNotifId = null;
}

// ---------- account menu: My profile, switch mode (or turn the other mode on), Log out ----------
function menuItems() {
  let mode = '';
  if (me.modes) {                                   // personal accounts only (not hospital / admin)
    const other = me.role === 'donor' ? 'requester' : 'donor';
    mode = me.modes[other]
      ? `<button type="button" role="menuitem" data-menu="mode" data-mode="${other}">Switch to ${ROLE_NAMES[other]} mode</button>`
      : other === 'requester' ? '<button type="button" role="menuitem" data-menu="enable-requester">Also request blood</button>'
      : '<button type="button" role="menuitem" data-menu="enable-donor">Also become a donor</button>';
  }
  return `<p class="menu-note">${esc(me.email)}</p>
    <a role="menuitem" href="#profile">My profile</a>${mode}<hr>
    <button type="button" role="menuitem" id="logoutBtn" data-menu="logout">Log out</button>`;
}
const menuOpen = () => !$('userMenu').hidden;
function openMenu() {
  $('userMenu').hidden = false;
  $('userChip').setAttribute('aria-expanded', 'true');
  $('userMenu').querySelector('[role=menuitem]')?.focus();
}
function closeMenu(focusButton = true) {
  if (!menuOpen()) return;
  $('userMenu').hidden = true;
  $('userChip').setAttribute('aria-expanded', 'false');
  if (focusButton) $('userChip').focus();
}
$('userChip').onclick = () => (menuOpen() ? closeMenu() : openMenu());
document.addEventListener('click', (e) => { if (menuOpen() && !e.target.closest('.user-menu')) closeMenu(false); });
document.addEventListener('keydown', (e) => {
  if (!menuOpen()) return;
  if (e.key === 'Escape') { e.preventDefault(); closeMenu(); }
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {             // move between the menu items
    e.preventDefault();
    const items = [...$('userMenu').querySelectorAll('[role=menuitem]')];
    const i = items.indexOf(document.activeElement);
    items[(i + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length].focus();
  }
});
$('userMenu').addEventListener('click', async (e) => {
  const item = e.target.closest('[role=menuitem]');
  if (!item) return;
  closeMenu(false);
  const action = item.dataset.menu;
  try {
    if (action === 'logout') return logOut();
    if (action === 'enable-donor') return openBecomeDonor();
    if (action === 'mode' || action === 'enable-requester') {
      const res = action === 'mode' ? await api('/api/me/mode', 'POST', { mode: item.dataset.mode }) : await api('/api/me/enable-requester', 'POST');
      me = res.user;
      updateNav();
      toast(action === 'mode' ? `You are now in ${ROLE_NAMES[me.role]} mode.` : 'Requester mode is on. You can post a request now.');
      location.hash = 'dashboard';
      route();
      refreshAll();
    }
  } catch (err) { toast(err.message, true); }
});

function openBecomeDonor() {
  $('becomeDonorForm').reset();
  $('becomeDonorError').textContent = '';
  $('bd_group').innerHTML = '<option value="">Choose</option>' + GROUPS.map((g) => `<option>${g}</option>`).join('');
  $('bd_last').max = localToday();
  $('becomeDonorDialog').showModal();
}
$('becomeDonorForm').onsubmit = (e) => {
  e.preventDefault();
  if (!formOk(e.target, $('becomeDonorError'))) return;
  busy(e.submitter || e.target.querySelector('.btn:not(.ghost)'), async () => {
    try {
      me = (await api('/api/me/enable-donor', 'POST', { blood_group: $('bd_group').value, city: $('bd_city').value,
        date_of_birth: $('bd_dob').value, last_donation: $('bd_last').value })).user;
      $('becomeDonorDialog').close();
      updateNav();
      toast('Your donor profile is ready. You are now in Donor mode.');
      location.hash = 'dashboard';
      route();
      refreshAll();
    } catch (err) { $('becomeDonorError').textContent = err.message; }
  });
};

function setUnread(n) {
  $('notifBadge').hidden = !n;
  $('notifBadge').textContent = n;
}

// ---------- browser checks for passwords (the server checks again) ----------
function strongEnough(pw) {
  if (pw.length < 8) return 'Password must be at least 8 characters.';
  if (!/[a-z]/.test(pw) || !/[A-Z]/.test(pw) || !/\d/.test(pw) || !/[^A-Za-z0-9]/.test(pw))
    return 'Password needs an upper case letter, a lower case letter, a number and a symbol.';
  return '';
}
document.addEventListener('input', (e) => {
  const el = e.target;
  if (el.matches('[data-strong]')) {
    el.setCustomValidity(el.value ? strongEnough(el.value) : '');
    const other = document.querySelector(`[data-confirm="${el.id}"]`);
    if (other?.value) other.dispatchEvent(new Event('input', { bubbles: true }));
  }
  if (el.matches('[data-confirm]')) {
    el.setCustomValidity(el.value && el.value !== $(el.dataset.confirm).value ? 'The two passwords do not match.' : '');
  }
});

// ---------- sign up ----------
function showRoleFields() {
  const role = document.querySelector('input[name=role]:checked').value;
  for (const [id, on] of [['donorFields', role === 'donor'], ['orgFields', role === 'hospital']]) {
    $(id).hidden = !on;
    $(id).disabled = !on;                      // disabled fields are not checked or sent
  }
}
document.querySelectorAll('input[name=role]').forEach((r) => (r.onchange = showRoleFields));
showRoleFields();

$('donorForm').onsubmit = (e) => {
  e.preventDefault();
  if (!formOk(e.target, $('regError'))) return;
  const role = document.querySelector('input[name=role]:checked').value;
  busy(e.submitter || e.target.querySelector('.btn'), async () => {
    try {
      const body = {
        role, name: $('d_name').value, email: $('d_email').value, phone: $('d_phone').value,
        password: $('d_password').value, confirm: $('d_confirm').value,
      };
      if (role === 'donor') Object.assign(body, { blood_group: $('d_group').value, city: $('d_city').value, last_donation: $('d_last').value, date_of_birth: $('d_dob').value });
      if (role === 'hospital') Object.assign(body, { org_type: $('o_type').value, city: $('o_city').value, address: $('o_address').value });
      const res = await api('/api/auth/register', 'POST', body);
      me = res.user;
      lastVerifyLink = res.demo_verify_link;
      e.target.reset();
      showRoleFields();
      $('eligHint').textContent = '';
      updateNav();
      toast('Account created. Welcome to LifeLine!');
      location.hash = 'dashboard';
      refreshAll();
    } catch (err) { $('regError').textContent = err.message; }
  });
};

// ---------- log in / forgot / reset ----------
function showLoginForm(which) {
  for (const id of ['loginForm', 'forgotForm', 'resetForm']) $(id).hidden = id !== which;
  $('loginTitle').textContent = { loginForm: 'Log in', forgotForm: 'Forgot password', resetForm: 'Choose a new password' }[which];
}
$('showForgot').onclick = () => showLoginForm('forgotForm');

// "Quick demo login" buttons: fill in a demo account and log in
const DEMO = {
  donor: ['ahmed@lifeline.test', 'Demo@1234'],
  requester: ['requester@lifeline.test', 'Demo@1234'],
  hospital: ['hospital@lifeline.test', 'Demo@1234'],
  admin: ['admin@lifeline.test', 'Admin@12345'],
};
document.querySelectorAll('[data-demo]').forEach((b) => (b.onclick = () => {
  [$('l_email').value, $('l_password').value] = DEMO[b.dataset.demo];
  $('loginForm').requestSubmit();
}));

// Login page: the newest open requests (only blood group, city and time come from the server)
async function loadLiveRequests() {
  try {
    const list = await api('/api/public/urgent');
    $('liveRequests').innerHTML = list.length ? list.map((r) => `<li><b>${esc(r.blood_group)}</b><span>${esc(r.city)}</span>
      <small>Posted ${timeAgo(r.created_at)}</small></li>`).join('') : '<li class="muted-light">No open requests right now.</li>';
  } catch { $('liveRequests').innerHTML = '<li class="muted-light">Live requests could not be loaded.</li>'; }
}
document.querySelectorAll('[data-back-login]').forEach((b) => (b.onclick = () => showLoginForm('loginForm')));

$('loginForm').onsubmit = (e) => {
  e.preventDefault();
  if (!formOk(e.target, $('loginError'))) return;
  busy(e.submitter || e.target.querySelector('.btn'), async () => {
    try {
      me = (await api('/api/auth/login', 'POST', { email: $('l_email').value, password: $('l_password').value })).user;
      e.target.reset();
      updateNav();
      toast(`Welcome back, ${me.name}!`);
      location.hash = 'dashboard';
      refreshAll();
    } catch (err) { $('loginError').textContent = err.message; }
  });
};

$('forgotForm').onsubmit = (e) => {
  e.preventDefault();
  if (!formOk(e.target, $('forgotError'))) return;
  busy(e.submitter || e.target.querySelector('.btn'), async () => {
    try {
      const res = await api('/api/auth/forgot', 'POST', { email: $('f_email').value });
      e.target.reset();
      showLoginForm('loginForm');
      toast(res.message);
    } catch (err) { $('forgotError').textContent = err.message; }
  });
};

$('resetForm').onsubmit = (e) => {
  e.preventDefault();
  if (!formOk(e.target, $('resetError'))) return;
  busy(e.submitter || e.target.querySelector('.btn'), async () => {
    try {
      await api('/api/auth/reset', 'POST', { token: resetCode, password: $('n_password').value, confirm: $('n_confirm').value });
      e.target.reset();
      resetCode = '';
      me = null;
      updateNav();
      showLoginForm('loginForm');
      toast('Password changed. Please log in with your new password.');
    } catch (err) { $('resetError').textContent = err.message; }
  });
};

// Links from emails: #verify=CODE and #reset=CODE. Returns the tab to show.
function openAccountLink(hash) {
  const [kind, code] = hash.split('=');
  history.replaceState(null, '', kind === 'reset' ? '#login' : '#dashboard');   // keep the code out of the address bar
  if (kind === 'reset') {
    resetCode = code;
    showLoginForm('resetForm');
    return 'login';
  }
  api('/api/auth/verify', 'POST', { token: code })
    .then(() => { toast('Email verified. Thank you!'); return loadMe(); })
    .then(() => { if (me) loadDashboard(); })
    .catch((err) => toast(err.message, true));
  return me ? 'dashboard' : 'login';
}

async function logOut() {
  try { await api('/api/auth/logout', 'POST'); } catch { /* still log out here */ }
  me = null;
  dash = adminData = null;
  updateNav();
  toast('You are logged out.');
  location.hash = 'login';
  loadLiveRequests();
}

// ---------- report a donor or request ----------
let reportTarget = null;
function openReport(type, id, name) {
  if (!me) { location.hash = 'login'; return; }
  reportTarget = { target_type: type, target_id: Number(id) };
  $('reportWhat').textContent = `Reporting ${type === 'donor' ? 'donor' : 'the request for'} ${name}. An administrator will check it.`;
  $('reportForm').reset();
  $('reportError').textContent = '';
  $('reportDialog').showModal();
}
$('reportForm').onsubmit = (e) => {
  e.preventDefault();
  if (!formOk(e.target, $('reportError'))) return;
  busy(e.submitter || e.target.querySelector('.btn:last-child'), async () => {
    try {
      await api('/api/reports', 'POST', { ...reportTarget, reason: $('rep_reason').value });
      $('reportDialog').close();
      toast('Thank you. The administrators will look at your report.');
    } catch (err) { $('reportError').textContent = err.message; }
  });
};
document.querySelectorAll('[data-close]').forEach((b) => (b.onclick = () => $(b.dataset.close).close()));

// ---------- dashboard ----------
let lastVerifyLink = '';    // demo only: there is no mail server, so the link is shown on the page
const statusBadge = (ok, yes, no) => `<span class="badge ${ok ? 'ok' : 'wait'}">${ok ? yes : no}</span>`;
const dateTime = (s) => s ? new Date(s.replace(' ', 'T') + 'Z').toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '';

let lastNotifId = null;     // newest notification seen (null = not checked yet), so new ones pop up as a message
function announceNew(list) {
  const newest = list[0]?.id || 0;
  if (lastNotifId !== null && newest > lastNotifId) toast('🔔 ' + list[0].message);
  lastNotifId = Math.max(lastNotifId ?? 0, newest);
}

async function loadDashboard() {
  if (!me) return;
  try {
    dash = await api('/api/me/dashboard');
    me = dash.user;
    announceNew(dash.notifications);
    if (me.role === 'admin') adminData = await api('/api/admin/overview');
    if (me.role === 'hospital') orgData = await api('/api/org/dashboard');
    renderDashboard();
  } catch (err) {
    if (/log in/i.test(err.message)) { me = null; updateNav(); location.hash = 'login'; }
    $('dash').innerHTML = errorBox(err.message);
  }
}

function renderDashboard() {
  const u = dash.user;
  const unread = dash.notifications.filter((n) => !n.is_read).length;
  setUnread(unread);

  let html = `${banner(u)}
    <div class="dash-grid">
      <section class="card">
        <h3>My account</h3>
        <dl class="facts">
          <dt>Account ID</dt><dd><b>${esc(u.account_id)}</b></dd>
          <dt>Email</dt><dd>${esc(u.email)} ${statusBadge(u.email_verified, 'Verified', 'Not verified')}</dd>
          <dt>Phone</dt><dd>${esc(u.phone || '-')}</dd>
          <dt>Member since</dt><dd>${esc(fmtDate(u.created_at.slice(0, 10)))}</dd>
        </dl>
        ${u.email_verified ? '' : `
          <div class="notice">Please verify your email address.
            ${lastVerifyLink ? `<br><span class="muted">Demo mode (no email service connected):</span> <a href="${esc(lastVerifyLink.slice(lastVerifyLink.indexOf('#')))}">Verify now</a>` : ''}
            <br><button class="link" data-dact="resend">Send a new verification link</button>
          </div>`}
        <div class="actions"><a href="#profile">Edit profile or password</a></div>
      </section>
      <section class="card">
        <div class="section-head small-head"><h3>Notifications</h3>${unread ? '<button class="link" data-dact="read">Mark all read</button>' : ''}</div>
        ${dash.notifications.length ? `<ul class="list">${dash.notifications.map((n) =>
          `<li class="${n.is_read ? '' : 'unread'}">${esc(n.message)}<span class="muted"> · ${timeAgo(n.created_at)}</span></li>`).join('')}</ul>`
          : '<p class="muted">No notifications yet.</p>'}
        ${u.role === 'donor' && dash.donor ? reminderSettings(dash.donor) : ''}
      </section>
    </div>`;

  if (u.role === 'donor') html += donorSections() + donorExtras();
  if (u.role === 'requester') html += requesterSections() + requesterExtras();
  if (u.role === 'hospital') html += hospitalSections();
  if (u.role === 'admin') html += adminSections();
  $('dash').innerHTML = html;
  fillCitySelects();
  fillHospitals();
}

// Big coloured box at the top: greeting, what matters most for this role, quick buttons
function banner(u) {
  const roleName = { donor: 'Donor', requester: 'Requester', hospital: 'Hospital / blood bank', admin: 'Administrator' }[u.role];
  let line = '';
  let buttons = '';
  let warning = '';
  if (u.role === 'donor' && dash.donor) {
    const d = dash.donor;
    const waiting = dash.incoming.filter((r) => !r.my_response).length;
    line = `${eligibilityLine(d)} ${!d.available ? 'Your alerts are paused, so people who need blood cannot find you right now.'
      : d.can_donate && waiting ? `${plural(waiting, 'request')} near you ${waiting === 1 ? 'needs' : 'need'} your answer.` : ''}`;
    warning = ageWarning(d);
    buttons = `<button class="btn small light" data-dact="scroll" data-target="incomingBox">See matching requests</button>
      <a class="btn small outline" href="#requests">All requests</a>`;
  }
  if (u.role === 'requester') {
    const open = dash.requests.filter((r) => !r.fulfilled && !r.cancelled);
    const ready = open.reduce((n, r) => n + r.accepted.length, 0);
    line = open.length ? `You have ${plural(open.length, 'open request')}. ${ready ? `${plural(ready, 'donor')} said they can donate: call them below.` : 'Matching donors have been alerted. You will be told as soon as one accepts.'}`
      : 'Need blood? Post a request and every matching donor in that city gets an alert.';
    buttons = `<button class="btn small light" data-act="post">+ Post a request</button>
      <a class="btn small outline" href="#find">Find donors</a>`;
  }
  if (u.role === 'hospital' && orgData?.org) {
    const booked = (orgData.appointments || []).filter((a) => a.status === 'booked').length;
    const alerts = (orgData.alerts || []).length;
    line = !orgData.org.approved ? 'Your organization is waiting for an administrator to approve it.'
      : `${plural(booked, 'donor appointment')} booked and ${plural(alerts, 'active shortage alert')}. Post an alert when you urgently need a blood group.`;
    buttons = orgData.org.approved ? `<button class="btn small light" data-dact="scroll" data-target="shortageBox">Post a shortage alert</button>
      <button class="btn small outline" data-fact="start-campaign">Start a campaign</button>` : '';
  }
  if (u.role === 'admin' && adminData) {
    const s = adminData.stats;
    line = `${plural(s.pending_verification, 'request')} to verify, ${plural(s.pending_orgs, 'organization')} to approve, ${plural(adminData.shortages.length, 'active shortage alert')} and ${plural(s.open_reports, 'open report')}.`;
    buttons = `<button class="btn small light" data-dact="admin-tab" data-tab="verify">Verify requests</button>
      <button class="btn small outline" data-dact="admin-tab" data-tab="reports">Check reports</button>
      <button class="btn small outline" data-dact="admin-tab" data-tab="users">Manage accounts</button>`;
  }
  return `
    <section class="banner">
      <div>
        <span class="banner-role">${roleName} <span class="live" title="This page updates by itself every 15 seconds">Live</span></span>
        <h2>Hello, ${esc(u.name)}</h2>
        <p>${line}</p>
        ${warning}
      </div>
      <div class="banner-actions">${buttons}</div>
    </section>`;
}

// Eligibility in one sentence (the server works it out: 90-day rule and age 18-60)
function eligibilityLine(d) {
  if (d.age_status === 'aged_out') return 'Age limit reached: thank you for your past donations.';
  if (d.age_status !== 'ok') return '';
  return d.eligible ? 'You are eligible to donate now.' : `You can donate again on ${fmtDate(d.next_date)}.`;
}
const ageWarning = (d) => d.age_status === 'missing'
  ? '<p class="warn" role="status">Please add your date of birth to stay visible to people who need blood. <a href="#profile">Add it on My profile</a></p>'
  : d.age_status === 'too_young' ? '<p class="warn" role="status">Donors must be 18 to 60 years old, so you are not shown in search yet.</p>' : '';

// Reminder settings, inside the Notifications card behind the "⚙ Reminder settings" control
const reminderSettings = (d) => `
  <details class="gear"><summary aria-label="Reminder settings">⚙ Reminder settings</summary>
    <form id="reminderForm" class="form mini" novalidate>
      <label class="check"><input type="checkbox" id="rm_on" ${d.reminders ? 'checked' : ''}> Remind me before I can donate again</label>
      <label for="rm_days">How early</label>
      <select id="rm_days">${[3, 7, 14].map((n) => `<option value="${n}" ${d.remind_days === n ? 'selected' : ''}>${n} days before</option>`).join('')}</select>
      <p class="form-error" id="reminderError" role="alert"></p>
      <button class="btn small">Save</button>
    </form>
  </details>`;

function profileForm(u, donor) {
  return `
    <form id="profileForm" class="form mini" novalidate hidden>
      <label for="p_name">Full name</label>
      <input id="p_name" value="${esc(u.name)}" required minlength="3" maxlength="60" pattern="[A-Za-z]+([ '\\-][A-Za-z]+)*" title="3-60 letters (spaces, hyphens and apostrophes allowed, no numbers)">
      <label for="p_email">Email</label><input id="p_email" type="email" value="${esc(u.email)}" required maxlength="254">
      <label for="p_phone">Mobile number</label>
      <input id="p_phone" type="tel" value="${esc(u.phone || '')}" ${u.role === 'admin' ? '' : 'required'} maxlength="20" pattern="(\\+92[ \\-]?|0)3[0-9]{2}[ \\-]?[0-9]{7}" title="Pakistani mobile number: 11 digits starting with 03, like 0300-1234567">
      ${donor ? `
        <div class="row">
          <div><label for="p_group">Blood group</label><select id="p_group" required>${GROUPS.map((g) => `<option ${g === donor.blood_group ? 'selected' : ''}>${g}</option>`).join('')}</select></div>
          <div><label for="p_city">City</label><select id="p_city" data-cities="Choose your city" data-value="${esc(donor.city)}" required></select></div>
        </div>
        <label for="p_dob">Date of birth <span class="muted">(only you can see this)</span></label>
        <input type="date" id="p_dob" value="${esc(donor.date_of_birth || '')}" required data-dob aria-describedby="p_dobHint">
        <p id="p_dobHint" class="hint">Donors must be 18 to 60 years old.</p>` : ''}
      <p class="form-error" id="profileError" role="alert"></p>
      <button class="btn">Save profile</button>
    </form>`;
}

// Cities for dropdowns that were just drawn (the list comes from the server once)
let cityList = [];
async function fillCitySelects() {
  if (!cityList.length) { try { cityList = await api('/api/cities'); } catch { return; } }
  document.querySelectorAll('#dash select[data-cities], #profileView select[data-cities]').forEach((sel) => {
    sel.innerHTML = `<option value="">${esc(sel.dataset.cities)}</option>` + cityList.map((c) => `<option>${esc(c)}</option>`).join('');
    sel.value = sel.dataset.value || '';
  });
}

function donorSections() {
  const d = dash.donor;
  if (!d) return '<p class="empty">Donor profile not found.</p>';
  const status = d.age_status !== 'ok' ? '<span class="badge wait">Not shown in search</span>'
    : !d.available ? '<span class="badge wait">Paused: hidden from search</span>'
    : d.eligible ? '<span class="badge ok">Can donate today</span>'
    : `<span class="badge wait">Can donate again on ${fmtDate(d.next_date)}</span>`;
  const answer = (r) => r.my_response ? `<span class="badge ${r.my_response === 'accepted' ? 'ok' : 'wait'}">You ${r.my_response}</span>` : '';
  return `
    <div class="dash-grid">
      <section class="card">
        <h3>My donor profile</h3>
        <div class="tag flat">
          <div class="big"><b>${esc(d.blood_group)}</b></div>
          <div>
            <p>Donor ID <b>D-${String(d.id).padStart(5, '0')}</b> · ${esc(d.city)}</p>
            ${status}
            <p class="small">${d.last_donation ? `Last donated ${fmtDate(d.last_donation)}` : 'No donations recorded yet'}${
              d.next_date ? ` · next eligible ${fmtDate(d.next_date)}` : ''}</p>
          </div>
        </div>
        <div class="actions">
          <button data-dact="availability" data-value="${d.available ? 'false' : 'true'}">${d.available ? 'Pause (hide me from search)' : 'Show me in search again'}</button>
        </div>
        <form id="donationForm" class="form mini inline" novalidate>
          <label for="dn_date">Record a donation</label>
          <div class="row"><input id="dn_date" type="date" required max="${localToday()}" min="1950-01-01"><button class="btn small">Add</button></div>
          <p class="form-error" id="donationError" role="alert"></p>
        </form>
        <h4>Donation history</h4>
        ${dash.donations.length ? `<ul class="list">${dash.donations.map((x) => `<li>${fmtDate(x.date)} ${x.verified_by ? `<span class="badge ok">✔ verified by ${esc(x.verified_by)}</span>` : '<span class="muted">· self-reported</span>'}</li>`).join('')}</ul>` : '<p class="muted">No donations recorded yet.</p>'}
      </section>
      <section class="card" id="incomingBox">
        <h3>Requests I can help with <span class="muted">(${esc(d.city)}, compatible with ${esc(d.blood_group)})</span></h3>
        ${dash.incoming.length ? dash.incoming.map((r) => `
          <div class="req">
            <b class="pill">${esc(r.blood_group)}</b>
            <div>
              <b>${esc(r.patient)}</b> · ${esc(r.hospital)} <span class="muted">· ${timeAgo(r.created_at)}</span>
              <div>${urgencyBadge(r)} <span class="badge match">${unitsText(r)}</span> ${verifyBadge(r)}</div>
              ${r.note ? `<p class="small">${esc(r.note)}</p>` : ''}
              ${answer(r)}${r.confirmed_at ? '<p class="small good">✔ The requester confirmed you. Please call them to arrange the donation.</p>'
                : r.my_response === 'accepted' ? '<p class="small good">The requester can now see your name and number. You get their contact once they confirm you.</p>' : ''}
              <div class="actions">
                ${r.phone ? `<a class="call" href="tel:${esc(r.phone)}">Call ${esc(r.phone)}</a>` : ''}
                ${r.my_response !== 'accepted' ? `<button data-dact="respond" data-id="${r.id}" data-status="accepted">I can donate</button>` : ''}
                ${r.my_response !== 'declined' ? `<button data-dact="respond" data-id="${r.id}" data-status="declined">Decline</button>` : ''}
              </div>
            </div>
          </div>`).join('') : '<p class="muted">No open requests in your city that match your blood group right now.</p>'}
        <h4>My answers</h4>
        ${dash.responses.length ? `<ul class="list">${dash.responses.map((r) => `<li>
            <span class="badge ${r.status === 'accepted' ? 'ok' : 'wait'}">${r.status === 'accepted' ? 'Accepted' : 'Declined'}</span>
            ${esc(r.patient)} (${esc(r.blood_group)}) · ${esc(r.hospital)}, ${esc(r.city)}
            ${r.confirmed_at ? `<span class="confirmed">· ✔ confirmed, contact ${esc(r.phone)}</span>` : ''}
            ${r.cancelled ? '<span class="muted">· cancelled</span>' : r.fulfilled ? '<span class="muted">· fulfilled</span>' : ''}</li>`).join('')}</ul>`
          : '<p class="muted">You have not answered any requests yet.</p>'}
      </section>
    </div>`;
}

// One of my requests (requester mode): progress, donors who said "I can donate" with Confirm, actions.
// Used on the dashboard and on the My requests tab.
const requestCard = (r) => `
    <div class="req">
      <b class="pill">${esc(r.blood_group)}</b>
      <div>
        <b>${code('R', r.id)} · ${esc(r.patient)}</b> · ${esc(r.hospital)}, ${esc(r.city)} <span class="muted">· posted ${timeAgo(r.created_at)}</span>
        <div>${urgencyBadge(r)} <span class="badge match">${unitsText(r)}</span> ${r.cancelled ? '' : verifyBadge(r)}</div>
        ${r.note ? `<p class="small">${esc(r.note)}</p>` : ''}
        ${r.cancelled ? '<span class="badge wait">Cancelled</span>' : progressSteps(r.accepted.length, r.fulfilled)}
        ${r.cancelled ? '' : r.fulfilled ? '<span class="badge done">Fulfilled</span>' : '<span class="badge urgent">Open</span>'}
        <span class="badge ${r.accepted.length ? 'ok' : 'wait'}">${plural(r.accepted.length, 'donor')} accepted</span>
        ${r.declined ? `<span class="badge wait">${r.declined} declined</span>` : ''}
        ${r.accepted.length ? `<div class="helpers">${r.accepted.map((a) => `
          <div class="helper">
            <b class="avatar">${esc(a.blood_group)}</b>
            <div><strong>${esc(a.name)}</strong><span class="small">can donate · said yes ${timeAgo(a.updated_at)}</span>
              ${a.confirmed_at ? '<span class="confirmed">✔ Confirmed: they now have your contact number</span>' : ''}</div>
            <div class="actions">
              ${!a.confirmed_at && !r.fulfilled && !r.cancelled ? `<button data-fact="confirm" data-id="${r.id}" data-donor="${a.donor_id}">Confirm donor</button>` : ''}
              <a class="call" href="tel:${esc(a.phone)}">Call ${esc(a.phone)}</a>
              <a class="wa" href="${esc(waLink(a.phone, `Assalam o Alaikum ${a.name}, thank you for accepting the LifeLine request for ${r.patient} at ${r.hospital}.`))}" target="_blank" rel="noopener">WhatsApp</a>
            </div>
          </div>`).join('')}</div>` : ''}
        ${supportBox(r)}
        <div class="actions">
          <button data-fact="timeline" data-id="${r.id}">Timeline</button>
          ${!r.cancelled && r.verification !== 'rejected' ? `<button data-fact="share" data-id="${r.id}">Share</button>` : ''}
          ${!r.fulfilled && !r.cancelled ? `
            <button data-dact="edit-request" data-id="${r.id}">Edit</button>
            <button data-act="fulfill" data-id="${r.id}">Mark fulfilled</button>
            <button data-act="cancel" data-id="${r.id}">Cancel</button>` : ''}
          ${r.fulfilled && !r.cancelled ? `<button data-act="reopen" data-id="${r.id}">Reopen</button>` : ''}
        </div>
      </div>
    </div>`;

function requesterSections() {
  const active = dash.requests.filter((r) => !r.fulfilled && !r.cancelled);
  const past = dash.requests.filter((r) => r.fulfilled || r.cancelled);
  const card = requestCard;
  return `
    <section class="card">
      <div class="section-head small-head"><h3>My active requests</h3><button class="btn small" data-act="post">Post a request</button></div>
      ${active.length ? active.map(card).join('') : '<p class="muted">You have no open requests.</p>'}
      <h4>Request history</h4>
      ${past.length ? past.map(card).join('') : '<p class="muted">No past requests yet.</p>'}
    </section>`;
}

function adminSections() {
  const a = adminData;
  if (!a) return '';
  const s = a.stats;
  const stat = (n, label, tone = '') => `<div class="tile ${tone}"><b>${n}</b><span>${label}</span></div>`;
  const tabs = [['verify', `Verify requests (${s.pending_verification})`], ['users', `Accounts (${a.users.length})`],
    ['orgs', `Hospitals (${s.pending_orgs} waiting)`], ['requests', `Requests (${a.requests.length})`],
    ['reports', `Reports (${s.open_reports} open)`], ['shortages', `Shortage alerts (${a.shortages.length})`], ['campaigns', `Campaigns (${a.campaigns.length})`],
    ['analytics', 'Analytics'], ['audit', 'Audit log'], ['outbox', 'Email outbox']];
  let body = adminExtraTab(a, adminTab);
  if (adminTab === 'users') body = `<div class="table-wrap"><table class="data">
      <tr><th>ID</th><th>Name</th><th>Email / phone</th><th>Role</th><th>Donor</th><th>Status</th><th></th></tr>
      ${a.users.map((x) => `<tr>
        <td>LL-${String(x.id).padStart(5, '0')}</td><td>${esc(x.name)}</td>
        <td>${esc(x.email)}<br><span class="muted">${esc(x.phone || '-')}</span></td>
        <td>${esc(x.role)}</td>
        <td>${x.blood_group ? `${esc(x.blood_group)} · ${esc(x.city)}<br><span class="muted">${x.eligible ? 'eligible' : 'waiting'}</span>` : '-'}</td>
        <td>${statusBadge(x.status === 'active', 'Active', 'Suspended')}
            ${statusBadge(x.email_verified, 'Verified', 'Unverified')} ${x.reviewed ? '<span class="badge mine">Reviewed</span>' : ''}</td>
        <td class="actions">${x.role === 'admin' ? '' : `
          ${x.status === 'active'
            ? `<button data-dact="user-status" data-id="${x.id}" data-status="suspended">Suspend</button>`
            : `<button data-dact="user-status" data-id="${x.id}" data-status="active">Activate</button>`}
          ${x.reviewed ? '' : `<button data-dact="review" data-id="${x.id}">Mark reviewed</button>`}`}</td>
      </tr>`).join('')}</table></div>`;
  if (adminTab === 'requests') body = `<div class="table-wrap"><table class="data">
      <tr><th>#</th><th>Patient</th><th>Group</th><th>Hospital, city</th><th>Posted by</th><th>Status</th><th></th></tr>
      ${a.requests.map((r) => `<tr>
        <td>${r.id}</td><td>${esc(r.patient)}</td><td>${esc(r.blood_group)}</td><td>${esc(r.hospital)}, ${esc(r.city)}</td>
        <td>${esc(r.owner || 'Before accounts')}</td>
        <td>${r.cancelled ? 'Cancelled' : r.fulfilled ? 'Fulfilled' : 'Open'}${r.accepted ? ` · ${r.accepted} accepted` : ''}<br>${verifyBadge(r)}</td>
        <td class="actions">${r.cancelled ? '' : r.fulfilled
          ? `<button data-act="reopen" data-id="${r.id}">Reopen</button>`
          : `<button data-act="fulfill" data-id="${r.id}">Fulfil</button><button data-act="cancel" data-id="${r.id}">Cancel</button>`}<button data-fact="timeline" data-id="${r.id}">Timeline</button></td>
      </tr>`).join('')}</table></div>`;
  if (adminTab === 'reports') body = a.reports.length ? `<div class="table-wrap"><table class="data">
      <tr><th>About</th><th>Reason</th><th>From</th><th>Status</th><th></th></tr>
      ${a.reports.map((r) => `<tr>
        <td>${esc(r.target_type)} #${r.target_id}</td><td>${esc(r.reason)}</td>
        <td>${esc(r.reporter)}<br><span class="muted">${esc(r.reporter_email)}</span></td>
        <td>${statusBadge(r.status === 'resolved', 'Resolved', 'Open')}</td>
        <td class="actions"><button data-dact="report-status" data-id="${r.id}" data-status="${r.status === 'open' ? 'resolved' : 'open'}">${r.status === 'open' ? 'Mark resolved' : 'Reopen'}</button></td>
      </tr>`).join('')}</table></div>` : '<p class="muted">No reports. Logged-in users can report a donor or a request.</p>';
  if (adminTab === 'outbox') body = `<p class="muted">There is no mail server in this project, so emails (verification and password reset links) are kept here.</p>
      ${a.outbox.length ? `<ul class="list">${a.outbox.map((m) => `<li><b>${esc(m.subject)}</b> → ${esc(m.to_email)} <span class="muted">· ${dateTime(m.created_at)}</span><br><span class="small break">${esc(m.body)}</span></li>`).join('')}</ul>` : '<p class="muted">No emails yet.</p>'}`;

  return `
    <section class="card">
      <h3>Platform statistics</h3>
      <div class="tiles">
        ${stat(s.donors, 'donors', 'red')}${stat(s.donor_accounts, 'donor accounts')}${stat(s.requesters, 'requesters')}
        ${stat(s.open_requests, 'open requests', 'red')}${stat(s.fulfilled, 'fulfilled', 'green')}${stat(s.donations, 'donations', 'green')}
        ${stat(s.suspended, 'suspended', 'grey')}${stat(s.open_reports, 'open reports', s.open_reports ? 'amber' : 'grey')}
        ${stat(s.pending_verification, 'to verify', s.pending_verification ? 'amber' : 'grey')}${stat(s.pending_orgs, 'hospitals waiting', s.pending_orgs ? 'amber' : 'grey')}${stat(s.verified_donations, 'verified donations', 'green')}
      </div>
    </section>
    <section class="card">
      <div class="seg admin-tabs" id="adminTabs">${tabs.map(([k, label]) => `<button data-dact="admin-tab" data-tab="${k}" class="${adminTab === k ? 'on' : ''}">${label}</button>`).join('')}</div>
      ${body}
    </section>`;
}

// ---------- My profile page (own data only, from /api/me/profile) ----------
let profileData = null;
async function loadProfile() {
  if (!me) return;
  $('profileView').innerHTML = '<div class="skeleton"></div>';
  try {
    profileData = await api('/api/me/profile');
    renderProfile();
  } catch (err) { $('profileView').innerHTML = errorBox(err.message); }
}
function renderProfile() {
  const { user: u, donor: d, donations } = profileData;
  const eligibility = !d ? '' : d.age_status === 'aged_out' ? '<span class="badge wait">Age limit reached: thank you for your past donations.</span>'
    : d.age_status === 'missing' ? '<span class="badge wait">Date of birth missing</span>'
    : d.age_status === 'too_young' ? '<span class="badge wait">Not old enough yet</span>'
    : d.eligible ? '<span class="badge ok">Eligible now</span>' : `<span class="badge wait">Can donate again on ${fmtDate(d.next_date)}</span>`;
  $('profileView').innerHTML = `
    <div class="section-head"><h2>My profile</h2><a class="btn small ghost" href="#dashboard">Back to dashboard</a></div>
    <div class="dash-grid">
      <section class="card">
        <div class="profile-head">
          ${d ? `<div class="big">${esc(d.blood_group)}</div>` : `<b class="avatar">${esc(u.name[0])}</b>`}
          <div><h3>${esc(u.name)}</h3><p class="muted">${u.account_id}${d ? ` · Donor ID D-${String(d.id).padStart(5, '0')}` : ''}</p>${eligibility}</div>
        </div>
        ${d ? ageWarning(d) : ''}
        <dl class="facts">
          ${d ? `<dt>Blood group</dt><dd>${esc(d.blood_group)}</dd><dt>City</dt><dd>${esc(d.city)}</dd>
                 <dt>Date of birth</dt><dd>${d.date_of_birth ? fmtDate(d.date_of_birth) : '<span class="muted">not added</span>'} <span class="muted">(private)</span></dd>` : ''}
          <dt>Phone</dt><dd>${esc(u.phone || '-')}</dd>
          <dt>Email</dt><dd>${esc(u.email)} ${statusBadge(u.email_verified, 'Verified', 'Not verified')}</dd>
          <dt>Member since</dt><dd>${fmtDate(u.created_at.slice(0, 10))}</dd>
          ${d ? `<dt>Last donation</dt><dd>${d.last_donation ? fmtDate(d.last_donation) : 'No donations recorded'}</dd>` : ''}
        </dl>
        ${d ? `<label class="check-row"><input type="checkbox" id="pauseAlerts" ${d.available ? '' : 'checked'}> Pause alerts <span class="muted">(hide me from search and requests)</span></label>` : ''}
        <div class="actions">
          <button data-dact="toggle" data-target="profileForm">Edit profile</button>
          <button data-dact="toggle" data-target="passwordForm">Change password</button>
          ${d ? '<a href="/api/me/certificate" target="_blank" rel="noopener">Download certificate</a>' : ''}
          ${!d && u.modes ? '<button data-pact="become-donor">Also become a donor</button>' : ''}
        </div>
        ${profileForm(u, d)}
        <form id="passwordForm" class="form mini" novalidate hidden>
          <label for="c_current">Current password</label><input id="c_current" type="password" required maxlength="64" autocomplete="current-password">
          <label for="c_password">New password</label><input id="c_password" type="password" required minlength="8" maxlength="64" data-strong autocomplete="new-password">
          <label for="c_confirm">Confirm new password</label><input id="c_confirm" type="password" required maxlength="64" data-confirm="c_password" autocomplete="new-password">
          <p class="form-error" id="passwordError" role="alert"></p>
          <button class="btn">Save new password</button>
        </form>
      </section>
      ${d ? `<section class="card">
        <h3>Donation history</h3>
        ${donations.length ? `<ul class="list">${donations.map((x) => `<li>${fmtDate(x.date)} ${x.verified_by
          ? `<span class="badge ok">✔ verified by ${esc(x.verified_by)}</span>` : '<span class="muted">· self-reported</span>'}</li>`).join('')}</ul>`
          : '<p class="muted">No donations recorded yet.</p>'}
        <p class="small muted">The certificate shows your registration with LifeLine. It is not a medical certificate.</p>
      </section>` : ''}
    </div>`;
  fillCitySelects();
  setDobLimits();
}
document.addEventListener('change', async (e) => {
  if (e.target.id !== 'pauseAlerts') return;
  try {
    await api('/api/me/availability', 'PUT', { available: !e.target.checked });
    toast(e.target.checked ? 'Alerts paused. You are hidden from search until you turn this off.' : 'Alerts are on again.');
    loadProfile();
  } catch (err) { e.target.checked = !e.target.checked; toast(err.message, true); }
});
document.addEventListener('click', (e) => { if (e.target.closest('[data-pact=become-donor]')) openBecomeDonor(); });

// ---------- dashboard buttons ----------
document.addEventListener('click', async (e) => {
  const b = e.target.closest('[data-dact]');
  if (!b) return;
  const { dact, id } = b.dataset;
  try {
    if (dact === 'toggle') { $(b.dataset.target).hidden = !$(b.dataset.target).hidden; return; }
    if (dact === 'admin-tab') { adminTab = b.dataset.tab; renderDashboard(); return $('adminTabs')?.scrollIntoView({ behavior: 'smooth' }); }
    if (dact === 'scroll') return $(b.dataset.target)?.scrollIntoView({ behavior: 'smooth' });
    if (dact === 'edit-request') return openRequestDialog(dash.requests.find((r) => String(r.id) === id));
    if (dact === 'resend') {
      const res = await api('/api/auth/resend-verification', 'POST');
      lastVerifyLink = res.demo_verify_link || '';
      toast('A new verification link was sent to your email.');
    }
    if (dact === 'read') await api('/api/me/notifications/read', 'POST');
    if (dact === 'availability') {
      await api('/api/me/availability', 'PUT', { available: b.dataset.value === 'true' });
      toast(b.dataset.value === 'true' ? 'You are visible in search again.' : 'You are hidden from search until you turn this back on.');
    }
    if (dact === 'respond') {
      await api(`/api/requests/${id}/respond`, 'POST', { status: b.dataset.status });
      toast(b.dataset.status === 'accepted' ? 'Thank you! The requester has been told you can donate.' : 'Request declined.');
    }
    if (dact === 'user-status') {
      if (b.dataset.status === 'suspended' && !confirm('Suspend this account? The user is logged out and hidden from search.')) return;
      await api(`/api/admin/users/${id}/status`, 'PUT', { status: b.dataset.status });
      toast(b.dataset.status === 'suspended' ? 'Account suspended.' : 'Account activated.');
    }
    if (dact === 'review') { await api(`/api/admin/users/${id}/review`, 'PUT'); toast('Marked as reviewed.'); }
    if (dact === 'report-status') { await api(`/api/admin/reports/${id}`, 'PUT', { status: b.dataset.status }); toast('Report updated.'); }
    await loadDashboard();
    refreshAll();
  } catch (err) { toast(err.message, true); }
});

// Forms inside the dashboard (drawn later, so listen on the document)
document.addEventListener('submit', (e) => {
  const form = e.target;
  if (!['profileForm', 'passwordForm', 'donationForm'].includes(form.id)) return;
  e.preventDefault();
  const errorBox = $(form.id.replace('Form', 'Error'));
  if (!formOk(form, errorBox)) return;
  busy(form.querySelector('.btn'), async () => {
    try {
      if (form.id === 'profileForm') {
        const body = { name: $('p_name').value, email: $('p_email').value, phone: $('p_phone').value };
        if ($('p_group')) Object.assign(body, { blood_group: $('p_group').value, city: $('p_city').value, date_of_birth: $('p_dob').value });
        const res = await api('/api/me/profile', 'PUT', body);
        if (res.demo_verify_link) lastVerifyLink = res.demo_verify_link;
        toast(res.email_changed ? 'Profile saved. Please verify your new email address.' : 'Profile saved.');
      }
      if (form.id === 'passwordForm') {
        await api('/api/auth/password', 'POST', { current: $('c_current').value, password: $('c_password').value, confirm: $('c_confirm').value });
        toast('Password changed. Other devices have been logged out.');
      }
      if (form.id === 'donationForm') {
        await api('/api/me/donations', 'POST', { date: $('dn_date').value });
        toast('Donation added. Thank you for saving lives!');
      }
      if (form.id !== 'donationForm') { await loadMe(); await loadProfile(); }
      else await loadDashboard();
      refreshAll();
    } catch (err) { errorBox.textContent = err.message; }
  });
});

// ---------- live updates ----------
// Every 15 seconds the open page asks the server for news, so what one role does (a new request,
// a donor accepting, a report) shows up for the others without pressing refresh.
// It never redraws while you are typing in a form or a pop-up is open.
function busyTyping() {
  if (document.querySelector('dialog[open]')) return true;
  if (document.activeElement?.closest('#dash form, #profileView form')) return true;
  return [...document.querySelectorAll('#dash form')].some((f) => !f.hidden && f.id !== 'profileForm' &&
    [...f.querySelectorAll('input, select, textarea')].some((el) => el.value));
}
setInterval(async () => {
  if (!me || document.hidden || busyTyping()) return;
  const tab = location.hash.slice(1);
  try {
    if (tab === 'dashboard') await loadDashboard();
    else if (tab === 'profile') { /* forms on this page: nothing to refresh */ }
    else {
      const d = await api('/api/me/dashboard');           // only for the bell badge and pop-up messages
      setUnread(d.notifications.filter((n) => !n.is_read).length);
      announceNew(d.notifications);
    }
    loadStats().catch(() => {});
    if (tab === 'requests') loadRequests();
    if (tab === 'campaigns') loadCampaigns();
    loadCounts();
  } catch { /* try again next time */ }
}, 15000);

// ---------- start the app ----------
(async () => {
  loadCities().catch(() => toast('Cannot reach the server. Is it running?', true));
  loadLiveRequests();
  await loadMe();
  route();
  refreshAll();
})();
