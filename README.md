# LifeLine - Blood Donor Finder

Stack: HTML/CSS/JS (frontend) + Node.js & Express (backend) + SQLite (database, built into Node).
One extra package: **bcryptjs** (password hashing, pure JavaScript).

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
| Admin (local only) | admin@lifeline.test | Admin@12345 |

Anyone can also sign up as a **donor** or a **requester**. Nobody can sign up as admin:
the admin account is created only by the server (see Deploy below).

## Deploy on Vercel
1. On vercel.com choose **Add New → Project** and import this GitHub repository.
2. Keep the defaults and click **Deploy**.
3. Settings → Environment Variables (then redeploy):
   - `ADMIN_EMAIL` and `ADMIN_PASSWORD`: create the admin account (strong password needed).
   - `SESSION_SECRET`: any long random text, used to sign login cookies.

Note: Vercel only allows writing to `/tmp`, so on Vercel the database is `/tmp/blood.db`.
It starts with the demo data and **resets whenever Vercel restarts the app** (accounts made there disappear too).
Vercel can also run more than one copy at once: the demo accounts work on every copy, but a new account
lives only in the copy where it was made, so it may need to be created again after a restart.
That is fine for a demo; for data that is kept forever, run it locally or use a hosted database.

## Run the tests
    npm test
33 automated tests (node:test, temporary database, blood.db is never touched):
- test/api.test.js: search, the 90-day rule, compatible groups, requests (post, edit, cancel, fulfil), input checks.
- test/auth.test.js: sign up, password hashing, login errors, rate limiting, cookies, roles,
  ownership, forged sessions, password change/reset, email verification, admin tools.

## How it opens
Visitors see only **Log in** and **Sign up**. After login each person lands on the dashboard for their role
(donor, requester or admin), and the Find blood, Requests and All donors tabs appear.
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

**Requester account**
- Post, edit, cancel and mark requests fulfilled (only your own).
- See which donors accepted, with their phone numbers, and get notified when someone accepts.

**Admin account**
- Totals, all users (suspend / reactivate, mark reviewed), all requests, reports from users, and the email outbox.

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
users, donors, requests, donations, responses (donor accept/decline), notifications, reports, outbox, settings.
Constraints: unique email, unique phone, unique (donor, date) donation, unique (request, donor) response,
CHECK rules on roles, statuses and blood groups, foreign keys on.
Old databases are upgraded automatically (new columns added, old last-donation dates copied into donations, no duplicates).
A donor who registered before accounts existed can sign up with the same phone number and keeps their profile.

## Folder structure
- server.js         -> app setup, public routes (donors, requests, stats), error handler
- account.js        -> sign up / login / logout / password / verification + dashboard routes
- admin.js          -> admin-only routes
- auth.js           -> password hashing, signed session cookie, requireUser / requireRole, rate limiter
- validate.js       -> every input rule, shared by all routes
- db.js             -> tables, upgrades of old databases, demo data and demo accounts
- seed.js           -> city list + demo donors and requests
- public/index.html -> page structure
- public/script.js  -> search, requests, all donors
- public/account.js -> sign up, login, dashboards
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
Q: How do you stop SQL injection / HTML injection?  A: `?` placeholders in SQL; esc() before showing text.
Q: What would you add next?  A: Real email/SMS sending, a hosted database, a map.
