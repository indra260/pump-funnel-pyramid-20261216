// Pump Funnel Pyramid — 6h pump.fun paper sprint, net PnL in SOL.
//
// Thesis: in a 6-hour pump.fun window almost every coin bleeds, and the
// money is in the rare right tail. So this bot probes a few dozen fresh
// coins with a tiny 0.015 SOL ticket once real buy flow shows up (many
// unique buyers, buy-dominated volume, reserves actually growing), cuts
// probes that do not follow through within seconds, and pyramids only
// into coins that are already winning: adds at +25%, +60% and +120%
// versus entry, each capped by the harness size limit. There is no fixed
// take-profit — winners are held under a trailing stop that tightens as
// the peak grows, so a mooner is ridden rather than clipped, while the
// bleed from the dozens of dead probes stays bounded by their size.
//
// Deterministic: decisions use only harness events, marks and account
// state. No clock, no randomness, no network, no dependencies.

import { createInterface } from 'node:readline';

const SOL = 1_000_000_000;
const PROBE_SOL = 0.015; // funnel ticket; round-trip minimum is 0.01
const ADDS = [ // [gain vs entry that unlocks the add, add size in SOL]
  [0.2, 0.12],
  [0.5, 0.3],
  [1.0, 0.5],
] as const;
const PROBE_JUDGE_SLOTS = 60; // ~25 seconds to prove follow-through
const PROBE_MIN_GAIN = 0.05; // probes below this at judging time are cut
const HARD_STOP = -0.28; // any position down this much is sold outright
const MAX_HOLD_SLOTS = 9000; // ~1 hour; after this the trail tightens hard
const BUY_SLIP_BPS = 1500;
const SELL_SLIP_BPS = 2500;

type Flow = { slot: number; buy: number; sell: number };
type Coin = {
  mint: string;
  createdSlot: number | null;
  firstSlot: number;
  trades: number;
  buys: number;
  sells: number;
  buySol: number;
  sellSol: number;
  buyers: Set<string>;
  firstPrice: number;
  price: number;
  realQuote: number; // lamports
  complete: boolean;
  flow: Flow[];
};
type Pos = {
  tokens: bigint;
  cost: number; // lamports
  entrySlot: number;
  stage: number; // pyramid adds already made
  peakGain: number;
  lastAddSlot: number;
};

const coins = new Map<string, Coin>();
const positions = new Map<string, Pos>();
const pending = new Map<string, { mint: string; side: string }>();
const probed = new Set<string>();
let cash = 0;
let maxOpen = 5;
let maxOrderBps = 100;
let firstSlot: number | null = null;
let orderSeq = 0;

function coin(mint: string, slot: number): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      mint, createdSlot: null, firstSlot: slot, trades: 0, buys: 0, sells: 0,
      buySol: 0, sellSol: 0, buyers: new Set(), firstPrice: 0, price: 0,
      realQuote: 0, complete: false, flow: [],
    };
    coins.set(mint, c);
  }
  return c;
}

function recentFlow(c: Coin, slot: number, window: number): { buy: number; sell: number } {
  let buy = 0;
  let sell = 0;
  for (const f of c.flow) {
    if (slot - f.slot <= window) { buy += f.buy; sell += f.sell; }
  }
  return { buy, sell };
}

function maxBuy(c: Coin): number {
  if (c.complete) return 0;
  return Math.floor((c.realQuote * maxOrderBps) / 10_000);
}

type Order = Record<string, unknown>;
function buyOrder(c: Coin, solAmount: number, orders: Order[]): boolean {
  const want = Math.floor(solAmount * SOL);
  const cap = maxBuy(c);
  const amount = Math.min(want, cap, Math.floor(cash * 0.98));
  if (amount < 0.012 * SOL) return false; // keep round trips above 0.01
  const id = `p${++orderSeq}`;
  orders.push({
    side: 'buy', client_id: id, mint: c.mint,
    quote_lamports: String(amount), max_slippage_bps: BUY_SLIP_BPS,
  });
  pending.set(id, { mint: c.mint, side: 'buy' });
  cash -= amount;
  return true;
}

function sellAll(c: Coin, pos: Pos, orders: Order[]): void {
  const id = `p${++orderSeq}`;
  orders.push({
    side: 'sell', client_id: id, mint: c.mint,
    token_amount: pos.tokens.toString(), max_slippage_bps: SELL_SLIP_BPS,
  });
  pending.set(id, { mint: c.mint, side: 'sell' });
}

function pendingOn(mint: string): boolean {
  for (const p of pending.values()) if (p.mint === mint) return true;
  return false;
}

// Entry gate. Thresholds relax as the window ages if the funnel is behind
// the 20-mint guardrail pace, so a quiet window still gets its probes.
function probeWorthy(c: Coin, slot: number): boolean {
  if (c.complete || probed.has(c.mint) || positions.has(c.mint)) return false;
  const age = slot - (c.createdSlot ?? c.firstSlot);
  if (age < 3 || age > 1200) return false;
  if (probed.size >= 36) return false; // funnel cap: quality over churn
  const elapsed = firstSlot === null ? 0 : slot - firstSlot;
  const behind = probed.size < 25 && elapsed > 18_000;
  const desperate = probed.size < 22 && elapsed > 34_000;
  const minTrades = desperate ? 6 : behind ? 11 : 16;
  const minBuyers = desperate ? 5 : behind ? 8 : 12;
  const minBuySol = desperate ? 2 : behind ? 4.5 : 8;
  const minShare = desperate ? 0.58 : behind ? 0.65 : 0.7;
  if (c.trades < minTrades || c.buyers.size < minBuyers) return false;
  if (c.buySol < minBuySol * SOL) return false;
  const share = c.buySol / Math.max(1, c.buySol + c.sellSol);
  if (share < minShare) return false;
  if (c.realQuote < 4 * SOL || c.realQuote > 45 * SOL) return false;
  if (c.firstPrice > 0) {
    const run = c.price / c.firstPrice;
    if (run < 1.2 || run > 3) return false; // moving, but not already gone
  }
  const recent = recentFlow(c, slot, 160);
  if (recent.buy < 1.8 * SOL || recent.sell > 0.45 * recent.buy) return false;
  return true;
}

function decide(slot: number): Order[] {
  const orders: Order[] = [];

  // Manage open positions first: stops, probe judging, pyramid, trail.
  for (const [mint, pos] of positions) {
    const c = coins.get(mint);
    if (!c || pos.tokens <= 0n || pendingOn(mint)) continue;
    const value = Number(pos.tokens) * c.price; // lamports, price is lamports/token
    const gain = pos.cost > 0 ? value / pos.cost - 1 : 0;
    if (gain > pos.peakGain) pos.peakGain = gain;
    const held = slot - pos.entrySlot;

    const trail = pos.peakGain >= 1.5 ? 0.5 : pos.peakGain >= 0.5 ? 0.42 : pos.peakGain >= 0.25 ? 0.34 : 0;
    const trailHit = trail > 0 && gain < (1 + pos.peakGain) * (1 - trail) - 1;
    const stale = held > MAX_HOLD_SLOTS && gain < 0.1;
    const probeDead = pos.stage === 0 && held >= PROBE_JUDGE_SLOTS && gain < PROBE_MIN_GAIN;
    const flow = recentFlow(c, slot, 120);
    const dumped = held > 40 && flow.sell > 2.2 * Math.max(flow.buy, 0.2 * SOL) && gain < 0.3;

    if (c.complete || gain <= HARD_STOP || trailHit || stale || probeDead || dumped) {
      sellAll(c, pos, orders);
      continue;
    }
    // Pyramid: only into proven winners, spaced out, flow still alive.
    if (pos.stage < ADDS.length && slot - pos.lastAddSlot >= 35) {
      const [need, size] = ADDS[pos.stage];
      if (gain >= need && flow.buy > flow.sell) {
        if (buyOrder(c, size, orders)) {
          pos.stage += 1;
          pos.lastAddSlot = slot;
        }
      }
    }
  }

  // Fill free slots with the strongest fresh probes available.
  const committed = new Set<string>(positions.keys());
  for (const p of pending.values()) if (p.side === 'buy') committed.add(p.mint);
  if (committed.size < maxOpen && orders.length < 14) {
    const candidates = [...coins.values()]
      .filter((c) => probeWorthy(c, slot) && !pendingOn(c.mint))
      .sort((a, b) => {
        const score = (c: Coin) => c.buyers.size * 2 + Math.min(20, c.buySol / SOL) + c.trades * 0.1;
        return score(b) - score(a) || (a.mint < b.mint ? -1 : 1);
      });
    for (const c of candidates) {
      if (committed.size >= maxOpen || orders.length >= 14) break;
      if (buyOrder(c, PROBE_SOL, orders)) {
        probed.add(c.mint);
        committed.add(c.mint);
        if (!positions.has(c.mint)) {
          positions.set(c.mint, {
            tokens: 0n, cost: 0, entrySlot: slot, stage: 0, peakGain: 0, lastAddSlot: slot,
          });
        }
      }
    }
  }
  return orders.slice(0, 16);
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  if (!line.trim()) continue;
  const msg = JSON.parse(line);
  if (msg.type === 'hello') {
    cash = Number(msg.capital.lamports);
    maxOpen = msg.caps.max_open_positions;
    maxOrderBps = msg.caps.max_order_bps_of_real_reserve;
  } else if (msg.type === 'batch') {
    const slot: number = msg.slot;
    if (firstSlot === null) firstSlot = slot;
    for (const f of msg.fills) pending.delete(f.client_id);
    cash = Number(msg.account.cash_lamports);
    const seen = new Set<string>();
    for (const p of msg.account.positions) {
      const tokens = BigInt(p.token_amount);
      if (tokens <= 0n) continue;
      seen.add(p.mint);
      const pos = positions.get(p.mint) ?? {
        tokens: 0n, cost: 0, entrySlot: slot, stage: 0, peakGain: 0, lastAddSlot: slot,
      };
      pos.tokens = tokens;
      pos.cost = Number(p.cost_lamports);
      positions.set(p.mint, pos);
    }
    for (const mint of [...positions.keys()]) {
      if (!seen.has(mint) && !pendingOn(mint)) positions.delete(mint);
    }
    for (const m of msg.marks) {
      const c = coin(m.mint, slot);
      const vt = Number(m.virtual_token_reserves);
      const vq = Number(m.virtual_quote_reserves);
      if (vt > 0) c.price = vq / vt;
      c.realQuote = Number(m.real_quote_reserves);
    }
    for (const e of msg.events) {
      const c = coin(e.mint, e.slot);
      if (e.event === 'CreateEvent') {
        c.createdSlot = e.slot;
        const vt = Number(e.virtual_token_reserves);
        const vq = Number(e.virtual_quote_reserves);
        if (vt > 0) { c.price = vq / vt; if (c.firstPrice === 0) c.firstPrice = c.price; }
      } else if (e.event === 'TradeEvent') {
        const vt = Number(e.virtual_token_reserves);
        const vq = Number(e.virtual_quote_reserves);
        if (vt > 0) { c.price = vq / vt; if (c.firstPrice === 0) c.firstPrice = c.price; }
        c.realQuote = Number(e.real_quote_reserves);
        const sol = Number(e.sol_amount);
        c.trades += 1;
        if (e.is_buy) {
          c.buys += 1; c.buySol += sol; c.buyers.add(e.user);
          c.flow.push({ slot: e.slot, buy: sol, sell: 0 });
        } else {
          c.sells += 1; c.sellSol += sol;
          c.flow.push({ slot: e.slot, buy: 0, sell: sol });
        }
        if (c.flow.length > 400) c.flow = c.flow.filter((f) => slot - f.slot <= 600);
      } else if (e.event === 'CompleteEvent') {
        c.complete = true;
      }
    }
    const orders = decide(slot);
    process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
  } else if (msg.type === 'done') {
    break;
  }
}
