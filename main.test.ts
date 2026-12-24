import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Bot, estimateSellSol, positionSize, priceOf, relaxLevel, scoreEntry, shouldExit, type Curve } from './main.ts';

const SOL = 1_000_000_000n;

function curve(over: Partial<Curve> = {}): Curve {
  const snaps = [{ slot: 880, price: 0.01, real: 5 }, { slot: 970, price: 0.011, real: 5 }]; // current ≈ 0.0117
  const flow = Array.from({ length: 8 }, (_, i) => ({ slot: 990, sol: 0.3, buy: true, user: `u${i}` }));
  return {
    mint: 'Mint1111111111111111111111111111111111111', complete: false, trades: 30,
    createdSlot: 800, vQuote: 35n * SOL, vToken: 3_000_000_000_000n, realQuote: 5n * SOL,
    snaps, flow, lastSlot: 1000, ...over,
  };
}

test('priceOf and estimateSellSol are sane and fee-aware', () => {
  assert.equal(priceOf(30n * SOL, 1_000_000_000_000n), 0.03);
  assert.equal(priceOf(0n, 5n), 0);
  const est = estimateSellSol(30n * SOL, 1_000_000_000_000n, 1_000_000_000n);
  assert.ok(est > 0.029 && est < 0.03, `est=${est}`); // ~0.03 SOL gross, less fees/impact
  assert.equal(estimateSellSol(30n * SOL, 1_000_000_000_000n, 0n), 0);
});

test('positionSize respects reserve cap, cash, and minimum stake', () => {
  assert.equal(positionSize(100n * SOL, 10n * SOL), 50_000_000n); // target 0.05
  assert.equal(positionSize(5n * SOL, 10n * SOL), 42_500_000n); // 0.85% of 5 SOL
  assert.equal(positionSize(1n * SOL, 10n * SOL), 0n); // cap below minimum
  assert.equal(positionSize(100n * SOL, 10_000_000n), 0n); // not enough cash
});

test('scoreEntry accepts rising buy-dominated flow, rejects flat/sell flow', () => {
  const good = scoreEntry(curve(), 1000, 0);
  assert.equal(good.ok, true);
  assert.ok(good.momentum > 0.1 && good.uniqueBuyers === 8);
  const flat = curve({ snaps: [{ slot: 880, price: 35e9 / 3e12, real: 5 }] });
  assert.equal(scoreEntry(flat, 1000, 0).ok, false);
  const sells = curve({ flow: [{ slot: 990, sol: 3, buy: false, user: 'x' }] });
  assert.equal(scoreEntry(sells, 1000, 0).ok, false);
  const thin = curve({ realQuote: SOL / 2n });
  assert.equal(scoreEntry(thin, 1000, 0).ok, false);
  const parabolic = curve({ snaps: [{ slot: 880, price: 0.001, real: 5 }] });
  assert.equal(scoreEntry(parabolic, 1000, 0).ok, false);
});

test('shouldExit covers take-profit, stop-loss, trailing, time and stale', () => {
  assert.equal(shouldExit(0.3, 0.3, 10).reason, 'take-profit');
  assert.equal(shouldExit(-0.12, 0, 10).reason, 'stop-loss');
  assert.equal(shouldExit(0.08, 0.18, 100).reason, 'trailing');
  assert.equal(shouldExit(0.05, 0.05, 950).reason, 'time-stop');
  assert.equal(shouldExit(0.0, 0.01, 400).reason, 'stale');
  assert.equal(shouldExit(0.05, 0.06, 100).sell, false);
});

test('relaxLevel only loosens late when activity is below the bar', () => {
  assert.equal(relaxLevel(1000, 0), 0);
  assert.equal(relaxLevel(30_000, 10), 1);
  assert.equal(relaxLevel(45_000, 10), 2);
  assert.equal(relaxLevel(45_000, 30), 0);
});

test('Bot buys a qualifying mint once and sells on stop-loss', () => {
  const bot = new Bot();
  bot.onHello({ capital: { lamports: '10000000000' }, caps: { max_open_positions: 5, max_orders_per_batch: 16 } });
  const mint = 'Mint1111111111111111111111111111111111111';
  const trade = (slot: number, vq: bigint, user: string) => ({
    event: 'TradeEvent', mint, slot, is_buy: true, user, sol_amount: '300000000',
    virtual_quote_reserves: vq.toString(), virtual_token_reserves: '3000000000000',
    real_quote_reserves: '5000000000',
  });
  // Seed an old snapshot, then strong recent flow at a higher price.
  let orders = bot.onBatch({ type: 'batch', seq: 1, slot: 880, events: [trade(880, 30n * SOL, 'a')], marks: [], fills: [], account: { cash_lamports: '10000000000', positions: [] } });
  assert.equal(orders.length, 0);
  bot.onBatch({ type: 'batch', seq: 15, slot: 970, events: [trade(970, 33n * SOL, 'm')], marks: [], fills: [], account: { cash_lamports: '10000000000', positions: [] } });
  const events = Array.from({ length: 8 }, (_, i) => trade(1000, 35n * SOL, `u${i}`));
  // Make earlier trades count toward the trade-count filter.
  bot.curves.get(mint)!.trades = 30;
  orders = bot.onBatch({ type: 'batch', seq: 2, slot: 1000, events, marks: [], fills: [], account: { cash_lamports: '10000000000', positions: [] } });
  assert.equal(orders.length, 1);
  assert.equal(orders[0].side, 'buy');
  assert.ok(BigInt(orders[0].quote_lamports) >= 20_000_000n);
  // Fill arrives; price then collapses -> stop-loss sell of the whole position.
  orders = bot.onBatch({
    type: 'batch', seq: 3, slot: 1100,
    events: [{ ...trade(1100, 20n * SOL, 'z'), is_buy: false }],
    marks: [], fills: [{ mint, side: 'buy', status: 'filled' }],
    account: { cash_lamports: '9950000000', positions: [{ mint, token_amount: '4000000000', cost_lamports: '42500000' }] },
  });
  assert.equal(orders.length, 1);
  assert.equal(orders[0].side, 'sell');
  assert.equal(orders[0].token_amount, '4000000000');
});
