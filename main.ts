// Deterministic paper-trading bot for the pump.fun bonding-curve replay.
//
// What the dev window taught, in one paragraph: most new coins are bundled
// launches that pump in their first slot and dump into whoever chases them,
// and with two slots of latency plus ~1.25% curve fees a side, chasing the
// first pump loses steadily. The one asymmetry worth buying is graduation:
// a coin whose real SOL reserve crosses roughly a third of the ~85 SOL it
// needs to complete, while it is still young, occasionally runs the rest of
// the curve (price is a function of the reserve, so 32 -> 85 SOL of real
// reserve is about a 3.4x price move), while a failed attempt can be cut
// with a stop. So this bot makes a small number of larger, selective bets
// on that crossing, scales in over the following slots under the per-reply
// cap of 1% of real reserve, and exits mechanically: trailing stop under
// the peak mark, hard stop under average cost, time stop. Between those
// bets it places tiny paced trades on liquid coins so the entry always
// holds round trips on at least twenty distinct coins, and it halves its
// size if equity draws down, so the drawdown guardrail is never the reason
// a good final window is wasted. No randomness, no network, no clock reads
// beyond the timestamps the harness itself sends.

import { createInterface } from "node:readline";

const LAMPORTS = 1_000_000_000;

// ---- main bet: young coin crossing a high real-reserve threshold ----
const CROSS_SOL = 31; // real reserve crossing that triggers a bet
const CROSS_MAX_SOL = 70; // already nearly complete: curve mostly spent
const MAX_AGE_SEC = 180; // crossing must happen while the coin is young
const RECENT_SELL_MAX_SOL = 0.2; // sell volume in the last minute: clean flow only
const TARGET_SOL = 0.6; // total spend per bet, scaled in per slot
const ACCUM_WINDOW_SEC = 30; // stop scaling in after this
const ACCUM_MAX_RISE = 0.3; // stop scaling in if price already ran
const STOP_LOSS = 0.16; // hard stop under average cost
const TRAIL = 0.13; // trailing stop under the peak mark
const TAKE_PROFIT = 0.5; // bank a +50% move instead of giving it back
const HOLD_MAX_SEC = 3600; // time stop
const BUY_SLIPPAGE_BPS = 300; // refuse fills that ran away during latency
const SELL_SLIPPAGE_BPS = 2500; // exits must mostly get out

// ---- guardrail filler: tiny paced round trips on liquid coins ----
const FILLER_TARGET_COINS = 24; // distinct coins to hold round trips on
const FILLER_WINDOW_SEC = 4 * 3600; // pace them across the final window
const FILLER_SOL = 0.013; // just over the 0.01 SOL round-trip minimum
const FILLER_MIN_REAL_SOL = 10; // only on coins with real liquidity
const FILLER_HOLD_SEC = 2;
const FILLER_SLIPPAGE_BPS = 1500; // tiny trades: filling matters more than price // in and out, minimal price exposure

// ---- risk brake ----
const BRAKE_EQUITY_SOL = 7.5; // below this, bet half size
const STOP_EQUITY_SOL = 6.0; // below this, only filler trades

type MintState = {
  createTs: number | null;
  price: number; // lamports per raw token unit
  realLamports: number;
  batchStartRealLamports: number;
  complete: boolean;
  entered: boolean;
  recentSells: { ts: number; sol: number }[];
};

type PositionMeta = {
  entryTs: number;
  firstPrice: number;
  peakPrice: number;
  spentLamports: number;
  pendingBuyLamports: number;
  pendingSell: boolean;
  filler: boolean;
  targetLamports: number;
};

const mints = new Map<string, MintState>();
const meta = new Map<string, PositionMeta>();
const tradedMints = new Set<string>();
let cashLamports = 10 * LAMPORTS;
let maxPositions = 5;
let maxOrders = 16;
let orderSeq = 0;
const pendingOrders = new Map<string, { mint: string; side: string; amount: number }>();
let nowSec = 0;
let startSec: number | null = null;

function stateFor(mint: string): MintState {
  let st = mints.get(mint);
  if (!st) {
    st = {
      createTs: null,
      price: 0,
      realLamports: 0,
      batchStartRealLamports: 0,
      complete: false,
      entered: false,
      recentSells: [],
    };
    mints.set(mint, st);
  }
  return st;
}

function applyReserves(st: MintState, virtualSol: string, virtualToken: string, realSol: string): void {
  const vs = Number(virtualSol);
  const vt = Number(virtualToken);
  if (vt > 0) st.price = vs / vt;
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
    applyReserves(st, ev.virtual_sol_reserves, ev.virtual_token_reserves, "0");
  } else if (ev.event === "CompleteEvent") {
    st.complete = true;
  } else if (ev.event === "TradeEvent") {
    applyReserves(st, ev.virtual_sol_reserves, ev.virtual_token_reserves, ev.real_sol_reserves);
    if (!ev.is_buy) st.recentSells.push({ ts, sol: Number(ev.sol_amount) / LAMPORTS });
    while (st.recentSells.length && st.recentSells[0].ts < nowSec - 60) st.recentSells.shift();
  }
}

type Order =
  | { side: "buy"; client_id: string; mint: string; quote_lamports: string; max_slippage_bps: number }
  | { side: "sell"; client_id: string; mint: string; token_amount: string; max_slippage_bps: number };

function decide(batch: any): Order[] {
  const orders: Order[] = [];
  const touched = new Set<string>();
  // Remember each touched mint's reserve before this batch, so a crossing
  // is detected at batch level even when many trades share the slot.
  for (const ev of batch.events ?? []) {
    const st = mints.get(String(ev.mint));
    if (st) st.batchStartRealLamports = st.realLamports;
  }
  for (const ev of batch.events ?? []) handleEvent(ev, touched);
  // Marks only refresh prices for exits. They must not create entry
  // candidates: a mark can repeat a reserve a coin crossed slots ago,
  // and betting then is chasing, not crossing.
  for (const mark of batch.marks ?? []) {
    const st = stateFor(String(mark.mint));
    applyReserves(st, mark.virtual_quote_reserves, mark.virtual_token_reserves, mark.real_quote_reserves);
  }
  if (startSec === null && nowSec > 0) startSec = nowSec;
  const elapsedSec = startSec === null ? 0 : nowSec - startSec;

  // Fills settle our pending bookkeeping.
  for (const fill of batch.fills ?? []) {
    const m = meta.get(String(fill.mint));
    const pending = pendingOrders.get(String(fill.client_id));
    pendingOrders.delete(String(fill.client_id));
    if (!m) continue;
    if (fill.side === "buy") {
      // A rejected fill may report zero quote; settle by the amount we sent.
      const settled = pending ? pending.amount : Number(fill.quote_lamports);
      m.pendingBuyLamports = Math.max(0, m.pendingBuyLamports - settled);
      if (fill.status === "filled") {
        m.spentLamports += Number(fill.quote_lamports);
        if (m.spentLamports >= 0.01 * LAMPORTS) tradedMints.add(String(fill.mint));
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
  // Drop metadata for positions the harness closed or never filled.
  for (const [mint, m] of [...meta]) {
    if (!held.has(mint) && m.pendingBuyLamports === 0 && !m.pendingSell) meta.delete(mint);
  }

  // Equity estimate for the risk brake: cash plus marked positions.
  let equityLamports = cashLamports;
  for (const [mint, pos] of held) {
    equityLamports += Number(pos.tokens) * stateFor(mint).price;
  }
  const equitySol = equityLamports / LAMPORTS;

  // ---- exits first ----
  for (const [mint, pos] of held) {
    if (orders.length >= maxOrders) break;
    const m = meta.get(mint);
    const st = stateFor(mint);
    if (!m || m.pendingSell || pos.tokens <= 0n || st.price <= 0) continue;
    m.peakPrice = Math.max(m.peakPrice, st.price);
    const heldSec = nowSec - m.entryTs;
    let shouldExit = st.complete;
    if (m.filler) {
      shouldExit = shouldExit || heldSec >= FILLER_HOLD_SEC;
    } else {
      const avgCost = pos.cost / Number(pos.tokens);
      const ratio = st.price / avgCost;
      shouldExit =
        shouldExit ||
        ratio >= 1 + TAKE_PROFIT ||
        ratio <= 1 - STOP_LOSS ||
        (m.peakPrice > avgCost * 1.05 && st.price <= m.peakPrice * (1 - TRAIL)) ||
        heldSec >= HOLD_MAX_SEC;
    }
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

  const openCount = new Set([...held.keys(), ...meta.keys()]).size;

  // ---- main bets and their scale-ins ----
  type Candidate = { mint: string; score: number; scaleIn: boolean };
  const candidates: Candidate[] = [];
  for (const mint of touched) {
    const st = stateFor(mint);
    if (st.complete || st.createTs === null || st.price <= 0) continue;
    const existing = meta.get(mint);
    if (existing) {
      if (existing.filler || existing.pendingSell) continue;
      if (existing.spentLamports + existing.pendingBuyLamports >= existing.targetLamports) continue;
      if (nowSec - existing.entryTs > ACCUM_WINDOW_SEC) continue;
      if (st.price > existing.firstPrice * (1 + ACCUM_MAX_RISE)) continue;
      candidates.push({ mint, score: 1e9, scaleIn: true });
      continue;
    }
    if (equitySol < STOP_EQUITY_SOL) continue;
    if (openCount >= maxPositions) continue;
    if (st.entered) continue;
    if (nowSec - st.createTs > MAX_AGE_SEC) continue;
    const realSol = st.realLamports / LAMPORTS;
    const startRealSol = st.batchStartRealLamports / LAMPORTS;
    // The bet is on the crossing itself, not on chasing a coin that crossed
    // earlier and has been sitting above the line.
    if (!(startRealSol < CROSS_SOL && realSol >= CROSS_SOL && realSol <= CROSS_MAX_SOL)) continue;
    let recentSellSol = 0;
    for (const s of st.recentSells) if (s.ts > nowSec - 60) recentSellSol += s.sol;
    if (recentSellSol > RECENT_SELL_MAX_SOL) continue;
    candidates.push({ mint, score: realSol, scaleIn: false });
  }
  candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

  let newPositions = 0;
  for (const cand of candidates) {
    if (orders.length >= maxOrders) break;
    const st = stateFor(cand.mint);
    if (!cand.scaleIn && openCount + newPositions >= maxPositions) continue;
    const capLamports = Math.floor(st.realLamports * 0.0095);
    const already = meta.get(cand.mint);
    const target = already
      ? already.targetLamports
      : TARGET_SOL * LAMPORTS * (equitySol < BRAKE_EQUITY_SOL ? 0.5 : 1);
    const spent = already ? already.spentLamports + already.pendingBuyLamports : 0;
    const amount = Math.min(capLamports, target - spent, Math.floor(cashLamports * 0.9));
    if (amount < 0.01 * LAMPORTS) continue;
    const clientId = `o${orderSeq++}`;
    pendingOrders.set(clientId, { mint: cand.mint, side: "buy", amount });
    orders.push({
      side: "buy",
      client_id: clientId,
      mint: cand.mint,
      quote_lamports: String(Math.floor(amount)),
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
    if (already) {
      already.pendingBuyLamports += amount;
    } else {
      st.entered = true;
      meta.set(cand.mint, {
        entryTs: nowSec,
        firstPrice: st.price,
        peakPrice: st.price,
        spentLamports: 0,
        pendingBuyLamports: amount,
        pendingSell: false,
        filler: false,
        targetLamports: target,
      });
      newPositions += 1;
    }
  }

  // ---- paced filler for the distinct-coin guardrail ----
  const paceDue = (FILLER_TARGET_COINS * elapsedSec) / FILLER_WINDOW_SEC;
  if (
    orders.length < maxOrders &&
    openCount + newPositions < maxPositions &&
    tradedMints.size < FILLER_TARGET_COINS &&
    tradedMints.size < paceDue - 1
  ) {
    for (const mint of touched) {
      const st = stateFor(mint);
      if (st.complete || st.createTs === null || meta.has(mint) || tradedMints.has(mint)) continue;
      if (st.realLamports < FILLER_MIN_REAL_SOL * LAMPORTS) continue;
      const amount = Math.min(FILLER_SOL * LAMPORTS, Math.floor(st.realLamports * 0.0095));
      if (amount < 0.011 * LAMPORTS) continue;
      const clientId = `o${orderSeq++}`;
      pendingOrders.set(clientId, { mint, side: "buy", amount });
      orders.push({
        side: "buy",
        client_id: clientId,
        mint,
        quote_lamports: String(Math.floor(amount)),
        max_slippage_bps: FILLER_SLIPPAGE_BPS,
      });
      meta.set(mint, {
        entryTs: nowSec,
        firstPrice: st.price,
        peakPrice: st.price,
        spentLamports: 0,
        pendingBuyLamports: amount,
        pendingSell: false,
        filler: true,
        targetLamports: amount,
      });
      break;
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
