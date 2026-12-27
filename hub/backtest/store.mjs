// One-minute price history on disk: one file per instrument, columns of numbers, so fifteen years load in a moment.
// Layout: 'IPB1' | uint32 rows | uint32 hasAsk | uint32 reserved | uint32 time[n] | float32 bid O,H,L,C [n each] | float32 ask O,H,L,C [n each]
// time = start of the minute, unix seconds UTC. Sources with bid prices only have hasAsk = 0 and no ask columns.
import fs from 'node:fs';
import { join } from 'node:path';
import crypto from 'node:crypto';

const MAGIC = 0x31425049; // 'IPB1'
export const BID = ['bo', 'bh', 'bl', 'bc'], ASK = ['ao', 'ah', 'al', 'ac'];

// rows: array of [time, bo, bh, bl, bc, (ao, ah, al, ac)], in any order. Sorts, drops duplicates and impossible bars,
// and says what it dropped.
export function toColumns(rows, hasAsk) {
  rows.sort((a, b) => a[0] - b[0]);
  const issues = { duplicates: 0, invalid: 0 };
  const ok = (o, h, l, c) => o > 0 && h > 0 && l > 0 && c > 0 && h >= Math.max(o, c) * (1 - 1e-9) && l <= Math.min(o, c) * (1 + 1e-9);
  const keep = [];
  let last = -1;
  for (const r of rows) {
    if (r[0] === last) { issues.duplicates++; continue; }
    if (!ok(r[1], r[2], r[3], r[4]) || (hasAsk && !ok(r[5], r[6], r[7], r[8]))) { issues.invalid++; continue; }
    keep.push(r); last = r[0];
  }
  const n = keep.length, cols = { n, hasAsk, time: new Uint32Array(n) };
  const names = hasAsk ? [...BID, ...ASK] : BID;
  for (const k of names) cols[k] = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    cols.time[i] = keep[i][0];
    for (let j = 0; j < names.length; j++) cols[names[j]][i] = keep[i][j + 1];
  }
  return { cols, issues };
}

export function writeSeries(path, cols) {
  const names = cols.hasAsk ? [...BID, ...ASK] : BID;
  const head = Buffer.alloc(16);
  head.writeUInt32LE(MAGIC, 0); head.writeUInt32LE(cols.n, 4); head.writeUInt32LE(cols.hasAsk ? 1 : 0, 8);
  const parts = [head, Buffer.from(cols.time.buffer, cols.time.byteOffset, cols.n * 4)];
  for (const k of names) parts.push(Buffer.from(cols[k].buffer, cols[k].byteOffset, cols.n * 4));
  fs.writeFileSync(path + '.tmp', Buffer.concat(parts));
  fs.renameSync(path + '.tmp', path);
}

export function readSeries(path) {
  const file = fs.readFileSync(path);
  if (file.readUInt32LE(0) !== MAGIC) throw new Error('not a price file: ' + path);
  const n = file.readUInt32LE(4), hasAsk = file.readUInt32LE(8) === 1;
  // copy into an aligned buffer: typed arrays need 4-byte offsets
  const ab = new ArrayBuffer(file.length); new Uint8Array(ab).set(file);
  const cols = { n, hasAsk, time: new Uint32Array(ab, 16, n) };
  (hasAsk ? [...BID, ...ASK] : BID).forEach((k, j) => { cols[k] = new Float32Array(ab, 16 + 4 * n * (j + 1), n); });
  return cols;
}

export const seriesPath = (dir, symbol) => join(dir, 'series', symbol + '.bin');

// Fingerprint of the exact data a result came from.
export function fingerprint(cols) {
  const h = crypto.createHash('sha256');
  for (const k of ['time', ...BID, ...(cols.hasAsk ? ASK : [])]) h.update(new Uint8Array(cols[k].buffer, cols[k].byteOffset, cols.n * 4));
  return h.digest('hex').slice(0, 16);
}
