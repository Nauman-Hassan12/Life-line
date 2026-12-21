// FILE: validate.js  -  every input rule (used by all the API routes)
// --------------------------------------------------------------------
// What this file contains:
//   - name()      3-60 letters, single spaces, hyphen or apostrophe, no numbers
//   - patient()   patient name (also allows dots and brackets)
//   - hospital()  3-80 characters        note()  up to 160 characters, no < >
//   - phone()     Pakistani mobile: 03XX-XXXXXXX or +92 3XX XXXXXXX, real network code,
//                 saved as 0300-1234567, with a clear message for each mistake
//   - email()     valid format, saved in lowercase
//   - password()  8-64 characters with upper case, lower case, number and symbol; confirm must match
//   - group()     one of the 8 blood groups      city()  must be from the city list
//   - pastDate()  a real date, not in the future, not before 1950
//   - id()        positive whole numbers only
//   - text(), oneOf(), int(), groups(), futureDate(), futureDateTime() for the newer forms
//   - dateOfBirth(), ageOn(), ageStatus(): the donor age rule (MIN_DONOR_AGE 18 to MAX_DONOR_AGE 60)
//   - GROUPS, COMPAT (who can give blood to whom), CITIES
// Each check returns the cleaned value or throws an Invalid error that becomes a 400 message.
// The server never trusts the browser: everything is checked here again.

const { CITIES } = require('./seed');

class Invalid extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}
const fail = (message, status) => { throw new Invalid(message, status); };

const GROUPS = ['A+', 'A-', 'B+', 'B-', 'AB+', 'AB-', 'O+', 'O-'];

// Who can give blood to whom (patient group -> donor groups that can give to them)
const COMPAT = {
  'A+': ['A+', 'A-', 'O+', 'O-'], 'A-': ['A-', 'O-'],
  'B+': ['B+', 'B-', 'O+', 'O-'], 'B-': ['B-', 'O-'],
  'AB+': GROUPS, 'AB-': ['A-', 'B-', 'AB-', 'O-'],
  'O+': ['O+', 'O-'], 'O-': ['O-'],
};

// Supported Pakistani mobile network prefixes (kept as an explicit list on purpose)
const MOBILE_PREFIXES = [
  '0300', '0301', '0302', '0303', '0304', '0305', '0306', '0307', '0308', '0309', // Jazz
  '0310', '0311', '0312', '0313', '0314', '0315', '0316', '0317', '0318', '0319', // Zong
  '0320', '0321', '0322', '0323', '0324', '0325', '0326', '0327', '0328', '0329', // Jazz (ex-Warid)
  '0330', '0331', '0332', '0333', '0334', '0335', '0336', '0337', '0338', '0339', // Ufone
  '0340', '0341', '0342', '0343', '0344', '0345', '0346', '0347', '0348', '0349', // Telenor
  '0355',                                                                         // SCO (AJK & GB)
];

// Trim, and squeeze repeated spaces into one
const clean = (v) => (typeof v === 'string' ? v.trim().replace(/\s+/g, ' ') : '');

function name(v, label = 'Name') {
  const s = clean(v);
  if (!s) fail(`${label} is required.`);
  if (s.length < 3 || s.length > 60) fail(`${label} must be 3-60 characters.`);
  // letters, with single spaces, hyphens or apostrophes between them (no numbers, HTML or symbols)
  if (!/^[A-Za-z]+(?:[ '-][A-Za-z]+)*$/.test(s)) fail(`${label} can only contain letters, spaces, hyphens and apostrophes (no numbers).`);
  return s;
}

// Patients may be written like "Mr. Farooq (surgery)", so dots and brackets are allowed too
function patient(v) {
  const s = clean(v);
  if (s.length < 3 || s.length > 60) fail('Patient name must be 3-60 characters.');
  if (!/^[A-Za-z][A-Za-z .'()-]*$/.test(s)) fail('Patient name can only contain letters, spaces, dots, brackets, hyphens and apostrophes.');
  return s;
}

function hospital(v) {
  const s = clean(v);
  if (s.length < 3 || s.length > 80) fail('Hospital name must be 3-80 characters.');
  if (!/^[A-Za-z0-9][A-Za-z0-9 .,'()-]*$/.test(s)) fail('Hospital name can only contain letters, numbers, spaces and . , \' ( ) -');
  return s;
}

function note(v) {
  if (v === undefined || v === null || v === '') return '';
  if (typeof v !== 'string') fail('Note must be text.');
  const s = clean(v);
  if (s.length > 160) fail('Note can be at most 160 characters.');
  if (/[<>]/.test(s)) fail('Note cannot contain < or >.');
  return s;
}

// Pakistani mobile: 03001234567, 0300-1234567, 0300 1234567, +923001234567, +92 300 1234567, 0092...
// Always saved as 0300-1234567
function phone(v) {
  if (typeof v !== 'string' || !v.trim()) fail('Please enter a phone number.');
  const raw = v.trim();
  if (raw.length > 20) fail('Phone number is too long.');
  if (!/^\+?[\d\s-]+$/.test(raw)) fail('Phone number can only have digits, spaces, - and a leading +.');
  let d = raw.replace(/\D/g, '');
  if (raw.startsWith('+') || d.startsWith('0092')) {
    d = d.replace(/^(00)?92/, '');
    if (d.length !== 10) fail('With +92 the number needs 10 more digits, like +92 300 1234567.');
    d = '0' + d;
  }
  if (!d.startsWith('03')) fail('Mobile numbers in Pakistan start with 03, like 0300-1234567 (landlines are not accepted).');
  if (d.length !== 11) fail(`Mobile number must have 11 digits, like 0300-1234567 (you entered ${d.length}).`);
  if (!MOBILE_PREFIXES.includes(d.slice(0, 4))) fail(`${d.slice(0, 4)} is not a valid mobile network code.`);
  return `${d.slice(0, 4)}-${d.slice(4)}`;
}

// Saved in lower case so Ali@Mail.com and ali@mail.com are the same account
function email(v) {
  if (typeof v !== 'string' || !v.trim()) fail('Please enter an email address.');
  const s = v.trim().toLowerCase();
  if (s.length > 254) fail('Email address is too long.');
  const [local = ''] = s.split('@');
  if (local.length > 64 || s.includes('..') ||
      !/^[a-z0-9._%+-]+@[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}$/.test(s)) fail('Please enter a valid email address, like name@example.com.');
  return s;
}

// Strong password: 8-64 characters with upper case, lower case, a number and a symbol
function password(pw, confirm, label = 'Password') {
  if (typeof pw !== 'string' || !pw) fail(`${label} is required.`);
  if (pw.length < 8) fail(`${label} must be at least 8 characters.`);
  if (pw.length > 64 || Buffer.byteLength(pw) > 72) fail(`${label} can be at most 64 characters.`);
  if (!/[a-z]/.test(pw) || !/[A-Z]/.test(pw) || !/\d/.test(pw) || !/[^A-Za-z0-9]/.test(pw))
    fail(`${label} needs an upper case letter, a lower case letter, a number and a symbol (like @ or #).`);
  if (confirm !== undefined && pw !== confirm) fail('The two passwords do not match.');
  return pw;
}

function group(v) {
  if (!GROUPS.includes(v)) fail('Please choose a blood group from the list.');
  return v;
}

function city(v) {
  if (!CITIES.includes(v)) fail('Please choose a city from the list.');
  return v;
}

const isRealDate = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(Date.parse(d + 'T00:00:00Z')) &&
  new Date(d + 'T00:00:00Z').toISOString().startsWith(d);

// A past (or today's) date. today = YYYY-MM-DD from the database clock.
function pastDate(v, today, { optional = false, label = 'Date' } = {}) {
  if (v === undefined || v === null || v === '') {
    if (optional) return null;
    fail(`${label} is required.`);
  }
  if (typeof v !== 'string' || !isRealDate(v)) fail(`${label} is not a valid date.`);
  if (v > today) fail(`${label} cannot be in the future.`);
  if (v < '1950-01-01') fail(`${label} is too far in the past.`);
  return v;
}

// Database ids from the URL or body: whole positive numbers only
function id(v, label = 'id') {
  const s = String(v ?? '');
  if (!/^[1-9]\d{0,9}$/.test(s)) fail(`Invalid ${label}.`);
  return Number(s);
}

// ---------- rules for the newer features (campaigns, hospitals, requests) ----------
// Plain text of a set length, no < > (stops HTML being saved)
function text(v, min, max, label) {
  const s = clean(v);
  if (s.length < min || s.length > max) fail(`${label} must be ${min}-${max} characters.`);
  if (/[<>]/.test(s)) fail(`${label} cannot contain < or >.`);
  return s;
}
// One choice from a fixed list
function oneOf(v, list, label) {
  if (!list.includes(v)) fail(`Please choose a valid ${label}.`);
  return v;
}
// Whole number between min and max (units of blood, inventory)
function int(v, min, max, label) {
  const n = Number(v);
  if (v === '' || v === null || !Number.isInteger(n) || n < min || n > max) fail(`${label} must be a whole number from ${min} to ${max}.`);
  return n;
}
// A list of blood groups, e.g. ['O-', 'A+'] (at least one)
function groups(v) {
  const list = Array.isArray(v) ? [...new Set(v)] : [];
  if (!list.length || list.some((g) => !GROUPS.includes(g))) fail('Choose at least one valid blood group.');
  return list;
}
// A date (YYYY-MM-DD) from today up to one year ahead (appointments)
function futureDate(v, today, label = 'Date') {
  if (typeof v !== 'string' || !isRealDate(v)) fail(`${label} is not a valid date.`);
  const max = new Date(Date.parse(today) + 366 * 864e5).toISOString().slice(0, 10);
  if (v < today) fail(`${label} cannot be in the past.`);
  if (v > max) fail(`${label} must be within one year.`);
  return v;
}
// Date and time like 2027-01-15T09:30 (campaigns), not in the past, within two years
function futureDateTime(v, label = 'Date and time') {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(v) || Number.isNaN(Date.parse(v))) fail(`${label} is not valid.`);
  const t = Date.parse(v);
  if (t < Date.now() - 864e5) fail(`${label} cannot be in the past.`);
  if (t > Date.now() + 2 * 365 * 864e5) fail(`${label} must be within two years.`);
  return v;
}

// ---------- donor age rule (the only place these numbers live) ----------
const MIN_DONOR_AGE = 18;
const MAX_DONOR_AGE = 60;
const AGE_ERROR = `Donors must be between ${MIN_DONOR_AGE} and ${MAX_DONOR_AGE} years old.`;
// Completed years between two YYYY-MM-DD dates (a 29 Feb birthday counts from 1 March in other years)
function ageOn(dob, today) {
  const [by, bm, bd] = dob.split('-').map(Number);
  const [ty, tm, td] = today.split('-').map(Number);
  return ty - by - (tm < bm || (tm === bm && td < bd) ? 1 : 0);
}
// 'ok' | 'missing' | 'too_young' | 'aged_out' for a stored date of birth
function ageStatus(dob, today) {
  if (!dob) return 'missing';
  const age = ageOn(dob, today);
  return age < MIN_DONOR_AGE ? 'too_young' : age > MAX_DONOR_AGE ? 'aged_out' : 'ok';
}
// Date of birth for a donor profile: required, a real past date, and age 18-60 today.
// keep = the date already saved: re-sending it unchanged is allowed (a donor who aged out can still edit their name).
function dateOfBirth(v, today, keep = null) {
  if (v === undefined || v === null || v === '') fail('Date of birth is required.');
  if (typeof v !== 'string' || !isRealDate(v)) fail('Date of birth is not a valid date.');
  if (v > today) fail('Date of birth cannot be in the future.');
  if (v === keep) return v;
  if (ageStatus(v, today) !== 'ok') fail(AGE_ERROR);
  return v;
}

module.exports = {
  Invalid, fail, GROUPS, COMPAT, CITIES, MOBILE_PREFIXES, clean,
  name, patient, hospital, note, phone, email, password, group, city, pastDate, id,
  text, oneOf, int, groups, futureDate, futureDateTime,
  MIN_DONOR_AGE, MAX_DONOR_AGE, AGE_ERROR, ageOn, ageStatus, dateOfBirth,
};
