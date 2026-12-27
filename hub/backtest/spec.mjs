// The rule specification: the only form in which a strategy reaches the engine. It is plain data with a fixed vocabulary,
// so nothing a stranger writes is ever executed. Conditions are "any of these groups, where a group needs all of its tests".
import { SPREADS } from '../../research/strategy-engine/rules.mjs';
import { SOURCES } from './fetch-data.mjs';

export const SYMBOLS = Object.keys(SOURCES);
export const TIMEFRAMES = ['M1', 'M5', 'M15', 'M30', 'H1', 'H4', 'D1'];
export const PRICES = ['open', 'high', 'low', 'close'];
export const INDICATORS = ['sma', 'ema', 'wma', 'rsi', 'atr', 'adx', 'plus_di', 'minus_di', 'macd_line', 'macd_signal', 'macd_hist',
  'bb_upper', 'bb_mid', 'bb_lower', 'stoch_k', 'stoch_d', 'highest_high', 'lowest_low', 'highest_close', 'lowest_close', 'stdev',
  'roc', 'cci', 'williams_r', 'supertrend', 'day_open', 'prev_day_high', 'prev_day_low', 'prev_day_close', 'window_high', 'window_low'];
export const OPS = ['>', '<', '>=', '<=', 'crosses_above', 'crosses_below'];
export const ZONES = ['any', 'UTC', 'London', 'NewYork'];

const CLASS = (s) => (/^X(AU|AG)/.test(s) ? 'metal' : /^(SPX|NSX|UK1|GER|FRA|JPN)/.test(s) ? 'index' : 'forex');
const PIP = { XAUUSD: 0.1, XAGUSD: 0.01 };
const BASE_USD = { EUR: 1.15, GBP: 1.3, AUD: 0.68, NZD: 0.6, USD: 1, CAD: 0.73 };
// What trading each instrument costs on IPFX (trading-engine): quoted spread, $6 a lot on FX and metals, slippage per fill.
export function instrument(symbol) {
  const cls = CLASS(symbol);
  return {
    symbol, cls,
    pip: PIP[symbol] ?? (cls === 'index' ? 1 : symbol.endsWith('JPY') ? 0.01 : 0.0001),
    spread: SPREADS[symbol],
    // commission per unit of price for a round trip, from the price it was entered at
    commission: (price) => (cls === 'index' ? 0 : symbol === 'XAUUSD' ? 6 / 100 : symbol === 'XAGUSD' ? 6 / 5000 : (6 / 100_000) * price / (BASE_USD[symbol.slice(0, 3)] ?? 1)),
    slippageBps: cls === 'forex' ? 0.3 : 0.5,
  };
}

// ---------------------------------------------------------------- the schema the translator must answer in
const obj = (properties) => ({ type: 'object', additionalProperties: false, required: Object.keys(properties), properties });
const str = (description) => ({ type: 'string', description });
const num = (description) => ({ type: 'number', description });
const int = (description) => ({ type: 'integer', description });
const pick = (values, description) => ({ type: 'string', enum: values, ...(description ? { description } : {}) });
const list = (items, description) => ({ type: 'array', items, ...(description ? { description } : {}) });
const ref = (name) => ({ $ref: '#/$defs/' + name });

export const SPEC_SCHEMA = {
  ...obj({
    status: pick(['ok', 'cannot_test'], 'cannot_test when an essential rule cannot be written in this vocabulary'),
    reason: str('For cannot_test: what is missing, addressed to the trader in plain words. Otherwise empty.'),
    summary: str('One or two sentences saying exactly what will be tested.'),
    instruments: list(pick(SYMBOLS), 'Instruments the trader asked for that are available'),
    unavailable_instruments: list({ type: 'string' }, 'Instruments the trader asked for that are not in the list'),
    timeframe: pick(TIMEFRAMES, 'Signal timeframe'),
    direction: pick(['both', 'long', 'short']),
    long_entry: list(ref('group'), 'Buy when any group is true. Empty if never buys.'),
    short_entry: list(ref('group'), 'Sell when any group is true. Empty if never sells.'),
    long_exit: list(ref('group'), 'Close a buy when any group is true. Empty if only stop/target/time exits.'),
    short_exit: list(ref('group')),
    stop: obj({ type: pick(['atr', 'pips', 'percent', 'swing']), value: num('ATR multiple, pips or percent; unused for swing'), period: int('ATR period, or bars looked back for swing') }),
    target: obj({ type: pick(['rr', 'atr', 'pips', 'percent', 'none']), value: num('R multiple, ATR multiple, pips or percent'), period: int('ATR period') }),
    trail: obj({ type: pick(['none', 'atr', 'pips']), value: num('distance'), period: int('ATR period') }),
    breakeven_at_r: num('Move the stop to entry once price reaches this many R. 0 = never.'),
    max_bars: int('Close after this many bars. 0 = no limit.'),
    max_trades_per_day: int('0 = no limit.'),
    session: obj({ zone: pick(ZONES), from: str('HH:MM in that zone'), to: str('HH:MM in that zone'), days: list({ type: 'integer' }, '1 = Monday ... 5 = Friday. Empty = every day.'), close_at_end: { type: 'boolean', description: 'Close open trades at the session end' } }),
    risk_percent: num('Percent of the account risked per trade. 0 if the trader did not say.'),
    assumptions: list({ type: 'string' }, 'Every choice you made that the trader did not state, one short sentence each.'),
    omitted: list({ type: 'string' }, 'Parts of their description that are not tested, one short sentence each.'),
  }),
  $defs: {
    term: obj({
      type: pick(['none', 'number', 'price', 'indicator']),
      name: pick(['', ...PRICES, ...INDICATORS], 'Price field or indicator name; empty for a number'),
      value: num('The number, for type number'),
      period: int('Indicator length. MACD: fast length. window_high/low: start of the window in minutes after midnight.'),
      period2: int('MACD: slow length. Stochastic: %D smoothing. window_high/low: end of the window in minutes after midnight.'),
      mult: num('Bollinger/Supertrend multiplier; MACD signal length. 0 if unused.'),
      offset: int('Bars back: 0 = the bar just completed, 1 = the one before.'),
      timeframe: pick(['signal', ...TIMEFRAMES], 'signal unless the rule names a higher timeframe'),
      smooth: int('Simple average of the term over this many bars (for "ATR above its average"). 0 = none.'),
    }),
    operand: obj({ term: ref('term'), plus: ref('term'), plus_factor: num('Value = term + plus_factor x plus. plus.type none if not used.') }),
    condition: obj({ left: ref('operand'), op: pick(OPS), right: ref('operand') }),
    group: obj({ all: list(ref('condition')) }),
  },
};

// ---------------------------------------------------------------- checking
// Structured output cannot bound numbers or lengths, so it is done here. Throws with a sentence a person can read.
export function validateSpec(spec) {
  const fail = (m) => { throw new Error('Rules are not usable: ' + m); };
  const inRange = (v, lo, hi, what) => { if (!Number.isFinite(v) || v < lo || v > hi) fail(`${what} must be between ${lo} and ${hi}`); };
  if (spec.status !== 'ok') fail(spec.reason || 'the strategy cannot be tested');
  if (!TIMEFRAMES.includes(spec.timeframe)) fail('unknown timeframe');
  if (!spec.instruments.length) fail('no instrument that we have data for');
  if (spec.instruments.length > 6) spec.instruments = spec.instruments.slice(0, 6);
  if (spec.instruments.some((s) => !SYMBOLS.includes(s))) fail('unknown instrument');
  let count = 0;
  const term = (t) => {
    if (t.type === 'none' || t.type === 'number') return;
    if (t.type === 'price') { if (!PRICES.includes(t.name)) fail('unknown price field'); }
    else if (!INDICATORS.includes(t.name)) fail('unknown indicator');
    inRange(t.offset, 0, 500, 'offset'); inRange(t.smooth, 0, 500, 'smoothing');
    if (t.name.startsWith('window_')) { inRange(t.period, 0, 1439, 'window start'); inRange(t.period2, t.period + 1, 1440, 'window end'); }
    else if (t.type === 'indicator' && !['day_open', 'prev_day_high', 'prev_day_low', 'prev_day_close'].includes(t.name)) inRange(t.period, 1, 1000, t.name + ' length');
    if (t.name.startsWith('macd')) inRange(t.period2, 2, 1000, 'MACD slow length');
    inRange(t.mult, 0, 100, 'multiplier');
  };
  for (const key of ['long_entry', 'short_entry', 'long_exit', 'short_exit']) {
    for (const g of spec[key]) {
      if (!g.all.length) fail('an empty condition group');
      for (const c of g.all) { if (!OPS.includes(c.op)) fail('unknown comparison'); if (++count > 60) fail('too many conditions'); for (const o of [c.left, c.right]) { if (o.term.type === 'none') fail('a missing value'); term(o.term); term(o.plus); inRange(o.plus_factor, -100, 100, 'factor'); } }
    }
  }
  if (spec.direction === 'long') spec.short_entry = [];
  if (spec.direction === 'short') spec.long_entry = [];
  if (!spec.long_entry.length && !spec.short_entry.length) fail('no entry rule');
  const s = spec.stop;
  if (s.type === 'swing') inRange(s.period, 1, 500, 'swing length');
  else inRange(s.value, 1e-6, s.type === 'percent' ? 50 : 100_000, 'stop distance');
  if (s.type === 'atr') inRange(s.period, 1, 500, 'stop ATR length');
  if (spec.target.type !== 'none') inRange(spec.target.value, 1e-6, 100_000, 'target');
  if (spec.target.type === 'atr') inRange(spec.target.period, 1, 500, 'target ATR length');
  if (spec.trail.type !== 'none') inRange(spec.trail.value, 1e-6, 100_000, 'trailing distance');
  if (spec.trail.type === 'atr') inRange(spec.trail.period, 1, 500, 'trailing ATR length');
  inRange(spec.breakeven_at_r, 0, 100, 'break-even level'); inRange(spec.max_bars, 0, 100_000, 'time limit'); inRange(spec.max_trades_per_day, 0, 1000, 'trades per day');
  const hm = /^([01]\d|2[0-3]):[0-5]\d$|^24:00$/;
  if (!ZONES.includes(spec.session.zone)) fail('unknown time zone');
  if (spec.session.zone !== 'any' && !(hm.test(spec.session.from) && hm.test(spec.session.to))) fail('session times must be HH:MM');
  inRange(spec.risk_percent, 0, 10, 'risk per trade');
  return spec;
}
