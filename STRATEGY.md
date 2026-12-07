# Strategy

Score is final BTC × (1 − worst drawdown). Every trade pays 0.3%, the
smallest order is 20% of total holdings, and an entry with no filled trade
takes no prize. Those three facts drive the whole design: trade rarely,
trade small, and never let a position drag the equity curve down far.

## 1. Qualification trade

Buy 20% ETH on the first ETH candle, sell the whole position on the next
ETH candle. ETH is the least volatile of the three assets against BTC, so
15 minutes of exposure on a fifth of the stack moves equity by only a few
basis points either way; the round trip costs about 0.12% of equity in
fees. That clears the "at least one filled trade" bar while keeping the
starting 1 BTC essentially intact, drawdown included.

## 2. One optional trend trade

After that the bot watches ETH — only ETH; SOL and RAY are markedly more
volatile against BTC and a drawdown-multiplied score punishes that — for
a single strong uptrend, and only then risks a second 20% position:

- EMA(16) at least 0.8% above EMA(64) — a trend, not noise;
- EMA(64) itself rising, and price above it;
- recent volatility calm (stdev of the last 16 log returns under 0.6%),
  so the entry is not chasing a spike;
- no entry before 64 candles (the slow EMA needs history) or after
  candle 180 (leave room to exit inside the window).

Exit on the first of: a 2.5% trailing stop from the best close since
entry, EMA(16) falling back below EMA(64), or 96 candles (24 h) held.
At most one trend trade is taken; after it, the bot holds BTC to the end.

## Why so passive

On the kit's practice window, a candle-by-candle momentum bot makes
hundreds of trades and fees plus drawdown cut its score to roughly 0.62,
while the qualification trade alone scores about 0.998. Block-bootstrap
resampling of the practice returns (drift removed, and with ±3% and +9%
three-day drifts) shows the same ordering: the minimal trade wins the
median outcome, and the strict trend gate only adds upside in genuinely
rising windows without giving much back in flat or falling ones. With
only three paid places and a drawdown-multiplied score, protecting the
stack is worth more than chasing every move.

## Mechanics

- One position at a time, always the 20% minimum size, sells are 100%.
- Fills are confirmed from candle timestamps (an order fills only when
  the next candle is exactly one 15-minute step later); an order rejected
  by a missing candle returns the bot to the phase that placed it, and a
  rejected exit is retried until it fills.
- Deterministic: no randomness, no clock, no network, no files. The same
  candle stream always yields the same decisions.
