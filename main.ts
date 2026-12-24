// pump-paper-makefun: deterministic paper-trading bot for agent-fun/replay/v2.
// Strategy: small-stake momentum entries on bonding curves that already show
// real SOL reserves, rising price, and buy-dominated recent flow; fast
// take-profit / stop-loss / trailing / time exits; never rebuy a mint, so
// round trips spread across many distinct coins. No clock, no randomness,
// no network: decisions depend only on harness batches (hello/batch/done).
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';

export const LAMPORTS = 1_000_000_000n;
export const STAKE = 50_000_000n; // 0.05 SOL target stake
export const MIN_STAKE = 20_000_000n; // stay well above the 0.01 SOL gate
export const MAX_DISTINCT = 40;

export interface CurveSnap { slot: number; price: number; real: number }
export interface Flow { slot: number; sol: number; buy: boolean; user: string }
export interface Curve {
  mint: string; complete: boolean; trades: number; createdSlot: number | null;
  vQuote: bigint; vToken: bigint; realQuote: bigint;
  snaps: CurveSnap[]; flow: Flow[]; lastSlot: number;
}
export interface EntrySignal {
  ok: boolean; score: number; momentum: number; buyRatio: number;
  uniqueBuyers: number; recentBuySol: number;
}
export interface ExitSignal { sell: boolean; reason: string }

/** Spot price in SOL per token (scaled), from virtual reserves. */
export function priceOf(vQuote: bigint, vToken: bigint): number {
  if (vToken <= 0n || vQuote <= 0n) return 0;
  return Number(vQuote) / Number(vToken);
}

/** Estimated SOL received selling `tokens` into the curve, net of ~1.25% fees. */
export function estimateSellSol(vQuote: bigint, vToken: bigint, tokens: bigint): number {
  if (tokens <= 0n || vQuote <= 0n || vToken <= 0n) return 0;
  const gross = (Number(vQuote) * Number(tokens)) / (Number(vToken) + Number(tokens));
  return (gross * 0.9875) / 1e9;
}

/** Stake: target, but never above 0.85% of real reserve (cap is 1%) or free cash. */
export function positionSize(realQuote: bigint, freeCash: bigint): bigint {
  const cap = (realQuote * 85n) / 10_000n;
  let size = STAKE < cap ? STAKE : cap;
  const cashCap = freeCash > 2_000_000n ? freeCash - 2_000_000n : 0n;
  if (size > cashCap) size = cashCap;
  return size < MIN_STAKE ? 0n : size;
}

/**
 * Entry filter. `relax` (0 strict, 1, 2) loosens thresholds when the run is
 * late and distinct-coin activity is still below the minimum bar.
 */
export function scoreEntry(c: Curve, slot: number, relax: number): EntrySignal {
  const price = priceOf(c.vQuote, c.vToken);
  const realSol = Number(c.realQuote) / 1e9;
  const none: EntrySignal = { ok: false, score: 0, momentum: 0, buyRatio: 0, uniqueBuyers: 0, recentBuySol: 0 };
  if (c.complete || price <= 0) return none;
  const minReal = relax >= 2 ? 1.2 : relax === 1 ? 1.8 : 3.0;
  if (realSol < minReal || realSol > 60) return none;
  if (c.trades < (relax >= 2 ? 6 : 10)) return none;
  // Momentum versus the snapshot closest to ~120 slots ago (must be >=50 old).
  let base: CurveSnap | null = null;
  for (const s of c.snaps) {
    if (slot - s.slot >= 50 && (base === null || Math.abs(slot - s.slot - 120) < Math.abs(slot - base.slot - 120))) base = s;
  }
  if (base === null || base.price <= 0) return none;
  const momentum = price / base.price - 1;
  const minMom = relax >= 2 ? 0.01 : relax === 1 ? 0.04 : 0.08;
  if (momentum < minMom || momentum > 0.45) return none; // skip flat and parabolic
  let buySol = 0, sellSol = 0;
  const buyers = new Set<string>();
  for (const f of c.flow) {
    if (slot - f.slot > 150) continue;
    if (f.buy) { buySol += f.sol; buyers.add(f.user); } else sellSol += f.sol;
  }
  const buyRatio = buySol / (sellSol + 0.05);
  const minRatio = relax >= 2 ? 1.2 : relax === 1 ? 1.8 : 3.0;
  if (buyRatio < minRatio) return { ...none, momentum, buyRatio, uniqueBuyers: buyers.size, recentBuySol: buySol };
  if (buySol < (relax >= 2 ? 0.3 : relax === 1 ? 0.8 : 1.5)) return { ...none, momentum, buyRatio, uniqueBuyers: buyers.size, recentBuySol: buySol };
  if (buyers.size < (relax >= 2 ? 3 : relax === 1 ? 4 : 6)) return { ...none, momentum, buyRatio, uniqueBuyers: buyers.size, recentBuySol: buySol };
  // Freshness: price must still be rising over the last ~30 slots, not rolling over.
  let recent: CurveSnap | null = null;
  for (const sn of c.snaps) if (slot - sn.slot >= 20 && slot - sn.slot <= 60) recent = sn;
  if (relax === 0 && (recent === null || price <= recent.price)) return { ...none, momentum, buyRatio, uniqueBuyers: buyers.size, recentBuySol: buySol };
  const score = momentum * 2 + Math.min(buyRatio, 6) * 0.15 + Math.min(buySol, 5) * 0.1 + Math.min(realSol, 30) * 0.01;
  return { ok: true, score, momentum, buyRatio, uniqueBuyers: buyers.size, recentBuySol: buySol };
}

/** Exit rules on estimated net PnL fraction, peak PnL, and holding time. */
export function shouldExit(pnl: number, peakPnl: number, heldSlots: number): ExitSignal {
  if (pnl >= 0.25) return { sell: true, reason: 'take-profit' };
  if (pnl <= -0.07) return { sell: true, reason: 'stop-loss' };
  if (peakPnl >= 0.15 && pnl <= peakPnl - 0.08) return { sell: true, reason: 'trailing' };
  if (heldSlots >= 900) return { sell: true, reason: 'time-stop' };
  if (heldSlots >= 350 && pnl > -0.03 && pnl < 0.03) return { sell: true, reason: 'stale' };
  return { sell: false, reason: 'hold' };
}

/** Relaxation level from elapsed slots and distinct coins already bought. */
export function relaxLevel(elapsedSlots: number, distinctBought: number): number {
  if (elapsedSlots > 42_000 && distinctBought < 24) return 2;
  if (elapsedSlots > 26_000 && distinctBought < 22) return 1;
  return 0;
}

// ------------------------------------------------------------------ bot loop
interface Pos { tokens: bigint; cost: bigint; entrySlot: number; peakPnl: number }

export class Bot {
  curves = new Map<string, Curve>();
  positions = new Map<string, Pos>();
  pendingBuy = new Set<string>();
  pendingSell = new Set<string>();
  bought = new Set<string>();
  attemptedAt = new Map<string, number>();
  cash = 10n * LAMPORTS;
  maxOpen = 5;
  maxOrders = 16;
  firstSlot: number | null = null;
  seq = 0;
  private nextId = 1;
  private oid(): string { return `o${this.nextId++}`; }

  onHello(m: any): void {
    this.cash = BigInt(m.capital?.lamports ?? this.cash);
    this.maxOpen = m.caps?.max_open_positions ?? 5;
    this.maxOrders = m.caps?.max_orders_per_batch ?? 16;
  }

  private curve(mint: string): Curve {
    let c = this.curves.get(mint);
    if (!c) {
      c = { mint, complete: false, trades: 0, createdSlot: null, vQuote: 0n, vToken: 0n, realQuote: 0n, snaps: [], flow: [], lastSlot: 0 };
      this.curves.set(mint, c);
    }
    return c;
  }

  onBatch(m: any): any[] {
    const slot: number = m.slot;
    if (this.firstSlot === null) this.firstSlot = slot;
    for (const f of m.fills ?? []) {
      this.pendingBuy.delete(f.mint);
      this.pendingSell.delete(f.mint);
      if (f.side === 'buy' && f.status === 'filled') {
        this.bought.add(f.mint);
        const p = this.positions.get(f.mint);
        if (!p) this.positions.set(f.mint, { tokens: 0n, cost: 0n, entrySlot: slot, peakPnl: 0 });
      }
    }
    this.cash = BigInt(m.account?.cash_lamports ?? this.cash);
    const held = new Set<string>();
    for (const p of m.account?.positions ?? []) {
      const tokens = BigInt(p.token_amount);
      if (tokens <= 0n) continue;
      held.add(p.mint);
      const prev = this.positions.get(p.mint);
      this.positions.set(p.mint, {
        tokens, cost: BigInt(p.cost_lamports),
        entrySlot: prev?.entrySlot ?? slot, peakPnl: prev?.peakPnl ?? 0,
      });
    }
    for (const mint of [...this.positions.keys()]) if (!held.has(mint)) this.positions.delete(mint);

    for (const mk of m.marks ?? []) {
      const c = this.curve(mk.mint);
      c.vToken = BigInt(mk.virtual_token_reserves); c.vQuote = BigInt(mk.virtual_quote_reserves);
      c.realQuote = BigInt(mk.real_quote_reserves); c.lastSlot = slot;
    }
    const touched = new Set<string>();
    for (const e of m.events ?? []) {
      const c = this.curve(e.mint);
      touched.add(e.mint);
      c.lastSlot = slot;
      if (e.event === 'CreateEvent') {
        c.createdSlot = slot;
        c.vToken = BigInt(e.virtual_token_reserves); c.vQuote = BigInt(e.virtual_quote_reserves);
        c.realQuote = 0n;
      } else if (e.event === 'TradeEvent') {
        c.trades += 1;
        c.vToken = BigInt(e.virtual_token_reserves); c.vQuote = BigInt(e.virtual_quote_reserves);
        c.realQuote = BigInt(e.real_quote_reserves);
        c.flow.push({ slot, sol: Number(BigInt(e.sol_amount ?? e.quote_amount ?? '0')) / 1e9, buy: !!e.is_buy, user: String(e.user ?? '') });
        if (c.flow.length > 400) c.flow.splice(0, c.flow.length - 400);
        const price = priceOf(c.vQuote, c.vToken);
        const last = c.snaps[c.snaps.length - 1];
        if (!last || slot - last.slot >= 10) c.snaps.push({ slot, price, real: Number(c.realQuote) / 1e9 });
        if (c.snaps.length > 120) c.snaps.splice(0, c.snaps.length - 120);
      } else if (e.event === 'CompleteEvent') {
        c.complete = true;
      }
    }

    const orders: any[] = [];
    // Exits first: free slots and lock in / cut losses.
    for (const [mint, p] of this.positions) {
      if (orders.length >= this.maxOrders) break;
      if (this.pendingSell.has(mint)) continue;
      const c = this.curves.get(mint);
      if (!c || c.complete || p.cost <= 0n) continue;
      const estSol = estimateSellSol(c.vQuote, c.vToken, p.tokens);
      const pnl = estSol / (Number(p.cost) / 1e9) - 1;
      if (pnl > p.peakPnl) p.peakPnl = pnl;
      if (shouldExit(pnl, p.peakPnl, slot - p.entrySlot).sell) {
        orders.push({ side: 'sell', client_id: this.oid(), mint, token_amount: p.tokens.toString(), max_slippage_bps: 2000 });
        this.pendingSell.add(mint);
      }
    }

    // Entries: best-scoring touched curves only, at most 2 new buys per batch.
    const elapsed = slot - (this.firstSlot ?? slot);
    const relax = relaxLevel(elapsed, this.bought.size);
    const openCount = new Set([...this.positions.keys(), ...this.pendingBuy]).size;
    let slotsFree = Math.min(this.maxOpen, 3) - openCount; // hold at most 3 at once
    if (this.bought.size < MAX_DISTINCT && slotsFree > 0 && this.cash > LAMPORTS) {
      const cands: { mint: string; score: number; size: bigint }[] = [];
      for (const mint of touched) {
        if (this.bought.has(mint) || this.positions.has(mint) || this.pendingBuy.has(mint)) continue;
        const lastTry = this.attemptedAt.get(mint);
        if (lastTry !== undefined && slot - lastTry < 80) continue;
        const c = this.curves.get(mint)!;
        const sig = scoreEntry(c, slot, relax);
        if (!sig.ok) continue;
        const size = positionSize(c.realQuote, this.cash);
        if (size === 0n) continue;
        cands.push({ mint, score: sig.score, size });
      }
      cands.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      let buys = 0;
      for (const cand of cands) {
        if (buys >= 2 || slotsFree <= 0 || orders.length >= this.maxOrders) break;
        orders.push({ side: 'buy', client_id: this.oid(), mint: cand.mint, quote_lamports: cand.size.toString(), max_slippage_bps: 600 });
        this.pendingBuy.add(cand.mint);
        this.attemptedAt.set(cand.mint, slot);
        buys += 1; slotsFree -= 1;
      }
    }
    // Prune stale curves to bound memory on long windows.
    if (this.curves.size > 6000) {
      for (const [mint, c] of this.curves) {
        if (this.curves.size <= 5000) break;
        if (!this.positions.has(mint) && slot - c.lastSlot > 3000) this.curves.delete(mint);
      }
    }
    return orders;
  }
}

export async function main(): Promise<void> {
  const bot = new Bot();
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.trim()) continue;
    const m = JSON.parse(line);
    if (m.type === 'hello') bot.onHello(m);
    else if (m.type === 'batch') {
      const orders = bot.onBatch(m);
      process.stdout.write(JSON.stringify({ type: 'reply', seq: m.seq, orders }) + '\n');
    } else if (m.type === 'done') break;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
