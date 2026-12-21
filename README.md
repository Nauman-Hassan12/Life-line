# LifeLine - Blood Donor Finder

Stack: HTML/CSS/JS (frontend) + Node.js & Express 5 (backend) + SQLite (database).
SQLite runs from the file blood.db on your computer, and from **Turso** (hosted SQLite, same tables and SQL) on Vercel.
Extra packages: **bcryptjs** (password hashing) and **@libsql/client** (talks to Turso), both pure JavaScript.

## Run it
1. Install Node.js 22.13 or newer (https://nodejs.org, LTS version)
2. Open a terminal in this folder and run:
       npm install
       npm start
3. Open http://localhost:3000

The database file (blood.db) is created automatically on first run, with demo data.
To reset all data, stop the server and delete blood.db.
Port 3000 busy? Run with another port: `set PORT=3001 && npm start` (Windows) or `PORT=3001 npm start`.

## Demo accounts
| Role | Email | Password |
|---|---|---|
| Donor (Ahmed Raza, Islamabad) | ahmed@lifeline.test | Demo@1234 |
| Requester (owns the PIMS request) | requester@lifeline.test | Demo@1234 |
| Hospital (Shifa International, approved) | hospital@lifeline.test | Demo@1234 |

The demo requester can also turn on donor mode (menu → "Also become a donor"); the demo donor can turn on requester mode.
| Admin (local only) | admin@lifeline.test | Admin@12345 |

Anyone can also sign up as a **donor**, a **requester** or a **hospital / blood bank** (an admin must approve
hospitals before they can post shortage alerts or campaigns). Nobody can sign up as admin:
the admin account is created only by the server (see Deploy below).

## Deploy on Vercel
Vercel does not keep files and may run several copies of the app at once, so on Vercel the data
lives in a Turso database that every copy shares. Accounts and requests are then kept for good.

1. On vercel.com choose **Add New → Project**, import this GitHub repository and click **Deploy**.
2. In the project: **Storage → Create Database → Turso** (free), and connect it to the project.
   This adds `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN` to the environment variables.
   (Or create a database on turso.tech and add those two variables yourself.)
3. **Settings → Environment Variables**, add:
   - `ADMIN_EMAIL` and `ADMIN_PASSWORD`: the admin account (strong password needed).
   - `SESSION_SECRET`: any long random text, used to sign login cookies.
4. **Deployments → ⋯ → Redeploy.** On first start the app creates the tables and the demo data by itself.

Without Turso the app still runs on Vercel, but on a temporary database that resets.

## Run the tests
    npm test
54 automated tests (node:test, temporary database, blood.db is never touched):
- test/api.test.js: search, the 90-day rule, compatible groups, requests (post, edit, cancel, fulfil), input checks.
- test/auth.test.js: sign up, password hashing, login errors, rate limiting, cookies, roles,
  ownership, forged sessions, password change/reset, email verification, admin tools.
- test/features.test.js: verification, timeline, saved donors, search history, sharing, certificate, reminders,
  hospital approval, appointments (verified donations), campaigns, audit log, and the role
  permission matrix (changing ids, calling other roles' routes, registering as admin), shortage alerts (cancel, 72-hour expiry).
- test/roles.test.js: donor age 18-60 (boundaries, future / impossible / missing dates, ageing out), one account with
  two modes, never matching your own request, who sees which requests, contact shared only after confirmation,
  the public login-page list and the Requests tab counts.

## Donor age rule (18-60)
- Every donor needs a date of birth (sign up, "Also become a donor", profile). The server checks it first: real date,
  not in the future, age 18-60 on the server's local date. Error: "Donors must be between 18 and 60 years old."
- The limits live in one place (validate.js: MIN_DONOR_AGE, MAX_DONOR_AGE). Search, alerts, shortage alerts,
  appointments and campaigns check the age when the query runs, so a donor who turns 61 disappears by themselves.
- Older donor accounts without a date of birth are kept but hidden until they add it on My profile.
- Nobody else ever sees a date of birth or an age. Demo donor "Bashir Ahmed" is over 60 and is never shown in search.

## One account, two modes
Donor and requester are modes of one personal account. The top-bar menu shows "Switch to Requester / Donor mode",
or "Also request blood" / "Also become a donor" the first time. The active mode is saved on the server.
A person is never alerted for, matched with, or allowed to accept their own request.

## How it opens
Visitors see only **Log in** and **Sign up**. After login each person lands on the dashboard for their role
(donor, requester, hospital or admin), and the Find blood, Requests, All donors and Campaigns tabs appear.
The login page shows the 3 newest open requests (blood group, city, time only) from GET /api/public/urgent.
Every dashboard uses the same red banner; the account menu (top right) has My profile, the mode switch and Log out.
Donor and request lists need a login on the server too, because they contain phone numbers.
If a session ends (logged out elsewhere, password changed, suspended) the page goes back to the login screen.

## Features
**Every logged-in user**
- Find blood by group and city; donors who gave blood in the last 90 days, paused donors and suspended accounts are hidden.
- "Also show compatible groups", Call / WhatsApp buttons, a "who can give to whom" chart.
- Urgent requests board and the All donors list.

**Donor account**
- Dashboard: eligibility (next date you can donate), availability on/off, record a donation, donation history.
- Requests that match your group in your city: accept or decline (only if you are eligible and compatible).
- Notifications when a matching request is posted.
- My profile page: details, own date of birth, eligibility, donation history, Pause alerts, edit profile,
  change password, Download certificate.
- Eligibility reminder before the next donation date (on/off, 3/7/14 days before; sent once; not medical advice).
- Book a donation at an approved hospital; donations confirmed by the hospital show "✔ verified by …".
- Printable donor registration certificate (donor ID, group, registration date; not a medical certificate).
- Register interest in campaigns (blood drives).

**Requester account**
- Post, edit, cancel and mark requests fulfilled (only your own).
- See which donors accepted, with their phone numbers, and get notified when someone accepts.
- Units and urgency (critical / urgent / normal) on every request; add supporting details for the admin.
- Verification badge (Pending / ✔ Verified / Rejected with the admin's reason); rejected requests leave the board.
- Read-only request timeline (posted, donors alerted, accepted, verified, fulfilled …).
- Share a request: fresh text with the request ID and latest status, Copy / WhatsApp / phone share sheet.
- Saved donors (numbers shown only while the donor can donate) and private recent searches (search again / clear).

**Request privacy**
- Requester mode ("My requests"): only your own requests, with the donors who tapped "I can donate" (name + number)
  and a "Confirm donor" button. Donor mode: the public board without phone numbers, requests you can help with first.
- The donor receives the requester's contact number only after the requester confirms them.
- Hospitals and admins keep the full view. The red Requests count follows the mode.

**Hospital / blood bank account**
- Organization profile, shortage alerts (groups, Low / Critical, note; eligible compatible donors in the city are
  notified; cancel any time; they end by themselves after 72 hours), donor appointments ("Donation done" records a
  verified donation), "Start a campaign" (pre-filled), campaigns and their registrations. No stock tracking.

**Admin account**
- Totals, all users (suspend / reactivate, mark reviewed), all requests, reports from users, and the email outbox.
- Verify / reject requests, approve hospitals, see active shortage alerts, remove campaigns, analytics (by group / city), audit log,
  "Download report (CSV)".

**Account tools**: edit profile, change password (logs out other devices), forgot / reset password,
email verification, report a fake donor or request.

## Validation (browser first, then checked again on the server)
| Field | Rule |
|---|---|
| Name | 3-60 letters, single spaces, hyphen or apostrophe between words; no numbers or symbols |
| Phone | Pakistani mobile, 11 digits starting with 03 or +92 3..; network code 0300-0349 or 0355; saved as 0300-1234567; unique |
| Email | valid format, saved in lowercase, unique |
| Password | 8-64 characters with upper case, lower case, number and symbol; confirm must match |
| Blood group / city | must be from the list |
| Dates | real date, not in the future, not before 1950 |
| Hospital / note | 3-80 characters / up to 160, no `<` `>` |
| IDs | positive whole numbers only |

The server never trusts the role, user id or owner sent by the browser: it reads them from the signed session.

## Security in short
- Passwords are hashed with **bcrypt** (never stored or sent back as text).
- Login sets an **HttpOnly, SameSite** cookie signed with HMAC-SHA256 (`user id . version . expiry . email check . signature`).
  The email check means a cookie only works for the account it was made for.
  Changing or resetting the password bumps the version, which logs out every old session.
- Login errors are generic ("Email or password is incorrect.") and login / sign up / reset are **rate limited**.
- Every protected route checks login (401), role (403) and ownership (403/404).
- Write requests must be JSON (stops cross-site form posts), SQL uses `?` placeholders, HTML is escaped with esc().
- Email demo mode: there is no mail server, so emails (verify / reset links) are saved in the `outbox` table
  and printed in the terminal. After sign up the page shows the verify link directly.

## Database tables
users, donors, requests, donations, responses (donor accept/decline), notifications, reports, outbox, settings,
organizations, shortage_alerts, appointments, request_events (timeline), saved_donors, search_history, campaigns,
campaign_signups, audit_log.
Constraints: unique email, unique phone, unique (donor, date) donation, unique (request, donor) response,
CHECK rules on roles, statuses and blood groups, foreign keys on.
Old databases are upgraded automatically (new columns added, old last-donation dates copied into donations, no duplicates).
A donor who registered before accounts existed can sign up with the same phone number and keeps their profile.

## Folder structure
- server.js         -> app setup, public routes (donors, requests, stats), error handler
- account.js        -> sign up / login / logout / password / verification + dashboard routes
- admin.js          -> admin-only routes
- features.js       -> saved donors, search history, timeline, share, certificate, reminders
- hospital.js       -> hospitals / blood banks, shortage alerts, appointments, campaigns
- auth.js           -> password hashing, signed session cookie, requireUser / requireRole, rate limiter
- validate.js       -> every input rule, shared by all routes
- db.js             -> database connection (blood.db or Turso), tables, upgrades, demo data and accounts
- seed.js           -> city list + demo donors and requests
- public/index.html -> page structure
- public/script.js  -> search, requests, all donors
- public/account.js -> sign up, login, dashboards
- public/features.js -> the newer features (share, timeline, hospital dashboard, campaigns, admin tabs)
- public/style.css  -> design
- test/             -> automated tests

## API (main routes)
| Method | URL | Who |
|---|---|---|
| GET | /api/donors?group=&city=&compatible=1, /api/donors/all | logged in |
| GET | /api/requests?status=open\|fulfilled | logged in |
| GET | /api/stats, /api/cities | everyone |
| POST | /api/auth/register, /login, /logout, /forgot, /reset, /verify | everyone |
| GET | /api/auth/me, /api/me/dashboard | logged in |
| PUT | /api/me/profile, /api/me/availability; POST /api/auth/password | logged in |
| POST | /api/me/donations, /api/requests/:id/respond | donor |
| POST | /api/requests | requester |
| PUT | /api/requests/:id, /cancel, /fulfill, /reopen | owner or admin |
| POST | /api/reports | logged in |
| GET/PUT | /api/admin/overview, /users/:id/status, /users/:id/review, /reports/:id | admin |
| PUT | /api/admin/requests/:id/verify, /api/admin/orgs/:id/approve | admin |
| GET | /api/public/urgent (group, city, time only), /api/requests/counts | everyone / logged in |
| POST | /api/me/mode, /api/me/enable-requester, /api/me/enable-donor; GET /api/me/profile | personal accounts |
| PUT | /api/requests/:id/responses/:donorId/confirm | requester (owner) |
| POST/PUT | /api/org/alerts, /api/org/alerts/:id/cancel | hospital (approved) |
| GET | /api/requests/:id/timeline | owner or admin |
| GET | /api/requests/:id/share | logged in |
| PUT | /api/requests/:id/support | requester (owner) |
| POST/DELETE | /api/me/saved, /api/me/saved/:donorId; DELETE /api/me/searches | requester |
| GET/PUT | /api/me/certificate, /api/me/reminders; POST /api/appointments, PUT /api/appointments/:id/cancel | donor |
| GET/PUT | /api/org/dashboard, /api/org/profile, /api/org/appointments/:id | hospital (approved) |
| GET/POST | /api/campaigns, /api/campaigns/:id/signup, /withdraw (donor), /signups, /remove (organizer or admin) | logged in |

## Likely viva questions
Q: Why hash passwords?  A: If the database leaks, nobody can read the passwords. bcrypt is slow and salted on purpose.
Q: How does the server know who is logged in?  A: The signed cookie holds the user id; the signature (HMAC with a
   secret key) means it cannot be edited. HttpOnly means JavaScript cannot read it.
Q: How do you stop someone making themselves admin?  A: Sign up only accepts donor or requester; admin comes only
   from the server's settings (ADMIN_EMAIL). The role is always read from the database, never from the browser.
Q: Difference between 401 and 403?  A: 401 = not logged in; 403 = logged in but not allowed.
Q: Why a generic login error?  A: So attackers cannot find out which emails have accounts.
Q: How do you hide ineligible donors?  A: One SQL condition:
   `last_donation IS NULL OR last_donation <= date('now', 'localtime', '-90 days')`, plus available = 1.
Q: Why SQLite?  A: A real SQL database in one file, no server setup; Node has it built in (node:sqlite).
Q: Why Turso on Vercel?  A: Vercel can run several copies of the app and deletes files on restart. Turso is
   SQLite hosted online, so every copy reads and writes the same data. The SQL is exactly the same.
Q: Why are the database calls "await"?  A: Turso is reached over the internet, so each query takes time;
   await lets the server handle other visitors meanwhile. Express 5 sends errors from async routes to the error handler.
Q: How do you stop SQL injection / HTML injection?  A: `?` placeholders in SQL; esc() before showing text.
Q: What would you add next?  A: Real email/SMS sending, a hosted database, a map.
