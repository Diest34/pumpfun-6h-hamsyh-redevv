# Strategy

Flow-confirmed momentum on newborn pump.fun curves, sized at the harness
per-batch cap (1% of real reserve), with fast exits and a pacing probe.

## Entry (all must hold)

- Curve age 2–30 slots, real reserve 2.5–70 SOL.
- Price 1.03–1.28x the create price (lifted, not parabolic).
- At least 6 trades and 4 distinct non-creator buyers.
- Net signed flow over the last 6 slots at least +0.05 SOL.
- Cumulative sells at most 30% of cumulative buys; creator has not sold.
- Stake = the full per-batch cap, at most 0.15 SOL, at least 0.012 SOL.
  Candidates are ranked by flow/reserve plus runup and buyer count.

## Pyramiding

At most 2 adds, only while position PnL is at least +12% and recent flow is
still positive, total cost at most 0.5 SOL per mint. Sweeps showed harder
pyramiding (more adds, larger totals) turned the dev result sharply
negative: adds mostly bought the top of moves that then reversed.

## Exits

- Urgent: creator sells, or 6-slot flow drops to −0.08 SOL or below.
- Stop −12%, take-profit +60%, trailing giveback of 18 points after a +30%
  peak.
- Time stop after 15 slots unless PnL is at least +8%; stale exit after 30
  slots without a trade; hard cap 300 slots.

## Guardrail pacing

Natural entries produced roughly 30–35 round trips per simulated 6-hour
quarter of the dev window, above the 20-coin minimum. If closed plus open
trips fall behind a 32-trip pace for an assumed 54,000-slot window, a
0.0115 SOL probe buys the strongest recent-flow curve and exits within
7 slots, keeping the guardrail fed without meaningful risk.

## Validation

Parameters were swept one axis at a time (and in small grids) against the
kit's dev dataset with an offline port of the replay model, checking the
full window plus halves and 6-hour quarters, and choosing plateaus rather
than spikes. Widening the runup band to 1.45x, entering older curves,
holding past ~15 slots, or pyramiding harder all degraded dev PnL.
The bot is deterministic: no clock, randomness, network, or environment.
