import express from 'express';
import cookieParser from 'cookie-parser';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import db from './db.js';
import {
  REWARD_PER_TASK, REWARD_PER_REFERRAL, MAX_REFERRALS,
  MAX_SPINS_PER_DAY, MAX_SPIN_PRIZE, TASK_COUNTDOWN_SECONDS, WITHDRAW_UNLOCK,
  isValidSolanaAddress, normalizeXUsername, hashPassword, verifyPassword,
  generateReferralCode, generateToken, todayKey,
} from './lib/util.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT || 3000;
const SESSION_TTL = 1000 * 60 * 60 * 24 * 30; // 30 days
const TASK_COOLDOWN_MS = 48 * 60 * 60 * 1000;
const USER_COOKIE = 'santa_session';
const ADMIN_COOKIE = 'santa_admin';

const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '64kb' }));
app.use(cookieParser());

/* ============================ Helpers =============================== */

function setCookie(res, name, token, maxAge = SESSION_TTL) {
  res.cookie(name, token, {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    maxAge,
    path: '/',
  });
}

function createSession({ userId = null, adminId = null }) {
  const token = generateToken();
  const now = Date.now();
  db.prepare(`INSERT INTO sessions (token, user_id, admin_id, created_at, expires_at) VALUES (?,?,?,?,?)`)
    .run(token, userId, adminId, now, now + SESSION_TTL);
  return token;
}

function readSession(token) {
  if (!token) return null;
  const s = db.prepare(`SELECT * FROM sessions WHERE token = ?`).get(token);
  if (!s) return null;
  if (s.expires_at < Date.now()) {
    db.prepare(`DELETE FROM sessions WHERE token = ?`).run(token);
    return null;
  }
  return s;
}

function taskCooldownUntil(userId, taskId) {
  const row = db.prepare(`
    SELECT CAST(strftime('%s', datetime(MAX(completed_at), '+48 hours')) AS INTEGER) * 1000 AS available_at
    FROM completions WHERE user_id = ? AND task_id = ?
  `).get(userId, taskId);
  const availableAt = row?.available_at;
  return availableAt && availableAt > Date.now() ? availableAt : null;
}

function taskHasCompletion(userId, taskId) {
  return !!db.prepare(`SELECT 1 FROM completions WHERE user_id = ? AND task_id = ? LIMIT 1`).get(userId, taskId);
}

function publicUser(u) {
  if (!u) return null;
  const completed = db.prepare(`SELECT COUNT(*) c FROM completions WHERE user_id = ?`).get(u.id).c;
  const referrals = db.prepare(`SELECT COUNT(*) c FROM users WHERE referred_by = ?`).get(u.id).c;
  const spinsToday = db.prepare(`SELECT COUNT(*) c FROM spins WHERE user_id = ? AND spin_date = ?`).get(u.id, todayKey()).c;
  const rankRow = db.prepare(`SELECT COUNT(*) c FROM users WHERE balance > ?`).get(u.balance);
  return {
    id: u.id,
    x_username: u.x_username,
    wallet_address: u.wallet_address,
    balance: u.balance,
    referral_code: u.referral_code,
    referral_count: referrals,
    max_referrals: MAX_REFERRALS,
    tasks_completed: completed,
    spins_remaining: Math.max(0, MAX_SPINS_PER_DAY - spinsToday),
    rank: rankRow.c + 1,
    created_at: u.created_at,
  };
}

function requireUser(req, res, next) {
  const s = readSession(req.cookies[USER_COOKIE]);
  if (!s || !s.user_id) return res.status(401).json({ error: 'Not signed in' });
  const u = db.prepare(`SELECT * FROM users WHERE id = ?`).get(s.user_id);
  if (!u) return res.status(401).json({ error: 'Account not found' });
  req.user = u;
  next();
}

function requireAdmin(req, res, next) {
  const s = readSession(req.cookies[ADMIN_COOKIE]);
  if (!s || !s.admin_id) return res.status(401).json({ error: 'Admin authentication required' });
  const a = db.prepare(`SELECT id, username FROM admins WHERE id = ?`).get(s.admin_id);
  if (!a) return res.status(401).json({ error: 'Admin not found' });
  req.admin = a;
  next();
}

/* Simple in-memory rate limiter for sensitive endpoints */
const hits = new Map();
function rateLimit(max, windowMs) {
  return (req, res, next) => {
    const key = `${req.ip}:${req.path}`;
    const now = Date.now();
    const arr = (hits.get(key) || []).filter((t) => now - t < windowMs);
    if (arr.length >= max) return res.status(429).json({ error: 'Too many attempts. Please wait a moment.' });
    arr.push(now);
    hits.set(key, arr);
    next();
  };
}

/* ============================ Public API ============================ */

app.get('/api/stats', (req, res) => {
  const members = db.prepare(`SELECT COUNT(*) c FROM users`).get().c;
  const completed = db.prepare(`SELECT COUNT(*) c FROM completions`).get().c;
  const rewards = db.prepare(`SELECT COALESCE(SUM(amount),0) s FROM transactions WHERE amount > 0`).get().s;
  const spins = db.prepare(`SELECT COUNT(*) c FROM spins`).get().c;
  res.json({ members, completed, rewards, spins, rewardPerTask: REWARD_PER_TASK });
});

app.get('/api/config', (req, res) => {
  res.json({
    rewardPerTask: REWARD_PER_TASK,
    rewardPerReferral: REWARD_PER_REFERRAL,
    maxReferrals: MAX_REFERRALS,
    maxSpinsPerDay: MAX_SPINS_PER_DAY,
    maxSpinPrize: MAX_SPIN_PRIZE,
    countdownSeconds: TASK_COUNTDOWN_SECONDS,
    withdrawUnlock: WITHDRAW_UNLOCK,
  });
});

/* ---------------------------- Auth --------------------------------- */

app.post('/api/register', rateLimit(20, 60_000), (req, res) => {
  const username = normalizeXUsername(req.body?.x_username);
  const wallet = (req.body?.wallet_address || '').trim();
  const refCode = (req.body?.referral_code || '').trim().toUpperCase() || null;

  if (!username) return res.status(400).json({ error: 'Please enter a valid X (Twitter) username.' });
  if (!isValidSolanaAddress(wallet)) return res.status(400).json({ error: 'Please enter a valid Solana wallet address.' });

  const dup = db.prepare(`SELECT x_username, wallet_address FROM users WHERE lower(x_username) = lower(?) OR wallet_address = ?`)
    .get(username, wallet);
  if (dup) {
    if (dup.wallet_address === wallet) return res.status(409).json({ error: 'This Solana wallet is already registered.' });
    return res.status(409).json({ error: 'This X username is already registered. Please sign in instead.' });
  }

  const register = db.transaction(() => {
    let code;
    do { code = generateReferralCode(); } while (db.prepare(`SELECT 1 FROM users WHERE referral_code = ?`).get(code));

    const info = db.prepare(`INSERT INTO users (x_username, wallet_address, referral_code) VALUES (?,?,?)`)
      .run(username, wallet, code);
    const userId = info.lastInsertRowid;

    let referrer = null;
    if (refCode) {
      const r = db.prepare(`SELECT * FROM users WHERE referral_code = ?`).get(refCode);
      if (r && r.id !== userId) {
        const count = db.prepare(`SELECT COUNT(*) c FROM users WHERE referred_by = ?`).get(r.id).c;
        if (count < MAX_REFERRALS) {
          db.prepare(`UPDATE users SET referred_by = ? WHERE id = ?`).run(r.id, userId);
          db.prepare(`UPDATE users SET balance = balance + ? WHERE id = ?`).run(REWARD_PER_REFERRAL, r.id);
          db.prepare(`INSERT INTO transactions (user_id, amount, type, description) VALUES (?,?,?,?)`)
            .run(r.id, REWARD_PER_REFERRAL, 'REFERRAL', `Referral bonus: @${username}`);
          referrer = r;
        }
      }
    }
    return { userId, referrer };
  });

  const { userId } = register();
  const token = createSession({ userId });
  setCookie(res, USER_COOKIE, token);
  const u = db.prepare(`SELECT * FROM users WHERE id = ?`).get(userId);
  res.status(201).json({ user: publicUser(u) });
});

app.post('/api/login', rateLimit(30, 60_000), (req, res) => {
  const username = normalizeXUsername(req.body?.x_username);
  const wallet = (req.body?.wallet_address || '').trim();
  if (!username || !wallet) return res.status(400).json({ error: 'X username and wallet address are required.' });

  const u = db.prepare(`SELECT * FROM users WHERE lower(x_username) = lower(?)`).get(username);
  if (!u || u.wallet_address !== wallet) {
    return res.status(401).json({ error: 'No matching account. Check your X username and Solana wallet address.' });
  }
  const token = createSession({ userId: u.id });
  setCookie(res, USER_COOKIE, token);
  res.json({ user: publicUser(u) });
});

app.post('/api/logout', (req, res) => {
  db.prepare(`DELETE FROM sessions WHERE token = ?`).run(req.cookies[USER_COOKIE] || '');
  res.clearCookie(USER_COOKIE, { path: '/' });
  res.json({ ok: true });
});

app.get('/api/me', requireUser, (req, res) => {
  const history = db.prepare(`SELECT amount, type, description, created_at FROM transactions WHERE user_id = ? ORDER BY id DESC LIMIT 30`).all(req.user.id);
  res.json({ user: publicUser(req.user), history });
});

/* ---------------------------- Tasks -------------------------------- */

app.get('/api/tasks', requireUser, (req, res) => {
  const tasks = db.prepare(`SELECT id, type, title, description, link, reward FROM tasks WHERE active = 1 ORDER BY id ASC`).all();
  const states = db.prepare(`
    SELECT task_id,
           COUNT(*) AS completion_count,
           CAST(strftime('%s', datetime(MAX(completed_at), '+48 hours')) AS INTEGER) * 1000 AS available_at
    FROM completions WHERE user_id = ? GROUP BY task_id
  `).all(req.user.id);
  const completedByTask = new Map(states.map((state) => [state.task_id, state]));
  const attempts = db.prepare(`SELECT task_id, started_at FROM task_attempts WHERE user_id = ?`).all(req.user.id);
  const started = Object.fromEntries(attempts.map((a) => [a.task_id, a.started_at]));
  const now = Date.now();
  res.json({
    tasks: tasks.map((t) => ({
      ...t,
      completed: t.type === 'FOLLOW'
        ? (completedByTask.get(t.id)?.completion_count || 0) > 0
        : (completedByTask.get(t.id)?.available_at || 0) > now,
      cooldown_until: t.type !== 'FOLLOW' && (completedByTask.get(t.id)?.available_at || 0) > now
        ? completedByTask.get(t.id).available_at
        : null,
      started_at: started[t.id] || null,
    })),
    countdownSeconds: TASK_COUNTDOWN_SECONDS,
    cooldownSeconds: TASK_COOLDOWN_MS / 1000,
  });
});

app.post('/api/tasks/:id/start', requireUser, (req, res) => {
  const task = db.prepare(`SELECT * FROM tasks WHERE id = ? AND active = 1`).get(req.params.id);
  if (!task) return res.status(404).json({ error: 'Task not found' });
  if (task.type === 'FOLLOW' && taskHasCompletion(req.user.id, task.id)) {
    return res.status(400).json({ error: 'The FOLLOW task can only be completed once.' });
  }
  const cooldownUntil = task.type === 'FOLLOW' ? null : taskCooldownUntil(req.user.id, task.id);
  if (cooldownUntil) {
    return res.status(429).json({ error: 'This task is available again after its 48-hour cooldown.', cooldown_until: cooldownUntil });
  }

  const now = Date.now();
  db.prepare(`INSERT INTO task_attempts (user_id, task_id, started_at) VALUES (?,?,?)
              ON CONFLICT(user_id, task_id) DO UPDATE SET started_at = excluded.started_at`)
    .run(req.user.id, task.id, now);
  res.json({ started_at: now, seconds: TASK_COUNTDOWN_SECONDS, link: task.link });
});

app.post('/api/tasks/:id/complete', requireUser, (req, res) => {
  const task = db.prepare(`SELECT * FROM tasks WHERE id = ? AND active = 1`).get(req.params.id);
  if (!task) return res.status(404).json({ error: 'Task not found' });

  const attempt = db.prepare(`SELECT * FROM task_attempts WHERE user_id = ? AND task_id = ?`).get(req.user.id, task.id);
  if (!attempt) return res.status(400).json({ error: 'You must start this task first.' });

  const elapsed = Date.now() - attempt.started_at;
  if (elapsed < TASK_COUNTDOWN_SECONDS * 1000) {
    const wait = Math.ceil((TASK_COUNTDOWN_SECONDS * 1000 - elapsed) / 1000);
    return res.status(425).json({ error: `Please wait ${wait}s before claiming.`, retry_after: wait });
  }

  const reward = task.reward || REWARD_PER_TASK;
  const run = db.transaction(() => {
    if (task.type === 'FOLLOW' && taskHasCompletion(req.user.id, task.id)) return { already: true };
    const cooldownUntil = task.type === 'FOLLOW' ? null : taskCooldownUntil(req.user.id, task.id);
    if (cooldownUntil) return { cooldownUntil };
    db.prepare(`INSERT INTO completions (user_id, task_id, reward) VALUES (?,?,?)`).run(req.user.id, task.id, reward);
    db.prepare(`UPDATE users SET balance = balance + ? WHERE id = ?`).run(reward, req.user.id);
    db.prepare(`INSERT INTO transactions (user_id, amount, type, description) VALUES (?,?,?,?)`)
      .run(req.user.id, reward, 'TASK', `Completed: ${task.title}`);
    db.prepare(`DELETE FROM task_attempts WHERE user_id = ? AND task_id = ?`).run(req.user.id, task.id);
    return { credited: reward };
  });
  const result = run.immediate();
  if (result.cooldownUntil) {
    return res.status(429).json({ error: 'This task is available again after its 48-hour cooldown.', cooldown_until: result.cooldownUntil });
  }

  const u = db.prepare(`SELECT * FROM users WHERE id = ?`).get(req.user.id);
  if (result.already) return res.json({ already: true, user: publicUser(u) });
  res.json({ credited: result.credited, user: publicUser(u) });
});

/* ---------------------------- Spin --------------------------------- */

const SPIN_TABLE = [
  { prize: 100, weight: 40 },
  { prize: 250, weight: 25 },
  { prize: 500, weight: 18 },
  { prize: 1000, weight: 12 },
  { prize: MAX_SPIN_PRIZE, weight: 5 },
];
function pickPrize() {
  const total = SPIN_TABLE.reduce((s, x) => s + x.weight, 0);
  let r = Math.random() * total;
  for (const x of SPIN_TABLE) { if (r < x.weight) return x.prize; r -= x.weight; }
  return SPIN_TABLE[0].prize;
}

app.get('/api/spin', requireUser, (req, res) => {
  const used = db.prepare(`SELECT COUNT(*) c FROM spins WHERE user_id = ? AND spin_date = ?`).get(req.user.id, todayKey()).c;
  const history = db.prepare(`SELECT prize, created_at FROM spins WHERE user_id = ? ORDER BY id DESC LIMIT 10`).all(req.user.id);
  res.json({ used, limit: MAX_SPINS_PER_DAY, remaining: Math.max(0, MAX_SPINS_PER_DAY - used), maxPrize: MAX_SPIN_PRIZE, prizes: SPIN_TABLE.map((x) => x.prize), history });
});

app.post('/api/spin', requireUser, (req, res) => {
  const day = todayKey();
  const used = db.prepare(`SELECT COUNT(*) c FROM spins WHERE user_id = ? AND spin_date = ?`).get(req.user.id, day).c;
  if (used >= MAX_SPINS_PER_DAY) return res.status(400).json({ error: 'You have used all 5 spins today. Come back tomorrow!' });

  const prize = pickPrize();
  const run = db.transaction(() => {
    db.prepare(`INSERT INTO spins (user_id, prize, spin_date) VALUES (?,?,?)`).run(req.user.id, prize, day);
    db.prepare(`UPDATE users SET balance = balance + ? WHERE id = ?`).run(prize, req.user.id);
    db.prepare(`INSERT INTO transactions (user_id, amount, type, description) VALUES (?,?,?,?)`)
      .run(req.user.id, prize, 'SPIN', 'Daily Christmas spin');
  });
  run();

  const u = db.prepare(`SELECT * FROM users WHERE id = ?`).get(req.user.id);
  const usedAfter = used + 1;
  res.json({ prize, user: publicUser(u), used: usedAfter, remaining: Math.max(0, MAX_SPINS_PER_DAY - usedAfter) });
});

/* -------------------------- Referral ------------------------------- */

app.get('/api/referral', requireUser, (req, res) => {
  const referrals = db.prepare(`SELECT x_username, created_at FROM users WHERE referred_by = ? ORDER BY id DESC`).all(req.user.id);
  res.json({
    code: req.user.referral_code,
    count: referrals.length,
    max: MAX_REFERRALS,
    reward: REWARD_PER_REFERRAL,
    referrals,
  });
});

/* -------------------------- Leaderboard ---------------------------- */

app.get('/api/leaderboard', (req, res) => {
  const limit = Math.min(100, Math.max(1, parseInt(req.query.limit) || 50));
  const rows = db.prepare(`
    SELECT u.id, u.x_username, u.balance,
           (SELECT COUNT(*) FROM completions c WHERE c.user_id = u.id) AS tasks
    FROM users u ORDER BY u.balance DESC, u.id ASC LIMIT ?
  `).all(limit);
  const list = rows.map((r, i) => ({ rank: i + 1, ...r }));

  let me = null;
  const s = readSession(req.cookies[USER_COOKIE]);
  if (s && s.user_id) {
    const u = db.prepare(`SELECT * FROM users WHERE id = ?`).get(s.user_id);
    if (u) {
      const rank = db.prepare(`SELECT COUNT(*) c FROM users WHERE balance > ?`).get(u.balance).c + 1;
      me = { rank, id: u.id, x_username: u.x_username, balance: u.balance };
    }
  }
  res.json({ leaderboard: list, me });
});

/* ============================ Withdraw ============================== */

app.get('/api/withdraw', requireUser, (req, res) => {
  const unlocked = Date.now() >= Date.parse(WITHDRAW_UNLOCK);
  res.json({ balance: req.user.balance, unlockAt: WITHDRAW_UNLOCK, unlocked });
});

/* ============================ Admin ================================= */

app.post('/api/admin/login', rateLimit(10, 60_000), (req, res) => {
  const username = (req.body?.username || '').trim();
  const password = req.body?.password || '';
  const admin = db.prepare(`SELECT * FROM admins WHERE username = ?`).get(username);
  if (!admin || !verifyPassword(password, admin.password_hash)) {
    return res.status(401).json({ error: 'Invalid credentials.' });
  }
  const token = createSession({ adminId: admin.id });
  setCookie(res, ADMIN_COOKIE, token, 1000 * 60 * 60 * 8);
  res.json({ admin: { id: admin.id, username: admin.username } });
});

app.post('/api/admin/logout', (req, res) => {
  db.prepare(`DELETE FROM sessions WHERE token = ?`).run(req.cookies[ADMIN_COOKIE] || '');
  res.clearCookie(ADMIN_COOKIE, { path: '/' });
  res.json({ ok: true });
});

app.get('/api/admin/session', requireAdmin, (req, res) => res.json({ admin: req.admin }));

app.get('/api/admin/overview', requireAdmin, (req, res) => {
  const members = db.prepare(`SELECT COUNT(*) c FROM users`).get().c;
  const completed = db.prepare(`SELECT COUNT(*) c FROM completions`).get().c;
  const rewards = db.prepare(`SELECT COALESCE(SUM(amount),0) s FROM transactions WHERE amount > 0`).get().s;
  const spins = db.prepare(`SELECT COUNT(*) c FROM spins`).get().c;
  const activeTasks = db.prepare(`SELECT COUNT(*) c FROM tasks WHERE active = 1`).get().c;
  const totalTasks = db.prepare(`SELECT COUNT(*) c FROM tasks`).get().c;
  res.json({ members, completed, rewards, spins, activeTasks, totalTasks });
});

app.get('/api/admin/tasks', requireAdmin, (req, res) => {
  const tasks = db.prepare(`
    SELECT t.*, (SELECT COUNT(*) FROM completions c WHERE c.task_id = t.id) AS completions
    FROM tasks t ORDER BY t.id DESC
  `).all();
  res.json({ tasks });
});

function validateTask(body) {
  const type = String(body?.type || '').toUpperCase();
  if (!['FOLLOW', 'LIKE', 'COMMENT', 'RETWEET'].includes(type)) return { error: 'Task type must be FOLLOW, LIKE, COMMENT or RETWEET.' };
  const title = String(body?.title || '').trim();
  if (!title) return { error: 'Task title is required.' };
  const link = String(body?.link || '').trim();
  if (!/^https?:\/\/.+/i.test(link)) return { error: 'A valid task link (http/https) is required.' };
  const reward = parseInt(body?.reward, 10);
  if (!Number.isFinite(reward) || reward <= 0) return { error: 'Reward must be a positive number.' };
  return {
    value: {
      type, title,
      description: String(body?.description || '').trim(),
      link, reward,
      active: body?.active ? 1 : 0,
    },
  };
}

app.post('/api/admin/tasks', requireAdmin, (req, res) => {
  const v = validateTask(req.body);
  if (v.error) return res.status(400).json({ error: v.error });
  const t = v.value;
  const info = db.prepare(`INSERT INTO tasks (type, title, description, link, reward, active) VALUES (?,?,?,?,?,?)`)
    .run(t.type, t.title, t.description, t.link, t.reward, t.active);
  res.status(201).json({ task: db.prepare(`SELECT * FROM tasks WHERE id = ?`).get(info.lastInsertRowid) });
});

app.put('/api/admin/tasks/:id', requireAdmin, (req, res) => {
  const existing = db.prepare(`SELECT * FROM tasks WHERE id = ?`).get(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Task not found' });
  const v = validateTask(req.body);
  if (v.error) return res.status(400).json({ error: v.error });
  const t = v.value;
  db.prepare(`UPDATE tasks SET type=?, title=?, description=?, link=?, reward=?, active=? WHERE id=?`)
    .run(t.type, t.title, t.description, t.link, t.reward, t.active, existing.id);
  res.json({ task: db.prepare(`SELECT * FROM tasks WHERE id = ?`).get(existing.id) });
});

app.post('/api/admin/tasks/:id/toggle', requireAdmin, (req, res) => {
  const existing = db.prepare(`SELECT * FROM tasks WHERE id = ?`).get(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Task not found' });
  db.prepare(`UPDATE tasks SET active = CASE active WHEN 1 THEN 0 ELSE 1 END WHERE id = ?`).run(existing.id);
  res.json({ task: db.prepare(`SELECT * FROM tasks WHERE id = ?`).get(existing.id) });
});

app.delete('/api/admin/tasks/:id', requireAdmin, (req, res) => {
  const existing = db.prepare(`SELECT * FROM tasks WHERE id = ?`).get(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Task not found' });
  db.prepare(`DELETE FROM tasks WHERE id = ?`).run(existing.id);
  res.json({ ok: true });
});

app.get('/api/admin/users', requireAdmin, (req, res) => {
  const users = db.prepare(`
    SELECT u.id, u.x_username, u.wallet_address, u.balance, u.referral_code, u.created_at,
           (SELECT COUNT(*) FROM completions c WHERE c.user_id = u.id) AS tasks,
           (SELECT COUNT(*) FROM users r WHERE r.referred_by = u.id) AS referrals
    FROM users u ORDER BY u.balance DESC LIMIT 500
  `).all();
  res.json({ users });
});

/* ============================ Static ================================ */

app.use(express.static(path.join(__dirname, 'public'), { extensions: ['html'] }));

app.get('/admin', (req, res) => res.sendFile(path.join(__dirname, 'public', 'admin.html')));
app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));
app.get('*', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

/* ======================= Bootstrap & listen ========================= */

function bootstrapAdminFromEnv() {
  const username = process.env.ADMIN_USERNAME;
  const password = process.env.ADMIN_PASSWORD;
  if (!username || !password) return;
  const exists = db.prepare(`SELECT 1 FROM admins WHERE username = ?`).get(username);
  if (exists) return;
  db.prepare(`INSERT INTO admins (username, password_hash) VALUES (?,?)`).run(username, hashPassword(password));
  console.log(`✔ Admin account "${username}" created from environment.`);
}

function seedTasksIfEmpty() {
  const count = db.prepare(`SELECT COUNT(*) c FROM tasks`).get().c;
  if (count > 0) return;
  const link = 'https://x.com/Santa_Christmax';
  const seed = db.transaction(() => {
    const ins = db.prepare(`INSERT INTO tasks (type, title, description, link, reward, active) VALUES (?,?,?,?,?,1)`);
    ins.run('FOLLOW', 'Follow @Santa_Christmax', 'Follow our official X account to stay updated on $SANTA rewards.', link, REWARD_PER_TASK);
    ins.run('LIKE', 'Like our new post', 'Like our new post on our official X account.', link, REWARD_PER_TASK);
    ins.run('COMMENT', 'Comment on our new post', 'Comment on our new post on our official X account.', link, REWARD_PER_TASK);
    ins.run('RETWEET', 'Retweet our new posts', 'Retweet our new posts on our official X account.', link, REWARD_PER_TASK);
  });
  seed();
  console.log('✔ Seeded 4 default community tasks.');
}

bootstrapAdminFromEnv();
seedTasksIfEmpty();

app.listen(PORT, () => {
  console.log(`🎅 FATHER CHRISTMAS ($SANTA) running on http://localhost:${PORT}`);
  console.log(`   Admin dashboard: http://localhost:${PORT}/admin`);
});
