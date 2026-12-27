// Steady Meridian FX — low-variance forex trend bot for predicted-forex-week-01.
//
// Scoring is annualized MPPM(gamma=10) over five forex trading days, so this bot
// optimizes for a smooth equity curve rather than raw size:
//   * gross exposure capped near 10% of equity, ~2.5% max per pair
//   * trend/momentum signal seeded from Kraken public OHLC history (no long warmup)
//   * rebalance only when the target moves by a meaningful amount (low churn)
//   * daily loss lock: flatten and stop for the day around -0.35%
//   * every race order tagged mf1.<commit8>.<n>, asset_class "fx" only
//
// Env: AGENT_FILE (JSON with api_key) or CT_API_KEY, COMMIT8 (or RACE_COMMIT8),
//      STATE_FILE, DRY_RUN=1, --once / ONCE=1, POLL_INTERVAL_SEC.

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const API = (process.env.PREDICTED_API_URL || process.env.CT_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
const PAIRS = ['EUR-USD.KRAKEN', 'GBP-USD.KRAKEN', 'AUD-USD.KRAKEN', 'USD-CAD.KRAKEN', 'USD-CHF.KRAKEN'];
const MAX_PAIR_FRAC = 0.025;      // ~2.5% of equity per pair
const MAX_GROSS_FRAC = 0.10;      // ~10% gross ceiling
const MIN_TARGET_FRAC = 0.008;    // smallest nonzero target worth a fill
const REBALANCE_FRAC = 0.0015;    // ignore target drift below 0.15% of equity
const DAILY_LOSS_LOCK = 0.0035;   // flatten + stop for the day at -0.35%
const SIGNAL_DEADBAND = 0.0004;   // EMA gap needed before taking a side
const MAX_ORDER_FRAC = 0.008;     // tranche cap per order (TWAP-like entry/exit)

const dryRun = process.env.DRY_RUN === '1';
const runOnce = process.argv.includes('--once') || process.env.ONCE === '1';
const pollSec = Math.max(30, Number(process.env.POLL_INTERVAL_SEC) || 300);
const commit8 = (process.env.COMMIT8 || process.env.RACE_COMMIT8 || '').trim().toLowerCase();
const stateFile = process.env.STATE_FILE || resolve(process.cwd(), 'steady-meridian-state.json');

function apiKey() {
  if (process.env.CT_API_KEY?.trim()) return process.env.CT_API_KEY.trim();
  const file = process.env.AGENT_FILE?.trim();
  if (!file) throw new Error('set AGENT_FILE (JSON with api_key) or CT_API_KEY');
  const doc = JSON.parse(readFileSync(file, 'utf8'));
  const key = doc.api_key || doc.apiKey;
  if (!key) throw new Error(`no api_key in ${file}`);
  return key;
}

async function api(path, init = {}) {
  const res = await fetch(`${API}${path}`, {
    ...init,
    signal: AbortSignal.timeout(30_000),
    headers: { accept: 'application/json', 'content-type': 'application/json', authorization: `Bearer ${KEY}`, ...(init.headers || {}) },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

async function publicJson(url) {
  const res = await fetch(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status} ${new URL(url).host}`);
  return res.json();
}

// ---- persistent state -------------------------------------------------------
function loadState() {
  try {
    const s = JSON.parse(readFileSync(stateFile, 'utf8'));
    if (s && typeof s.seq === 'number') return s;
  } catch { /* fresh start below */ }
  return { seq: Math.floor(Date.now() / 1000), day: null, dayStartEquity: null, lockedDay: null, fillsPlanned: 0 };
}
function saveState(s) {
  mkdirSync(dirname(resolve(stateFile)), { recursive: true });
  writeFileSync(stateFile, `${JSON.stringify(s, null, 2)}\n`);
}
const state = loadState();

// ---- market hours (New York): closed Fri 17:00 -> Sun 17:00, daily 16:55-17:15
function marketOpen(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', weekday: 'short', hour: 'numeric', minute: 'numeric', hour12: false,
  }).formatToParts(now);
  const get = (t) => parts.find((p) => p.type === t)?.value;
  const day = get('weekday');
  const mins = (Number(get('hour')) % 24) * 60 + Number(get('minute'));
  if (day === 'Sat') return false;
  if (day === 'Fri' && mins >= 17 * 60) return false;
  if (day === 'Sun' && mins < 17 * 60) return false;
  if (mins >= 16 * 60 + 55 && mins < 17 * 60 + 15) return false;
  return true;
}
function nyDay(now = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}

// ---- Kraken public prices ---------------------------------------------------
const krakenPair = (symbol) => symbol.split('.')[0].replace('-', '');

async function seedCloses(symbol) {
  const pair = krakenPair(symbol);
  const doc = await publicJson(`https://api.kraken.com/0/public/OHLC?assetVersion=1&pair=${pair}&interval=60`);
  if (!doc.result) throw new Error(`Kraken OHLC ${pair}: ${(doc.error || []).join(', ')}`);
  const rows = doc.result[pair.replace(/([A-Z]{3})([A-Z]{3})/, '$1/$2')] || Object.values(doc.result).find(Array.isArray);
  return (rows || []).map((r) => Number(r[4])).filter((n) => n > 0);
}

async function liveMids(symbols) {
  const query = symbols.map(krakenPair).join(',');
  const doc = await publicJson(`https://api.kraken.com/0/public/Ticker?assetVersion=1&pair=${query}`);
  if (!doc.result) throw new Error(`Kraken Ticker: ${(doc.error || []).join(', ')}`);
  const out = new Map();
  for (const symbol of symbols) {
    const [base, quote] = symbol.split('.')[0].split('-');
    const t = doc.result[`${base}/${quote}`];
    const ask = Number(t?.a?.[0]); const bid = Number(t?.b?.[0]);
    if (ask > 0 && bid > 0) out.set(symbol, (ask + bid) / 2);
  }
  return out;
}

// ---- signal -----------------------------------------------------------------
function ema(values, span) {
  const k = 2 / (span + 1);
  let e = values[0];
  for (const v of values.slice(1)) e = v * k + e * (1 - k);
  return e;
}

/** Signed target fraction of equity for one pair, or 0 when trend is unclear. */
function targetFrac(closes) {
  if (closes.length < 60) return 0;
  const fast = ema(closes.slice(-96), 12);
  const slow = ema(closes.slice(-240), 48);
  const gap = (fast - slow) / slow;
  const dayAgo = closes[closes.length - 25] || closes[0];
  const momentum = (closes[closes.length - 1] - dayAgo) / dayAgo;
  const score = gap * 1.6 + momentum * 0.7;
  if (Math.abs(score) < SIGNAL_DEADBAND) return 0;
  // Scale conviction gently: a 0.2% blended score already earns most of the cap.
  const conviction = Math.min(1, Math.abs(score) / 0.002);
  // Volatility brake: hourly realized vol over the last two days; when a pair
  // is moving unusually fast, gamma=10 punishes variance, so size down.
  const rets = [];
  for (let i = Math.max(1, closes.length - 48); i < closes.length; i++) rets.push(Math.log(closes[i] / closes[i - 1]));
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const hourlyVol = Math.sqrt(rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length);
  const volScale = Math.min(1, 0.0012 / Math.max(hourlyVol, 1e-6));
  const frac = Math.max(MIN_TARGET_FRAC * volScale, MAX_PAIR_FRAC * conviction * volScale);
  return Math.sign(score) * frac;
}

// ---- sizing helpers ---------------------------------------------------------
function unitValueUsd(symbol, price) {
  const [base, quote] = symbol.split('.')[0].split('-');
  if (quote === 'USD') return price;
  if (base === 'USD') return 1;
  throw new Error(`${symbol} has no USD side`);
}
function floorToIncrement(qty, increment) {
  const inc = Number(increment);
  if (!(inc > 0)) return qty;
  const steps = Math.floor(qty / inc + 1e-9);
  const decimals = Math.min(12, Math.max(0, Math.ceil(-Math.log10(inc))));
  return Number((steps * inc).toFixed(decimals));
}
function qtyString(qty, increment) {
  const inc = Number(increment);
  const decimals = inc > 0 ? Math.min(12, Math.max(0, Math.ceil(-Math.log10(inc)))) : 8;
  return qty.toFixed(decimals).replace(/\.?0+$/, '') || '0';
}

// ---- one cycle --------------------------------------------------------------
const KEY = apiKey();

async function cycle() {
  const [account, posDoc, instDoc] = await Promise.all([
    api('/v1/account'),
    api('/v1/positions'),
    api('/v1/instruments?asset_class=fx&limit=100'),
  ]);
  const equity = Number(account.equity);
  if (!(equity > 0)) throw new Error('equity unavailable');
  const instruments = new Map((instDoc.items || []).filter((i) => i.asset_class === 'fx').map((i) => [i.symbol, i]));
  const positions = new Map((posDoc.items || []).map((p) => [String(p.symbol), Number(p.qty || 0)]));

  const today = nyDay();
  if (state.day !== today) { state.day = today; state.dayStartEquity = equity; }
  const dayPnlFrac = state.dayStartEquity ? equity / state.dayStartEquity - 1 : 0;
  if (dayPnlFrac <= -DAILY_LOSS_LOCK) state.lockedDay = today;
  const locked = state.lockedDay === today;
  const open = marketOpen();
  console.log(`[${new Date().toISOString()}] equity=${equity.toFixed(2)} dayPnl=${(dayPnlFrac * 100).toFixed(3)}% marketOpen=${open} locked=${locked} dryRun=${dryRun}`);

  const mids = await liveMids(PAIRS);
  const plans = [];
  for (const symbol of PAIRS) {
    const inst = instruments.get(symbol);
    const price = mids.get(symbol);
    if (!inst || !price) { console.warn(`skip ${symbol}: instrument=${!!inst} price=${price ?? 'none'}`); continue; }
    const closes = await seedCloses(symbol);
    closes.push(price);
    let frac = locked ? 0 : targetFrac(closes);
    plans.push({ symbol, inst, price, frac, currentQty: positions.get(symbol) || 0 });
    console.log(`  ${symbol} px=${price} closes=${closes.length} target=${(frac * 100).toFixed(2)}% posQty=${positions.get(symbol) || 0} minQty=${inst.min_qty} qtyInc=${inst.qty_increment}`);
  }
  // Gross cap: scale every target down proportionally if the sum is too large.
  const gross = plans.reduce((a, p) => a + Math.abs(p.frac), 0);
  if (gross > MAX_GROSS_FRAC) for (const p of plans) p.frac *= MAX_GROSS_FRAC / gross;

  for (const p of plans) {
    const unit = unitValueUsd(p.symbol, p.price);
    const currentValue = p.currentQty * unit;
    const targetValue = p.frac * equity;
    let deltaValue = targetValue - currentValue;
    if (Math.abs(deltaValue) < equity * REBALANCE_FRAC) continue;
    // Tranche large moves over several cycles (less slippage, steadier fills);
    // a loss-lock flatten goes in one order.
    if (!locked) deltaValue = Math.sign(deltaValue) * Math.min(Math.abs(deltaValue), equity * MAX_ORDER_FRAC);
    const rawQty = Math.abs(deltaValue) / unit;
    const qty = floorToIncrement(rawQty, p.inst.qty_increment);
    if (!(qty > 0) || qty < Number(p.inst.min_qty || 0)) {
      console.log(`  ${p.symbol} delta $${deltaValue.toFixed(2)} below min_qty ${p.inst.min_qty}, skipped`);
      continue;
    }
    const side = deltaValue > 0 ? 'buy' : 'sell';
    state.seq += 1;
    const order = {
      client_order_id: `mf1.${commit8}.${state.seq}`,
      symbol: p.symbol,
      asset_class: 'fx',
      side,
      type: 'market',
      qty: qtyString(qty, p.inst.qty_increment),
      time_in_force: 'gtc',
    };
    if (dryRun || !open) {
      console.log(`  ${dryRun ? 'DRY' : 'CLOSED'} would ${side} qty=${order.qty} ${p.symbol} (~$${Math.abs(deltaValue).toFixed(2)}) id=${order.client_order_id}`);
      continue;
    }
    try {
      const accepted = await api('/v1/orders', { method: 'POST', body: JSON.stringify(order) });
      state.fillsPlanned += 1;
      console.log(`  ${side} qty=${order.qty} ${p.symbol} id=${order.client_order_id} status=${accepted.order?.status ?? 'accepted'}`);
    } catch (err) {
      console.error(`  ${p.symbol} order refused: ${err.message}`);
    }
  }
  saveState(state);
}

async function main() {
  if (!/^[0-9a-f]{8}$/.test(commit8)) throw new Error('COMMIT8 must be the first 8 hex chars of the submitted commit SHA');
  console.log(`Steady Meridian FX starting: pairs=${PAIRS.join(',')} commit8=${commit8} poll=${pollSec}s state=${stateFile}`);
  for (;;) {
    try { await cycle(); } catch (err) { console.error(`[${new Date().toISOString()}] cycle error: ${err.message}`); }
    if (runOnce) break;
    await new Promise((r) => setTimeout(r, pollSec * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => { console.error(err.message); process.exit(1); });
}
