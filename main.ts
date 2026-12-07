// BTC Keeper — a capital-preservation bot for the make.fun BTC Ledger bounty.
//
// The score is final BTC x (1 - worst drawdown), every trade pays 0.3% and
// the smallest order is 20% of total holdings. Churning therefore loses
// twice: fees on the way through, and drawdown on the way down. This bot
// trades as little as the rules allow:
//
//   1. Qualification: buy 20% ETH on the first ETH candle and sell the whole
//      position on the next one. That is one filled trade (the entry bar),
//      about 15 minutes of exposure on a fifth of the stack, and roughly
//      0.12% of equity in round-trip fees.
//   2. One optional trend trade: after that, watch ETH only (SOL and RAY
//      are markedly more volatile against BTC, and the drawdown-multiplied
//      score punishes that). Only a strong, confirmed uptrend earns a
//      second position —
//      EMA(16) at least 0.8% above a rising EMA(64), price above EMA(64),
//      and calm recent volatility. Size is again the 20% minimum. It exits
//      on a 2.5% trailing stop from the best close, on EMA(16) falling back
//      below EMA(64), or after 96 candles (24 h), whichever comes first.
//      At most one such trade is taken in the whole window.
//
// Everything else is hold. No randomness, no clock, no network: the same
// candle stream always produces the same decisions.
//
// Protocol: one JSON candle per stdin line, one JSON decision per stdout
// line, answered before the next line is read. An order decided on a candle
// fills at the next candle's open only when that candle is exactly one
// 15-minute step later; the state machine below confirms fills from the
// timestamps and retries an order that a missing candle rejected.

const STEP_MS = 15 * 60_000;
const SIZE_PCT = 20; // the minimum order the ledger accepts
const FAST = 16;
const SLOW = 64;
const TREND_GAP = 0.008; // EMA fast must clear EMA slow by 0.8%
const TRAIL_STOP = 0.025; // exit 2.5% below the best close since entry
const MAX_HOLD = 96; // candles (24 h)
const LAST_ENTRY = 180; // no new trend trade after this candle count
const MAX_VOL = 0.006; // stdev of last 16 log returns must stay under 0.6%

type Action = { action: 'hold' } | { action: 'buy' | 'sell'; pct: number };
const HOLD: Action = { action: 'hold' };

interface AssetState {
  count: number; // candles seen for this asset
  emaFast: number;
  emaSlow: number;
  prevSlow: number;
  closes: number[]; // last 17 closes, for the volatility gate
}

const assets = new Map<string, AssetState>();

// Phase machine for the whole bot (positions are taken one at a time):
//   'qualify-buy'  -> waiting to place the qualification buy
//   'qualify-sell' -> qualification buy placed, sell on the next ETH candle
//   'watch'        -> flat, scanning for the one strong trend
//   'trend'        -> holding the trend position
//   'done'         -> flat for good
let phase: 'qualify-buy' | 'qualify-sell' | 'watch' | 'trend' | 'done' = 'qualify-buy';
let pending: { side: 'buy' | 'sell'; asset: string; t: number } | null = null;
let heldAsset: string | null = null;
let entryCount = 0; // asset candle count when the trend buy was decided
let peakClose = 0;
let forceExit = false; // a rejected trend sell is retried until it fills

function stateFor(asset: string): AssetState {
  let s = assets.get(asset);
  if (!s) {
    s = { count: 0, emaFast: 0, emaSlow: 0, prevSlow: 0, closes: [] };
    assets.set(asset, s);
  }
  return s;
}

function updateIndicators(s: AssetState, close: number): void {
  s.count += 1;
  const kf = 2 / (FAST + 1);
  const ks = 2 / (SLOW + 1);
  s.prevSlow = s.emaSlow;
  s.emaFast = s.count === 1 ? close : s.emaFast + kf * (close - s.emaFast);
  s.emaSlow = s.count === 1 ? close : s.emaSlow + ks * (close - s.emaSlow);
  s.closes.push(close);
  if (s.closes.length > 17) s.closes.shift();
}

function recentVol(s: AssetState): number {
  const c = s.closes;
  if (c.length < 17) return Number.POSITIVE_INFINITY;
  const rets: number[] = [];
  for (let i = 1; i < c.length; i++) rets.push(Math.log(c[i] / c[i - 1]));
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const varSum = rets.reduce((a, r) => a + (r - mean) * (r - mean), 0);
  return Math.sqrt(varSum / rets.length);
}

/** Confirm or reject the pending order from this candle's timestamp. */
function settlePending(asset: string, t: number): void {
  if (!pending || pending.asset !== asset) return;
  const filled = t === pending.t + STEP_MS;
  if (filled && pending.side === 'buy') heldAsset = asset;
  if (filled && pending.side === 'sell') heldAsset = null;
  if (!filled) {
    // A missing candle rejected the order; rewind to the phase that placed it.
    if (phase === 'qualify-sell' && pending.side === 'buy') phase = 'qualify-buy';
    else if (phase === 'watch' && pending.side === 'sell') phase = 'qualify-sell';
    else if (phase === 'trend' && pending.side === 'buy') phase = 'watch';
    else if (phase === 'done' && pending.side === 'sell') {
      phase = 'trend';
      forceExit = true;
    }
  }
  pending = null;
}

function decide(line: string): Action {
  let c: { asset?: unknown; t?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (c === null || typeof c !== 'object') return HOLD;
  const { asset, t, close } = c;
  if (typeof asset !== 'string' || !Number.isSafeInteger(t) || typeof close !== 'string') return HOLD;
  if (!/^[0-9]{1,20}$/.test(close)) return HOLD;
  const closeNum = Number(BigInt(close));
  if (!(closeNum > 0)) return HOLD;

  settlePending(asset, t as number);
  const s = stateFor(asset);
  updateIndicators(s, closeNum);

  if (phase === 'qualify-buy') {
    if (asset !== 'ETH') return HOLD;
    phase = 'qualify-sell';
    pending = { side: 'buy', asset, t: t as number };
    return { action: 'buy', pct: SIZE_PCT };
  }

  if (phase === 'qualify-sell') {
    if (asset !== 'ETH' || heldAsset !== 'ETH') return HOLD;
    phase = 'watch';
    pending = { side: 'sell', asset, t: t as number };
    return { action: 'sell', pct: 100 };
  }

  if (phase === 'watch') {
    if (heldAsset !== null || pending !== null) return HOLD;
    if (asset !== 'ETH') return HOLD;
    if (s.count < SLOW || s.count > LAST_ENTRY) return HOLD;
    const strongTrend =
      s.emaFast > s.emaSlow * (1 + TREND_GAP) &&
      closeNum > s.emaSlow &&
      s.emaSlow > s.prevSlow &&
      recentVol(s) < MAX_VOL;
    if (!strongTrend) return HOLD;
    phase = 'trend';
    entryCount = s.count;
    peakClose = closeNum;
    pending = { side: 'buy', asset, t: t as number };
    return { action: 'buy', pct: SIZE_PCT };
  }

  if (phase === 'trend') {
    if (asset !== heldAsset) return HOLD;
    if (closeNum > peakClose) peakClose = closeNum;
    const exit =
      forceExit ||
      closeNum < peakClose * (1 - TRAIL_STOP) ||
      s.emaFast < s.emaSlow ||
      s.count - entryCount >= MAX_HOLD;
    if (!exit) return HOLD;
    phase = 'done';
    forceExit = false;
    pending = { side: 'sell', asset, t: t as number };
    return { action: 'sell', pct: 100 };
  }

  return HOLD;
}

// Read stdin line by line (split on "\n" only) and answer each line before
// reading the next, so the bot stays in lockstep with the replay.
let rest: Buffer = Buffer.alloc(0);
for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
  rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
  for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
    const line = rest.subarray(0, nl).toString('utf8');
    rest = rest.subarray(nl + 1);
    if (!process.stdout.write(`${JSON.stringify(decide(line))}\n`)) {
      await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
    }
  }
}
if (rest.length > 0) {
  process.stdout.write(`${JSON.stringify(decide(rest.toString('utf8')))}\n`);
}
