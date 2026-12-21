// FILE: seed.js  -  the city list and the demo data
// -------------------------------------------------
// What this file contains:
//   - CITIES: the 12 cities shown in every city dropdown
//   - DONORS: 42 demo donors, 3-4 in each city, all blood groups
//   - REQUESTS: 8 demo blood requests (some open, some fulfilled)
//   - demo dates of birth for every demo donor, and one donor over the age limit (hidden from search)
//   - seedStatements(): the SQL that db.js runs to add this data to an empty database
//
// Added only when the database is empty (first run, or after deleting blood.db).
// 3-4 donors in every city. "ago" = days since their last donation (null = never donated).
// Anyone who donated less than 90 days ago is hidden from search, so each city has a mix.

const CITIES = [
  'Abbottabad', 'Faisalabad', 'Gujranwala', 'Hyderabad', 'Islamabad', 'Karachi',
  'Lahore', 'Multan', 'Peshawar', 'Quetta', 'Rawalpindi', 'Sialkot',
];

const DONORS = [
  // name, blood group, city, phone, days since last donation
  ['Ahmed Raza', 'O-', 'Islamabad', '0300-1234567', null],
  ['Sara Khan', 'A+', 'Islamabad', '0312-7654321', 120],
  ['Usman Tariq', 'O+', 'Islamabad', '0321-4445556', null],
  ['Fatima Zahid', 'B-', 'Islamabad', '0333-2847561', 30],

  ['Hira Malik', 'AB+', 'Rawalpindi', '0345-1112223', 200],
  ['Kamran Iqbal', 'O+', 'Rawalpindi', '0301-5566778', null],
  ['Maryam Ashraf', 'A-', 'Rawalpindi', '0314-9988776', 45],
  ['Zubair Hassan', 'B+', 'Rawalpindi', '0336-2233445', 100],

  ['Bilal Ahmad', 'B+', 'Lahore', '0333-9876543', null],
  ['Ayesha Siddiqui', 'O-', 'Lahore', '0302-3344556', 150],
  ['Hamza Butt', 'A+', 'Lahore', '0322-6677889', 10],
  ['Nimra Javed', 'AB-', 'Lahore', '0341-4455667', null],

  ['Ayesha Noor', 'A-', 'Karachi', '0301-7778889', 20],
  ['Faisal Qureshi', 'O+', 'Karachi', '0315-1122334', null],
  ['Sana Mirza', 'B+', 'Karachi', '0334-5566771', 95],
  ['Danish Ali', 'AB+', 'Karachi', '0346-7788990', null],

  ['Imran Khattak', 'O+', 'Peshawar', '0305-2468135', null],
  ['Rabia Afridi', 'A+', 'Peshawar', '0313-1357924', 60],
  ['Shahid Yousafzai', 'B-', 'Peshawar', '0342-8642097', 180],

  ['Naseebullah Kakar', 'O-', 'Quetta', '0300-9081726', null],
  ['Zainab Baloch', 'A+', 'Quetta', '0331-6172839', 250],
  ['Abdul Wahab', 'B+', 'Quetta', '0347-5061728', 15],

  ['Saad Gillani', 'A+', 'Multan', '0306-1928374', null],
  ['Iqra Bukhari', 'O+', 'Multan', '0323-6574839', 75],
  ['Waqas Qureshi', 'AB+', 'Multan', '0344-2837465', 300],
  ['Mehwish Raza', 'O-', 'Multan', '0311-7465829', null],

  ['Adeel Chaudhry', 'B+', 'Faisalabad', '0307-3829104', null],
  ['Komal Arshad', 'A-', 'Faisalabad', '0324-1029384', 110],
  ['Tahir Mehmood', 'O+', 'Faisalabad', '0335-9182736', 5],

  ['Ali Memon', 'O+', 'Hyderabad', '0308-4738291', null],
  ['Sindhu Lashari', 'B-', 'Hyderabad', '0317-5647382', 130],
  ['Junaid Soomro', 'A+', 'Hyderabad', '0343-6758493', null],
  ['Huma Abbasi', 'AB-', 'Hyderabad', '0326-8697054', 40],

  ['Hassan Cheema', 'A+', 'Sialkot', '0309-5847362', null],
  ['Areeba Bajwa', 'O-', 'Sialkot', '0318-9786453', 90],
  ['Usama Ghuman', 'B+', 'Sialkot', '0337-1324354', 25],

  ['Rizwan Warraich', 'O+', 'Gujranwala', '0303-6475869', null],
  ['Saima Sandhu', 'AB+', 'Gujranwala', '0327-2536475', 140],
  ['Talha Virk', 'A-', 'Gujranwala', '0348-7869504', null],

  ['Owais Jadoon', 'B+', 'Abbottabad', '0304-8596071', null],
  ['Laiba Tanoli', 'O+', 'Abbottabad', '0319-3748596', 70],
  ['Noman Abbasi', 'A+', 'Abbottabad', '0332-4859607', 210],
];

const REQUESTS = [
  // patient, blood group, city, hospital, phone, note, fulfilled
  ['Mr. Farooq (surgery)', 'O-', 'Islamabad', 'PIMS Hospital', '0300-5551234', '2 bags needed before tomorrow morning', 0],
  ['Baby Zainab', 'B+', 'Lahore', 'Jinnah Hospital', '0333-1110000', 'Donor found within 2 hours', 1],
  ['Ghulam Rasool', 'A+', 'Karachi', 'Aga Khan Hospital', '0321-8765432', '1 bag for heart surgery on Friday', 0],
  ['Nadia Perveen', 'AB-', 'Hyderabad', 'Liaquat University Hospital', '0345-2345678', 'Thalassemia patient, monthly transfusion', 0],
  ['Arif Khan (accident)', 'O+', 'Peshawar', 'Lady Reading Hospital', '0312-3456789', 'Urgent, 3 bags', 0],
  ['Shazia Bibi', 'B-', 'Multan', 'Nishtar Hospital', '0301-9876543', 'Delivery case, 1 bag', 0],
  ['Saleem Akhtar', 'A-', 'Rawalpindi', 'Holy Family Hospital', '0331-4567890', 'Platelets needed', 1],
  ['Hafsa Noor', 'O-', 'Quetta', 'Civil Hospital Quetta', '0346-6543210', '2 bags this evening', 0],
];

// Demo dates of birth (fixed, so ages are 23-55 for years to come). Real sign-ups must enter their own.
const demoBirthDate = (i) => `${1971 + ((i * 7) % 33)}-${String((i % 12) + 1).padStart(2, '0')}-${String((i % 27) + 1).padStart(2, '0')}`;
// One demo donor over the age limit (61+): shows that such donors are hidden from search and matching
const AGED_OUT_DONOR = ['Bashir Ahmed', 'B+', 'Lahore', '0300-4440001', '1958-04-10'];

// The demo data as a list of [sql, values] statements (db.js runs them all in one go)
function seedStatements() {
  const list = [];
  DONORS.forEach(([name, group, city, phone, ago], i) => {
    const shift = ago === null ? null : `-${ago} days`;
    list.push([`INSERT INTO donors (name, blood_group, city, phone, date_of_birth, last_donation)
      VALUES (?, ?, ?, ?, ?, CASE WHEN ? IS NULL THEN NULL ELSE date('now', 'localtime', ?) END)`,
      [name, group, city, phone, demoBirthDate(i), shift, shift]]);
  });
  const [name, group, city, phone, dob] = AGED_OUT_DONOR;
  list.push(['INSERT INTO donors (name, blood_group, city, phone, date_of_birth) VALUES (?, ?, ?, ?, ?)', [name, group, city, phone, dob]]);
  for (const [patient, group, city, hospital, phone, note, done] of REQUESTS) {
    list.push([`INSERT INTO requests (patient, blood_group, city, hospital, phone, note, fulfilled, fulfilled_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, CASE WHEN ? = 1 THEN CURRENT_TIMESTAMP ELSE NULL END)`,
      [patient, group, city, hospital, phone, note, done, done]]);
  }
  return list;
}

module.exports = { CITIES, DONORS, REQUESTS, AGED_OUT_DONOR, demoBirthDate, seedStatements };
