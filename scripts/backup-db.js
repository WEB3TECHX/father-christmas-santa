import fs from 'node:fs';
import path from 'node:path';
import db from '../db.js';

async function main() {
  const backupDir = path.join(path.dirname(db.name), 'backups');
  const target = path.resolve(process.argv[2] || path.join(
    backupDir,
    `santa-${new Date().toISOString().replaceAll(':', '-')}.db`,
  ));
  fs.mkdirSync(path.dirname(target), { recursive: true });
  await db.backup(target);
  console.log(`SQLite backup created at ${target}`);
  db.close();
}

main().catch((error) => {
  console.error('Could not create SQLite backup:', error.message);
  db.close();
  process.exitCode = 1;
});
