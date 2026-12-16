import { randomBytes, createHash } from 'node:crypto';
const B32 = '0123456789abcdefghjkmnpqrstvwxyz';
/** Time-sortable id: 48-bit ms timestamp + 80 random bits, Crockford base32, typed prefix. */
export function id(prefix) {
  let t = Date.now(), ts = '';
  for (let i = 0; i < 10; i++) { ts = B32[t % 32] + ts; t = Math.floor(t / 32); }
  let r = BigInt('0x' + randomBytes(10).toString('hex')), rs = '';
  for (let i = 0; i < 16; i++) { rs = B32[Number(r & 31n)] + rs; r >>= 5n; }
  return `${prefix}_${ts}${rs}`;
}
export const sha256 = (s) => createHash('sha256').update(s).digest('hex');
export const now = () => Date.now();
