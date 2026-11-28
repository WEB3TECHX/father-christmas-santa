/**
 * Secure server-side creation of the initial administrator account.
 *
 * Usage:
 *   node scripts/create-admin.js <username> <password>
 *   ADMIN_USERNAME=you ADMIN_PASSWORD=secret node scripts/create-admin.js
 *
 * Run this on the server. The admin account is never created from the public website.
 */
import readline from 'node:readline/promises';
import db from '../db.js';
import { hashPassword } from '../lib/util.js';

async function main() {
  let [username, password] = process.argv.slice(2);
  username = (username || process.env.ADMIN_USERNAME || '').trim();
  password = password || process.env.ADMIN_PASSWORD || '';

  const rl = (!username || !password) ? readline.createInterface({ input: process.stdin, output: process.stdout }) : null;
  if (!username && rl) username = (await rl.question('Admin username: ')).trim();
  if (!password && rl) password = (await rl.question('Admin password: ')).trim();
  if (rl) rl.close();

  if (!username || !password) {
    console.error('✖ Username and password are required.');
    process.exit(1);
  }
  if (password.length < 8) {
    console.error('✖ Password must be at least 8 characters.');
    process.exit(1);
  }

  const existing = await db.prepare('SELECT id FROM admins WHERE username = ?').get(username);
  if (existing) {
    await db.prepare('UPDATE admins SET password_hash = ? WHERE id = ?').run(hashPassword(password), existing.id);
    console.log(`✔ Password updated for admin "${username}".`);
  } else {
    await db.prepare('INSERT INTO admins (username, password_hash) VALUES (?,?)').run(username, hashPassword(password));
    console.log(`✔ Admin account "${username}" created. Sign in at /admin`);
  }
  process.exit(0);
}

main().catch((e) => { console.error(e); process.exit(1); });
