// Flow-confirmed momentum with light pyramiding for the pump.fun replay.
//
// Most newborn curves die within slots. The ones that keep going show it
// early: several distinct buyers, net SOL inflow over the last few slots, a
// creator who has not sold, and a price lifted modestly off the create price
// without going parabolic. We enter those young curves at the per-batch size
// cap (1% of real reserve), add at most twice while PnL and flow keep
// confirming, and exit fast: creator sell or flow reversal is urgent, plus a
// stop, a +60% take-profit, a trailing giveback, and time/stale stops.
// Parameter values were chosen from plateaus in offline sweeps over the
// kit's dev window (full window plus halves/quarters), not from single
// spikes: widening the runup band, holding longer, or pyramiding harder all
// turned the dev result negative, while the neighbourhood of the defaults
// stayed positive. A pacing probe (small stake, short hold) keeps the
// round-trip guardrail fed if natural entries run behind schedule for an
// assumed six-hour final window.
//
// Deterministic: no clock, no randomness, no network, no environment reads.
// Every decision derives only from the batches the harness delivers, and
// candidate ordering is fully sorted, so two runs are byte-identical.

import type { Batch, Bot, BotState, OrderInput } from './vendor/makefun-bot.ts';

export interface Params {
  minAge: number; maxAge: number; minReserveSol: number; maxReserveSol: number;
  minRunup: number; maxRunup: number; minTrades: number; minBuyers: number;
  minFlowSol: number; flowWindow: number; maxSellFrac: number;
  stakeCapFrac: number; maxStakeSol: number; minStakeSol: number;
  maxAdds: number; addPnl: number; addFlowSol: number; addGapSlots: number;
  addWindowSlots: number; maxTotalSol: number; maxAddSol: number;
  stopPnl: number; takeProfitPnl: number; partialTpPnl: number; partialTpFrac: number;
  trailArmPnl: number; trailGiveback: number; reversalFlowSol: number;
  timeStopSlots: number; timeStopMinPnl: number; maxHoldSlots: number; staleSlots: number;
  buySlippageBps: number; sellSlippageBps: number; urgentSlippageBps: number;
  probeTargetTrips: number; probeWindowSlots: number; probeStakeSol: number;
  probeHoldSlots: number; probeMaxAge: number; probeMinReserveSol: number;
  maxPositions: number; allowReentry: boolean;
}

export const DEFAULT_PARAMS: Params = {
  minAge: 2,
  maxAge: 30,
  minReserveSol: 2.5,
  maxReserveSol: 70,
  minRunup: 1.03,
  maxRunup: 1.28,
  minTrades: 6,
  minBuyers: 4,
  minFlowSol: 0.05,
  flowWindow: 6,
  maxSellFrac: 0.3,
  stakeCapFrac: 1.0,
  maxStakeSol: 0.15,
  minStakeSol: 0.012,
  maxAdds: 2,
  addPnl: 0.12,
  addFlowSol: 0.03,
  addGapSlots: 2,
  addWindowSlots: 90,
  maxTotalSol: 0.5,
  maxAddSol: 0.25,
  stopPnl: -0.12,
  takeProfitPnl: 0.6,
  partialTpPnl: 0,
  partialTpFrac: 0.5,
  trailArmPnl: 0.3,
  trailGiveback: 0.18,
  reversalFlowSol: -0.08,
  timeStopSlots: 15,
  timeStopMinPnl: 0.08,
  maxHoldSlots: 300,
  staleSlots: 30,
  buySlippageBps: 500,
  sellSlippageBps: 1200,
  urgentSlippageBps: 2500,
  probeTargetTrips: 32,
  probeWindowSlots: 54_000,
  probeStakeSol: 0.0115,
  probeHoldSlots: 7,
  probeMaxAge: 400,
  probeMinReserveSol: 5,
  maxPositions: 5,
  allowReentry: false,
};

const LAMPORTS = 1_000_000_000;

interface MintInfo {
  createdSlot: number | null;
  creator: string | null;
  createPrice: number | null;
  trades: number;
  buyers: Set<string>;
  buySol: number;
  sellSol: number;
  flow: { slot: number; sol: number }[]; // signed, buys positive
  creatorSold: boolean;
  lastTradeSlot: number;
  complete: boolean;
}

interface HeldMeta {
  entrySlot: number;
  lastBuySlot: number;
  adds: number;
  peakPnl: number;
  probe: boolean;
  partialDone: boolean;
  exitSent: boolean;
}

function priceOf(vq: bigint, vt: bigint): number {
  if (vt === 0n) return 0;
  return Number(vq) / Number(vt);
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const mints = new Map<string, MintInfo>();
  const held = new Map<string, HeldMeta>();
  const everBought = new Set<string>();
  let firstSlot: number | null = null;
  let closedTrips = 0;
  let lastProbeScan = -1_000_000;

  function info(mint: string): MintInfo {
    let m = mints.get(mint);
    if (!m) {
      m = {
        createdSlot: null,
        creator: null,
        createPrice: null,
        trades: 0,
        buyers: new Set(),
        buySol: 0,
        sellSol: 0,
        flow: [],
        creatorSold: false,
        lastTradeSlot: -1,
        complete: false,
      };
      mints.set(mint, m);
    }
    return m;
  }

  function recentFlow(m: MintInfo, slot: number): number {
    let sum = 0;
    for (const f of m.flow) if (f.slot > slot - p.flowWindow) sum += f.sol;
    return sum;
  }

  function pruneFlow(m: MintInfo, slot: number): void {
    while (m.flow.length > 0 && m.flow[0].slot <= slot - p.flowWindow) m.flow.shift();
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = batch.slot;
      if (firstSlot === null) firstSlot = slot;
      const orders: OrderInput[] = [];

      // ---- ingest events -------------------------------------------------
      const touched = new Set<string>();
      for (const e of batch.events) {
        touched.add(e.mint);
        const m = info(e.mint);
        if (e.event === 'CreateEvent') {
          m.createdSlot = e.slot;
          m.creator = e.creator;
          m.createPrice = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        } else if (e.event === 'TradeEvent') {
          const sol = Number(BigInt(e.quote_amount)) / LAMPORTS;
          m.trades += 1;
          m.lastTradeSlot = e.slot;
          if (e.is_buy) {
            m.buySol += sol;
            if (e.user !== m.creator) m.buyers.add(e.user);
            m.flow.push({ slot: e.slot, sol });
          } else {
            m.sellSol += sol;
            if (m.creator !== null && e.user === m.creator) m.creatorSold = true;
            m.flow.push({ slot: e.slot, sol: -sol });
          }
          pruneFlow(m, slot);
          if (m.createPrice === null) {
            m.createPrice = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
            if (m.createdSlot === null) m.createdSlot = e.slot;
          }
        } else if (e.event === 'CompleteEvent') {
          m.complete = true;
        }
      }

      // ---- fills: count closed trips, drop meta for closed mints ---------
      for (const f of batch.fills) {
        if (f.side === 'sell' && f.status === 'filled' && !f.client_id.startsWith('_')) {
          const meta = held.get(f.mint);
          if (meta && meta.exitSent) closedTrips += 1;
        }
      }
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint)) {
          const pendingBuy = [...state.pending.values()].some(
            (x) => x.order.side === 'buy' && x.order.mint === mint,
          );
          if (!pendingBuy) held.delete(mint);
        }
      }

      const pendingMints = new Set<string>();
      for (const x of state.pending.values()) pendingMints.add(x.order.mint);
      let freeCash = Number(state.freeCashLamports()) / LAMPORTS;
      const maxOrders = state.hello.caps.max_orders_per_batch;

      // ---- exits and adds for held positions ------------------------------
      for (const [mint, pos] of state.positions) {
        if (orders.length >= maxOrders) break;
        const curve = state.curves.get(mint);
        const m = mints.get(mint);
        if (!curve || curve.complete || !m) continue;
        let meta = held.get(mint);
        if (!meta) {
          meta = { entrySlot: slot, lastBuySlot: slot, adds: 0, peakPnl: 0, probe: false, partialDone: false, exitSent: false };
          held.set(mint, meta);
        }
        if (pendingMints.has(mint)) continue;

        const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        const valueSol = (Number(pos.token_amount) * price) / LAMPORTS;
        const costSol = Number(pos.cost_lamports) / LAMPORTS;
        const pnl = costSol > 0 ? valueSol / costSol - 1 : 0;
        if (pnl > meta.peakPnl) meta.peakPnl = pnl;
        const hold = slot - meta.entrySlot;
        const flow = recentFlow(m, slot);

        const sellAll = (urgent: boolean) => {
          orders.push({
            side: 'sell',
            mint,
            token_amount: pos.token_amount,
            max_slippage_bps: urgent ? p.urgentSlippageBps : p.sellSlippageBps,
          });
          meta!.exitSent = true;
          pendingMints.add(mint);
        };

        if (meta.probe) {
          if (hold >= p.probeHoldSlots || pnl <= -0.08 || pnl >= 0.25 || m.creatorSold) sellAll(false);
          continue;
        }
        if (m.creatorSold || flow <= p.reversalFlowSol) { sellAll(true); continue; }
        if (pnl <= p.stopPnl) { sellAll(false); continue; }
        if (pnl >= p.takeProfitPnl) { sellAll(false); continue; }
        if (meta.peakPnl >= p.trailArmPnl && pnl <= meta.peakPnl - p.trailGiveback) { sellAll(false); continue; }
        if (hold >= p.maxHoldSlots) { sellAll(false); continue; }
        if (hold >= p.timeStopSlots && pnl < p.timeStopMinPnl) { sellAll(false); continue; }
        if (m.lastTradeSlot >= 0 && slot - m.lastTradeSlot >= p.staleSlots && hold >= 5) { sellAll(false); continue; }

        if (
          p.partialTpPnl > 0 && !meta.partialDone && pnl >= p.partialTpPnl &&
          pos.token_amount > 2n
        ) {
          const part = (pos.token_amount * BigInt(Math.round(p.partialTpFrac * 1000))) / 1000n;
          if (part > 0n) {
            orders.push({ side: 'sell', mint, token_amount: part, max_slippage_bps: p.sellSlippageBps });
            meta.partialDone = true;
            pendingMints.add(mint);
            continue;
          }
        }

        // pyramid add: only while the move is confirming itself
        if (
          meta.adds < p.maxAdds &&
          pnl >= p.addPnl &&
          flow >= p.addFlowSol &&
          slot - meta.lastBuySlot >= p.addGapSlots &&
          hold <= p.addWindowSlots &&
          costSol < p.maxTotalSol &&
          !m.creatorSold
        ) {
          const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
          const stake = Math.min(capSol, p.maxAddSol, p.maxTotalSol - costSol, freeCash * 0.5);
          if (stake >= p.minStakeSol) {
            orders.push({
              side: 'buy',
              mint,
              quote_lamports: BigInt(Math.floor(stake * LAMPORTS)),
              max_slippage_bps: p.buySlippageBps,
            });
            meta.adds += 1;
            meta.lastBuySlot = slot;
            pendingMints.add(mint);
            freeCash -= stake;
          }
        }
      }

      // ---- new entries ----------------------------------------------------
      const committed = state.committedPositionCount();
      let slotsFree = Math.min(p.maxPositions, state.hello.caps.max_open_positions) - committed;
      if (slotsFree > 0 && orders.length < maxOrders) {
        interface Cand { mint: string; score: number; stake: number }
        const cands: Cand[] = [];
        for (const mint of touched) {
          const curve = state.curves.get(mint);
          if (!curve || curve.complete || pendingMints.has(mint) || state.positions.has(mint)) continue;
          if (!p.allowReentry && everBought.has(mint)) continue;
          const m = mints.get(mint);
          if (!m || m.createdSlot === null || m.createPrice === null || m.createPrice <= 0) continue;
          if (m.creatorSold) continue;
          const age = slot - m.createdSlot;
          if (age < p.minAge || age > p.maxAge) continue;
          const reserveSol = Number(curve.real_quote_reserves) / LAMPORTS;
          if (reserveSol < p.minReserveSol || reserveSol > p.maxReserveSol) continue;
          const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
          const runup = price / m.createPrice;
          if (runup < p.minRunup || runup > p.maxRunup) continue;
          if (m.trades < p.minTrades || m.buyers.size < p.minBuyers) continue;
          if (m.buySol > 0 && m.sellSol / m.buySol > p.maxSellFrac) continue;
          const flow = recentFlow(m, slot);
          if (flow < p.minFlowSol) continue;
          const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
          const stake = Math.min(capSol * p.stakeCapFrac, p.maxStakeSol, freeCash * 0.25);
          if (stake < p.minStakeSol) continue;
          const score = flow / Math.max(reserveSol, 1) + (runup - 1) + m.buyers.size * 0.01;
          cands.push({ mint, score, stake });
        }
        cands.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
        for (const c of cands) {
          if (slotsFree <= 0 || orders.length >= maxOrders) break;
          if (c.stake > freeCash) continue;
          orders.push({
            side: 'buy',
            mint: c.mint,
            quote_lamports: BigInt(Math.floor(c.stake * LAMPORTS)),
            max_slippage_bps: p.buySlippageBps,
          });
          held.set(c.mint, { entrySlot: slot, lastBuySlot: slot, adds: 0, peakPnl: 0, probe: false, partialDone: false, exitSent: false });
          everBought.add(c.mint);
          pendingMints.add(c.mint);
          freeCash -= c.stake;
          slotsFree -= 1;
        }
      }

      // ---- pacing probe ---------------------------------------------------
      const elapsed = slot - (firstSlot ?? slot);
      const expected = Math.min(p.probeTargetTrips, (p.probeTargetTrips * elapsed) / p.probeWindowSlots);
      const inFlight = closedTrips + state.positions.size;
      if (
        slotsFree > 0 && orders.length < maxOrders &&
        inFlight < expected - 2 && elapsed > 200 && slot - lastProbeScan >= 20 &&
        freeCash > p.probeStakeSol * 2
      ) {
        lastProbeScan = slot;
        let best: { mint: string; score: number } | null = null;
        for (const [mint, curve] of state.curves) {
          if (curve.complete || pendingMints.has(mint) || state.positions.has(mint)) continue;
          if (everBought.has(mint)) continue;
          const m = mints.get(mint);
          if (!m || m.createdSlot === null || m.creatorSold) continue;
          const age = slot - m.createdSlot;
          if (age < 3 || age > p.probeMaxAge) continue;
          const reserveSol = Number(curve.real_quote_reserves) / LAMPORTS;
          if (reserveSol < p.probeMinReserveSol) continue;
          if (m.trades < 10) continue;
          if (slot - m.lastTradeSlot > 12) continue;
          const flow = recentFlow(m, slot);
          if (flow <= 0) continue;
          const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
          if (capSol < p.probeStakeSol) continue;
          const score = flow / Math.max(reserveSol, 1);
          if (!best || score > best.score || (score === best.score && mint < best.mint)) {
            best = { mint, score };
          }
        }
        if (best) {
          orders.push({
            side: 'buy',
            mint: best.mint,
            quote_lamports: BigInt(Math.floor(p.probeStakeSol * LAMPORTS)),
            max_slippage_bps: p.buySlippageBps,
          });
          held.set(best.mint, { entrySlot: slot, lastBuySlot: slot, adds: 0, peakPnl: 0, probe: true, partialDone: false, exitSent: false });
          everBought.add(best.mint);
        }
      }

      return orders.slice(0, maxOrders);
    },
  };
}
