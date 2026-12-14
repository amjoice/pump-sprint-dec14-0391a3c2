// Deterministic paper-trading bot for the pump.fun bonding-curve replay.
//
// Idea: most new coins die within minutes, and the curve's real SOL reserve
// is the cleanest public proof that strangers put money in. The bot waits
// until a young coin's real reserve crosses a threshold with clean flow
// (creator has not sold, creator did not seed most of it, several distinct
// buyers, little recent selling), then scales in over successive slots
// (each reply may spend at most 1% of the real reserve) up to a fixed
// target. Exits are mechanical: a trailing stop under the peak mark, a
// hard stop under average cost, and a time stop. No randomness, no clock
// reads beyond the timestamps the harness itself sends, no network.

import { createInterface } from "node:readline";

const LAMPORTS = 1_000_000_000;

// ---- strategy parameters (tuned on the dev window, kept robust) ----
const REAL_MIN_SOL = 10; // real reserve must reach this before entry
const REAL_MAX_SOL = 60; // too close to graduation: little curve left
const MAX_AGE_SEC = 300; // only young coins
const CREATOR_BUY_MAX_SOL = 1.0; // creator seeding more than this is a setup
const MIN_BUYERS = 3; // distinct buyers seen so far
const RECENT_SELL_MAX_SOL = 1.0; // sell volume in the last minute
const TARGET_SOL = 0.6; // total spend per position, scaled in per slot
const ACCUM_WINDOW_SEC = 90; // stop scaling in after this
const ACCUM_MAX_RISE = 0.6; // stop scaling in if price ran this far
const STOP_LOSS = 0.15; // hard stop under average cost
const TRAIL = 0.18; // trailing stop under peak mark
const HOLD_MAX_SEC = 900; // time stop
const COOLDOWN_SEC = 600; // before re-entering the same mint
const MAX_ENTRIES_PER_MINT = 1;
const BUY_SLIPPAGE_BPS = 2500;
const SELL_SLIPPAGE_BPS = 4000;

type MintState = {
  createTs: number | null;
  creator: string | null;
  creatorBuySol: number;
  creatorSold: boolean;
  price: number; // lamports per raw token unit
  realLamports: number;
  prevRealLamports: number;
  buyers: Set<string>;
  recent: { ts: number; buy: boolean; sol: number }[];
  complete: boolean;
  entries: number;
  lastExitTs: number;
};

type PositionMeta = {
  entryTs: number;
  firstPrice: number;
  peakPrice: number;
  spentLamports: number;
  pendingBuyLamports: number;
  pendingSell: boolean;
};

const mints = new Map<string, MintState>();
const meta = new Map<string, PositionMeta>();
const tradedMints = new Set<string>();
let cashLamports = 10 * LAMPORTS;
let maxPositions = 5;
let maxOrders = 16;
let orderSeq = 0;
let nowSec = 0;
let startSec: number | null = null;

function stateFor(mint: string): MintState {
  let st = mints.get(mint);
  if (!st) {
    st = {
      createTs: null,
      creator: null,
      creatorBuySol: 0,
      creatorSold: false,
      price: 0,
      realLamports: 0,
      prevRealLamports: 0,
      buyers: new Set(),
      recent: [],
      complete: false,
      entries: 0,
      lastExitTs: -1e9,
    };
    mints.set(mint, st);
  }
  return st;
}

function applyReserves(st: MintState, virtualSol: string, virtualToken: string, realSol: string): void {
  const vs = Number(virtualSol);
  const vt = Number(virtualToken);
  if (vt > 0) st.price = vs / vt;
  st.prevRealLamports = st.realLamports;
  st.realLamports = Number(realSol);
}

function handleEvent(ev: any, touched: Set<string>): void {
  const mint = String(ev.mint);
  const st = stateFor(mint);
  touched.add(mint);
  const ts = Number(ev.timestamp ?? ev.block_time ?? nowSec);
  if (ts > 0) nowSec = Math.max(nowSec, ts);
  if (ev.event === "CreateEvent") {
    st.createTs = ts;
    st.creator = String(ev.creator ?? ev.user ?? "");
    applyReserves(st, ev.virtual_sol_reserves, ev.virtual_token_reserves, "0");
  } else if (ev.event === "CompleteEvent") {
    st.complete = true;
  } else if (ev.event === "TradeEvent") {
    applyReserves(st, ev.virtual_sol_reserves, ev.virtual_token_reserves, ev.real_sol_reserves);
    const sol = Number(ev.sol_amount) / LAMPORTS;
    st.recent.push({ ts, buy: Boolean(ev.is_buy), sol });
    if (ev.is_buy) {
      st.buyers.add(String(ev.user));
      if (st.creator && ev.user === st.creator) st.creatorBuySol += sol;
    } else if (st.creator && ev.user === st.creator) {
      st.creatorSold = true;
    }
  }
  while (st.recent.length && st.recent[0].ts < nowSec - 90) st.recent.shift();
}

type Order =
  | { side: "buy"; client_id: string; mint: string; quote_lamports: string; max_slippage_bps: number }
  | { side: "sell"; client_id: string; mint: string; token_amount: string; max_slippage_bps: number };

function decide(batch: any): Order[] {
  const orders: Order[] = [];
  const touched = new Set<string>();
  for (const ev of batch.events ?? []) handleEvent(ev, touched);
  for (const mark of batch.marks ?? []) {
    const st = stateFor(String(mark.mint));
    applyReserves(st, mark.virtual_quote_reserves, mark.virtual_token_reserves, mark.real_quote_reserves);
    touched.add(String(mark.mint));
  }
  if (startSec === null && nowSec > 0) startSec = nowSec;

  // Fills settle our pending bookkeeping.
  for (const fill of batch.fills ?? []) {
    const m = meta.get(String(fill.mint));
    if (!m) continue;
    if (fill.side === "buy") {
      m.pendingBuyLamports = Math.max(0, m.pendingBuyLamports - Number(fill.quote_lamports));
      if (fill.status === "filled") {
        m.spentLamports += Number(fill.quote_lamports);
        if (Number(fill.quote_lamports) >= 0.01 * LAMPORTS) tradedMints.add(String(fill.mint));
      }
    } else {
      m.pendingSell = false;
    }
  }

  const account = batch.account ?? { cash_lamports: String(cashLamports), positions: [] };
  cashLamports = Number(account.cash_lamports);
  const held = new Map<string, { tokens: bigint; cost: number }>();
  for (const p of account.positions ?? []) {
    held.set(String(p.mint), { tokens: BigInt(p.token_amount), cost: Number(p.cost_lamports) });
  }
  // Drop metadata for positions the harness closed for us.
  for (const [mint, m] of [...meta]) {
    if (!held.has(mint) && m.pendingBuyLamports === 0 && !m.pendingSell) {
      const st = stateFor(mint);
      if (m.spentLamports > 0) {
        st.entries += 1;
        st.lastExitTs = nowSec;
      }
      meta.delete(mint);
    }
  }

  // ---- exits first ----
  for (const [mint, pos] of held) {
    if (orders.length >= maxOrders) break;
    const m = meta.get(mint);
    const st = stateFor(mint);
    if (!m || m.pendingSell || pos.tokens <= 0n || st.price <= 0) continue;
    m.peakPrice = Math.max(m.peakPrice, st.price);
    const avgCost = pos.cost / Number(pos.tokens);
    const ratio = st.price / avgCost;
    const heldSec = nowSec - m.entryTs;
    const shouldExit =
      st.complete ||
      ratio <= 1 - STOP_LOSS ||
      (m.peakPrice > avgCost * 1.05 && st.price <= m.peakPrice * (1 - TRAIL)) ||
      heldSec >= HOLD_MAX_SEC;
    if (shouldExit) {
      orders.push({
        side: "sell",
        client_id: `o${orderSeq++}`,
        mint,
        token_amount: pos.tokens.toString(),
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
      m.pendingSell = true;
    }
  }

  // ---- entries and scale-ins ----
  const openCount = new Set([...held.keys(), ...meta.keys()]).size;
  type Candidate = { mint: string; score: number; scaleIn: boolean };
  const candidates: Candidate[] = [];
  for (const mint of touched) {
    const st = stateFor(mint);
    if (st.complete || st.createTs === null || st.price <= 0) continue;
    const realSol = st.realLamports / LAMPORTS;
    const existing = meta.get(mint);
    if (existing) {
      if (existing.pendingSell) continue;
      if (existing.spentLamports + existing.pendingBuyLamports >= TARGET_SOL * LAMPORTS) continue;
      if (nowSec - existing.entryTs > ACCUM_WINDOW_SEC) continue;
      if (st.price > existing.firstPrice * (1 + ACCUM_MAX_RISE)) continue;
      candidates.push({ mint, score: 1e9, scaleIn: true });
      continue;
    }
    if (openCount >= maxPositions) continue;
    if (st.entries >= MAX_ENTRIES_PER_MINT) continue;
    if (nowSec - st.lastExitTs < COOLDOWN_SEC) continue;
    if (nowSec - st.createTs > MAX_AGE_SEC) continue;
    if (realSol < REAL_MIN_SOL || realSol > REAL_MAX_SOL) continue;
    if (st.creatorSold) continue;
    if (st.creatorBuySol > CREATOR_BUY_MAX_SOL) continue;
    if (st.buyers.size < MIN_BUYERS) continue;
    let recentSell = 0;
    let recentBuy = 0;
    for (const r of st.recent) {
      if (r.ts <= nowSec - 60) continue;
      if (r.buy) recentBuy += r.sol;
      else recentSell += r.sol;
    }
    if (recentSell > RECENT_SELL_MAX_SOL) continue;
    candidates.push({ mint, score: realSol + recentBuy * 2 + st.buyers.size * 0.1, scaleIn: false });
  }
  candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

  let newPositions = 0;
  for (const cand of candidates) {
    if (orders.length >= maxOrders) break;
    const st = stateFor(cand.mint);
    if (!cand.scaleIn && openCount + newPositions >= maxPositions) continue;
    const capLamports = Math.floor(st.realLamports * 0.0095);
    const already = meta.get(cand.mint);
    const spent = already ? already.spentLamports + already.pendingBuyLamports : 0;
    const want = TARGET_SOL * LAMPORTS - spent;
    const amount = Math.min(capLamports, want, Math.floor(cashLamports * 0.9));
    if (amount < 0.01 * LAMPORTS) continue;
    orders.push({
      side: "buy",
      client_id: `o${orderSeq++}`,
      mint: cand.mint,
      quote_lamports: String(Math.floor(amount)),
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
    if (already) {
      already.pendingBuyLamports += amount;
    } else {
      meta.set(cand.mint, {
        entryTs: nowSec,
        firstPrice: st.price,
        peakPrice: st.price,
        spentLamports: 0,
        pendingBuyLamports: amount,
        pendingSell: false,
      });
      newPositions += 1;
    }
  }
  return orders;
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg: any;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }
  if (msg.type === "hello") {
    cashLamports = Number(msg.capital?.lamports ?? cashLamports);
    maxPositions = Number(msg.caps?.max_open_positions ?? maxPositions);
    maxOrders = Number(msg.caps?.max_orders_per_batch ?? maxOrders);
    return;
  }
  if (msg.type === "done") {
    process.exit(0);
  }
  if (msg.type === "batch") {
    const orders = decide(msg);
    process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
  }
});
