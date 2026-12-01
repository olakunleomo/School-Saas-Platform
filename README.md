# School Portal (multi-school edition)

One installation serves many schools. Every school gets its own web address and its own private database file.
Administrators register students, parents and teachers. Teachers enter grades (Continuous Assessment 30 + Exam 70).
Parents and students log in to see results. Administrators print result sheets.

```
yewa.yourdomain.com.ng    ->  data/schools/yewa.db
greenfield.yourdomain.com.ng  ->  data/schools/greenfield.db
platform.yourdomain.com.ng    ->  the page where YOU add and manage schools
```

A school can never see another school's data, because each request opens only that school's file.

## Try it on your computer

1. Install Node.js 22.5 or newer (https://nodejs.org). Nothing else to install.
2. In this folder run: `node server.js`
3. The first time, it prints the **platform owner** password (also saved in `data/FIRST_PLATFORM_LOGIN.txt`; delete that file after you log in).
4. Open http://platform.localhost:3000 , sign in as `owner`, and add a school (for example the address `greenfield`).
   You are shown that school's administrator username and password once. Write them down.
5. Open http://greenfield.localhost:3000 and sign in as that administrator.

`something.localhost` addresses work in Edge, Chrome and Firefox without any setup.

## Upgrading your existing single-school copy

Put these files over your old ones and keep your `data` folder. On first start the old `data/school.db` is found and
registered automatically as a school called **main**. Nothing is copied or changed in your data.

- Open it at http://main.localhost:3000
- To keep using plain http://localhost:3000 for it, start with `DEFAULT_SCHOOL=main node server.js`
- To give it a different address, start once with `LEGACY_SUBDOMAIN=yewa`
- `ADMIN_PASSWORD` is no longer used. The platform owner creates each school's administrator.

Make a copy of your `data` folder before upgrading, as with any upgrade.

## Settings (environment variables)

| Name | Meaning | Default |
| --- | --- | --- |
| `PORT` | Port the portal listens on | 3000 |
| `BASE_DOMAIN` | Your domain; schools live at `<address>.BASE_DOMAIN` | localhost |
| `PLATFORM_HOST` | Address of the owner page | `platform.BASE_DOMAIN` |
| `PLATFORM_PASSWORD` | Owner password on the very first start only | generated and printed |
| `DATA_DIR` | Where all databases are kept | `./data` |
| `DEFAULT_SCHOOL` | School to open on a plain `localhost` or IP address | none |
| `LEGACY_SUBDOMAIN` | Address given to an upgraded old database | `main` |
| `TRUST_PROXY` | Set to `1` only if your proxy is on a different machine | off |
| `BACKUP_DIR` | Where automatic backups go | `data/backups` |
| `BACKUP_KEEP` | How many backups to keep | 14 |
| `BACKUP_EVERY_HOURS` | How often an automatic backup is made | 24 |

## Putting it online

You need a server that runs Node 22.5+ and keeps its disk (a small VPS is enough), plus a domain you control.

1. **DNS.** Point a wildcard record at the server: `*.yourdomain.com.ng  A  <server IP>` (this also covers `platform.`).
2. **Start the portal** with `BASE_DOMAIN=yourdomain.com.ng node server.js`, kept running by a service manager (see `school-portal.service.example`).
3. **HTTPS.** Parents need a padlock. `Caddyfile.example` sets up Caddy so each new school address gets its own free
   certificate automatically, and only for addresses that really exist in the registry. Nothing to do when you add a school.
   Behind a proxy on the same machine, the portal reads each visitor's real address from `X-Forwarded-For`
   (used for login throttling). Do not expose the portal's own port to the internet when using a proxy; let only the proxy reach it.

Let's Encrypt limits how many certificates one domain can get per week, which is plenty for tens of schools.
If you later add hundreds of schools quickly, use a wildcard certificate instead.

## What you do as platform owner

Sign in at the platform address.

- **Add a school**: choose its address and name. You get its administrator login once. Send it to the school.
- **Suspend / Reactivate**: a suspended school's address shows "temporarily unavailable". Nothing is deleted.
- **Paid until**: a date you record for each school. It is a note for you; it does not lock anything yet.
- **Reset admin password**: gives the school's administrator a new password and signs them out.
- **Back up now**: makes a backup immediately (see below).
- **Change my password**.

## Backups (please read)

Do not simply copy a `.db` file while the portal is running: the databases use WAL mode, and a plain copy can miss
recent changes. Use the built-in backup, which makes a complete consistent copy even while people are using the portal.

- **Automatic**: once a day the portal backs up the registry and every school into `data/backups/<date-time>/` and keeps the newest 14.
- **By hand**: `node backup.js` (or the *Back up now* button).
- **Off the server**: a backup on the same disk is lost if the disk is lost. Copy `data/backups` somewhere else regularly, for
  example from your own computer with `rsync -az user@server:/opt/school-portal/data/backups/ ~/portal-backups/`,
  or from the server with `rclone` to cloud storage. Schedule it with cron.
- **Restoring one school**: stop the portal, replace `data/schools/<address>.db` with the file from a backup folder,
  delete `data/schools/<address>.db-wal` and `.db-shm` if they exist, start the portal.

## How each school works

- **Logins**: every student, parent and teacher gets a username and password when the school administrator registers them.
  Anyone can change their own password after signing in (**Change password** at the bottom of the menu).
  If a password is forgotten, only the school administrator can reset it (Accounts & Passwords page).
- **Editing**: every record has an Edit button. Fix a mistake in place, no need to delete and re-enter.
- **Terms**: Classes & Sessions holds the current session (for example 2026/2027) and term. Teachers can enter and correct grades for terms up to the current term.
- **Grades**: CA is 0 to 30, Exam is 0 to 70, total 100. A 70-100, B 60-69, C 50-59, D 45-49, E 40-44, F 0-39.
- **Results**: First and Second term sheets show that term only. The Third term sheet also shows each subject's 1st, 2nd and 3rd term totals, the cumulative, the average, and the overall position for the session.
- **Promotion**: Promotion moves chosen students to the next class (or graduates the last class). Untick anyone who repeats. Earlier results stay on their record under the class they were in.
- **Printing**: Results & Printing: choose session, class and term, then print one student or the whole class (one page each).
- **New session**: after Third Term, promote the students, then set the new session and Term 1 in Classes & Sessions.
- **School Settings**: name, tagline, logo, colours, address, phone and email. They appear in the header, the login page and every printed result sheet.

## School fees (bursar and parents)

- **Bursar login**: the school administrator creates it under *Accounts & Passwords* ("+ Add bursar"). The bursar sees only the fees pages (the administrator can use them too).
- **School Account** (bursar): bank, account name and number that parents pay into. Only signed-in people see it; it is not on the public login page.
- **Student Fees** (bursar): set what each student owes for a session. "Add fee to a whole class" gives every active student the same fee; **Manage** edits or removes a fee for one student.
- **Parents** open **School Fees**: they see each child's fees, what is paid, what is still owed and where to pay. After paying they press *I have paid*, enter the amount they paid this time and attach a screenshot (it is shrunk automatically). They can withdraw a payment the bursar has not checked yet.
- **Fee Payments** (bursar): each upload waits here. Open it, compare the screenshot with the bank, then **Confirm** (the amount can be corrected, and cannot exceed the balance) or **Reject** with a reason the parent will see.
- **Instalments**: only confirmed payments reduce the balance, so one payment never clears everything unless it equals the balance. Every confirmed payment gets its own receipt number (RC-00001...).
- **Receipts**: after confirmation the parent (or bursar) can print a receipt with the school logo, the amount, total fees, total paid to date and the balance.
- Screenshots are stored inside each school's database file, so the normal backups already include them.

## Changing the database structure later

Each school file remembers which structure version it has. To add a column or table for every school, add one entry
at the end of the `MIGRATIONS` list in `server.js`. Every school file is brought up to date the next time the portal starts.
Take a backup first.

## Tests

`node test.js` runs the automatic checks, including that one school cannot see another's data, that suspended schools are
blocked, that backups contain fresh data, and that an old single-school database upgrades cleanly. Run it after every change.
