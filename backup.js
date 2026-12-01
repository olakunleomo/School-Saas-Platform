'use strict';
/*
  Safe backups. Copying a .db file while the portal is running can miss recent changes (the database
  uses WAL mode). This uses SQLite's VACUUM INTO, which makes a complete, consistent copy even while
  the portal is busy.

  Run by hand:   node backup.js            (writes to data/backups/<date-time>/)
                 node backup.js /some/folder
  The server also runs this by itself once a day (see README) and keeps the newest copies.
  A backup on the same server is not enough: copy the folder somewhere else too (see README).
*/
const fs = require('node:fs');
const path = require('node:path');

const stamp = (d = new Date()) => d.toISOString().replace(/[-:]/g, '').replace('T', '_').slice(0, 15); // 20261129_142530

/* items: [{ name: 'alpha', db: DatabaseSync }]. Returns the folder written and the files in it. */
function backupDatabases(items, root) {
  let dir = path.join(root, stamp()), n = 1;
  while (fs.existsSync(dir)) dir = path.join(root, `${stamp()}-${++n}`);
  fs.mkdirSync(dir, { recursive: true });
  const files = [];
  for (const { name, db } of items) {
    const out = path.join(dir, `${name}.db`);
    db.exec(`VACUUM INTO '${out.replace(/'/g, "''")}'`);
    files.push(out);
  }
  return { dir, files };
}

/* keep only the newest `keep` backup folders */
function pruneBackups(root, keep) {
  if (!fs.existsSync(root)) return 0;
  const dirs = fs.readdirSync(root, { withFileTypes: true }).filter(e => e.isDirectory() && /^\d{8}_\d{6}/.test(e.name)).map(e => e.name).sort();
  const drop = dirs.slice(0, Math.max(0, dirs.length - keep));
  for (const d of drop) fs.rmSync(path.join(root, d), { recursive: true, force: true });
  return drop.length;
}

module.exports = { backupDatabases, pruneBackups, stamp };

if (require.main === module) {
  const { DatabaseSync } = require('node:sqlite');
  const dataDir = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
  const root = path.resolve(process.argv[2] || process.env.BACKUP_DIR || path.join(dataDir, 'backups'));
  const regFile = path.join(dataDir, 'registry.db');
  if (!fs.existsSync(regFile)) { console.error(`No registry found at ${regFile}. Start the portal once first, or set DATA_DIR.`); process.exit(1); }
  const open = f => { const d = new DatabaseSync(f); d.exec('PRAGMA busy_timeout=5000'); return d; };
  const reg = open(regFile);
  const items = [{ name: 'registry', db: reg }];
  for (const s of reg.prepare('SELECT subdomain, db_file FROM schools ORDER BY subdomain').all()) {
    const f = path.join(dataDir, s.db_file);
    if (fs.existsSync(f)) items.push({ name: s.subdomain, db: open(f) }); else console.error(`Skipping ${s.subdomain}: file missing (${f})`);
  }
  const out = backupDatabases(items, root);
  for (const i of items) i.db.close();
  console.log(`Backed up ${items.length} database(s) to ${out.dir}`);
  console.log('Now copy that folder off this server (see README).');
}
