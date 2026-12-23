import express from 'express';
import cookieParser from 'cookie-parser';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import db from './db.js';
import {
  REWARD_PER_TASK, REFERRAL_JACKPOT_GOAL, REFERRAL_JACKPOT_REWARD,
  MAX_SPINS_PER_DAY, MAX_SPIN_PRIZE, TASK_COUNTDOWN_SECONDS, WITHDRAW_UNLOCK,
  isValidSolanaAddress, normalizeXUsername, hashPassword, verifyPassword,
  generateReferralCode, generateToken, todayKey,
} from './lib/util.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT || 3000;
const SESSION_TTL = 1000 * 60 * 60 * 24 * 30; // 30 days
const TASK_COOLDOWN_MS = 48 * 60 * 60 * 1000;
const MAX_CONTENT_POSTS_PER_DAY = 3;
const CONTENT_POST_DELAY_MS = TASK_COUNTDOWN_SECONDS * 1000;
const MAX_TASK_REWARD = 1_000_000_000;
// Withdrawal session configuration
const SANTA_MINT = process.env.SANTA_MINT_ADDRESS || '';
const WITHDRAW_MIN_TOKENS = Number(process.env.SANTA_MIN_TOKENS || 1);
const SOLANA_RPC_URL = process.env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com';
const WITHDRAW_SNAPSHOT_MS = 24 * 60 * 60 * 1000;
const WITHDRAW_UNLOCK_MS = (() => {
  const raw = process.env.WITHDRAW_UNLOCK_AT;
  if (!raw) return Date.parse(WITHDRAW_UNLOCK);
  const n = Number(raw);
  return Number.isFinite(n) ? n : Date.parse(raw);
})();
const WITHDRAW_NOTICE = 'CLAIMING IS 100% GAS-FREE. We will never ask you to send us SOL, $SANTA, or any other token to claim your rewards. Do not send funds to anyone claiming to represent the $SANTA team.';
const USER_COOKIE = 'santa_session';
const ADMIN_COOKIE = 'santa_admin';

const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '64kb' }));
app.use(cookieParser());

/* ============================ Helpers =============================== */

function asyncHandler(handler) {
  return (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
}

function setCookie(res, name, token, maxAge = SESSION_TTL) {
  res.cookie(name, token, {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    maxAge,
    path: '/',
  });
}

async function createSession({ userId = null, adminId = null }) {
  const token = generateToken();
  const now = Date.now();
  await db.prepare(`INSERT INTO sessions (token, user_id, admin_id, created_at, expires_at) VALUES (?,?,?,?,?)`)
    .run(token, userId, adminId, now, now + SESSION_TTL);
  return token;
}

async function readSession(token) {
  if (!token) return null;
  const s = await db.prepare(`SELECT * FROM sessions WHERE token = ?`).get(token);
  if (!s) return null;
  if (s.expires_at < Date.now()) {
    await db.prepare(`DELETE FROM sessions WHERE token = ?`).run(token);
    return null;
  }
  return s;
}

async function taskCooldownUntil(userId, taskId) {
  const sql = db.isPostgres
    ? `SELECT (EXTRACT(EPOCH FROM (MAX(completed_at) + INTERVAL '48 hours')) * 1000)::BIGINT AS available_at
       FROM completions WHERE user_id = ? AND task_id = ?`
    : `SELECT CAST(strftime('%s', datetime(MAX(completed_at), '+48 hours')) AS INTEGER) * 1000 AS available_at
       FROM completions WHERE user_id = ? AND task_id = ?`;
  const row = await db.prepare(sql).get(userId, taskId);
  const availableAt = Number(row?.available_at);
  return availableAt && availableAt > Date.now() ? availableAt : null;
}

async function taskHasCompletion(userId, taskId) {
  return !!(await db.prepare(`SELECT 1 FROM completions WHERE user_id = ? AND task_id = ? LIMIT 1`).get(userId, taskId));
}

function normalizeXPostUrl(value) {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value.trim());
    const host = url.hostname.toLowerCase();
    if (url.protocol !== 'https:' || !['x.com', 'www.x.com', 'twitter.com', 'www.twitter.com'].includes(host)) return null;
    const match = url.pathname.match(/^\/([A-Za-z0-9_]+)\/status\/(\d+)(?:\/.*)?$/i);
    if (!match) return null;
    return `https://x.com/${match[1]}/status/${match[2]}`;
  } catch {
    return null;
  }
}

function nextUtcDayMs() {
  const now = new Date();
  return Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
}

async function publicUser(u) {
  if (!u) return null;
  const completed = Number((await db.prepare(`
    SELECT
      (SELECT COUNT(*) FROM completions WHERE user_id = ?) +
      (SELECT COUNT(*) FROM content_posts WHERE user_id = ? AND status = 'rewarded') AS c
  `).get(u.id, u.id)).c);
  const referrals = Number((await db.prepare(`SELECT COUNT(*) c FROM users WHERE referred_by = ?`).get(u.id)).c);
  const jackpotClaimed = Number((await db.prepare(`SELECT COUNT(*) c FROM transactions WHERE user_id = ? AND type = 'REFERRAL_JACKPOT'`).get(u.id)).c) > 0;
  const spinsToday = Number((await db.prepare(`SELECT COUNT(*) c FROM spins WHERE user_id = ? AND spin_date = ?`).get(u.id, todayKey())).c);
  const rankRow = await db.prepare(`SELECT COUNT(*) c FROM users WHERE balance > ?`).get(u.balance);
  return {
    id: u.id,
    x_username: u.x_username,
    wallet_address: u.wallet_address,
    balance: u.balance,
    referral_code: u.referral_code,
    referral_count: referrals,
    referral_goal: REFERRAL_JACKPOT_GOAL,
    referral_jackpot: REFERRAL_JACKPOT_REWARD,
    referral_jackpot_claimed: jackpotClaimed,
    tasks_completed: completed,
    spins_remaining: Math.max(0, MAX_SPINS_PER_DAY - spinsToday),
    rank: Number(rankRow.c) + 1,
    created_at: u.created_at,
  };
}

/**
 * Credit the one-time referral jackpot once a user reaches the goal.
 * Must run inside an existing transaction (the caller owns the atomicity).
 * Returns the reward amount if newly credited, otherwise null.
 */
async function awardReferralJackpotIfEligible(userId) {
  if (!userId) return null;
  const already = Number((await db.prepare(`SELECT COUNT(*) c FROM transactions WHERE user_id = ? AND type = 'REFERRAL_JACKPOT'`).get(userId)).c);
  if (already > 0) return null;
  const count = Number((await db.prepare(`SELECT COUNT(*) c FROM users WHERE referred_by = ?`).get(userId)).c);
  if (count < REFERRAL_JACKPOT_GOAL) return null;
  await db.prepare(`UPDATE users SET balance = balance + ? WHERE id = ?`).run(REFERRAL_JACKPOT_REWARD, userId);
  await db.prepare(`INSERT INTO transactions (user_id, amount, type, description) VALUES (?,?,?,?)`)
    .run(userId, REFERRAL_JACKPOT_REWARD, 'REFERRAL_JACKPOT', `Referral jackpot: ${REFERRAL_JACKPOT_GOAL} friends joined!`);
  return REFERRAL_JACKPOT_REWARD;
}

const requireUser = asyncHandler(async (req, res, next) => {
  const s = await readSession(req.cookies[USER_COOKIE]);
  if (!s || !s.user_id) return res.status(401).json({ error: 'Not signed in' });
  const u = await db.prepare(`SELECT * FROM users WHERE id = ?`).get(s.user_id);
  if (!u) return res.status(401).json({ error: 'Account not found' });
  req.user = u;
  next();
});

const requireAdmin = asyncHandler(async (req, res, next) => {
  const s = await readSession(req.cookies[ADMIN_COOKIE]);
  if (!s || !s.admin_id) return res.status(401).json({ error: 'Admin authentication required' });
  const a = await db.prepare(`SELECT id, username FROM admins WHERE id = ?`).get(s.admin_id);
  if (!a) return res.status(401).json({ error: 'Admin not found' });
  req.admin = a;
  next();
});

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

app.get('/api/stats', asyncHandler(async (req, res) => {
  const members = (await db.prepare(`SELECT COUNT(*) c FROM users`).get()).c;
  const completed = (await db.prepare(`
    SELECT
      (SELECT COUNT(*) FROM completions) +
      (SELECT COUNT(*) FROM content_posts WHERE status = 'rewarded') AS c
  `).get()).c;
  const rewards = (await db.prepare(`SELECT COALESCE(SUM(amount),0) s FROM transactions WHERE amount > 0`).get()).s;
  const spins = (await db.prepare(`SELECT COUNT(*) c FROM spins`).get()).c;
  res.json({ members, completed, rewards, spins, rewardPerTask: REWARD_PER_TASK });
}));

app.get('/api/config', (req, res) => {
  res.json({
    rewardPerTask: REWARD_PER_TASK,
    referralJackpotGoal: REFERRAL_JACKPOT_GOAL,
    referralJackpotReward: REFERRAL_JACKPOT_REWARD,
    maxSpinsPerDay: MAX_SPINS_PER_DAY,
    maxSpinPrize: MAX_SPIN_PRIZE,
    countdownSeconds: TASK_COUNTDOWN_SECONDS,
    withdrawUnlock: WITHDRAW_UNLOCK,
  });
});

/* ---------------------------- Auth --------------------------------- */

app.post('/api/register', rateLimit(20, 60_000), asyncHandler(async (req, res) => {
  const username = normalizeXUsername(req.body?.x_username);
  const wallet = (req.body?.wallet_address || '').trim();
  const refCode = (req.body?.referral_code || '').trim().toUpperCase() || null;

  if (!username) return res.status(400).json({ error: 'Please enter a valid X (Twitter) username.' });
  if (!isValidSolanaAddress(wallet)) return res.status(400).json({ error: 'Please enter a valid Solana wallet address.' });

  const dup = await db.prepare(`SELECT x_username, wallet_address FROM users WHERE lower(x_username) = lower(?) OR wallet_address = ?`)
    .get(username, wallet);
  if (dup) {
    if (dup.wallet_address === wallet) return res.status(409).json({ error: 'This Solana wallet is already registered.' });
    return res.status(409).json({ error: 'This X username is already registered. Please sign in instead.' });
  }

  const register = db.transaction(async () => {
    let code;
    do { code = generateReferralCode(); } while (await db.prepare(`SELECT 1 FROM users WHERE referral_code = ?`).get(code));

    await db.prepare(`INSERT INTO users (x_username, wallet_address, referral_code) VALUES (?,?,?)`)
      .run(username, wallet, code);
    const inserted = await db.prepare(`SELECT id FROM users WHERE x_username = ?`).get(username);
    const userId = inserted?.id ?? info.lastInsertRowid;

    if (refCode) {
      const r = await db.prepare(`SELECT * FROM users WHERE referral_code = ? FOR UPDATE`).get(refCode);
      if (r && r.id !== userId) {
        await db.prepare(`UPDATE users SET referred_by = ? WHERE id = ?`).run(r.id, userId);
        await awardReferralJackpotIfEligible(r.id);
      }
    }
    return userId;
  });

  const userId = await register();
  const token = await createSession({ userId });
  setCookie(res, USER_COOKIE, token);
  const u = await db.prepare(`SELECT * FROM users WHERE id = ?`).get(userId);
  res.status(201).json({ user: await publicUser(u) });
}));

app.post('/api/login', rateLimit(30, 60_000), asyncHandler(async (req, res) => {
  const username = normalizeXUsername(req.body?.x_username);
  const wallet = (req.body?.wallet_address || '').trim();
  if (!username || !wallet) return res.status(400).json({ error: 'X username and wallet address are required.' });

  const u = await db.prepare(`SELECT * FROM users WHERE lower(x_username) = lower(?)`).get(username);
  if (!u || u.wallet_address !== wallet) {
    return res.status(401).json({ error: 'No matching account. Check your X username and Solana wallet address.' });
  }
  const token = await createSession({ userId: u.id });
  setCookie(res, USER_COOKIE, token);
  res.json({ user: await publicUser(u) });
}));

app.post('/api/logout', asyncHandler(async (req, res) => {
  await db.prepare(`DELETE FROM sessions WHERE token = ?`).run(req.cookies[USER_COOKIE] || '');
  res.clearCookie(USER_COOKIE, { path: '/' });
  res.json({ ok: true });
}));

app.get('/api/me', requireUser, asyncHandler(async (req, res) => {
  const history = await db.prepare(`SELECT amount, type, description, created_at FROM transactions WHERE user_id = ? ORDER BY id DESC LIMIT 30`).all(req.user.id);
  res.json({ user: await publicUser(req.user), history });
}));

/* ---------------------------- Tasks -------------------------------- */

app.get('/api/tasks', requireUser, asyncHandler(async (req, res) => {
  const tasks = await db.prepare(`SELECT id, type, title, description, link, reward FROM tasks WHERE active = 1 ORDER BY id ASC`).all();
  const availableAtExpr = db.isPostgres
    ? `(EXTRACT(EPOCH FROM (MAX(completed_at) + INTERVAL '48 hours')) * 1000)::BIGINT`
    : `CAST(strftime('%s', datetime(MAX(completed_at), '+48 hours')) AS INTEGER) * 1000`;
  const states = await db.prepare(`
    SELECT task_id,
           COUNT(*) AS completion_count,
           ${availableAtExpr} AS available_at
    FROM completions WHERE user_id = ? GROUP BY task_id
  `).all(req.user.id);
  const completedByTask = new Map(states.map((state) => [state.task_id, state]));
  const attempts = await db.prepare(`SELECT task_id, started_at FROM task_attempts WHERE user_id = ?`).all(req.user.id);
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
}));

app.post('/api/tasks/:id/start', requireUser, asyncHandler(async (req, res) => {
  const task = await db.prepare(`SELECT * FROM tasks WHERE id = ? AND active = 1`).get(req.params.id);
  if (!task) return res.status(404).json({ error: 'Task not found' });
  if (task.type === 'FOLLOW' && await taskHasCompletion(req.user.id, task.id)) {
    return res.status(400).json({ error: 'The FOLLOW task can only be completed once.' });
  }
  const cooldownUntil = task.type === 'FOLLOW' ? null : await taskCooldownUntil(req.user.id, task.id);
  if (cooldownUntil) {
    return res.status(429).json({ error: 'This task is available again after its 48-hour cooldown.', cooldown_until: cooldownUntil });
  }

  const now = Date.now();
  await db.prepare(`INSERT INTO task_attempts (user_id, task_id, started_at) VALUES (?,?,?)
              ON CONFLICT(user_id, task_id) DO UPDATE SET started_at = excluded.started_at`)
    .run(req.user.id, task.id, now);
  res.json({ started_at: now, seconds: TASK_COUNTDOWN_SECONDS, link: task.link });
}));

app.post('/api/tasks/:id/complete', requireUser, asyncHandler(async (req, res) => {
  const task = await db.prepare(`SELECT * FROM tasks WHERE id = ? AND active = 1`).get(req.params.id);
  if (!task) return res.status(404).json({ error: 'Task not found' });

  const result = await db.transaction(async () => {
    const user = await db.prepare(`SELECT id FROM users WHERE id = ? FOR UPDATE`).get(req.user.id);
    if (!user) return { missingUser: true };
    const attempt = await db.prepare(`SELECT * FROM task_attempts WHERE user_id = ? AND task_id = ?`).get(req.user.id, task.id);
    if (!attempt) return { missingAttempt: true };
    const elapsed = Date.now() - attempt.started_at;
    if (elapsed < TASK_COUNTDOWN_SECONDS * 1000) {
      return { wait: Math.ceil((TASK_COUNTDOWN_SECONDS * 1000 - elapsed) / 1000) };
    }
    if (task.type === 'FOLLOW' && await taskHasCompletion(req.user.id, task.id)) return { already: true };
    const cooldownUntil = task.type === 'FOLLOW' ? null : await taskCooldownUntil(req.user.id, task.id);
    if (cooldownUntil) return { cooldownUntil };
    const reward = Number(task.reward) || REWARD_PER_TASK;
    await db.prepare(`INSERT INTO completions (user_id, task_id, reward) VALUES (?,?,?)`).run(req.user.id, task.id, reward);
    await db.prepare(`UPDATE users SET balance = balance + ? WHERE id = ?`).run(reward, req.user.id);
    await db.prepare(`INSERT INTO transactions (user_id, amount, type, description) VALUES (?,?,?,?)`)
      .run(req.user.id, reward, 'TASK', `Completed: ${task.title}`);
    await db.prepare(`DELETE FROM task_attempts WHERE user_id = ? AND task_id = ?`).run(req.user.id, task.id);
    return { credited: reward };
  })();
  if (result.missingUser) return res.status(401).json({ error: 'Account not found' });
  if (result.missingAttempt) return res.status(400).json({ error: 'You must start this task first.' });
  if (result.wait) return res.status(425).json({ error: `Please wait ${result.wait}s before claiming.`, retry_after: result.wait });
  if (result.cooldownUntil) {
    return res.status(429).json({ error: 'This task is available again after its 48-hour cooldown.', cooldown_until: result.cooldownUntil });
  }

  const u = await db.prepare(`SELECT * FROM users WHERE id = ?`).get(req.user.id);
  if (result.already) return res.json({ already: true, user: await publicUser(u) });
  res.json({ credited: result.credited, user: await publicUser(u) });
}));

/* ---------------------- Community content -------------------------- */

app.get('/api/content-posts', requireUser, asyncHandler(async (req, res) => {
  const day = todayKey();
  const [posts, count] = await Promise.all([
    db.prepare(`SELECT id, post_url, day_key, status, ready_at, created_at
                FROM content_posts WHERE user_id = ? ORDER BY id DESC LIMIT 30`).all(req.user.id),
    db.prepare(`SELECT COUNT(*) c FROM content_posts WHERE user_id = ? AND day_key = ?`).get(req.user.id, day),
  ]);
  const used = Number(count.c);
  res.json({
    posts,
    used,
    remaining: Math.max(0, MAX_CONTENT_POSTS_PER_DAY - used),
    maxPerDay: MAX_CONTENT_POSTS_PER_DAY,
    reward: REWARD_PER_TASK,
    delaySeconds: TASK_COUNTDOWN_SECONDS,
    resetAt: nextUtcDayMs(),
  });
}));

app.post('/api/content-posts', requireUser, rateLimit(10, 60_000), asyncHandler(async (req, res) => {
  const postUrl = normalizeXPostUrl(req.body?.post_url);
  if (!postUrl) {
    return res.status(400).json({ error: 'Submit a public X post URL in the format x.com/username/status/123.' });
  }

  const day = todayKey();
  const now = Date.now();
  const result = await db.transaction(async () => {
    const user = await db.prepare(`SELECT id FROM users WHERE id = ? FOR UPDATE`).get(req.user.id);
    if (!user) return { missingUser: true };
    const used = Number((await db.prepare(`SELECT COUNT(*) c FROM content_posts WHERE user_id = ? AND day_key = ?`)
      .get(req.user.id, day)).c);
    if (used >= MAX_CONTENT_POSTS_PER_DAY) return { limitReached: true, used };

    const inserted = await db.prepare(`
      INSERT INTO content_posts (user_id, post_url, day_key, status, ready_at)
      VALUES (?,?,?,'waiting',?)
      ON CONFLICT(post_url) DO NOTHING
      RETURNING id
    `).run(req.user.id, postUrl, day, now + CONTENT_POST_DELAY_MS);
    if (!inserted.row?.id) return { duplicate: true };
    return { id: inserted.row.id, used: used + 1 };
  })();

  if (result.missingUser) return res.status(401).json({ error: 'Account not found.' });
  if (result.limitReached) return res.status(429).json({ error: 'You have submitted all 3 posts for today.', resetAt: nextUtcDayMs() });
  if (result.duplicate) return res.status(409).json({ error: 'This X post has already been submitted.' });

  const post = await db.prepare(`SELECT id, post_url, day_key, status, ready_at, created_at
                                 FROM content_posts WHERE id = ?`).get(result.id);
  res.status(201).json({
    post,
    used: result.used,
    remaining: Math.max(0, MAX_CONTENT_POSTS_PER_DAY - result.used),
    resetAt: nextUtcDayMs(),
  });
}));

app.post('/api/content-posts/:id/claim', requireUser, asyncHandler(async (req, res) => {
  const result = await db.transaction(async () => {
    const user = await db.prepare(`SELECT id FROM users WHERE id = ? FOR UPDATE`).get(req.user.id);
    if (!user) return { missingUser: true };
    const post = await db.prepare(`SELECT id, status, ready_at FROM content_posts
                                  WHERE id = ? AND user_id = ? FOR UPDATE`).get(req.params.id, req.user.id);
    if (!post) return { missingPost: true };
    if (post.status === 'rewarded') return { alreadyRewarded: true };

    const readyAt = Number(post.ready_at);
    if (Date.now() < readyAt) return { wait: Math.ceil((readyAt - Date.now()) / 1000) };

    const updated = await db.prepare(`
      UPDATE content_posts SET status = 'rewarded', rewarded_at = CURRENT_TIMESTAMP
      WHERE id = ? AND user_id = ? AND status = 'waiting'
    `).run(post.id, req.user.id);
    if (!updated.changes) return { alreadyRewarded: true };

    await db.prepare(`UPDATE users SET balance = balance + ? WHERE id = ?`).run(REWARD_PER_TASK, req.user.id);
    await db.prepare(`INSERT INTO transactions (user_id, amount, type, description) VALUES (?,?,?,?)`)
      .run(req.user.id, REWARD_PER_TASK, 'CONTENT', `Content creation: ${post.id}`);
    return { credited: REWARD_PER_TASK };
  })();

  if (result.missingUser) return res.status(401).json({ error: 'Account not found.' });
  if (result.missingPost) return res.status(404).json({ error: 'Content post not found.' });
  if (result.wait) return res.status(425).json({ error: `Wait ${result.wait} seconds before claiming.`, retry_after: result.wait });

  const u = await db.prepare(`SELECT * FROM users WHERE id = ?`).get(req.user.id);
  res.json({
    credited: result.credited || 0,
    alreadyRewarded: !!result.alreadyRewarded,
    user: await publicUser(u),
  });
}));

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

app.get('/api/spin', requireUser, asyncHandler(async (req, res) => {
  const used = (await db.prepare(`SELECT COUNT(*) c FROM spins WHERE user_id = ? AND spin_date = ?`).get(req.user.id, todayKey())).c;
  const history = await db.prepare(`SELECT prize, created_at FROM spins WHERE user_id = ? ORDER BY id DESC LIMIT 10`).all(req.user.id);
  res.json({ used, limit: MAX_SPINS_PER_DAY, remaining: Math.max(0, MAX_SPINS_PER_DAY - used), maxPrize: MAX_SPIN_PRIZE, prizes: SPIN_TABLE.map((x) => x.prize), history });
}));

app.post('/api/spin', requireUser, asyncHandler(async (req, res) => {
  const day = todayKey();
  const prize = pickPrize();
  const result = await db.transaction(async () => {
    const user = await db.prepare(`SELECT id FROM users WHERE id = ? FOR UPDATE`).get(req.user.id);
    if (!user) return { missingUser: true };
    const used = Number((await db.prepare(`SELECT COUNT(*) c FROM spins WHERE user_id = ? AND spin_date = ?`).get(req.user.id, day)).c);
    if (used >= MAX_SPINS_PER_DAY) return { exhausted: true };
    await db.prepare(`INSERT INTO spins (user_id, prize, spin_date) VALUES (?,?,?)`).run(req.user.id, prize, day);
    await db.prepare(`UPDATE users SET balance = balance + ? WHERE id = ?`).run(prize, req.user.id);
    await db.prepare(`INSERT INTO transactions (user_id, amount, type, description) VALUES (?,?,?,?)`)
      .run(req.user.id, prize, 'SPIN', 'Daily Christmas spin');
    return { used: used + 1 };
  })();
  if (result.exhausted) return res.status(400).json({ error: 'You have used all 5 spins today. Come back tomorrow!' });
  const u = await db.prepare(`SELECT * FROM users WHERE id = ?`).get(req.user.id);
  res.json({ prize, user: await publicUser(u), used: result.used, remaining: Math.max(0, MAX_SPINS_PER_DAY - result.used) });
}));

/* -------------------------- Referral ------------------------------- */

app.get('/api/referral', requireUser, asyncHandler(async (req, res) => {
  // Opportunistically pay the jackpot if the goal was already reached.
  await db.transaction(async () => { await awardReferralJackpotIfEligible(req.user.id); })();
  const referrals = await db.prepare(`SELECT x_username, created_at FROM users WHERE referred_by = ? ORDER BY id DESC`).all(req.user.id);
  const claimed = Number((await db.prepare(`SELECT COUNT(*) c FROM transactions WHERE user_id = ? AND type = 'REFERRAL_JACKPOT'`).get(req.user.id)).c) > 0;
  res.json({
    code: req.user.referral_code,
    count: referrals.length,
    goal: REFERRAL_JACKPOT_GOAL,
    jackpot: REFERRAL_JACKPOT_REWARD,
    claimed,
    referrals,
  });
}));

/* -------------------------- Leaderboard ---------------------------- */

app.get('/api/leaderboard', asyncHandler(async (req, res) => {
  const limit = Math.min(100, Math.max(1, parseInt(req.query.limit) || 50));
  const rows = await db.prepare(`
    SELECT u.id, u.x_username, u.balance,
           (SELECT COUNT(*) FROM completions c WHERE c.user_id = u.id) +
           (SELECT COUNT(*) FROM content_posts cp WHERE cp.user_id = u.id AND cp.status = 'rewarded') AS tasks
    FROM users u ORDER BY u.balance DESC, u.id ASC LIMIT ?
  `).all(limit);
  const list = rows.map((r, i) => ({ rank: i + 1, ...r }));

  let me = null;
  const s = await readSession(req.cookies[USER_COOKIE]);
  if (s && s.user_id) {
    const u = await db.prepare(`SELECT * FROM users WHERE id = ?`).get(s.user_id);
    if (u) {
      const rank = Number((await db.prepare(`SELECT COUNT(*) c FROM users WHERE balance > ?`).get(u.balance)).c) + 1;
      me = { rank, id: u.id, x_username: u.x_username, balance: u.balance };
    }
  }
  res.json({ leaderboard: list, me });
}));

/* ============================ Withdraw ============================== */

/**
 * Fetch the live $SANTA SPL token balance held by a wallet.
 * Returns a Number, or null when the contract isn't configured or the
 * RPC is unreachable (caller should treat null as "cannot verify").
 */
async function fetchSantaBalance(wallet) {
  if (!SANTA_MINT || !wallet) return null;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8000);
  try {
    const r = await fetch(SOLANA_RPC_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      signal: ctrl.signal,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'getTokenAccountsByOwner',
        params: [wallet, { mint: SANTA_MINT }, { encoding: 'jsonParsed' }],
      }),
    });
    const data = await r.json();
    const accounts = data?.result?.value || [];
    let total = 0;
    for (const a of accounts) {
      const amt = a?.account?.data?.parsed?.info?.tokenAmount?.uiAmount;
      if (typeof amt === 'number') total += amt;
    }
    return total;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

app.get('/api/withdraw', requireUser, asyncHandler(async (req, res) => {
  const now = Date.now();
  const unlocked = now >= WITHDRAW_UNLOCK_MS;
  const opensAt = WITHDRAW_UNLOCK_MS + WITHDRAW_SNAPSHOT_MS;
  const claimOpen = now >= opensAt;
  const pending = await db.prepare(`SELECT id, status, created_at FROM withdrawals WHERE user_id = ? ORDER BY id DESC LIMIT 1`).get(req.user.id);

  let santaBalance = null;
  if (unlocked) santaBalance = await fetchSantaBalance(req.user.wallet_address);
  const eligible = claimOpen && !pending && santaBalance !== null && santaBalance >= WITHDRAW_MIN_TOKENS;

  res.json({
    balance: req.user.balance,
    unlockAt: new Date(WITHDRAW_UNLOCK_MS).toISOString(),
    unlocked,
    claimOpen,
    snapshotAt: new Date(opensAt).toISOString(),
    contractAddress: SANTA_MINT || null,
    minTokens: WITHDRAW_MIN_TOKENS,
    wallet: req.user.wallet_address,
    santaBalance,
    verified: santaBalance !== null,
    eligible,
    status: pending ? pending.status : 'none',
    notice: WITHDRAW_NOTICE,
  });
}));

app.post('/api/withdraw', requireUser, asyncHandler(async (req, res) => {
  const now = Date.now();
  if (now < WITHDRAW_UNLOCK_MS) return res.status(400).json({ error: 'Withdrawals are not open yet.' });
  if (now < WITHDRAW_UNLOCK_MS + WITHDRAW_SNAPSHOT_MS) {
    return res.status(400).json({ error: 'Withdrawal opens after the 24-hour holding window closes.' });
  }
  if (!SANTA_MINT) return res.status(400).json({ error: 'The $SANTA contract address is not configured yet.' });

  const existing = await db.prepare(`SELECT id FROM withdrawals WHERE user_id = ?`).get(req.user.id);
  if (existing) return res.status(200).json({ status: 'pending', message: 'Withdrawal Pending – Check Your Wallet.' });

  const santaBalance = await fetchSantaBalance(req.user.wallet_address);
  if (santaBalance === null) return res.status(503).json({ error: 'Could not verify your wallet right now. Please try again shortly.' });
  if (santaBalance < WITHDRAW_MIN_TOKENS) {
    return res.status(400).json({ error: 'You need to hold $5 worth of $SANTA in your wallet to qualify.' });
  }

  await db.prepare(`INSERT INTO withdrawals (user_id, status, amount, santa_balance) VALUES (?,?,?,?)`)
    .run(req.user.id, 'pending', req.user.balance, santaBalance);
  res.status(201).json({ status: 'pending', message: 'Withdrawal Pending – Check Your Wallet.' });
}));

/* ============================ Admin ================================= */

app.post('/api/admin/login', rateLimit(10, 60_000), asyncHandler(async (req, res) => {
  const username = (req.body?.username || '').trim();
  const password = req.body?.password || '';
  const admin = await db.prepare(`SELECT * FROM admins WHERE username = ?`).get(username);
  if (!admin || !verifyPassword(password, admin.password_hash)) {
    return res.status(401).json({ error: 'Invalid credentials.' });
  }
  const token = await createSession({ adminId: admin.id });
  setCookie(res, ADMIN_COOKIE, token, 1000 * 60 * 60 * 8);
  res.json({ admin: { id: admin.id, username: admin.username } });
}));

app.post('/api/admin/logout', asyncHandler(async (req, res) => {
  await db.prepare(`DELETE FROM sessions WHERE token = ?`).run(req.cookies[ADMIN_COOKIE] || '');
  res.clearCookie(ADMIN_COOKIE, { path: '/' });
  res.json({ ok: true });
}));

app.get('/api/admin/session', requireAdmin, (req, res) => res.json({ admin: req.admin }));

app.get('/api/admin/overview', requireAdmin, asyncHandler(async (req, res) => {
  const members = (await db.prepare(`SELECT COUNT(*) c FROM users`).get()).c;
  const completed = (await db.prepare(`
    SELECT
      (SELECT COUNT(*) FROM completions) +
      (SELECT COUNT(*) FROM content_posts WHERE status = 'rewarded') AS c
  `).get()).c;
  const rewards = (await db.prepare(`SELECT COALESCE(SUM(amount),0) s FROM transactions WHERE amount > 0`).get()).s;
  const spins = (await db.prepare(`SELECT COUNT(*) c FROM spins`).get()).c;
  const activeTasks = (await db.prepare(`SELECT COUNT(*) c FROM tasks WHERE active = 1`).get()).c;
  const totalTasks = (await db.prepare(`SELECT COUNT(*) c FROM tasks`).get()).c;
  res.json({ members, completed, rewards, spins, activeTasks, totalTasks });
}));

app.get('/api/admin/tasks', requireAdmin, asyncHandler(async (req, res) => {
  const tasks = await db.prepare(`
    SELECT t.*, (SELECT COUNT(*) FROM completions c WHERE c.task_id = t.id) AS completions
    FROM tasks t ORDER BY t.id DESC
  `).all();
  res.json({ tasks });
}));

function validateTask(body) {
  const type = String(body?.type || '').trim().toUpperCase();
  if (!['', 'FOLLOW', 'LIKE', 'COMMENT', 'RETWEET'].includes(type)) return { error: 'Task type must be blank, FOLLOW, LIKE, COMMENT or RETWEET.' };
  const title = String(body?.title || '').trim();
  if (!title) return { error: 'Task title is required.' };
  const link = String(body?.link || '').trim();
  if (!/^https?:\/\/.+/i.test(link)) return { error: 'A valid task link (http/https) is required.' };
  const reward = Number.parseInt(body?.reward, 10);
  if (!Number.isInteger(reward) || reward < 1 || reward > MAX_TASK_REWARD) {
    return { error: `Reward must be a whole number between 1 and ${MAX_TASK_REWARD.toLocaleString('en-US')} $SANTA.` };
  }
  return {
    value: {
      type, title,
      description: String(body?.description || '').trim(),
      link, reward,
      active: body?.active ? 1 : 0,
    },
  };
}

app.post('/api/admin/tasks', requireAdmin, asyncHandler(async (req, res) => {
  const v = validateTask(req.body);
  if (v.error) return res.status(400).json({ error: v.error });
  const t = v.value;
  const inserted = await db.prepare(`INSERT INTO tasks (type, title, description, link, reward, active) VALUES (?,?,?,?,?,?) RETURNING id`)
    .run(t.type, t.title, t.description, t.link, t.reward, t.active);
  const task = await db.prepare(`SELECT * FROM tasks WHERE id = ?`).get(inserted.row?.id ?? inserted.lastInsertRowid);
  res.status(201).json({ task });
}));

app.put('/api/admin/tasks/:id', requireAdmin, asyncHandler(async (req, res) => {
  const existing = await db.prepare(`SELECT * FROM tasks WHERE id = ?`).get(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Task not found' });
  const v = validateTask(req.body);
  if (v.error) return res.status(400).json({ error: v.error });
  const t = v.value;
  await db.prepare(`UPDATE tasks SET type=?, title=?, description=?, link=?, reward=?, active=? WHERE id=?`)
    .run(t.type, t.title, t.description, t.link, t.reward, t.active, existing.id);
  res.json({ task: await db.prepare(`SELECT * FROM tasks WHERE id = ?`).get(existing.id) });
}));

app.post('/api/admin/tasks/:id/toggle', requireAdmin, asyncHandler(async (req, res) => {
  const existing = await db.prepare(`SELECT * FROM tasks WHERE id = ?`).get(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Task not found' });
  await db.prepare(`UPDATE tasks SET active = CASE active WHEN 1 THEN 0 ELSE 1 END WHERE id = ?`).run(existing.id);
  res.json({ task: await db.prepare(`SELECT * FROM tasks WHERE id = ?`).get(existing.id) });
}));

app.delete('/api/admin/tasks/:id', requireAdmin, asyncHandler(async (req, res) => {
  const existing = await db.prepare(`SELECT * FROM tasks WHERE id = ?`).get(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Task not found' });
  await db.prepare(`DELETE FROM tasks WHERE id = ?`).run(existing.id);
  res.json({ ok: true });
}));

app.get('/api/admin/users', requireAdmin, asyncHandler(async (req, res) => {
  const users = await db.prepare(`
    SELECT u.id, u.x_username, u.wallet_address, u.balance, u.referral_code, u.created_at,
           (SELECT COUNT(*) FROM completions c WHERE c.user_id = u.id) +
           (SELECT COUNT(*) FROM content_posts cp WHERE cp.user_id = u.id AND cp.status = 'rewarded') AS tasks,
           (SELECT COUNT(*) FROM users r WHERE r.referred_by = u.id) AS referrals
    FROM users u ORDER BY u.balance DESC LIMIT 500
  `).all();
  res.json({ users });
}));

app.post('/api/admin/users/:id/credit', requireAdmin, asyncHandler(async (req, res) => {
  const userId = Number(req.params.id);
  const amount = Math.floor(Number(req.body?.amount));
  const note = typeof req.body?.note === 'string' ? req.body.note.trim().slice(0, 120) : '';
  if (!Number.isInteger(userId) || userId <= 0) return res.status(400).json({ error: 'Invalid member.' });
  if (!Number.isFinite(amount) || amount <= 0 || amount > MAX_TASK_REWARD) {
    return res.status(400).json({ error: `Enter an amount between 1 and ${MAX_TASK_REWARD.toLocaleString('en-US')}.` });
  }

  const result = await db.transaction(async () => {
    const user = await db.prepare(`SELECT id, x_username FROM users WHERE id = ? FOR UPDATE`).get(userId);
    if (!user) return { missingUser: true };
    await db.prepare(`UPDATE users SET balance = balance + ? WHERE id = ?`).run(amount, userId);
    await db.prepare(`INSERT INTO transactions (user_id, amount, type, description) VALUES (?,?,?,?)`)
      .run(userId, amount, 'ADMIN', note ? `Santa bonus: ${note}` : 'Santa bonus from the $SANTA team');
    const balance = (await db.prepare(`SELECT balance FROM users WHERE id = ?`).get(userId)).balance;
    return { x_username: user.x_username, balance };
  })();

  if (result.missingUser) return res.status(404).json({ error: 'Member not found.' });
  res.json({ ok: true, id: userId, x_username: result.x_username, added: amount, balance: result.balance });
}));

/* ============================ Static ================================ */

app.use(express.static(path.join(__dirname, 'public'), { extensions: ['html'] }));

app.get('/admin', (req, res) => res.sendFile(path.join(__dirname, 'public', 'admin.html')));
app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));
app.get('*', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

/* ======================= Bootstrap & listen ========================= */

async function bootstrapAdminFromEnv() {
  const username = process.env.ADMIN_USERNAME;
  const password = process.env.ADMIN_PASSWORD;
  if (!username || !password) return;
  const exists = await db.prepare(`SELECT 1 FROM admins WHERE username = ?`).get(username);
  if (exists) return;
  await db.prepare(`INSERT INTO admins (username, password_hash) VALUES (?,?)`).run(username, hashPassword(password));
  console.log(`✔ Admin account "${username}" created from environment.`);
}

async function seedTasksIfEmpty() {
  const count = (await db.prepare(`SELECT COUNT(*) c FROM tasks`).get()).c;
  if (count > 0) return;
  const link = 'https://x.com/Santa_Christmax';
  const seed = db.transaction(async () => {
    const ins = db.prepare(`INSERT INTO tasks (type, title, description, link, reward, active) VALUES (?,?,?,?,?,1)`);
    await ins.run('FOLLOW', 'Follow @Santa_Christmax', 'Follow our official X account to stay updated on $SANTA rewards.', link, REWARD_PER_TASK);
    await ins.run('LIKE', 'Like our new post', 'Like our new post on our official X account.', link, REWARD_PER_TASK);
    await ins.run('COMMENT', 'Comment on our new post', 'Comment on our new post on our official X account.', link, REWARD_PER_TASK);
    await ins.run('RETWEET', 'Retweet our new posts', 'Retweet our new posts on our official X account.', link, REWARD_PER_TASK);
  });
  await seed();
  console.log('✔ Seeded 4 default community tasks.');
}

app.use((error, req, res, next) => {
  console.error('Request failed:', error);
  if (res.headersSent) return next(error);
  if (error.code === '23505' || error.code === 'SQLITE_CONSTRAINT_UNIQUE') {
    return res.status(409).json({ error: 'That username, wallet, or referral code is already in use.' });
  }
  res.status(500).json({ error: 'An unexpected server error occurred.' });
});

async function start() {
  await bootstrapAdminFromEnv();
  await seedTasksIfEmpty();
  app.listen(PORT, () => {
    console.log(`FATHER CHRISTMAS ($SANTA) running on port ${PORT}`);
    console.log(`Admin dashboard: /admin`);
  });
}

start().catch((error) => {
  console.error('Application startup failed:', error);
  process.exitCode = 1;
});
