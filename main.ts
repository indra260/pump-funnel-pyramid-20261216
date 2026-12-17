// Pump.fun 6H paper sprint bot, written for this entry.
//
// Thesis: most fresh curves die quietly, a few run hard. Probe only coins
// whose early buy flow is already broad and heavy, judge the probe quickly
// and cut anything that does not follow through, then pyramid into the
// survivors with a trailing stop and no fixed take-profit, so the right
// tail pays for a tightly capped funnel of small losses.
//
// Deterministic: no clock, no randomness, no environment reads. All state
// comes from the harness batches, processed in arrival order.

import { createInterface } from 'node:readline';

const LAMPORTS = 1_000_000_000;

// Funnel gate: a coin must show broad, heavy, still-accelerating buy flow
// before it earns a probe. Sell pressure must stay a minority of flow.
const GATE = {
  minTrades: 24,
  minBuyers: 16,
  minBuySol: 11,
  recentWindowSlots: 160,
  minRecentBuySol: 2.5,
  maxSellShare: 0.45,
  maxAgeSlots: 6000,
};
const PROBE_SOL = 0.015;
const MAX_PROBES = 36;
// Judge: a probe that has not gained this much within the window is cut.
const JUDGE_SLOTS = 60;
const JUDGE_MIN_GAIN = 0.05;
const STOP_LOSS = -0.28;
// Pyramid ladder: [gain threshold, add size in SOL], each rung once.
const LADDER: Array<[number, number]> = [
  [0.25, 0.03],
  [0.6, 0.05],
  [1.2, 0.08],
];
// Trailing stop arms once peak gain passes the first rung; the trail
// widens a little for very large runners so noise does not shake us out.
const TRAIL_ARM_GAIN = 0.25;
const TRAIL_PCT = 0.25;
const TRAIL_PCT_BIG = 0.24;
const TRAIL_BIG_GAIN = 1.0;
const MAX_HOLD_SLOTS = 20000;
const SLIPPAGE_BPS = 800;

interface Coin {
  createdSlot: number;
  trades: number;
  buyers: Set<string>;
  buySol: number;
  sellSol: number;
  recent: Array<[number, number]>; // [slot, buy SOL]
  virtualQuote: number;
  virtualToken: number;
  realQuote: number;
  complete: boolean;
  probed: boolean;
  closed: boolean;
}

interface Held {
  entrySlot: number;
  peakPrice: number;
  entryPrice: number;
  rungsUsed: number;
  judged: boolean;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const pendingBuy = new Set<string>();
const pendingSell = new Set<string>();
let probesSent = 0;
let maxOpen = 5;
let maxOrderBps = 100;
let orderSeq = 0;

function coinOf(mint: string, slot: number): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      createdSlot: slot,
      trades: 0,
      buyers: new Set(),
      buySol: 0,
      sellSol: 0,
      recent: [],
      virtualQuote: 0,
      virtualToken: 0,
      realQuote: 0,
      complete: false,
      probed: false,
      closed: false,
    };
    coins.set(mint, c);
  }
  return c;
}

function price(c: Coin): number {
  return c.virtualToken > 0 ? c.virtualQuote / c.virtualToken : 0;
}

function recentBuySol(c: Coin, slot: number): number {
  let sum = 0;
  for (const [s, v] of c.recent) if (slot - s <= GATE.recentWindowSlots) sum += v;
  return sum;
}

function passesGate(c: Coin, slot: number): boolean {
  if (c.complete || c.probed || c.closed) return false;
  if (slot - c.createdSlot > GATE.maxAgeSlots) return false;
  if (c.trades < GATE.minTrades) return false;
  if (c.buyers.size < GATE.minBuyers) return false;
  if (c.buySol < GATE.minBuySol) return false;
  if (c.sellSol > GATE.maxSellShare * c.buySol) return false;
  if (recentBuySol(c, slot) < GATE.minRecentBuySol) return false;
  return true;
}

type Order = Record<string, unknown>;

function buyOrder(mint: string, sol: number): Order {
  orderSeq += 1;
  pendingBuy.add(mint);
  return {
    side: 'buy',
    client_id: `b${orderSeq}`,
    mint,
    quote_lamports: String(Math.round(sol * LAMPORTS)),
    max_slippage_bps: SLIPPAGE_BPS,
  };
}

function sellOrder(mint: string, tokens: string): Order {
  orderSeq += 1;
  pendingSell.add(mint);
  return {
    side: 'sell',
    client_id: `s${orderSeq}`,
    mint,
    token_amount: tokens,
    max_slippage_bps: SLIPPAGE_BPS,
  };
}

function onBatch(batch: any): Order[] {
  const slot: number = batch.slot;
  const orders: Order[] = [];

  for (const f of batch.fills ?? []) {
    if (f.side === 'buy') pendingBuy.delete(f.mint);
    else pendingSell.delete(f.mint);
    if (f.side === 'sell' && f.status === 'filled') {
      const c = coins.get(f.mint);
      if (c) c.closed = true;
      held.delete(f.mint);
    }
  }
  for (const m of batch.marks ?? []) {
    const c = coinOf(m.mint, slot);
    c.virtualQuote = Number(BigInt(m.virtual_quote_reserves)) / LAMPORTS;
    c.virtualToken = Number(BigInt(m.virtual_token_reserves));
    c.realQuote = Number(BigInt(m.real_quote_reserves)) / LAMPORTS;
  }
  for (const e of batch.events ?? []) {
    const c = coinOf(e.mint, e.slot ?? slot);
    if (e.event === 'CreateEvent') {
      c.createdSlot = e.slot ?? slot;
      c.virtualQuote = Number(BigInt(e.virtual_quote_reserves)) / LAMPORTS;
      c.virtualToken = Number(BigInt(e.virtual_token_reserves));
      c.realQuote = 0;
    } else if (e.event === 'TradeEvent') {
      c.trades += 1;
      const sol = Number(BigInt(e.quote_amount ?? e.sol_amount)) / LAMPORTS;
      if (e.is_buy) {
        c.buyers.add(e.user);
        c.buySol += sol;
        c.recent.push([e.slot ?? slot, sol]);
        if (c.recent.length > 400) c.recent.splice(0, c.recent.length - 400);
      } else {
        c.sellSol += sol;
      }
      c.virtualQuote = Number(BigInt(e.virtual_quote_reserves)) / LAMPORTS;
      c.virtualToken = Number(BigInt(e.virtual_token_reserves));
      c.realQuote = Number(BigInt(e.real_quote_reserves)) / LAMPORTS;
    } else if (e.event === 'CompleteEvent') {
      c.complete = true;
    }
  }

  const positions: any[] = batch.account?.positions ?? [];
  const posByMint = new Map<string, any>();
  for (const p of positions) posByMint.set(p.mint, p);

  // Manage open positions first: judge, stop, trail, pyramid.
  for (const p of positions) {
    const mint: string = p.mint;
    const c = coins.get(mint);
    if (!c || c.complete || pendingSell.has(mint)) continue;
    let h = held.get(mint);
    if (!h) {
      h = { entrySlot: slot, peakPrice: price(c), entryPrice: price(c), rungsUsed: 0, judged: false };
      held.set(mint, h);
    }
    const tokens = Number(BigInt(p.token_amount));
    const cost = Number(BigInt(p.cost_lamports)) / LAMPORTS;
    const value = tokens * price(c);
    if (cost <= 0 || value <= 0) continue;
    const gain = price(c) / h.entryPrice - 1;
    if (price(c) > h.peakPrice) h.peakPrice = price(c);
    const peakGain = h.peakPrice / h.entryPrice - 1;

    const age = slot - h.entrySlot;
    let exit = false;
    if (gain <= STOP_LOSS) exit = true;
    else if (!h.judged && age >= JUDGE_SLOTS) {
      h.judged = true;
      if (gain < JUDGE_MIN_GAIN) exit = true;
    } else if (peakGain >= TRAIL_ARM_GAIN) {
      const trail = peakGain >= TRAIL_BIG_GAIN ? TRAIL_PCT_BIG : TRAIL_PCT;
      if (price(c) <= h.peakPrice * (1 - trail)) exit = true;
    }
    if (age >= MAX_HOLD_SLOTS) exit = true;

    if (exit) {
      orders.push(sellOrder(mint, String(p.token_amount)));
      continue;
    }
    // Pyramid: add on strength while flow is still arriving.
    if (h.rungsUsed < LADDER.length && !pendingBuy.has(mint)) {
      const [threshold, addSol] = LADDER[h.rungsUsed];
      const capSol = (c.realQuote * maxOrderBps) / 10000;
      if (gain >= threshold && recentBuySol(c, slot) >= 0.8 && capSol >= 0.01) {
        orders.push(buyOrder(mint, Math.min(addSol, capSol * 0.9)));
        h.rungsUsed += 1;
      }
    }
  }

  // New probes, strongest recent flow first, within position/probe caps.
  const committed = new Set<string>([...posByMint.keys(), ...pendingBuy]);
  if (probesSent < MAX_PROBES && committed.size < maxOpen) {
    const candidates: Array<[number, string]> = [];
    for (const [mint, c] of coins) {
      if (committed.has(mint)) continue;
      if (passesGate(c, slot)) candidates.push([recentBuySol(c, slot), mint]);
    }
    candidates.sort((a, b) => b[0] - a[0] || (a[1] < b[1] ? -1 : 1));
    for (const [, mint] of candidates) {
      if (probesSent >= MAX_PROBES || committed.size >= maxOpen) break;
      const c = coins.get(mint)!;
      const capSol = (c.realQuote * maxOrderBps) / 10000;
      if (capSol < PROBE_SOL * 0.8) continue;
      c.probed = true;
      probesSent += 1;
      committed.add(mint);
      orders.push(buyOrder(mint, Math.min(PROBE_SOL, capSol * 0.9)));
    }
  }

  return orders.slice(0, 20);
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === 'hello') {
    maxOpen = msg.caps?.max_open_positions ?? maxOpen;
    maxOrderBps = msg.caps?.max_order_bps_of_real_reserve ?? maxOrderBps;
    return;
  }
  if (msg.type === 'batch') {
    const orders = onBatch(msg);
    process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
  }
});
