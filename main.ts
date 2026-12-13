// Pump.fun 6h paper replay bot: deep-dip reversion, one entry per coin.
//
// Lessons carried from earlier editions of this sprint (same harness:
// 10 SOL paper capital, at most 5 open positions, each buy capped at 1%
// of a curve's real quote reserve, guardrail of round trips >= 0.01 SOL
// on at least 20 coins, max drawdown 50%):
//   * Chasing momentum and sniping fresh launches both bled after fees.
//   * Buying a deep curve after a 22-42% fall, once buyers return and
//     price has bounced off its short-term low, had fat positive tails.
//   * Re-entering a coin after a stop-out was a persistent loser, so
//     each coin gets exactly one dip entry in the whole window.
//   * Gains concentrated in a few coins, so clips stay moderate, a
//     per-coin cost ceiling caps dominance, and total exposure is
//     capped well under the drawdown guardrail.
// This edition pays the top 10 finishers (net PnL above zero only), so
// the bot still needs real upside, but a single blow-up coin must not
// be able to erase the rest of the book.
//
// Two lanes share the five position slots:
//   dip   - the strategy above, with stop / take-profit / trailing /
//           time exits, pyramiding only into clear strength, and an
//           immediate exit plus blacklist when the creator sells.
//   probe - 0.0125 SOL round trips on liquid curves, paced across the
//           window, purely to clear the 20-coin guardrail with margin.
// Deterministic throughout: no wall clock, no randomness, ties break
// on the mint address.

import { runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000n;
const CURVE_FEE_BPS = 125n; // 95 protocol + 30 creator fallback pair
const GUARDRAIL_BUY = 10_000_000n; // 0.01 SOL round-trip bar

const CFG = {
  dipFirstClip: 300_000_000n, // 0.30 SOL opening clip (1%-of-reserve capped)
  dipCeiling: 550_000_000n, // 0.55 SOL max cost in any one coin
  pyramidClip: 125_000_000n, // 0.125 SOL add, only into strength
  pyramidAtPct: 112n, // add only when liquidation value >= 112% of cost
  exposureCap: 6n * SOL, // total cost at risk, pending buys included
  minReservesSol: 25n, // dip entries need a deep curve
  dipLow: 0.22, // fall from the 2000-slot high: at least 22%
  dipHigh: 0.42, // ... and at most 42% (deeper usually means dead)
  bouncePct: 1.02, // price must already be 2% off its 10-tick low
  stopPct: 95n, // exit when liquidation value <= 95% of cost
  takePct: 120n, // exit when liquidation value >= 120% of cost
  trailArmPct: 105n, // trailing stop arms once peak >= 105% of cost
  trailGivePct: 90n, // ... and fires at 90% of that peak value
  dipMaxSlots: 300, // hard holding limit for dip positions
  probeClip: 12_500_000n, // 0.0125 SOL, clears the bar with margin
  probeGoal: 26, // distinct probe coins aimed for (bar is 20)
  probeMaxSlots: 100,
  probeTakePct: 103n,
  probeStopPct: 92n,
  reentryBlockSlots: 600,
  maxEntriesPerCoin: 1, // one dip entry per coin, ever
  equityFloor: 15n * SOL / 2n, // below 7.5 SOL equity: no new risk
};

type Lane = 'dip' | 'probe';

interface Tick { slot: number; price: number; buy: boolean; quote: bigint }

interface Coin {
  ticks: Tick[];
  creator: string;
  creatorSold: boolean;
  lane: Lane | null;
  openedAt: number;
  spent: bigint;
  bestValue: bigint;
  lastBuyPrice: number;
  entries: number;
  blockedTill: number;
  probeTries: number;
}

const coins = new Map<string, Coin>();
const buysDone = new Set<string>(); // filled buys at/above the guardrail bar
const tripsDone = new Set<string>(); // those coins with a later filled sell
let firstBlockTime = -1;
let latestBlockTime = -1;
let firstSlot = -1;
let serial = 0;

function coin(mint: string): Coin {
  let found = coins.get(mint);
  if (!found) {
    found = {
      ticks: [], creator: '', creatorSold: false, lane: null,
      openedAt: -1, spent: 0n, bestValue: 0n, lastBuyPrice: 0,
      entries: 0, blockedTill: -1, probeTries: 0,
    };
    coins.set(mint, found);
  }
  return found;
}

function markPrice(virtualQuote: bigint, virtualTokens: bigint): number {
  return virtualTokens === 0n ? 0 : Number(virtualQuote) / Number(virtualTokens);
}

/** What selling `amount` tokens would net right now, curve fee deducted. */
function liquidation(
  virtualQuote: bigint, virtualTokens: bigint, realQuote: bigint, amount: bigint,
): bigint {
  if (amount === 0n) return 0n;
  const denom = virtualTokens + amount;
  if (denom === 0n) return 0n;
  let gross = (amount * virtualQuote) / denom;
  if (gross > realQuote) gross = realQuote;
  return gross - (gross * CURVE_FEE_BPS) / 10_000n;
}

function tag(lane: string): string {
  serial += 1;
  return `${lane}-${serial}`; // client_id charset is [A-Za-z0-9_-] only
}

await runBot({
  onBatch(state, batch) {
    const orders: OrderInput[] = [];
    const fee = state.txFeeLamports();
    const orderCap = state.hello.caps.max_orders_per_batch;
    let cash = state.freeCashLamports();
    if (firstSlot < 0) firstSlot = batch.slot;

    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      if (fill.side === 'buy' && BigInt(fill.quote_lamports) >= GUARDRAIL_BUY) {
        buysDone.add(fill.mint);
      }
      if (fill.side === 'sell' && buysDone.has(fill.mint)) tripsDone.add(fill.mint);
    }

    const touched = new Set<string>();
    for (const event of batch.events) {
      const c = coin(event.mint);
      touched.add(event.mint);
      if (event.block_time !== null && event.block_time > 0) {
        if (firstBlockTime < 0) firstBlockTime = event.block_time;
        if (event.block_time > latestBlockTime) latestBlockTime = event.block_time;
      }
      if (event.event === 'CreateEvent') {
        c.creator = event.creator;
      } else if (event.event === 'TradeEvent') {
        c.ticks.push({
          slot: event.slot,
          price: markPrice(BigInt(event.virtual_quote_reserves), BigInt(event.virtual_token_reserves)),
          buy: event.is_buy,
          quote: BigInt(event.quote_amount),
        });
        if (c.ticks.length > 320) c.ticks.splice(0, c.ticks.length - 320);
        if (c.creator && event.user === c.creator && !event.is_buy) c.creatorSold = true;
      }
    }

    const pendingMints = new Set<string>();
    const pendingBuys = new Set<string>();
    let atRisk = 0n;
    for (const pending of state.pending.values()) {
      pendingMints.add(pending.order.mint);
      if (pending.order.side === 'buy') {
        pendingBuys.add(pending.order.mint);
        atRisk += BigInt(pending.order.quote_lamports);
      }
    }
    for (const holding of state.positions.values()) atRisk += holding.cost_lamports;

    // Exits before entries, so freed slots can be reused in this batch.
    // A remembered creator sell keeps firing until the position is flat,
    // which also retries any sell that failed on an earlier batch.
    for (const [mint, holding] of state.positions) {
      const c = coin(mint);
      const curve = state.curves.get(mint);
      if (!curve || curve.complete || pendingMints.has(mint)) continue;
      const value = liquidation(
        curve.virtual_quote_reserves, curve.virtual_token_reserves,
        curve.real_quote_reserves, holding.token_amount,
      );
      if (value > c.bestValue) c.bestValue = value;
      const cost = holding.cost_lamports;
      const pct = cost > 0n ? (value * 100n) / cost : 0n;
      const held = batch.slot - c.openedAt;
      let leave = c.creatorSold;
      if (c.lane === 'probe') {
        leave = leave || held >= CFG.probeMaxSlots || pct >= CFG.probeTakePct || pct <= CFG.probeStopPct;
      } else {
        leave = leave || held >= CFG.dipMaxSlots || pct <= CFG.stopPct || pct >= CFG.takePct;
        const armed = c.bestValue * 100n >= cost * CFG.trailArmPct;
        if (armed && value * 100n <= c.bestValue * CFG.trailGivePct) leave = true;
      }
      if (leave && orders.length < orderCap && cash >= fee) {
        orders.push({
          side: 'sell', mint, token_amount: holding.token_amount,
          max_slippage_bps: 10_000, client_id: tag(`exit-${c.lane ?? 'flat'}`),
        });
        c.blockedTill = batch.slot + CFG.reentryBlockSlots;
        cash -= fee;
      }
    }

    // A coin that is flat, unpending and unordered forgets its lane.
    const orderedNow = new Set(orders.map((o) => o.mint));
    for (const [mint, c] of coins) {
      if (c.lane && !state.positions.has(mint) && !pendingMints.has(mint) && !orderedNow.has(mint)) {
        c.lane = null;
        c.spent = 0n;
        c.bestValue = 0n;
      }
    }

    // Equity estimate drives the no-new-risk floor.
    let equity = state.cash;
    for (const [mint, holding] of state.positions) {
      const curve = state.curves.get(mint);
      if (curve) {
        equity += liquidation(
          curve.virtual_quote_reserves, curve.virtual_token_reserves,
          curve.real_quote_reserves, holding.token_amount,
        );
      }
    }
    const riskOff = equity < CFG.equityFloor;

    // Score dip candidates among coins that traded in this batch.
    interface Candidate { mint: string; score: number }
    const candidates: Candidate[] = [];
    if (!riskOff) {
      for (const mint of touched) {
        const c = coin(mint);
        const curve = state.curves.get(mint);
        if (!curve || curve.complete || c.ticks.length < 6) continue;
        if (state.positions.has(mint) || pendingMints.has(mint)) continue;
        if (batch.slot < c.blockedTill || c.entries >= CFG.maxEntriesPerCoin) continue;
        if (c.creatorSold) continue;
        const reserves = curve.real_quote_reserves;
        if (reserves < CFG.minReservesSol * SOL) continue;
        const last = c.ticks[c.ticks.length - 1];
        if (!last.buy) continue;

        let high = 0;
        for (const tick of c.ticks) {
          if (tick.slot > batch.slot - 2000 && tick.price > high) high = tick.price;
        }
        if (high <= 0) continue;
        const fall = 1 - last.price / high;
        if (fall < CFG.dipLow || fall > CFG.dipHigh) continue;

        const last5 = c.ticks.slice(-5);
        let buyers5 = 0;
        let flow5 = 0n;
        for (const tick of last5) {
          if (tick.buy) { buyers5 += 1; flow5 += tick.quote; } else flow5 -= tick.quote;
        }
        if (buyers5 < 3 || flow5 < 0n) continue;

        // Refuse a dump in progress and demand the turn has started:
        // no whale sell in the last 10 ticks, sells not dominating flow,
        // and price already bounced off the 10-tick low.
        let low10 = Number.POSITIVE_INFINITY;
        let bought10 = 0n;
        let sold10 = 0n;
        let whaleSell = false;
        for (const tick of c.ticks.slice(-10)) {
          if (tick.price < low10) low10 = tick.price;
          if (tick.buy) bought10 += tick.quote;
          else {
            sold10 += tick.quote;
            if (tick.quote * 100n > reserves) whaleSell = true;
          }
        }
        if (whaleSell || sold10 * 2n > bought10) continue;
        if (!(low10 > 0 && last.price >= low10 * CFG.bouncePct)) continue;

        candidates.push({ mint, score: fall * 4 + Number(reserves) / 1e11 });
      }
    }
    candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

    let freeSlots = state.hello.caps.max_open_positions - state.committedPositionCount();
    for (const candidate of candidates) {
      if (orders.length >= orderCap || freeSlots <= 0) break;
      const cap = (state.maxBuyLamports(candidate.mint) * 97n) / 100n;
      const size = CFG.dipFirstClip < cap ? CFG.dipFirstClip : cap;
      if (size < GUARDRAIL_BUY) continue;
      if (atRisk + size > CFG.exposureCap || cash < size + fee) continue;
      const c = coin(candidate.mint);
      orders.push({
        side: 'buy', mint: candidate.mint, quote_lamports: size,
        max_slippage_bps: 1200, client_id: tag('dip'),
      });
      c.lane = 'dip';
      c.openedAt = batch.slot;
      c.spent = size;
      c.bestValue = 0n;
      c.entries += 1;
      c.lastBuyPrice = c.ticks[c.ticks.length - 1]?.price ?? 0;
      cash -= size + fee;
      atRisk += size;
      freeSlots -= 1;
    }

    // Pyramid only a dip that is already winning clearly and has not
    // started rolling over; the ceiling keeps one coin from dominating.
    if (!riskOff) {
      for (const [mint, holding] of state.positions) {
        if (orders.length >= orderCap) break;
        const c = coin(mint);
        const curve = state.curves.get(mint);
        if (c.lane !== 'dip' || !curve || curve.complete || c.creatorSold) continue;
        if (pendingMints.has(mint) || orders.some((o) => o.mint === mint)) continue;
        if (c.spent >= CFG.dipCeiling) continue;
        const value = liquidation(
          curve.virtual_quote_reserves, curve.virtual_token_reserves,
          curve.real_quote_reserves, holding.token_amount,
        );
        if (value > c.bestValue) c.bestValue = value;
        if (value * 100n < holding.cost_lamports * CFG.pyramidAtPct) continue;
        if (c.bestValue > 0n && value * 100n < c.bestValue * 96n) continue;
        const price = markPrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        if (c.lastBuyPrice > 0 && price < c.lastBuyPrice * 1.05) continue;
        const cap = (state.maxBuyLamports(mint) * 97n) / 100n;
        let size = CFG.pyramidClip < cap ? CFG.pyramidClip : cap;
        if (c.spent + size > CFG.dipCeiling) size = CFG.dipCeiling - c.spent;
        if (size < GUARDRAIL_BUY || atRisk + size > CFG.exposureCap || cash < size + fee) continue;
        orders.push({
          side: 'buy', mint, quote_lamports: size,
          max_slippage_bps: 1200, client_id: tag('dip-add'),
        });
        c.spent += size;
        c.lastBuyPrice = price;
        cash -= size + fee;
        atRisk += size;
      }
    }

    // Guardrail probes, paced by event block_time so the goal is reached
    // by roughly 80% of the six-hour window even if slots run fast.
    const elapsed = firstBlockTime >= 0 && latestBlockTime >= firstBlockTime
      ? latestBlockTime - firstBlockTime
      : (batch.slot - firstSlot) * 0.214;
    const pacedGoal = Math.min(CFG.probeGoal, Math.floor((elapsed / (21_600 * 0.8)) * CFG.probeGoal));
    const covered = new Set([...tripsDone, ...state.positions.keys(), ...pendingBuys]).size;
    if (covered < pacedGoal && covered < CFG.probeGoal && freeSlots > 0 &&
      orders.length < orderCap && cash >= CFG.probeClip + fee) {
      let bestMint: string | null = null;
      let bestReserves = 0n;
      for (const [mint, c] of coins) {
        const curve = state.curves.get(mint);
        if (!curve || curve.complete || tripsDone.has(mint) || buysDone.has(mint)) continue;
        if (state.positions.has(mint) || pendingMints.has(mint) || c.lane || c.creatorSold) continue;
        if (c.probeTries >= 2) continue;
        const reserves = curve.real_quote_reserves;
        if (reserves < 5n * SOL || reserves > 60n * SOL) continue;
        if (reserves <= bestReserves) continue;
        if ((state.maxBuyLamports(mint) * 97n) / 100n < CFG.probeClip) continue;
        bestMint = mint;
        bestReserves = reserves;
      }
      if (bestMint !== null) {
        const c = coin(bestMint);
        orders.push({
          side: 'buy', mint: bestMint, quote_lamports: CFG.probeClip,
          max_slippage_bps: 500, client_id: tag('probe'),
        });
        c.probeTries += 1;
        c.lane = 'probe';
        c.openedAt = batch.slot;
        c.spent = CFG.probeClip;
        c.lastBuyPrice = c.ticks[c.ticks.length - 1]?.price ?? 0;
      }
    }

    return orders;
  },
});
