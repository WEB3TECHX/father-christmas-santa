import crypto from 'node:crypto';

/* ----------------------------- Constants ----------------------------- */
export const REWARD_PER_TASK = 5000;
export const REFERRAL_JACKPOT_GOAL = 15;
export const REFERRAL_JACKPOT_REWARD = 500000;
export const MAX_SPINS_PER_DAY = 5;
export const MAX_SPIN_PRIZE = 2500;
export const TASK_COUNTDOWN_SECONDS = 10;
export const WITHDRAW_UNLOCK = '2026-12-24T11:00:00Z';

/* ------------------------- Base58 (Solana) --------------------------- */
const B58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

export function base58Decode(str) {
  if (typeof str !== 'string' || str.length === 0) return null;
  const map = {};
  for (let i = 0; i < B58_ALPHABET.length; i++) map[B58_ALPHABET[i]] = i;

  const bytes = [0];
  for (const ch of str) {
    const val = map[ch];
    if (val === undefined) return null;
    let carry = val;
    for (let j = 0; j < bytes.length; j++) {
      carry += bytes[j] * 58;
      bytes[j] = carry & 0xff;
      carry >>= 8;
    }
    while (carry > 0) {
      bytes.push(carry & 0xff);
      carry >>= 8;
    }
  }
  // leading '1's => leading zero bytes
  for (let i = 0; i < str.length && str[i] === '1'; i++) bytes.push(0);
  return Buffer.from(bytes.reverse());
}

/** Validate a Solana wallet address: base58, 32 bytes decoded. */
export function isValidSolanaAddress(addr) {
  if (typeof addr !== 'string') return false;
  const trimmed = addr.trim();
  if (trimmed.length < 32 || trimmed.length > 44) return false;
  const decoded = base58Decode(trimmed);
  return !!decoded && decoded.length === 32;
}

/* --------------------------- X username ------------------------------ */
export function normalizeXUsername(name) {
  if (typeof name !== 'string') return null;
  let u = name.trim();
  if (!u) return null;
  u = u.replace(/^https?:\/\/(www\.)?(twitter|x)\.com\//i, '');
  u = u.replace(/^@+/, '');
  u = u.split(/[\/?#]/)[0];
  if (!/^[A-Za-z0-9_]{1,15}$/.test(u)) return null;
  return u;
}

/* ---------------------------- Passwords ------------------------------ */
export function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

export function verifyPassword(password, stored) {
  if (typeof stored !== 'string' || !stored.includes(':')) return false;
  const [salt, expected] = stored.split(':');
  const actual = crypto.scryptSync(password, salt, 64).toString('hex');
  const a = Buffer.from(actual, 'hex');
  const b = Buffer.from(expected, 'hex');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/* --------------------------- Referral code --------------------------- */
export function generateReferralCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 8; i++) code += chars[crypto.randomInt(chars.length)];
  return code;
}

export function generateToken() {
  return crypto.randomBytes(32).toString('hex');
}

export function todayKey() {
  return new Date().toISOString().slice(0, 10);
}
