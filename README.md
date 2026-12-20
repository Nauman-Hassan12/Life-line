# LifeLine - Blood Donor Finder

Stack: HTML/CSS/JS (frontend) + Node.js & Express (backend) + SQLite (database, built into Node)

## Run it
1. Install Node.js 22.13 or newer (https://nodejs.org, LTS version)
2. Open a terminal in this folder and run:
       npm install
       npm start
3. Open http://localhost:3000

The database file (blood.db) is created automatically on first run, with demo data.
To reset all data, stop the server and delete blood.db.
Port 3000 busy? Run with another port: `set PORT=3001 && npm start` (Windows) or `PORT=3001 npm start`.

## Deploy on Vercel
1. On vercel.com choose **Add New → Project** and import this GitHub repository.
2. Keep the defaults (Vercel detects Express from server.js and serves the `public/` folder) and click **Deploy**.

Note: Vercel only allows writing to `/tmp`, so on Vercel the database is stored at `/tmp/blood.db`.
It starts with the demo data and resets whenever Vercel restarts the app, which is fine for a demo.
For data that is kept forever, run it locally or use a hosted database.

## Run the tests
    npm test
10 API tests check searching, registering, the 90-day rule, compatible groups, requests,
phone/name/city checks and bad input. They use a temporary database, so blood.db is never touched.

## Demo data (for testing)
42 donors, 3-4 in each of 12 cities (Abbottabad, Faisalabad, Gujranwala, Hyderabad, Islamabad,
Karachi, Lahore, Multan, Peshawar, Quetta, Rawalpindi, Sialkot), all blood groups, and 8 requests.
Some donors gave blood recently, so they are hidden from search: try "All donors" to see them.
The demo data is in seed.js and is added only when the database is empty.
After changing seed.js, delete blood.db and restart to load it.

## Input checks
| Field | Rule |
|---|---|
| Phone | Pakistani mobile: 11 digits starting with 03 (0300-1234567, 03001234567, 0300 1234567) or +92 300 1234567. Network code must be 030x-034x or 0355. Saved as 0300-1234567. |
| Name / patient | 3-60 letters, spaces, dots, hyphens (no numbers) |
| City | must be chosen from the list |
| Blood group | must be one of the 8 groups |
| Hospital | 3-80 characters |
| Last donation | a real date, not in the future, not before 1950 |
| Duplicate | one donor per phone number (0300 1234567 and +92 300 1234567 count as the same) |

Wrong values are stopped in the browser first, and the server checks everything again with a clear message.

## Features
- **Find blood**: pick a blood group and city; donors who gave blood in the last 90 days are hidden.
  "Also show compatible groups" adds safe donor groups (e.g. O- for anyone). Results update as soon as you pick a group.
- **Call or WhatsApp** a donor in one tap (WhatsApp opens with a ready-made message).
- **Who can give to whom** chart under the results.
- **Urgent requests board**: post a request, see how many available donors in that city can help,
  jump to matching donors, share the request (phone share sheet, or copied for WhatsApp),
  mark it fulfilled or reopen it.
- **Become a donor**: shows when you can donate again as soon as you pick your last donation date.
  One profile per phone number.
- **All donors**: everyone with their status, filter by name, city or blood group.
- City dropdowns everywhere (no spelling mistakes), friendly error messages, works on phones.

## Folder structure
- server.js         -> backend: database tables + API routes + input checks
- seed.js           -> city list + demo donors and requests
- public/index.html -> page structure (4 tabs: Find, Requests, All donors, Register)
- public/style.css  -> design
- public/script.js  -> frontend logic (talks to the API with fetch)
- test/api.test.js  -> automated API tests (node:test, no extra packages)
- blood.db          -> database (auto-created)

## API
| Method | URL | What it does |
|---|---|---|
| GET | /api/donors?group=&city=&compatible=1 | eligible donors for a search |
| GET | /api/donors/all | every donor with eligible / next date |
| POST | /api/donors | register a donor |
| PUT | /api/donors/:id/donated | set last donation to today |
| GET | /api/requests?status=open\|fulfilled | request board (open ones include `helpers`) |
| POST | /api/requests | post a request |
| PUT | /api/requests/:id/fulfill, /reopen | change request status |
| GET | /api/stats, /api/cities | numbers on the home page, the city list for dropdowns |

## How it works (30 seconds)
Browser (script.js) --fetch--> Express routes (server.js) --SQL--> SQLite (blood.db)

The 90-day rule is one SQL condition in server.js:
    last_donation IS NULL OR last_donation <= date('now', 'localtime', '-90 days')

## Likely viva questions
Q: Why SQLite?  A: A real SQL database stored in one file, no server setup. Node has it built in (node:sqlite).
Q: How do you hide ineligible donors?  A: The SQL WHERE condition above filters them out in every search.
Q: What is an API?  A: The URLs (like /api/donors) the frontend calls to read or save data.
Q: What does Express do?  A: Handles requests: each app.get / app.post is a route.
Q: How do you stop users injecting HTML?  A: esc() in script.js escapes text, and SQL uses ? placeholders (no SQL injection).
Q: What happens with bad input?  A: The server checks every field (type, length, phone, real date, not in the future)
   and answers with a clear JSON error; broken JSON or unknown URLs never crash it.
Q: How is "N donors can help" worked out?  A: For each open request the server counts eligible donors in that city
   whose group is in the compatibility table for the patient's group.
Q: What is the difference between GET, POST and PUT?  A: GET reads data, POST creates, PUT updates.
Q: What would you add next?  A: Login for donors, SMS alerts, a map, deleting your own profile.
