import crypto from 'node:crypto';

export const sha256 = value => crypto.createHash('sha256').update(String(value)).digest('hex');
export const normalizeCode = value => String(value || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
export function makeCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.randomBytes(10);
  const raw = Array.from(bytes, b => chars[b % chars.length]).join('');
  return `${raw.slice(0,5)}-${raw.slice(5)}`;
}
export function signSession(payload) {
  const body = Buffer.from(JSON.stringify({ ...payload, exp: Date.now() + 8 * 60 * 60 * 1000 })).toString('base64url');
  const sig = crypto.createHmac('sha256', required('SESSION_SECRET')).update(body).digest('base64url');
  return `${body}.${sig}`;
}
export function verifySession(token) {
  if (!token || !process.env.SESSION_SECRET) return false;
  const [body, sig] = String(token).split('.');
  if (!body || !sig) return false;
  const expected = crypto.createHmac('sha256', process.env.SESSION_SECRET).update(body).digest();
  let actual; try { actual = Buffer.from(sig, 'base64url'); } catch { return false; }
  if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) return false;
  try { const data = JSON.parse(Buffer.from(body, 'base64url').toString()); return data.exp > Date.now() ? data : false; } catch { return false; }
}
export function required(name) {
  const value = process.env[name];
  if (!value) throw new Error(`Configuração ausente no servidor: ${name}`);
  return value;
}
