// Downloads and builds the backtester's price history.
//   node hub/backtest/fetch-data.mjs <dataDir> [SYMBOL ...]
// Sources (named in every report):
//   FXCM candle data (candledata.fxcorporate.com): 1-minute bid AND ask, UTC, weekly files from 2012.
//   HistData.com: 1-minute BID only. Its page says the stamps are UTC-5 all year; measured against FXCM they are not.
//   They run an hour further on in summer: in New York's summer up to 2018, in Europe's from 2019 (see histDataTime).
// Stretches FXCM has no files for (weeks in 2026, for one) are filled from HistData's bid prices and counted in the report.
// Downloaded files are kept in <dataDir>/raw, so a rerun only fetches what is new. Requests are few at a time on purpose.
import fs from 'node:fs';
import { join } from 'node:path';
import zlib from 'node:zlib';
import { pathToFileURL } from 'node:url';
import { toColumns, writeSeries, seriesPath, fingerprint } from './store.mjs';
import { offset } from './market.mjs';

export const SOURCES = {
  EURUSD: ['fxcm'], GBPUSD: ['fxcm'], USDJPY: ['fxcm'], AUDUSD: ['fxcm'], USDCAD: ['fxcm'], USDCHF: ['fxcm'], NZDUSD: ['fxcm'],
  GBPJPY: ['fxcm'], EURJPY: ['fxcm'], EURGBP: ['fxcm'], AUDCAD: ['fxcm'],
  EURCAD: ['histdata', 'eurcad'], XAUUSD: ['histdata', 'xauusd'], XAGUSD: ['histdata', 'xagusd'], SPXUSD: ['histdata', 'spxusd'],
  NSXUSD: ['histdata', 'nsxusd'], UK100: ['histdata', 'ukxgbp'], GER40: ['histdata', 'grxeur'], FRA40: ['histdata', 'frxeur'],
  JPN225: ['histdata', 'jpxjpy'],
};
export const SOURCE_NAMES = { fxcm: 'FXCM 1-minute bid and ask', histdata: 'HistData.com 1-minute bid' };
export const FIRST_YEAR = 2012;
const UA = 'Mozilla/5.0 (compatible; IPFXBacktest/1.0)';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function get(url, init = {}) {
  for (let attempt = 1; ; attempt++) {
    try {
      const r = await fetch(url, { ...init, headers: { 'User-Agent': UA, ...init.headers }, signal: AbortSignal.timeout(60_000) });
      if (r.status === 404) return null;
      if (!r.ok) throw new Error('http ' + r.status);
      return Buffer.from(await r.arrayBuffer());
    } catch (e) {
      if (attempt >= 4) throw new Error(`${url}: ${e.message}`);
      await sleep(3000 * attempt);
    }
  }
}

async function pool(items, size, fn) {
  let next = 0;
  await Promise.all(Array.from({ length: size }, async () => { while (next < items.length) await fn(items[next++]); }));
}

// ---------------------------------------------------------------- FXCM
export function parseFxcm(buf) {
  // some of the older files are UTF-16
  const text = buf.includes(0) ? buf.toString('utf16le') : buf.toString('utf8');
  const rows = [];
  for (const line of text.split('\n')) {
    const m = /^\uFEFF?(\d\d)\/(\d\d)\/(\d{4}) (\d\d):(\d\d):\d\d(?:\.\d+)?,(.*)$/.exec(line.trim());
    if (!m) continue;
    rows.push([Date.UTC(+m[3], +m[1] - 1, +m[2], +m[4], +m[5]) / 1000, ...m[6].split(',').slice(0, 8).map(Number)]);
  }
  return rows;
}

async function fetchFxcm(dir, symbol, now) {
  const raw = join(dir, 'raw', 'fxcm', symbol);
  fs.mkdirSync(raw, { recursive: true });
  const weeks = [], missing = [];
  for (let y = FIRST_YEAR; y <= now.getUTCFullYear(); y++) for (let w = 1; w <= 53; w++) weeks.push([y, w]);
  await pool(weeks, 4, async ([y, w]) => {
    const file = join(raw, `${y}-${w}.csv.gz`), none = file + '.none';
    // the last few weeks may still have been filling up when they were saved
    const recent = now.getTime() - Date.UTC(y, 0, 1 + 7 * (w - 1)) < 28 * 86400_000;
    if (fs.existsSync(file) && !recent) return;
    // a week that was not there is asked for again only while it is recent
    if (fs.existsSync(none) && y < now.getUTCFullYear()) return;
    const body = await get(`https://candledata.fxcorporate.com/m1/${symbol}/${y}/${w}.csv.gz`);
    // an error page served as a success is not a price file
    if (body && body[0] === 0x1f && body[1] === 0x8b) fs.writeFileSync(file, body); else fs.writeFileSync(none, '');
  });
  const rows = [];
  for (const [y, w] of weeks) {
    const file = join(raw, `${y}-${w}.csv.gz`);
    if (!fs.existsSync(file)) { if (w <= 52) missing.push(`${y}w${w}`); continue; }
    let text;
    // a damaged file is thrown away, so the next run asks for it again
    try { text = zlib.gunzipSync(fs.readFileSync(file)); } catch { fs.rmSync(file); missing.push(`${y}w${w}`); continue; }
    for (const r of parseFxcm(text)) rows.push(r);
  }
  return { rows, hasAsk: true, missing };
}

// ---------------------------------------------------------------- HistData
// The first file in a zip archive (HistData's hold one CSV and one text note).
export function unzip(buf, suffix = '.csv') {
  let end = buf.length - 22;
  while (end >= 0 && buf.readUInt32LE(end) !== 0x06054b50) end--;
  if (end < 0) throw new Error('not a zip file');
  const count = buf.readUInt16LE(end + 10);
  let at = buf.readUInt32LE(end + 16);
  for (let i = 0; i < count; i++) {
    const method = buf.readUInt16LE(at + 10), size = buf.readUInt32LE(at + 20), nameLen = buf.readUInt16LE(at + 28);
    const skip = buf.readUInt16LE(at + 30) + buf.readUInt16LE(at + 32), local = buf.readUInt32LE(at + 42);
    const name = buf.toString('utf8', at + 46, at + 46 + nameLen);
    if (name.toLowerCase().endsWith(suffix)) {
      const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
      const data = buf.subarray(start, start + size);
      return method === 0 ? data : zlib.inflateRawSync(data);
    }
    at += 46 + nameLen + skip;
  }
  throw new Error('no csv in zip');
}

// A HistData stamp (read as if it were UTC) to real UTC. Checked against FXCM for every year 2012-2025: it matches to a
// fraction of a pip with this rule and is several pips out without it.
export function histDataTime(stamp, year) {
  const t = stamp + 5 * 3600;
  const summer = year < 2019 ? offset('NewYork', t) === -4 * 3600 : offset('London', t) === 3600;
  return summer ? t - 3600 : t;
}

export function parseHistData(text) {
  const rows = [];
  for (const line of text.split('\n')) {
    const m = /^(\d{4})(\d\d)(\d\d) (\d\d)(\d\d)\d\d;(.*)$/.exec(line.trim());
    if (!m) continue;
    rows.push([histDataTime(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]) / 1000, +m[1]), ...m[6].split(';').slice(0, 4).map(Number)]);
  }
  return rows;
}

export async function histDataZip(pair, year, month) {
  const page = `https://www.histdata.com/download-free-forex-historical-data/?/ascii/1-minute-bar-quotes/${pair}/${year}${month ? '/' + month : ''}`;
  const html = (await get(page))?.toString('utf8') ?? '';
  const field = (id) => new RegExp(`id="${id}" value="([^"]*)"`).exec(html)?.[1];
  if (!field('tk')) return null;
  const body = new URLSearchParams(Object.fromEntries(['tk', 'date', 'datemonth', 'platform', 'timeframe', 'fxpair'].map((k) => [k, field(k) ?? ''])));
  const zip = await get('https://www.histdata.com/get.php', {
    method: 'POST', body: body.toString(),
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Referer: page, Origin: 'https://www.histdata.com' },
  });
  return zip && zip.length > 1000 && zip.readUInt32LE(0) === 0x04034b50 ? zip : null;
}

async function fetchHistData(dir, pair, now) {
  const raw = join(dir, 'raw', 'histdata', pair);
  fs.mkdirSync(raw, { recursive: true });
  const parts = [], missing = [], thisYear = now.getUTCFullYear();
  for (let y = FIRST_YEAR; y < thisYear; y++) parts.push([y, 0]);
  for (let m = 1; m <= now.getUTCMonth() + 1; m++) parts.push([thisYear, m]);
  const rows = [];
  for (const [y, m] of parts) {
    const file = join(raw, `${y}${m ? '-' + m : ''}.zip`);
    const got = await histDataPart(raw, pair, y, m, now);
    if (!got) { missing.push(m ? `${y}-${m}` : String(y)); continue; }
    for (const r of got) rows.push(r);
  }
  return { rows, hasAsk: false, missing };
}

// One year (m = 0) or one month, from disk or the site. null when the site does not have it.
async function histDataPart(raw, pair, y, m, now) {
  const got = await histDataFile(raw, pair, y, m, now);
  if (got || m || y < now.getUTCFullYear() - 1) return got;
  // early in a year the site still has last year month by month only
  let all = null;
  for (let k = 1; k <= 12; k++) {
    const month = await histDataFile(raw, pair, y, k, now);
    if (month) { all ??= []; for (const r of month) all.push(r); }
  }
  return all;
}
async function histDataFile(raw, pair, y, m, now) {
  const file = join(raw, `${y}${m ? '-' + m : ''}.zip`);
  // the last two months may have been incomplete when they were saved
  const recent = m && y * 12 + m >= now.getUTCFullYear() * 12 + now.getUTCMonth();
  if (!fs.existsSync(file) || recent) {
    const zip = await histDataZip(pair, y, m);
    if (zip) fs.writeFileSync(file, zip);
    await sleep(1000);
  }
  return fs.existsSync(file) ? parseHistData(unzip(fs.readFileSync(file)).toString('utf8')) : null;
}

// ---------------------------------------------------------------- gaps
// Longer than any weekend or holiday closure.
export const GAP_SECONDS = 4 * 86400;
export function findGaps(times) {
  const gaps = [];
  for (let i = 1; i < times.length; i++) if (times[i] - times[i - 1] > GAP_SECONDS) gaps.push([times[i - 1], times[i]]);
  return gaps;
}
// HistData rows inside the gaps, written as bid = ask: the test then applies the instrument's usual spread around them.
export function fillRows(gaps, hist) {
  const out = [];
  for (const r of hist) if (gaps.some(([a, b]) => r[0] > a && r[0] < b)) out.push([r[0], r[1], r[2], r[3], r[4], r[1], r[2], r[3], r[4]]);
  return out;
}

async function fillGaps(dir, symbol, rows, now) {
  rows.sort((a, b) => a[0] - b[0]);
  const gaps = findGaps(rows.map((r) => r[0]));
  if (!gaps.length) return 0;
  const pair = symbol.toLowerCase(), raw = join(dir, 'raw', 'histdata', pair), thisYear = now.getUTCFullYear(), parts = new Map();
  fs.mkdirSync(raw, { recursive: true });
  for (const [a, b] of gaps) {
    for (let t = a; t < b + 86400; t += 86400) {
      const d = new Date(Math.min(t, b) * 1000), y = d.getUTCFullYear(), m = y === thisYear ? d.getUTCMonth() + 1 : 0;
      parts.set(`${y}-${m}`, [y, m]);
    }
  }
  let added = 0;
  for (const [y, m] of parts.values()) {
    // a second source is a help, not a need: without it the gap is simply reported
    const hist = await histDataPart(raw, pair, y, m, now).catch((e) => { console.error(`${symbol}: fill ${y}-${m}: ${e.message}`); return null; });
    for (const r of hist ? fillRows(gaps, hist) : []) { rows.push(r); added++; }
  }
  return added;
}

// ---------------------------------------------------------------- build
export async function build(dir, symbol, now = new Date()) {
  const [source, pair] = SOURCES[symbol];
  const got = source === 'fxcm' ? await fetchFxcm(dir, symbol, now) : await fetchHistData(dir, pair, now);
  const filled = source === 'fxcm' ? await fillGaps(dir, symbol, got.rows, now) : 0;
  const { cols, issues } = toColumns(got.rows, got.hasAsk);
  if (!cols.n) throw new Error('no data for ' + symbol);
  fs.mkdirSync(join(dir, 'series'), { recursive: true });
  writeSeries(seriesPath(dir, symbol), cols);
  const meta = {
    symbol, source, rows: cols.n, from: cols.time[0], to: cols.time[cols.n - 1], fingerprint: fingerprint(cols),
    duplicates: issues.duplicates, invalid: issues.invalid, missing: got.missing, filled, gaps: findGaps(cols.time), built: Math.floor(now.getTime() / 1000),
  };
  fs.writeFileSync(join(dir, 'series', symbol + '.json'), JSON.stringify(meta));
  return meta;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [dir, ...only] = process.argv.slice(2);
  if (!dir) { console.error('usage: node fetch-data.mjs <dataDir> [SYMBOL ...]'); process.exit(1); }
  let failed = 0;
  for (const symbol of only.length ? only : Object.keys(SOURCES)) {
    try {
      const m = await build(dir, symbol);
      console.log(`${symbol}: ${m.rows} minutes, ${new Date(m.from * 1000).toISOString().slice(0, 10)} to ${new Date(m.to * 1000).toISOString().slice(0, 10)}, ` +
        `${m.invalid} bad bars, ${m.duplicates} duplicates, ${m.missing.length} files missing, ${m.filled} minutes filled, ${m.gaps.length} gaps left`);
    } catch (e) { failed++; console.error(`${symbol}: ${e.message}`); }
  }
  process.exit(failed ? 1 : 0);
}
