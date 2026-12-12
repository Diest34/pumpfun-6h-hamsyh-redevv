// Unit tests: drive the strategy through BotState with synthetic batches.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BotState, type Batch, type Hello } from '../vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from '../strategy.ts';

const HELLO: Hello = {
  type: 'hello',
  protocol: 'agent-fun/replay/v2',
  seed: '42',
  universe: {
    program: '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P',
    quote: 'SOL',
    mayhem: 'excluded',
    exclude_cashback: true,
    sample: { hash: 'sha256', modulus: 16, residue: 15 },
  },
  capital: { lamports: '10000000000' },
  caps: { max_open_positions: 5, max_order_bps_of_real_reserve: 100, max_orders_per_batch: 16, shorts: false, leverage: false },
  latency_slots: 2,
  fees: { protocol_bps_fallback: 95, creator_bps_fallback: 30, base_fee_lamports: '5000', priority_fee_lamports: '100000', failed_tx_bps: 200 },
};

const MINT = 'So11111111111111111111111111111111111111112';
const CREATOR = '11111111111111111111111111111111';

function createEvent(slot: number): any {
  return {
    event: 'CreateEvent', slot, signature: 's', block_time: 0, chain_seq: 0,
    name: 'T', symbol: 'T', uri: '', mint: MINT, bonding_curve: CREATOR,
    user: CREATOR, creator: CREATOR, timestamp: '0',
    virtual_token_reserves: '1000000000000000', virtual_sol_reserves: '30000000000',
    real_token_reserves: '800000000000000', token_total_supply: '1000000000000000',
    token_program: CREATOR, is_mayhem_mode: false, is_cashback_enabled: false,
    quote_mint: CREATOR, virtual_quote_reserves: '30000000000', creator_fee_bps: '30',
    is_holder_reward: false, depth: 0,
  };
}

// A buy that lifts the curve: virtual quote up, virtual tokens down.
function buyEvent(slot: number, user: string, sol: number, vq: number, vt: number, rq: number): any {
  return {
    event: 'TradeEvent', slot, signature: 's' + slot + user, block_time: 0, chain_seq: slot,
    mint: MINT, sol_amount: String(Math.round(sol * 1e9)), token_amount: '1000000000',
    is_buy: true, user, timestamp: '0',
    virtual_sol_reserves: String(Math.round(vq * 1e9)), virtual_token_reserves: String(Math.round(vt * 1e6)),
    real_sol_reserves: String(Math.round(rq * 1e9)), real_token_reserves: '700000000000000',
    fee_recipient: CREATOR, fee_basis_points: '95', fee: '0', creator: CREATOR,
    creator_fee_basis_points: '30', creator_fee: '0', track_volume: false,
    total_unclaimed_tokens: '0', total_claimed_tokens: '0', current_sol_volume: '0',
    last_update_timestamp: '0', ix_name: 'buy', mayhem_mode: false,
    cashback_fee_basis_points: '0', cashback: '0', buyback_fee_basis_points: '0', buyback_fee: '0',
    shareholders: [], quote_mint: CREATOR, quote_amount: String(Math.round(sol * 1e9)),
    virtual_quote_reserves: String(Math.round(vq * 1e9)), real_quote_reserves: String(Math.round(rq * 1e9)),
    holder_rewards_bps: '0', holder_rewards: '0', creator_fee_unclaimed: '0',
  };
}

function batch(seq: number, slot: number, events: any[], positions: any[] = []): Batch {
  return {
    type: 'batch', seq, slot, events, marks: [], fills: [],
    account: { cash_lamports: '10000000000', positions },
  } as Batch;
}

const BUYERS = ['A'.repeat(32), 'B'.repeat(32), 'C'.repeat(32), 'D'.repeat(32), 'E'.repeat(32), 'F'.repeat(32)];

function momentumBatches(): Batch[] {
  // create at slot 100 (price 30/1e6 per token unit), then six buys lifting
  // price ~15% with reserve 10 SOL and strong inflow.
  const out: Batch[] = [batch(0, 100, [createEvent(100)])];
  for (let i = 0; i < 6; i++) {
    const vq = 30 + (i + 1) * 0.75; // 30 -> 34.5
    const vt = 1_000_000 - (i + 1) * 8_000; // in millions of token units below
    out.push(batch(i + 1, 101 + i, [buyEvent(101 + i, BUYERS[i], 0.4, vq, vt * 1000, 10)]));
  }
  return out;
}

test('enters a flow-confirmed young curve at most at the size cap', () => {
  const state = new BotState(HELLO);
  const bot = createStrategy(DEFAULT_PARAMS);
  let orders: any[] = [];
  for (const b of momentumBatches()) {
    state.applyBatch(b);
    orders = bot.onBatch(state, b) as any[];
    if (orders.length > 0) break;
  }
  assert.equal(orders.length, 1);
  assert.equal(orders[0].side, 'buy');
  assert.equal(orders[0].mint, MINT);
  // cap = 1% of 10 SOL reserve = 0.1 SOL
  assert.ok(BigInt(orders[0].quote_lamports) <= 100_000_000n);
  assert.ok(BigInt(orders[0].quote_lamports) >= 12_000_000n);
});

test('does not enter when the creator has sold', () => {
  const state = new BotState(HELLO);
  const bot = createStrategy(DEFAULT_PARAMS);
  const batches = momentumBatches();
  // creator sell in the last batch
  const sell = { ...buyEvent(107, CREATOR, 0.1, 34.5, 952_000_000, 10), is_buy: false };
  batches.push(batch(7, 107, [sell]));
  let sawBuy = false;
  for (const b of batches) {
    state.applyBatch(b);
    const orders = bot.onBatch(state, b) as any[];
    if (b.slot >= 107 && orders.some((o) => o.side === 'buy')) sawBuy = true;
  }
  assert.equal(sawBuy, false);
});

test('exits a held position when price falls through the stop', () => {
  const state = new BotState(HELLO);
  const bot = createStrategy(DEFAULT_PARAMS);
  for (const b of momentumBatches()) {
    state.applyBatch(b);
    bot.onBatch(state, b);
  }
  // Position: 1e12 token units costing 0.1 SOL; crash price to half.
  const crash = buyEvent(110, BUYERS[0], 0.01, 17, 1_000_000_000, 4);
  const b = batch(10, 110, [crash], [{ mint: MINT, token_amount: '1000000000000', cost_lamports: '100000000' }]);
  state.applyBatch(b);
  const orders = bot.onBatch(state, b) as any[];
  assert.ok(orders.some((o) => o.side === 'sell' && o.mint === MINT));
});

test('no orders on an empty batch and deterministic repeat', () => {
  const run = () => {
    const state = new BotState(HELLO);
    const bot = createStrategy(DEFAULT_PARAMS);
    const seen: string[] = [];
    for (const b of momentumBatches()) {
      state.applyBatch(b);
      seen.push(JSON.stringify(bot.onBatch(state, b), (_k, v) => (typeof v === 'bigint' ? v.toString() : v)));
    }
    return seen.join('|');
  };
  assert.equal(run(), run());
  const state = new BotState(HELLO);
  const bot = createStrategy(DEFAULT_PARAMS);
  const b = batch(0, 500, []);
  state.applyBatch(b);
  assert.deepEqual(bot.onBatch(state, b), []);
});

test('never exceeds max orders per batch or buys a complete curve', () => {
  const state = new BotState(HELLO);
  const bot = createStrategy(DEFAULT_PARAMS);
  for (const b of momentumBatches()) {
    state.applyBatch(b);
    const orders = bot.onBatch(state, b) as any[];
    assert.ok(orders.length <= 16);
  }
  const complete: any = {
    event: 'CompleteEvent', slot: 120, signature: 'c', block_time: 0, chain_seq: 99,
    user: CREATOR, mint: MINT, bonding_curve: CREATOR, timestamp: '0', quote_mint: CREATOR,
  };
  const b = batch(20, 120, [complete]);
  state.applyBatch(b);
  const orders = bot.onBatch(state, b) as any[];
  assert.equal(orders.filter((o) => o.side === 'buy').length, 0);
});
