// Dip-reversion paper bot for the pump.fun 6h replay (agent-fun/replay/v2).
//
// Idea, in one breath: deep bonding curves that have already run up, then
// fallen a good chunk off their high, then started to bounce with buyers
// coming back in, tend to keep bouncing for a while. So: wait for that
// shape, buy it once per coin, and get out on a stop, a take-profit, a
// trailing stop, a creator sell, or a plain time limit. Everything is
// decided from the hello/batch/orders/slot stream the harness sends; no
// clock, no randomness, so two runs produce identical orders.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

// ------------------------------------------------------------------ knobs

const SOL = Number(LAMPORTS_PER_SOL); // lamports per SOL, as a float for ratios

// Entry shape.
const RESERVE_MIN_SOL = 25; // only curves with real depth behind them
const RESERVE_MAX_SOL = 60; // past this the easy part of the curve is gone
const DIP_MIN = 0.22; // price at least 22% under its high ...
const DIP_MAX = 0.42; // ... but no more than 42% (deeper usually means dead)
const BOUNCE_MIN = 0.02; // and already 2% off the trough: falling knives excluded
const MIN_TRADES_SEEN = 25; // the high has to mean something
const FLOW_WINDOW = 14; // recent trades inspected for buyer flow
const FLOW_BUY_SHARE = 0.55; // buyers must own at least this share of recent SOL
const FLOW_MIN_BUYERS = 5; // distinct buyer wallets in the window
const FLOW_TOTAL_MIN_SOL = 3.5; // the window must carry real money, not dust
const FLOW_BUY_MIN_SOL = 2.5; // of which at least this much is buying

// Sizing. The guardrail wants round trips of >= 0.01 SOL on >= 20 coins, so
// the first PROBE_TARGET coins go in at the smaller probe clip; after that
// the ceiling per coin rises. A buy never exceeds 97% of the harness cap
// (1% of real reserve per batch), which keeps max_order_size rejects rare.
const PROBE_TARGET_COINS = 26;
const PROBE_CLIP_SOL = 0.3;
const COIN_CEILING_SOL = 0.55;
const CAP_FRACTION = 0.97;
const MAX_TRIES_PER_COIN = 2; // a rejected/failed buy may be retried once
const MIN_TICKET_SOL = 0.05;

// Portfolio brakes.
const EXPOSURE_CAP_SOL = 6; // total cost of open + pending positions
const EQUITY_FLOOR_SOL = 7.5; // below this equity, no fresh entries

// Exits.
const STOP_RATIO = 0.95; // sell if price falls to 95% of entry
const TAKE_RATIO = 1.2; // sell at 120% of entry
const TRAIL_ARM_RATIO = 1.1; // trailing stop arms once up 10%
const TRAIL_GIVEBACK = 0.95; // then sell on a 5% give-back from the peak
const ADD_ON_RATIO = 1.05; // a second clip joins once the bounce confirms +5%
const FLAT_EXIT_SLOTS = 150; // half the hold budget with nothing to show: leave
const FLAT_EXIT_RATIO = 1.02;
const MAX_HOLD_SLOTS = 300;

const BUY_SLIPPAGE_BPS = 1000;
const SELL_SLIPPAGE_BPS = 2000; // exits matter more than a tidy fill price

// ------------------------------------------------------------------ state

interface Tape {
  creator: string | null;
  peakPx: number; // highest curve price seen
  peakSlot: number; // slot that high was set
  troughPx: number; // lowest price since that peak
  lastPx: number;
  tradesSeen: number;
  recent: { buy: boolean; sol: number; user: string }[];
}

interface Held {
  entrySlot: number;
  entryPx: number; // fee-loaded fill price (stop/take anchor)
  peakPx: number; // best curve price since entry
  addedClip: boolean; // confirmation clip already sent
}

const tapes = new Map<string, Tape>();
const heldMeta = new Map<string, Held>();
const enteredOnce = new Set<string>(); // coins we already dip-bought (or tried to fill)
const buyTries = new Map<string, number>();
const blacklisted = new Set<string>(); // creator dumped on us: never again
const mustExit = new Set<string>(); // exit wanted; retried until the sell fills
const retryQueue = new Set<string>(); // buy rejected/failed, one more try allowed
const decisionPx = new Map<string, number>(); // curve price when the buy was decided
let orderCounter = 0;

function tapeFor(mint: string): Tape {
  let tape = tapes.get(mint);
  if (tape === undefined) {
    tape = { creator: null, peakPx: 0, peakSlot: 0, troughPx: 0, lastPx: 0, tradesSeen: 0, recent: [] };
    tapes.set(mint, tape);
  }
  return tape;
}

/** Curve price in lamports per token unit; 0 when reserves are unusable. */
function curvePx(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken <= 0n || virtualQuote <= 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

function solOf(lamports: bigint): number {
  return Number(lamports) / SOL;
}

// ------------------------------------------------------- reading the batch

/** Fold this batch's events into the per-coin tapes; return mints that traded. */
function absorbEvents(state: BotState, batch: Batch): string[] {
  const traded: string[] = [];
  const seenHere = new Set<string>();

  for (const ev of batch.events) {
    if (ev.event === 'CreateEvent') {
      tapeFor(ev.mint).creator = ev.creator;
      continue;
    }
    if (ev.event !== 'TradeEvent') continue;

    const tape = tapeFor(ev.mint);
    if (tape.creator === null) tape.creator = ev.creator;
    tape.tradesSeen += 1;

    const px = curvePx(BigInt(ev.virtual_quote_reserves), BigInt(ev.virtual_token_reserves));
    // Only trades of real size may set the peak/trough: a dust trade's wick
    // is not a high anyone actually paid.
    if (px > 0 && Number(BigInt(ev.quote_amount)) / SOL >= 0.1) {
      tape.lastPx = px;
      if (px >= tape.peakPx) {
        tape.peakPx = px;
        tape.peakSlot = ev.slot;
        tape.troughPx = px; // a fresh high restarts the dip measurement
      } else if (tape.troughPx === 0 || px < tape.troughPx) {
        tape.troughPx = px;
      }
    }

    tape.recent.push({ buy: ev.is_buy, sol: Number(BigInt(ev.quote_amount)) / SOL, user: ev.user });
    if (tape.recent.length > FLOW_WINDOW) tape.recent.shift();

    // Creator selling into the curve while we hold (or are about to hold)
    // is the loudest exit bell there is: get out and blacklist the coin.
    // (Blacklisting every coin whose creator ever sold starves the bot:
    // most creators take some profit early, long before our dip entry.)
    const creatorDumped = !ev.is_buy && tape.creator !== null && ev.user === tape.creator;
    if (creatorDumped && (state.positions.has(ev.mint) || enteredOnce.has(ev.mint))) {
      blacklisted.add(ev.mint);
      mustExit.add(ev.mint);
    }

    if (!seenHere.has(ev.mint)) {
      seenHere.add(ev.mint);
      traded.push(ev.mint);
    }
  }
  return traded;
}

/** Learn entry anchors from buy fills; clear exit flags on sell fills. */
function absorbFills(state: BotState, batch: Batch): void {
  for (const fill of batch.fills) {
    if (fill.side === 'buy') {
      if (fill.status === 'filled') {
        const tokens = Number(BigInt(fill.token_amount));
        const quote = Number(BigInt(fill.quote_lamports));
        // Anchor stop/take on the fee-loaded fill price. Anchoring on the
        // decision-slot curve price graded worse: the stop sat ~1.2% lower
        // and the take ~1.5% earlier, which cost more than it saved.
        const anchor = tokens > 0 ? quote / tokens : (decisionPx.get(fill.mint) ?? 0);
        const existing = heldMeta.get(fill.mint);
        if (existing !== undefined) {
          // Confirmation clip filled: keep the original entry anchor and
          // clock; only the position size changed.
          existing.addedClip = true;
        } else if (anchor > 0) {
          heldMeta.set(fill.mint, {
            entrySlot: fill.slot,
            entryPx: anchor,
            peakPx: anchor,
            addedClip: false,
          });
        }
        retryQueue.delete(fill.mint);
      } else if (heldMeta.has(fill.mint)) {
        const meta = heldMeta.get(fill.mint);
        if (meta !== undefined) meta.addedClip = false; // clip refused: may retry
      } else if ((buyTries.get(fill.mint) ?? 0) < MAX_TRIES_PER_COIN && !blacklisted.has(fill.mint)) {
        retryQueue.add(fill.mint); // rejected/failed: one more try, if the shape holds
      }
    } else if (fill.status === 'filled' && !state.positions.has(fill.mint)) {
      mustExit.delete(fill.mint);
      heldMeta.delete(fill.mint);
    }
    // A rejected/failed sell leaves mustExit set, so the next batch retries it.
  }
}

// ------------------------------------------------------------------ exits

function sellPending(state: BotState, mint: string): boolean {
  for (const pending of state.pending.values()) {
    if (pending.order.side === 'sell' && pending.order.mint === mint) return true;
  }
  return false;
}

function buyPending(state: BotState, mint: string): boolean {
  for (const pending of state.pending.values()) {
    if (pending.order.side === 'buy' && pending.order.mint === mint) return true;
  }
  return false;
}

/** Decide which held coins leave this batch (always the whole position). */
function exitsWanted(state: BotState, batch: Batch): string[] {
  const leaving: string[] = [];
  for (const [mint, holding] of state.positions) {
    const curve = state.curves.get(mint);
    const px = curve === undefined ? 0 : curvePx(curve.virtual_quote_reserves, curve.virtual_token_reserves);

    let meta = heldMeta.get(mint);
    if (meta === undefined) {
      // A position without a recorded fill (should not happen): anchor on cost.
      const tokens = Number(holding.token_amount);
      const anchor = tokens > 0 ? Number(holding.cost_lamports) / tokens : px;
      meta = { entrySlot: batch.slot, entryPx: anchor, peakPx: Math.max(anchor, px), addedClip: false };
      heldMeta.set(mint, meta);
    }
    if (px > meta.peakPx) meta.peakPx = px;

    let leave = mustExit.has(mint);
    if (!leave && px > 0 && meta.entryPx > 0) {
      const ratio = px / meta.entryPx;
      if (ratio <= STOP_RATIO) leave = true;
      // Full exit at take-profit: banking half and riding the rest graded
      // worse (the runner usually gave its gains back), so bank it all.
      else if (ratio >= TAKE_RATIO) leave = true;
      else if (meta.peakPx >= meta.entryPx * TRAIL_ARM_RATIO && px <= meta.peakPx * TRAIL_GIVEBACK) leave = true;
    }
    if (!leave && batch.slot - meta.entrySlot >= MAX_HOLD_SLOTS) leave = true;
    // A bounce that has not paid after half the hold budget is dead money:
    // free the slot for a fresher dip.
    if (
      !leave &&
      px > 0 &&
      meta.entryPx > 0 &&
      batch.slot - meta.entrySlot >= FLAT_EXIT_SLOTS &&
      px <= meta.entryPx * FLAT_EXIT_RATIO
    ) {
      leave = true;
    }
    if (leave) {
      mustExit.add(mint);
      if (!sellPending(state, mint)) leaving.push(mint);
    }
  }
  return leaving;
}

// ---------------------------------------------------------------- entries

interface Candidate {
  mint: string;
  score: number;
}

/** Does this coin currently show the dip-and-bounce shape we buy? */
function dipScore(state: BotState, mint: string): number | null {
  if (blacklisted.has(mint) || state.positions.has(mint) || buyPending(state, mint)) return null;
  const curve = state.curves.get(mint);
  const tape = tapes.get(mint);
  if (curve === undefined || tape === undefined || curve.complete) return null;
  if (tape.tradesSeen < MIN_TRADES_SEEN || tape.peakPx <= 0 || tape.troughPx <= 0) return null;

  const reserveSol = solOf(curve.real_quote_reserves);
  if (reserveSol < RESERVE_MIN_SOL || reserveSol > RESERVE_MAX_SOL) return null;

  const px = curvePx(curve.virtual_quote_reserves, curve.virtual_token_reserves);
  if (px <= 0) return null;

  const dip = 1 - px / tape.peakPx;
  if (dip < DIP_MIN || dip > DIP_MAX) return null;
  if (px < tape.troughPx * (1 + BOUNCE_MIN)) return null; // still falling

  // Buyer flow: recent SOL mostly buys, from more than a couple of wallets.
  let buySol = 0;
  let sellSol = 0;
  const buyers = new Set<string>();
  for (const tick of tape.recent) {
    if (tick.buy) {
      buySol += tick.sol;
      buyers.add(tick.user);
    } else {
      sellSol += tick.sol;
    }
  }
  const flowTotal = buySol + sellSol;
  if (flowTotal < FLOW_TOTAL_MIN_SOL || buySol < FLOW_BUY_MIN_SOL) return null;
  if (buySol / flowTotal < FLOW_BUY_SHARE) return null;
  if (buyers.size < FLOW_MIN_BUYERS) return null;

  // Prefer dips near the middle of the band, a real bounce, and strong flow.
  const dipQuality = 1 - Math.abs(dip - 0.32) / 0.2;
  const bounce = px / tape.troughPx - 1;
  return dipQuality + Math.min(bounce, 0.15) * 2 + (buySol / flowTotal) * 0.5;
}

/** Rough equity in SOL: cash plus positions marked at curve price. */
function equitySol(state: BotState): number {
  let equity = solOf(state.cash);
  for (const [mint, holding] of state.positions) {
    const curve = state.curves.get(mint);
    if (curve === undefined) continue;
    const px = curvePx(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    equity += (px * Number(holding.token_amount)) / SOL;
  }
  return equity;
}

/** SOL already committed: open position cost plus pending buys. */
function exposureSol(state: BotState): number {
  let exposure = 0;
  for (const holding of state.positions.values()) exposure += solOf(holding.cost_lamports);
  for (const pending of state.pending.values()) {
    if (pending.order.side === 'buy') exposure += Number(BigInt(pending.order.quote_lamports)) / SOL;
  }
  return exposure;
}

function nextClientId(kind: 'b' | 's'): string {
  orderCounter += 1;
  return `${kind}${orderCounter}`;
}

// ------------------------------------------------------------------- loop

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    absorbFills(state, batch);
    const tradedHere = absorbEvents(state, batch);
    const orders: OrderInput[] = [];
    const orderCap = state.hello.caps.max_orders_per_batch;

    // Exits first: freeing a slot matters more than opening a new one.
    for (const mint of exitsWanted(state, batch)) {
      if (orders.length >= orderCap) break;
      const holding = state.positions.get(mint);
      if (holding === undefined || holding.token_amount <= 0n) continue;
      orders.push({
        side: 'sell',
        client_id: nextClientId('s'),
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
    }

    // Confirmation clips: a dip entry that has bounced ADD_ON_RATIO over
    // its anchor earns one second clip, up to the per-coin ceiling. This
    // is not a new dip entry (still one per coin); it sizes into strength.
    if (equitySol(state) >= EQUITY_FLOOR_SOL) {
      let exposureNow = exposureSol(state);
      let cashNow = solOf(state.freeCashLamports());
      for (const [mint, holding] of state.positions) {
        if (orders.length >= orderCap) break;
        const meta = heldMeta.get(mint);
        const curve = state.curves.get(mint);
        if (meta === undefined || curve === undefined || curve.complete) continue;
        if (meta.addedClip || mustExit.has(mint) || blacklisted.has(mint)) continue;
        if (buyPending(state, mint) || sellPending(state, mint)) continue;
        const px = curvePx(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        if (px <= 0 || meta.entryPx <= 0 || px < meta.entryPx * ADD_ON_RATIO) continue;
        const costSol = solOf(holding.cost_lamports);
        const roomSol = COIN_CEILING_SOL - costSol;
        const capSol = solOf(state.maxBuyLamports(mint)) * CAP_FRACTION;
        const clipSol = Math.min(roomSol, capSol, EXPOSURE_CAP_SOL - exposureNow, cashNow);
        if (clipSol < MIN_TICKET_SOL) continue;
        orders.push({
          side: 'buy',
          client_id: nextClientId('b'),
          mint,
          quote_lamports: BigInt(Math.floor(clipSol * SOL)),
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        meta.addedClip = true;
        exposureNow += clipSol;
        cashNow -= clipSol;
      }
    }

    // Entries: fresh dip shapes from this batch, plus one retry for any
    // buy the market refused. One dip entry per coin, ever: a coin that
    // filled (or is filling) is never bought again.
    if (equitySol(state) < EQUITY_FLOOR_SOL) return orders;

    const pool = new Set<string>([...tradedHere, ...retryQueue]);
    const candidates: Candidate[] = [];
    for (const mint of pool) {
      const isRetry = retryQueue.has(mint) && !heldMeta.has(mint);
      if (enteredOnce.has(mint) && !isRetry) continue;
      if ((buyTries.get(mint) ?? 0) >= MAX_TRIES_PER_COIN) continue;
      const score = dipScore(state, mint);
      if (score !== null) candidates.push({ mint, score });
    }
    candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

    let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
    let exposure = exposureSol(state);
    let freeCash = solOf(state.freeCashLamports());

    for (const candidate of candidates) {
      if (orders.length >= orderCap || slotsFree <= 0) break;
      const capLamports = state.maxBuyLamports(candidate.mint);
      if (capLamports <= 0n) continue;

      const probing = enteredOnce.size < PROBE_TARGET_COINS;
      const wantedSol = probing ? PROBE_CLIP_SOL : COIN_CEILING_SOL;
      const capSol = solOf(capLamports) * CAP_FRACTION;
      const ticketSol = Math.min(wantedSol, capSol, EXPOSURE_CAP_SOL - exposure, freeCash);
      if (ticketSol < MIN_TICKET_SOL) continue;

      const quoteLamports = BigInt(Math.floor(ticketSol * SOL));
      if (quoteLamports <= 0n) continue;
      orders.push({
        side: 'buy',
        client_id: nextClientId('b'),
        mint: candidate.mint,
        quote_lamports: quoteLamports,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      const entryCurve = state.curves.get(candidate.mint);
      if (entryCurve !== undefined) {
        decisionPx.set(
          candidate.mint,
          curvePx(entryCurve.virtual_quote_reserves, entryCurve.virtual_token_reserves),
        );
      }
      enteredOnce.add(candidate.mint);
      buyTries.set(candidate.mint, (buyTries.get(candidate.mint) ?? 0) + 1);
      retryQueue.delete(candidate.mint);
      slotsFree -= 1;
      exposure += ticketSol;
      freeCash -= ticketSol;
    }

    return orders;
  },
});
