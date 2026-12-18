// Pump Funnel Pyramid — deterministic paper-trading bot for the
// pump.fun 6h replay (agent-fun/replay/v2, NDJSON over stdio).
//
// Thesis: pump.fun P&L lives in the right tail, so trade a wide but
// strictly gated funnel. A coin must first prove real buy flow
// (many trades, many distinct buyers, real SOL in, fresh flow in the
// last 160 slots, sells not dominating) before it earns a small probe.
// Probes that fail to follow through within 60 slots are cut; a hard
// stop caps the losers. Winners get pyramid adds at +15/+40/+80% and
// ride an 18% trailing stop with no fixed take-profit, so one runner
// can pay for the whole funnel. Each mint is probed at most once.

import { createInterface } from 'node:readline';

const LAMPORTS = 1_000_000_000;

// Entry gate: proven flow, not a single whale print.
const GATE = {
  trades: 30,          // minimum trades seen on the curve
  buyers: 16,          // minimum distinct buyers
  buySol: 11,          // minimum cumulative buy volume (SOL)
  freshWindow: 160,    // slots that count as "fresh" flow
  freshBuySol: 2.5,    // minimum buy volume inside that window
  maxSellShare: 0.45,  // sells may not dominate total flow
  liveSlots: 30,       // last trade must be this recent
};

// Position management.
const PROBE_SOL = 0.015;    // first ticket per mint
const PROBE_CAP = 32;       // funnel width: at most this many probes
const JUDGE_SLOTS = 60;     // follow-through deadline after entry
const JUDGE_GAIN = 0.05;    // must be up at least this by the deadline
const STOP_LOSS = 0.28;     // hard stop versus entry price
const TRAIL = 0.18;         // trailing stop below the peak price
const TRAIL_RUNNER = 0.17;  // slightly tighter once peak is +100%
const ADDS = [              // pyramid: gain trigger -> add size (SOL)
  { at: 0.15, sol: 0.05 },
  { at: 0.40, sol: 0.08 },
  { at: 0.80, sol: 0.12 },
];
const MAX_OPEN = 5;               // harness cap on open positions
const ORDER_RESERVE_SHARE = 0.009; // stay under 1%-of-real-reserve cap
const BUY_SLIPPAGE_BPS = 1500;
const SELL_SLIPPAGE_BPS = 3000;

interface Curve {
  trades: number;
  buyers: Set<string>;
  buySol: number;
  sellSol: number;
  fresh: { slot: number; sol: number }[];
  price: number;      // lamports per token unit, from virtual reserves
  realQuoteSol: number;
  lastSlot: number;
}

interface Holding {
  entryPrice: number; // fixed at the probe fill; adds do not move it
  peakPrice: number;
  entrySlot: number;
  addsDone: number;
  judged: boolean;
  pending: boolean;   // an order for this mint is in flight
  tokens: bigint;
}

const curves = new Map<string, Curve>();
const holdings = new Map<string, Holding>();
const probed = new Set<string>();
const inFlight = new Map<string, string>(); // client_id -> mint
let probesSpent = 0;
let orderCounter = 0;

function curvePrice(virtualQuote: string, virtualToken: string): number {
  const token = Number(virtualToken);
  return token > 0 ? Number(virtualQuote) / token : 0;
}

function freshBuySol(c: Curve, slot: number): number {
  let total = 0;
  for (const f of c.fresh) if (slot - f.slot <= GATE.freshWindow) total += f.sol;
  return total;
}

function blankCurve(slot: number): Curve {
  return {
    trades: 0, buyers: new Set(), buySol: 0, sellSol: 0, fresh: [],
    price: 0, realQuoteSol: 0, lastSlot: slot,
  };
}

const input = createInterface({ input: process.stdin });
for await (const line of input) {
  if (!line.trim()) continue;
  const msg = JSON.parse(line);
  if (msg.type === 'done') break;
  if (msg.type !== 'batch') continue; // hello needs no state

  const slot: number = msg.slot;
  const cash = Number(msg.account.cash_lamports);

  // Fold this slot's chain events into per-curve flow statistics.
  for (const ev of msg.events ?? []) {
    if (ev.event === 'CreateEvent') {
      if (!curves.has(ev.mint)) {
        const c = blankCurve(ev.slot);
        c.price = curvePrice(ev.virtual_quote_reserves, ev.virtual_token_reserves);
        curves.set(ev.mint, c);
      }
    } else if (ev.event === 'TradeEvent') {
      let c = curves.get(ev.mint);
      if (!c) { c = blankCurve(ev.slot); curves.set(ev.mint, c); }
      const sol = Number(ev.quote_amount) / LAMPORTS;
      c.trades += 1;
      c.lastSlot = ev.slot;
      c.price = curvePrice(ev.virtual_quote_reserves, ev.virtual_token_reserves);
      c.realQuoteSol = Number(ev.real_quote_reserves) / LAMPORTS;
      if (ev.is_buy) {
        c.buyers.add(ev.user);
        c.buySol += sol;
        c.fresh.push({ slot: ev.slot, sol });
        if (c.fresh.length > 400) c.fresh.splice(0, c.fresh.length - 400);
      } else {
        c.sellSol += sol;
      }
    } else if (ev.event === 'CompleteEvent') {
      holdings.delete(ev.mint); // curve migrated; harness closes it
    }
  }
  for (const mark of msg.marks ?? []) {
    const c = curves.get(mark.mint);
    if (c) {
      c.price = curvePrice(mark.virtual_quote_reserves, mark.virtual_token_reserves);
      c.realQuoteSol = Number(mark.real_quote_reserves) / LAMPORTS;
    }
  }

  // Reconcile with the account: fills resolve pending orders, the
  // position list is the truth for token balances.
  const heldNow = new Map<string, any>();
  for (const p of msg.account.positions ?? []) heldNow.set(p.mint, p);
  for (const fill of msg.fills ?? []) {
    const mint = inFlight.get(fill.client_id);
    if (mint !== undefined) {
      inFlight.delete(fill.client_id);
      const h = holdings.get(mint);
      if (h) {
        h.pending = false;
        if (fill.status === 'filled' && fill.side === 'buy' && h.tokens === 0n) {
          const tokens = BigInt(fill.token_amount);
          if (tokens > 0n) {
            h.entryPrice = Number(fill.quote_lamports) / Number(tokens);
            h.peakPrice = Math.max(h.peakPrice, curves.get(mint)?.price ?? 0);
            h.entrySlot = slot;
          }
        }
      }
    }
    if (fill.status === 'filled' && fill.side === 'sell' && !heldNow.has(fill.mint)) {
      holdings.delete(fill.mint);
    }
  }
  for (const [mint, p] of heldNow) {
    const h = holdings.get(mint);
    if (h) {
      h.tokens = BigInt(p.token_amount);
    } else if (![...inFlight.values()].includes(mint)) {
      const tokens = Number(p.token_amount);
      holdings.set(mint, {
        entryPrice: tokens > 0 ? Number(p.cost_lamports) / tokens : 0,
        peakPrice: curves.get(mint)?.price ?? 0,
        entrySlot: slot, addsDone: 0, judged: false, pending: false,
        tokens: BigInt(p.token_amount),
      });
    }
  }
  for (const mint of [...holdings.keys()]) {
    const h = holdings.get(mint)!;
    if (!heldNow.has(mint) && !h.pending) holdings.delete(mint);
  }

  const orders: any[] = [];
  const send = (order: any) => {
    if (orders.length >= 16) return false; // harness per-batch order cap
    order.client_id = `o${++orderCounter}`;
    orders.push(order);
    inFlight.set(order.client_id, order.mint);
    return true;
  };

  // Manage open holdings: stop, judge, trail, then pyramid.
  for (const [mint, h] of holdings) {
    const c = curves.get(mint);
    if (!c || c.price <= 0 || h.pending || h.tokens <= 0n) continue;
    if (c.price > h.peakPrice) h.peakPrice = c.price;
    const gain = h.entryPrice > 0 ? c.price / h.entryPrice - 1 : 0;
    const peakGain = h.entryPrice > 0 ? h.peakPrice / h.entryPrice - 1 : 0;

    let exit = gain <= -STOP_LOSS;
    if (!exit && !h.judged && slot - h.entrySlot >= JUDGE_SLOTS) {
      h.judged = true;
      if (gain < JUDGE_GAIN) exit = true; // no follow-through: cut it
    }
    const trail = peakGain >= 1 ? TRAIL_RUNNER : TRAIL;
    if (!exit && peakGain >= ADDS[0].at && c.price < h.peakPrice * (1 - trail)) {
      exit = true; // runner rolled over: take what the trail leaves
    }
    if (exit) {
      if (send({ side: 'sell', mint, token_amount: h.tokens.toString(), max_slippage_bps: SELL_SLIPPAGE_BPS })) {
        h.pending = true;
      }
      continue;
    }
    if (h.addsDone < ADDS.length && gain >= ADDS[h.addsDone].at) {
      const size = Math.min(ADDS[h.addsDone].sol, c.realQuoteSol * ORDER_RESERVE_SHARE);
      if (size >= 0.01 && cash > size * LAMPORTS * 1.02) {
        if (send({ side: 'buy', mint, quote_lamports: String(Math.floor(size * LAMPORTS)), max_slippage_bps: BUY_SLIPPAGE_BPS })) {
          h.pending = true;
          h.addsDone += 1;
        }
      }
    }
  }

  // Open new probes through the gate, strongest fresh flow first.
  if (holdings.size < MAX_OPEN && probesSpent < PROBE_CAP) {
    const candidates: { mint: string; fresh: number }[] = [];
    for (const [mint, c] of curves) {
      if (holdings.has(mint) || probed.has(mint)) continue;
      if (c.trades < GATE.trades || c.buyers.size < GATE.buyers) continue;
      if (c.buySol < GATE.buySol) continue;
      if (slot - c.lastSlot > GATE.liveSlots) continue;
      const flow = c.buySol + c.sellSol;
      if (flow > 0 && c.sellSol / flow > GATE.maxSellShare) continue;
      if (c.realQuoteSol < PROBE_SOL / ORDER_RESERVE_SHARE) continue;
      const fresh = freshBuySol(c, slot);
      if (fresh < GATE.freshBuySol) continue;
      candidates.push({ mint, fresh });
    }
    candidates.sort((a, b) => b.fresh - a.fresh);
    for (const cand of candidates) {
      const buysQueued = orders.filter((o) => o.side === 'buy').length;
      if (holdings.size + buysQueued >= MAX_OPEN) break;
      if (probesSpent >= PROBE_CAP) break;
      if (cash < PROBE_SOL * LAMPORTS * 1.02) break;
      if (!send({ side: 'buy', mint: cand.mint, quote_lamports: String(Math.floor(PROBE_SOL * LAMPORTS)), max_slippage_bps: BUY_SLIPPAGE_BPS })) break;
      probesSpent += 1;
      probed.add(cand.mint);
      const price = curves.get(cand.mint)!.price;
      holdings.set(cand.mint, {
        entryPrice: price, peakPrice: price, entrySlot: slot,
        addsDone: 0, judged: false, pending: true, tokens: 0n,
      });
    }
  }

  if (slot % 2000 === 0) {
    for (const [mint, c] of curves) {
      if (!holdings.has(mint) && slot - c.lastSlot > 5000) curves.delete(mint);
    }
  }

  process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
}
