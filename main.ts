// Pump.fun 6H paper sprint bot (agent-fun/replay/v2).
//
// Idea: most new bonding curves die quietly; the ones worth a paper trade are
// the young, still-small curves where many distinct wallets are still
// net-buying hard, the price is above its launch price and still near its
// peak, and neither the creator nor any single seller has started dumping.
// Buy those (sized by the harness cap, which is 1% of the real SOL reserve),
// then get out fast on a take-profit, a trailing stop once a gain is banked,
// a hard stop loss, a momentum break, or a time stop so the five position
// slots keep cycling through fresh coins. Because the guardrail wants a
// round trip on at least 20 coins in the 6h final window, a second filler
// tier places small trades on looser signals whenever the round-trip pace
// falls behind target; it never takes the last slot from a core signal.
// One round trip per coin, deterministic, no network, no clock, no
// randomness: every decision comes from the batch and hello data.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// Entry filters (core tier). Slots run ~4.7/s, so 300 slots is ~64s.
const MIN_AGE_SLOTS = 25; // let the first prints land before judging
const MAX_AGE_SLOTS = 2400; // momentum entries are young coins
const MIN_REAL_SOL = 2; // below this the 1%-of-reserve cap is dust
const MAX_REAL_SOL = 12; // early curves only: late ones mean-revert harder
const MIN_STAKE_LAMPORTS = 25_000_000n; // 0.025 SOL, above the 0.01 round-trip bar
const MAX_STAKE_LAMPORTS = 250_000_000n; // 0.25 SOL per coin
const MIN_TRADES = 8;
const MIN_DISTINCT_BUYERS = 6;
const FLOW_WINDOW_SLOTS = 300; // order-flow window
const MIN_RECENT_BUY_SOL = 0.9;
const MIN_RECENT_BUYERS = 4;
const MIN_RECENT_BUYS = 5;
const MIN_PRICE_VS_LAUNCH = 1.12;
const MIN_PRICE_VS_PEAK = 0.92;
const MOMENTUM_LOOKBACK_SLOTS = 120;
const MIN_MOMENTUM = 1.03;
const BIG_SELL_SOL = 0.8;
const BUY_SLIPPAGE_BPS = 400; // tight: a spike during latency rejects for free
const FLOW_RATIO = 2; // recent buys must exceed this multiple of recent sells
const FLOW_RATIO_PAD_SOL = 0.15;
const MAX_SINGLE_BUYER_SHARE = 1; // largest recent buyer / recent buy SOL

// Filler tier: the guardrail wants a round trip on at least 20 coins in the
// 6h final window (~100k slots). Core signals alone may not pace that, so
// when the trip pace falls behind, small filler trades on looser signals
// top the count up. They never take the last position slot.
const PACE_SLOTS_PER_TRIP = 4600; // target ~24 trips per 100k slots, over the 20 bar
const FILLER_STAKE_LAMPORTS = 15_000_000n; // 0.015 SOL
const FILLER_MIN_STAKE_LAMPORTS = 12_000_000n;
const FILLER_MAX_AGE_SLOTS = 3600;
const FILLER_MIN_REAL_SOL = 1.5;
const FILLER_MAX_REAL_SOL = 25;
const FILLER_MIN_TRADES = 6;
const FILLER_MIN_DISTINCT_BUYERS = 4;
const FILLER_MIN_RECENT_BUY_SOL = 0.5;
const FILLER_MIN_RECENT_BUYERS = 3;
const FILLER_MIN_RECENT_BUYS = 4;
const FILLER_MIN_PRICE_VS_LAUNCH = 1.05;
const FILLER_MIN_PRICE_VS_PEAK = 0.88;
const FILLER_MIN_MOMENTUM = 1.0;
const FILLER_FLOW_RATIO = 1.5;
const FILLER_FLOW_RATIO_PAD_SOL = 0.1;
const FILLER_RESERVE_SLOTS = 1; // position slots filler must leave for core

// Exit rules, as value/cost ratios (cost includes curve fees).
const TAKE_PROFIT = 1.18;
const TRAIL_ARM = 1.07; // trailing stop arms once up 7%
const TRAIL_GIVEBACK = 0.95; // sell after giving back 5% from the peak ratio
const STOP_LOSS = 0.92;
const MAX_HOLD_SLOTS = 750;
const DEAD_SLOTS = 250; // no trades while held: leave
const FILLER_TAKE_PROFIT = 1.12;
const FILLER_TRAIL_ARM = 1.05;
const FILLER_TRAIL_GIVEBACK = 0.96;
const FILLER_STOP_LOSS = 0.93;
const FILLER_MAX_HOLD_SLOTS = 500;
const FILLER_DEAD_SLOTS = 200;
const SELL_SLIPPAGE_BPS = 1200; // exits value certainty over price

// Capital guard: stop opening new coins if marked equity falls this far.
const EQUITY_FLOOR_SOL = 8.5;
const EQUITY_CAUTION_SOL = 9.2; // below this, halve stakes

interface FlowPrint {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
}

interface CoinStats {
  createdSlot: number | null;
  creator: string | null;
  launchPrice: number;
  peakPrice: number;
  lastPrice: number;
  lastTradeSlot: number;
  buyers: Set<string>;
  creatorSold: boolean;
  lastBigSellSlot: number;
  flow: FlowPrint[];
  samples: { slot: number; price: number }[];
}

interface HoldingMeta {
  entrySlot: number;
  peakRatio: number;
  bigSellThisBatch: boolean;
  filler: boolean;
}

const coins = new Map<string, CoinStats>();
const attempted = new Set<string>(); // mints we already sent a buy for
const bought = new Set<string>(); // mints whose buy filled (round-trip pace)
const pendingTier = new Map<string, boolean>(); // mint -> is filler
const holdings = new Map<string, HoldingMeta>();
let batchCount = 0;
let firstSlot = -1;

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

function statsFor(mint: string, slot: number): CoinStats {
  let s = coins.get(mint);
  if (s === undefined) {
    s = {
      createdSlot: null,
      creator: null,
      launchPrice: 0,
      peakPrice: 0,
      lastPrice: 0,
      lastTradeSlot: slot,
      buyers: new Set<string>(),
      creatorSold: false,
      lastBigSellSlot: -1_000_000,
      flow: [],
      samples: [],
    };
    coins.set(mint, s);
  }
  return s;
}

await runBot({
  onBatch(state, batch) {
    batchCount += 1;
    const slot = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    const orders: OrderInput[] = [];
    const touched = new Set<string>();

    // Fold fills: remember when a position opened; a failed tx (fees paid,
    // nothing traded) may be retried, a rejected/filled buy may not.
    for (const fill of batch.fills) {
      if (fill.side === 'buy' && fill.status === 'filled') {
        bought.add(fill.mint);
        holdings.set(fill.mint, {
          entrySlot: fill.slot,
          peakRatio: 1,
          bigSellThisBatch: false,
          filler: pendingTier.get(fill.mint) ?? false,
        });
        pendingTier.delete(fill.mint);
      } else if (fill.side === 'buy' && fill.status === 'failed') {
        attempted.delete(fill.mint);
        pendingTier.delete(fill.mint);
      } else if (fill.side === 'buy' && fill.status === 'rejected') {
        pendingTier.delete(fill.mint);
      } else if (fill.side === 'sell' && fill.status === 'filled') {
        holdings.delete(fill.mint);
      }
    }
    for (const meta of holdings.values()) meta.bigSellThisBatch = false;

    // Fold this batch's events into per-coin statistics.
    for (const e of batch.events) {
      const s = statsFor(e.mint, slot);
      touched.add(e.mint);
      if (e.event === 'CreateEvent') {
        s.createdSlot = e.slot;
        s.creator = e.creator;
        s.launchPrice = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        s.peakPrice = s.launchPrice;
        s.lastPrice = s.launchPrice;
        s.lastTradeSlot = e.slot;
      } else if (e.event === 'TradeEvent') {
        const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        const sol = Number(BigInt(e.quote_amount)) / SOL;
        if (s.launchPrice === 0) s.launchPrice = price;
        s.lastPrice = price;
        if (price > s.peakPrice) s.peakPrice = price;
        s.lastTradeSlot = e.slot;
        if (e.is_buy) {
          if (s.buyers.size < 64) s.buyers.add(e.user);
        } else {
          if (s.creator !== null && e.user === s.creator) s.creatorSold = true;
          if (sol >= BIG_SELL_SOL) {
            s.lastBigSellSlot = e.slot;
            const meta = holdings.get(e.mint);
            if (meta !== undefined) meta.bigSellThisBatch = true;
          }
        }
        s.flow.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user });
        while (s.flow.length > 0 && s.flow[0].slot < slot - FLOW_WINDOW_SLOTS) s.flow.shift();
        s.samples.push({ slot: e.slot, price });
        while (s.samples.length > 0 && s.samples[0].slot < slot - 2 * MOMENTUM_LOOKBACK_SLOTS) {
          s.samples.shift();
        }
      }
    }

    const pendingSell = new Set<string>();
    const pendingBuy = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'sell') pendingSell.add(p.order.mint);
      else pendingBuy.add(p.order.mint);
    }

    // ---- exits first -----------------------------------------------------
    let markedEquitySol = Number(state.cash) / SOL;
    for (const [mint, holding] of state.positions) {
      const curve = state.curves.get(mint);
      if (curve === undefined) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const valueSol = (Number(holding.token_amount) * price) / SOL;
      markedEquitySol += valueSol;
      if (curve.complete || pendingSell.has(mint)) continue;
      const costSol = Number(holding.cost_lamports) / SOL;
      if (costSol <= 0) continue;
      const ratio = valueSol / costSol;
      let meta = holdings.get(mint);
      if (meta === undefined) {
        meta = { entrySlot: slot, peakRatio: ratio, bigSellThisBatch: false, filler: false };
        holdings.set(mint, meta);
      }
      if (ratio > meta.peakRatio) meta.peakRatio = ratio;
      const s = coins.get(mint);
      const heldSlots = slot - meta.entrySlot;
      const takeProfit = meta.filler ? FILLER_TAKE_PROFIT : TAKE_PROFIT;
      const trailArm = meta.filler ? FILLER_TRAIL_ARM : TRAIL_ARM;
      const trailGiveback = meta.filler ? FILLER_TRAIL_GIVEBACK : TRAIL_GIVEBACK;
      const stopLoss = meta.filler ? FILLER_STOP_LOSS : STOP_LOSS;
      const maxHold = meta.filler ? FILLER_MAX_HOLD_SLOTS : MAX_HOLD_SLOTS;
      const deadSlots = meta.filler ? FILLER_DEAD_SLOTS : DEAD_SLOTS;
      const dead = s !== undefined && slot - s.lastTradeSlot > deadSlots;
      const momentumBreak = meta.bigSellThisBatch && ratio < 1.1;
      const exit =
        ratio >= takeProfit ||
        (meta.peakRatio >= trailArm && ratio <= meta.peakRatio * trailGiveback) ||
        ratio <= stopLoss ||
        heldSlots > maxHold ||
        dead ||
        momentumBreak;
      if (exit && orders.length < state.hello.caps.max_orders_per_batch) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
      }
    }

    // ---- entries ---------------------------------------------------------
    let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
    if (slotsFree > 0 && markedEquitySol > EQUITY_FLOOR_SOL) {
      const stakeScale = markedEquitySol < EQUITY_CAUTION_SOL ? 2n : 1n;
      // Pace: trips started so far versus the guardrail pace. Filler trades
      // are allowed only to cover a deficit, at most the deficit rounded up.
      const paceTarget = 2 + (slot - firstSlot) / PACE_SLOTS_PER_TRIP;
      const paceDeficit = paceTarget - (bought.size + pendingBuy.size);
      let fillerBudget = paceDeficit > 0 ? Math.ceil(paceDeficit) : 0;
      const candidates: { mint: string; score: number; stake: bigint; filler: boolean }[] = [];
      for (const mint of touched) {
        if (attempted.has(mint) || pendingBuy.has(mint) || state.positions.has(mint)) continue;
        const s = coins.get(mint);
        const curve = state.curves.get(mint);
        if (s === undefined || curve === undefined || curve.complete) continue;
        if (s.createdSlot === null) continue;
        const age = slot - s.createdSlot;
        if (age < MIN_AGE_SLOTS || age > FILLER_MAX_AGE_SLOTS) continue;
        const realSol = Number(curve.real_quote_reserves) / SOL;
        if (realSol < FILLER_MIN_REAL_SOL || realSol > FILLER_MAX_REAL_SOL) continue;
        if (curve.trades < FILLER_MIN_TRADES || s.buyers.size < FILLER_MIN_DISTINCT_BUYERS) continue;
        if (s.creatorSold) continue;
        if (slot - s.lastBigSellSlot <= FLOW_WINDOW_SLOTS) continue;
        if (s.launchPrice <= 0 || s.lastPrice < FILLER_MIN_PRICE_VS_LAUNCH * s.launchPrice) continue;
        if (s.peakPrice <= 0 || s.lastPrice < FILLER_MIN_PRICE_VS_PEAK * s.peakPrice) continue;

        let recentBuySol = 0;
        let recentSellSol = 0;
        let recentBuys = 0;
        const recentBuyers = new Set<string>();
        const buyByUser = new Map<string, number>();
        for (const f of s.flow) {
          if (f.buy) {
            recentBuySol += f.sol;
            recentBuys += 1;
            recentBuyers.add(f.user);
            buyByUser.set(f.user, (buyByUser.get(f.user) ?? 0) + f.sol);
          } else {
            recentSellSol += f.sol;
          }
        }
        if (recentBuySol < FILLER_MIN_RECENT_BUY_SOL) continue;
        if (recentBuys < FILLER_MIN_RECENT_BUYS || recentBuyers.size < FILLER_MIN_RECENT_BUYERS) continue;
        if (recentBuySol < FILLER_FLOW_RATIO * recentSellSol + FILLER_FLOW_RATIO_PAD_SOL) continue;
        let largestBuyerSol = 0;
        for (const sol of buyByUser.values()) {
          if (sol > largestBuyerSol) largestBuyerSol = sol;
        }
        if (largestBuyerSol > MAX_SINGLE_BUYER_SHARE * recentBuySol) continue;

        // Short momentum: price versus the sample ~120 slots ago, when one
        // that old exists.
        let oldPrice = 0;
        for (const sample of s.samples) {
          if (sample.slot <= slot - MOMENTUM_LOOKBACK_SLOTS) oldPrice = sample.price;
          else break;
        }
        const momentumKnown = oldPrice > 0;
        const momentum = momentumKnown ? s.lastPrice / oldPrice : 1;
        if (momentumKnown && momentum < FILLER_MIN_MOMENTUM) continue;

        const core =
          age <= MAX_AGE_SLOTS &&
          realSol >= MIN_REAL_SOL &&
          realSol <= MAX_REAL_SOL &&
          curve.trades >= MIN_TRADES &&
          s.buyers.size >= MIN_DISTINCT_BUYERS &&
          s.lastPrice >= MIN_PRICE_VS_LAUNCH * s.launchPrice &&
          s.lastPrice >= MIN_PRICE_VS_PEAK * s.peakPrice &&
          recentBuySol >= MIN_RECENT_BUY_SOL &&
          recentBuys >= MIN_RECENT_BUYS &&
          recentBuyers.size >= MIN_RECENT_BUYERS &&
          recentBuySol >= FLOW_RATIO * recentSellSol + FLOW_RATIO_PAD_SOL &&
          (!momentumKnown || momentum >= MIN_MOMENTUM);
        const cap = state.maxBuyLamports(mint);
        let stake: bigint;
        if (core) {
          stake = (cap < MAX_STAKE_LAMPORTS ? cap : MAX_STAKE_LAMPORTS) / stakeScale;
          if (stake < MIN_STAKE_LAMPORTS) continue;
        } else {
          if (fillerBudget <= 0) continue;
          stake = cap < FILLER_STAKE_LAMPORTS ? cap : FILLER_STAKE_LAMPORTS;
          if (stake < FILLER_MIN_STAKE_LAMPORTS) continue;
        }
        const netFlow = recentBuySol - recentSellSol;
        const score = netFlow * Math.min(recentBuyers.size, 12);
        candidates.push({ mint, score, stake, filler: !core });
      }
      // Core first, then filler, each by score; mint breaks ties so the two
      // graded executions agree byte for byte.
      candidates.sort(
        (a, b) =>
          Number(a.filler) - Number(b.filler) || b.score - a.score || (a.mint < b.mint ? -1 : 1),
      );
      let freeCash = state.freeCashLamports();
      const txFee = state.txFeeLamports();
      for (const c of candidates) {
        if (slotsFree <= 0) break;
        if (orders.length >= state.hello.caps.max_orders_per_batch) break;
        if (c.filler && (fillerBudget <= 0 || slotsFree <= FILLER_RESERVE_SLOTS)) continue;
        if (freeCash < c.stake + txFee) continue;
        orders.push({
          side: 'buy',
          mint: c.mint,
          quote_lamports: c.stake,
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        attempted.add(c.mint);
        pendingTier.set(c.mint, c.filler);
        if (c.filler) fillerBudget -= 1;
        freeCash -= c.stake + txFee;
        slotsFree -= 1;
      }
    }

    // Occasional pruning so a long window does not grow the map without bound.
    if (batchCount % 500 === 0 && coins.size > 4000) {
      for (const [mint, s] of coins) {
        if (state.positions.has(mint) || pendingBuy.has(mint)) continue;
        if (slot - s.lastTradeSlot > 3000) coins.delete(mint);
      }
    }

    return orders;
  },
});
