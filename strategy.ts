// Broad-Demand Doorstep — a two-lane pump.fun replay bot (agent-fun/replay/v2).
//
// Why this shape: on this harness the paid places are decided by Net PnL over one fresh
// six-hour tape, capital is 10 SOL, at most 5 positions may be open, and one batch may buy
// at most 1% of a curve's real SOL reserve. The dev board's leaders (rotated-wave / oceanic
// gradient / completion-chaser shapes) all share one skeleton: pyramid into accelerating,
// broad-buyer flow, harvest in tranches as the curve nears the ~85 SOL completion door, and
// leave at once on a reserve-sized shock sell. Selective low-drawdown flow bots sat near
// zero. This bot keeps that skeleton and adds the guards the leaders' own titles advertise
// but a single mechanism cannot give alone:
//
//   1. Two lanes. The door lane (real reserve 28-80 SOL) is where size is possible: the 1%
//      cap allows 0.3-0.8 SOL per batch and completion is close enough to be a real exit.
//      The surge lane (4-28 SOL) catches runners early with smaller, earned size.
//   2. Sybil shield. Entry needs many distinct buyers and no single wallet dominating the
//      window's buy SOL, in both a short and a longer window, so one bundled wallet
//      painting flow cannot pull the bot in alone.
//   3. Probation then earned pyramid. The first buy is a fraction of the stake; adds fire
//      only while flow stays net-positive, price holds near the last add, and the position
//      is not underwater beyond a small tolerance. Stake targets scale with current
//      equity, so banked harvests reload into the next runner (compounding), while a
//      drawdown governor shrinks stakes after equity falls from its peak.
//   4. Banked harvest at the door. Partial sells at reserve tranches (70 / 76 SOL) lock in
//      profit before completion; everything is sold by 82.5 SOL rather than trusting the
//      harness close, and adds stop earlier still.
//   5. Shock exit. A single recorded sell (or a short-window net outflow) that is large
//      against the curve's real reserve exits the whole position in the same batch —
//      exit speed, not entry timing, is what keeps a pyramid from becoming the trap.
//   6. Slot recycling. Stale, flat or underwater positions are cut on a clock so the five
//      slots keep rotating toward live flow; proven winners are exempt from the clock.
//   7. Guardrail insurance. Round trips on at least 20 coins (>= 0.01 SOL each) and a
//      50% max-drawdown cap decide eligibility. Main trading normally clears the coin
//      count easily; tiny probe round trips pace toward 26 coins as insurance only.
//
// Deterministic: no clock, no randomness, no network; iteration follows insertion-ordered
// maps fed by the batch stream, and every decision reads only hello/batch/orders state.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  window: number; // short flow window, slots
  longWindow: number; // confirmation window, slots
  doorMinRq: number; // door lane reserve bounds, SOL
  doorMaxRq: number;
  surgeMinRq: number; // surge lane reserve bounds, SOL
  surgeMaxRq: number;
  doorNetFrac: number; // short-window net inflow needed, share of reserve
  surgeNetFrac: number;
  minNetSol: number; // absolute floor for that net inflow
  minBuyers: number; // distinct buyers in the short window (door lane)
  minBuys: number; // buy trades in the short window (door lane)
  surgeMinBuyers: number; // surge lane equivalents: a young second leg has fewer wallets
  surgeMinBuys: number;
  maxBuyerShare: number; // largest wallet's share of window buy SOL
  minPriceUp: number; // price rise across the short window
  maxPriceUp: number; // skip curves that already ran too far in one window
  accel: number; // newer-half net >= accel * older-half net (when older > 0)
  minAge: number; // slots since CreateEvent before entry
  maxAge: number; // oldest curve age at entry (old curves rarely run again)
  nearHigh: number; // price must be at least this share of the window high
  nearHighMax: number; // and at most this share (below 1 = pullback/recovery entries only)
  doorStakeFrac: number; // stake target as a share of equity, per lane
  surgeStakeFrac: number;
  initialFrac: number; // first buy as a share of the stake target
  addFrac: number; // each add as a share of the stake target
  addEverySlots: number; // minimum slots between adds on one position
  addIfUp: number; // add only while value >= cost * (1 + addIfUp)
  buySlipBps: number;
  shockSellFrac: number; // single sell >= this share of reserve exits all
  shockNetFrac: number; // short net outflow >= this share of reserve exits all
  harvest1Rq: number; // reserve tranches for partial harvests
  harvest1Frac: number;
  harvest2Rq: number;
  harvest2Frac: number;
  exitRq: number; // sell everything at/above this reserve
  stopLoss: number; // exit when value < cost * (1 - stopLoss)
  takeProfit: number; // exit when value >= cost * (1 + takeProfit); 0 = off
  trailArm: number; // trailing exit arms once value >= cost * (1 + trailArm)
  trail: number; // then exit when value < peakValue * (1 - trail)
  staleSlots: number; // cut flat/underwater positions after this many slots
  maxHoldSlots: number; // cut non-winners after this many slots regardless
  cooldownSlots: number; // wait after an exit before re-entering the same mint
  maxEntriesPerMint: number;
  maxMain: number; // main positions at once (cap is 5; one slot stays flexible)
  targetCoins: number; // guardrail pacing target for probe round trips
  paceSecs: number; // block-time seconds over which probes pace to the target
  probeSol: number;
}

// Tuned on the kit dev window (24 h) and checked on four independent 6-hour slices of
// it, preferring flat regions over the single best cell. The lessons that survived every
// slice: a long flow window (120 slots) with very broad demand (50+ distinct buyers)
// beats fast triggers, which mostly chase bundled launches into their dump; a small
// probation buy with adds only while the position is up beats immediate size; and tight
// exits (6% stop, 8% trail) beat riding, because most strong-flow moments mean-revert
// within a few hundred slots. Looser variants earned more on single slices and lost
// more on the rest, so they were rejected as dev-tape overfitting.
export const DEFAULT_PARAMS: Params = {
  window: 120,
  longWindow: 450,
  doorMinRq: 28,
  doorMaxRq: 80,
  surgeMinRq: 4,
  surgeMaxRq: 28,
  doorNetFrac: 0.45,
  surgeNetFrac: 0.75,
  minNetSol: 0.9,
  minBuyers: 50,
  minBuys: 100,
  surgeMinBuyers: 50,
  surgeMinBuys: 100,
  maxBuyerShare: 0.3,
  minPriceUp: 0.03,
  maxPriceUp: 1.6,
  accel: 0.7,
  minAge: 60,
  maxAge: 100000,
  nearHigh: 0.94,
  nearHighMax: 1,
  doorStakeFrac: 0.65,
  surgeStakeFrac: 0.45,
  initialFrac: 0.12,
  addFrac: 0.35,
  addEverySlots: 2,
  addIfUp: 0.01,
  buySlipBps: 3000,
  shockSellFrac: 0.16,
  shockNetFrac: 0.13,
  harvest1Rq: 70,
  harvest1Frac: 0.35,
  harvest2Rq: 76,
  harvest2Frac: 0.6,
  exitRq: 82.5,
  stopLoss: 0.06,
  takeProfit: 0,
  trailArm: 0.03,
  trail: 0.08,
  staleSlots: 200,
  maxHoldSlots: 900,
  cooldownSlots: 220,
  maxEntriesPerMint: 1,
  maxMain: 5,
  targetCoins: 26,
  paceSecs: 16200,
  probeSol: 0.02,
};

const SOL = 1e9;
const FEE_KEEP = 0.9875; // 1 - (95 + 30) bps curve fees, for value estimates only

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  trades: Trade[];
  entries: number;
  lastExit: number;
  lastTradeSlot: number;
}

interface Held {
  lane: 'door' | 'surge' | 'probe';
  opened: number;
  invested: number; // SOL sent in filled buys (fees included), tracked from fills
  sent: number; // SOL sent in buy orders not yet resolved
  peakValue: number;
  lastAddSlot: number;
  lastAddPrice: number;
  harvestStage: number;
  exiting: boolean;
  filled: boolean;
}

interface Flow {
  net: number;
  buySol: number;
  sellSol: number;
  buys: number;
  buyers: number;
  maxShare: number;
  priceUp: number;
  nearHigh: number;
  accelOk: boolean;
  biggestSell: number;
  netRecent: number; // net over the last 10 slots
}

function flowOf(tape: Tape, slot: number, window: number): Flow {
  const from = slot - window;
  const mid = slot - window / 2;
  let net = 0;
  let buySol = 0;
  let sellSol = 0;
  let buys = 0;
  let older = 0;
  let newer = 0;
  let biggestSell = 0;
  let netRecent = 0;
  let firstPrice = 0;
  let high = 0;
  let lastPrice = 0;
  const byBuyer = new Map<string, number>();
  for (const t of tape.trades) {
    if (t.slot <= from) continue;
    if (firstPrice === 0) firstPrice = t.price;
    if (t.price > high) high = t.price;
    lastPrice = t.price;
    const signed = t.buy ? t.sol : -t.sol;
    net += signed;
    if (t.slot <= mid) older += signed;
    else newer += signed;
    if (t.slot > slot - 10) netRecent += signed;
    if (t.buy) {
      buySol += t.sol;
      buys++;
      byBuyer.set(t.user, (byBuyer.get(t.user) ?? 0) + t.sol);
    } else {
      sellSol += t.sol;
      if (t.sol > biggestSell) biggestSell = t.sol;
    }
  }
  let top = 0;
  for (const v of byBuyer.values()) if (v > top) top = v;
  return {
    net,
    buySol,
    sellSol,
    buys,
    buyers: byBuyer.size,
    maxShare: buySol > 0 ? top / buySol : 1,
    priceUp: firstPrice > 0 ? lastPrice / firstPrice - 1 : 0,
    nearHigh: high > 0 ? lastPrice / high : 0,
    accelOk: older <= 0 ? newer > 0 : newer >= 0.7 * older,
    biggestSell,
    netRecent,
  };
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  const roundTripped = new Set<Pubkey>();
  const boughtMints = new Set<Pubkey>();
  let firstTs = 0;
  let lastTs = 0;
  let peakEquity = 10;
  let probeMint: Pubkey | null = null;
  let orderSeq = 0;
  // Buy orders we sent, by client_id, so a rejected/failed buy (quote_lamports "0")
  // still releases its reserved size instead of blocking adds forever.
  const pendingBuys = new Map<string, { mint: Pubkey; size: number }>();
  const pendingSells = new Map<string, { mint: Pubkey; all: boolean }>();
  const nextId = (kind: string) => `${kind}${++orderSeq}`;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (!t) {
      t = { created: null, trades: [], entries: 0, lastExit: -1e9, lastTradeSlot: -1 };
      tapes.set(mint, t);
    }
    return t;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = batch.slot;
      const orders: OrderInput[] = [];

      // ---- ingest the tape -------------------------------------------------
      const tradedNow = new Set<Pubkey>();
      for (const e of batch.events) {
        const ts = Number(e.timestamp);
        if (ts > 0) {
          if (firstTs === 0) firstTs = ts;
          if (ts > lastTs) lastTs = ts;
        }
        const tape = tapeOf(e.mint);
        if (e.event === 'CreateEvent') {
          tape.created = e.slot;
        } else if (e.event === 'TradeEvent') {
          const vq = Number(BigInt(e.virtual_quote_reserves)) / SOL;
          const vt = Number(BigInt(e.virtual_token_reserves));
          tape.trades.push({
            slot: e.slot,
            buy: e.is_buy,
            sol: Number(BigInt(e.quote_amount)) / SOL,
            user: e.user,
            price: vt > 0 ? vq / vt : 0,
          });
          tape.lastTradeSlot = e.slot;
          tradedNow.add(e.mint);
          if (tape.trades.length > 900) {
            tape.trades = tape.trades.filter((t) => t.slot > slot - 700);
          }
        }
      }

      // ---- reconcile fills ---------------------------------------------------
      for (const f of batch.fills) {
        const h = held.get(f.mint);
        if (f.side === 'buy') {
          const pending = pendingBuys.get(f.client_id);
          if (pending) {
            pendingBuys.delete(f.client_id);
            if (h) h.sent = Math.max(0, h.sent - pending.size);
          }
          if (f.status === 'filled') {
            boughtMints.add(f.mint);
            if (h) {
              h.filled = true;
              h.invested += Number(BigInt(f.quote_lamports)) / SOL;
            }
          }
        } else {
          const pending = pendingSells.get(f.client_id);
          if (pending) pendingSells.delete(f.client_id);
          if (f.status === 'filled') {
            if (boughtMints.has(f.mint)) roundTripped.add(f.mint);
            if (h && h.invested > 0) {
              // Shrink the cost basis by the share of tokens just sold, so partial
              // harvests do not make the remainder look like a stop-loss.
              const sold = Number(BigInt(f.token_amount));
              const left = state.positions.get(f.mint);
              const before = sold + (left ? Number(left.token_amount) : 0);
              if (before > 0) h.invested *= Math.max(0, 1 - sold / before);
              h.peakValue *= Math.max(0, 1 - sold / Math.max(before, 1));
            }
          } else if (h && pending?.all) {
            h.exiting = false; // a failed/rejected exit must be retried, not stuck
          }
        }
      }
      // Positions the harness closed (completion / flatten) or we fully sold leave `held`.
      for (const mint of [...held.keys()]) {
        const h = held.get(mint)!;
        if (!h.filled && h.sent <= 0.001 && slot - h.opened > 10) {
          held.delete(mint); // the opening buy never landed; free the slot
          if (probeMint === mint) probeMint = null;
        } else if (h.filled && !state.positions.has(mint) && h.sent <= 0.001) {
          held.delete(mint);
          tapeOf(mint).lastExit = slot;
          if (probeMint === mint) probeMint = null;
        }
      }

      // Adopt any position the book holds but `held` does not track (a late add fill
      // reopening a mint after its exit, say). An untracked position never gets an
      // exit decision and locks one of the five slots for the rest of the run.
      for (const [mint, pos] of state.positions) {
        if (!held.has(mint)) {
          held.set(mint, {
            lane: 'surge',
            opened: slot - 1000,
            invested: Number(pos.cost_lamports) / SOL,
            sent: 0,
            peakValue: 0,
            lastAddSlot: slot,
            lastAddPrice: 0,
            harvestStage: 0,
            exiting: false,
            filled: true,
          });
        }
      }

      // ---- value the book ----------------------------------------------------
      const valueOf = (mint: Pubkey): number => {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (!pos || !curve) return 0;
        const tokens = Number(pos.token_amount);
        const vq = Number(curve.virtual_quote_reserves) / SOL;
        const vt = Number(curve.virtual_token_reserves);
        if (tokens <= 0 || vt <= 0) return 0;
        return ((tokens * vq) / (vt + tokens)) * FEE_KEEP;
      };
      let equity = Number(state.cash) / SOL;
      for (const mint of state.positions.keys()) equity += valueOf(mint);
      if (equity > peakEquity) peakEquity = equity;
      const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;
      const governor = drawdown > 0.3 ? 0.35 : drawdown > 0.18 ? 0.55 : drawdown > 0.1 ? 0.8 : 1;
      const freeCash = Math.max(0, Number(state.freeCashLamports()) / SOL);
      const reserveOf = (mint: Pubkey): number => {
        const c = state.curves.get(mint);
        return c ? Number(c.real_quote_reserves) / SOL : 0;
      };
      const priceOf = (mint: Pubkey): number => {
        const c = state.curves.get(mint);
        if (!c) return 0;
        const vt = Number(c.virtual_token_reserves);
        return vt > 0 ? Number(c.virtual_quote_reserves) / SOL / vt : 0;
      };

      const sellAll = (mint: Pubkey) => {
        const pos = state.positions.get(mint);
        const h = held.get(mint);
        if (!pos || !h || h.exiting) return;
        // A dumped curve may hold less real SOL than our tokens claim; the harness
        // rejects such a sell whole (max_order_size) and the slot stays locked.
        // Sell the largest tranche whose quote fits inside the remaining reserve.
        let amount = pos.token_amount;
        const curve = state.curves.get(mint);
        if (curve) {
          const tokens = Number(pos.token_amount);
          const vq = Number(curve.virtual_quote_reserves) / SOL;
          const vt = Number(curve.virtual_token_reserves);
          const rq = Number(curve.real_quote_reserves) / SOL;
          const quote = (tokens * vq) / (vt + tokens);
          if (quote > rq * 0.92 && quote > 0) {
            const frac = Math.max(0.05, (rq * 0.92) / quote);
            amount = BigInt(Math.max(1, Math.floor(tokens * frac)));
          }
        }
        h.exiting = amount >= pos.token_amount;
        const id = nextId('s');
        pendingSells.set(id, { mint, all: h.exiting });
        orders.push({ side: 'sell', client_id: id, mint, token_amount: amount, max_slippage_bps: 10000 });
      };
      const sellFrac = (mint: Pubkey, frac: number) => {
        const pos = state.positions.get(mint);
        if (!pos) return;
        const amount = (pos.token_amount * BigInt(Math.round(frac * 1000))) / 1000n;
        if (amount > 0n) {
          const id = nextId('s');
          pendingSells.set(id, { mint, all: false });
          orders.push({ side: 'sell', client_id: id, mint, token_amount: amount, max_slippage_bps: 10000 });
        }
      };

      // ---- exits first: shock, door, stops, recycling ------------------------
      for (const [mint, h] of held) {
        if (!state.positions.has(mint)) continue;
        if (h.exiting && ![...pendingSells.values()].some((s) => s.mint === mint)) {
          // The exit sell resolved but tokens remain (a late add landed after it):
          // clear the flag or sellAll would refuse every later exit and lock the slot.
          h.exiting = false;
        }
        if (h.lane === 'probe') {
          sellAll(mint);
          continue;
        }
        const rq = reserveOf(mint);
        const value = valueOf(mint);
        const cost = Math.max(h.invested, 0.0001);
        if (value > h.peakValue) h.peakValue = value;
        const tape = tapeOf(mint);
        const flow = flowOf(tape, slot, p.window);
        const curve = state.curves.get(mint);
        if (curve?.complete) continue; // harness closes it at final reserves
        if (rq >= p.exitRq) {
          sellAll(mint);
          continue;
        }
        if (flow.biggestSell >= Math.max(2.2, p.shockSellFrac * rq) && flow.netRecent < 0) {
          sellAll(mint);
          continue;
        }
        if (flow.netRecent <= -Math.max(1.8, p.shockNetFrac * rq)) {
          sellAll(mint);
          continue;
        }
        if (h.harvestStage === 0 && rq >= p.harvest1Rq) {
          h.harvestStage = 1;
          sellFrac(mint, p.harvest1Frac);
        } else if (h.harvestStage === 1 && rq >= p.harvest2Rq) {
          h.harvestStage = 2;
          sellFrac(mint, p.harvest2Frac);
        }
        if (value < cost * (1 - p.stopLoss)) {
          sellAll(mint);
          continue;
        }
        if (p.takeProfit > 0 && value >= cost * (1 + p.takeProfit)) {
          sellAll(mint);
          continue;
        }
        if (h.peakValue >= cost * (1 + p.trailArm) && value < h.peakValue * (1 - p.trail)) {
          sellAll(mint);
          continue;
        }
        const age = slot - h.opened;
        if (value < 0.08 && age > 40) {
          // Dust guard: a remainder worth almost nothing still occupies one of the
          // five position slots. Sell it while the curve can still pay for the exit;
          // a position left to collapse to zero can never be sold at all.
          sellAll(mint);
          continue;
        }
        if (age > p.staleSlots && value < cost * 0.97 && flow.net <= 0) {
          sellAll(mint);
          continue;
        }
        if (age > p.maxHoldSlots && (value < cost * 1.25 || value < 0.3)) {
          sellAll(mint);
          continue;
        }
        if (slot - tape.lastTradeSlot > 900 && value < cost * 1.05) {
          sellAll(mint);
          continue;
        }
      }

      // ---- pyramid adds into proven flow --------------------------------------
      let cashLeft = freeCash;
      for (const [mint, h] of held) {
        if (h.lane === 'probe' || h.exiting) continue;
        if (orders.length >= 14) break;
        if (slot - h.lastAddSlot < p.addEverySlots) continue;
        const rq = reserveOf(mint);
        if (rq >= p.harvest2Rq || rq <= 0) continue;
        const stakeFrac = h.lane === 'door' ? p.doorStakeFrac : p.surgeStakeFrac;
        const stake = equity * stakeFrac * governor;
        const committed = h.invested + h.sent;
        if (committed >= stake) continue;
        const value = valueOf(mint);
        if (h.filled && value < h.invested * (1 + p.addIfUp)) continue;
        const flow = flowOf(tapeOf(mint), slot, p.window);
        if (flow.net <= 0 || flow.maxShare > 0.65) continue;
        const price = priceOf(mint);
        if (h.lastAddPrice > 0 && price < h.lastAddPrice * 0.985) continue;
        const cap = Number(state.maxBuyLamports(mint)) / SOL;
        const size = Math.min(cap * 0.98, stake - committed, stake * p.addFrac, cashLeft * 0.6);
        if (size < 0.02) continue;
        h.sent += size;
        h.lastAddSlot = slot;
        h.lastAddPrice = price;
        cashLeft -= size;
        const id = nextId('b');
        pendingBuys.set(id, { mint, size });
        orders.push({
          side: 'buy',
          client_id: id,
          mint,
          quote_lamports: BigInt(Math.floor(size * SOL)),
          max_slippage_bps: p.buySlipBps,
        });
      }

      // ---- new entries: score this batch's traded curves -----------------------
      const mainCount = [...held.values()].filter((h) => h.lane !== 'probe' && !h.exiting).length;
      if (mainCount < p.maxMain && state.committedPositionCount() < 5 && cashLeft > 0.15) {
        interface Cand {
          mint: Pubkey;
          lane: 'door' | 'surge';
          score: number;
          rq: number;
        }
        const cands: Cand[] = [];
        for (const mint of tradedNow) {
          if (held.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (!curve || curve.complete) continue;
          const rq = reserveOf(mint);
          const lane: 'door' | 'surge' | null =
            rq >= p.doorMinRq && rq <= p.doorMaxRq
              ? 'door'
              : rq >= p.surgeMinRq && rq <= p.surgeMaxRq
                ? 'surge'
                : null;
          if (!lane) continue;
          const tape = tapeOf(mint);
          if (tape.entries >= p.maxEntriesPerMint) continue;
          if (slot - tape.lastExit < p.cooldownSlots) continue;
          if (tape.created !== null && slot - tape.created < p.minAge) continue;
          if (tape.created !== null && slot - tape.created > p.maxAge) continue;
          const flow = flowOf(tape, slot, p.window);
          const netNeed = Math.max(p.minNetSol, (lane === 'door' ? p.doorNetFrac : p.surgeNetFrac) * rq);
          if (flow.net < netNeed) continue;
          const buyersNeed = lane === 'door' ? p.minBuyers : p.surgeMinBuyers;
          const buysNeed = lane === 'door' ? p.minBuys : p.surgeMinBuys;
          if (flow.buyers < buyersNeed || flow.buys < buysNeed) continue;
          if (flow.maxShare > p.maxBuyerShare) continue;
          if (flow.priceUp < p.minPriceUp || flow.priceUp > p.maxPriceUp) continue;
          if (flow.nearHigh < p.nearHigh || flow.nearHigh > p.nearHighMax) continue;
          if (!flow.accelOk) continue;
          const long = flowOf(tape, slot, p.longWindow);
          if (long.net <= 0 || long.buyers < buyersNeed + 2) continue;
          const score =
            flow.net / Math.max(rq, 1) +
            flow.buyers * 0.01 +
            (lane === 'door' ? 0.25 + rq / 200 : rq / 120) +
            Math.min(flow.priceUp, 0.6) * 0.2;
          cands.push({ mint, lane, score, rq });
        }
        cands.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
        for (const cand of cands) {
          const openNow = [...held.values()].filter((h) => h.lane !== 'probe' && !h.exiting).length;
          if (openNow >= p.maxMain || orders.length >= 14) break;
          const stakeFrac = cand.lane === 'door' ? p.doorStakeFrac : p.surgeStakeFrac;
          const stake = equity * stakeFrac * governor;
          const cap = Number(state.maxBuyLamports(cand.mint)) / SOL;
          const size = Math.min(cap * 0.98, Math.max(0.05, stake * p.initialFrac), cashLeft * 0.5);
          if (size < 0.03) continue;
          const tape = tapeOf(cand.mint);
          tape.entries++;
          held.set(cand.mint, {
            lane: cand.lane,
            opened: slot,
            invested: 0,
            sent: size,
            peakValue: 0,
            lastAddSlot: slot,
            lastAddPrice: priceOf(cand.mint),
            harvestStage: cand.rq >= p.harvest1Rq ? 1 : 0,
            exiting: false,
            filled: false,
          });
          cashLeft -= size;
          const id = nextId('b');
          pendingBuys.set(id, { mint: cand.mint, size });
          orders.push({
            side: 'buy',
            client_id: id,
            mint: cand.mint,
            quote_lamports: BigInt(Math.floor(size * SOL)),
            max_slippage_bps: p.buySlipBps,
          });
        }
      }

      // ---- guardrail probes (insurance only, never blocks a main slot) ---------
      const elapsed = firstTs > 0 && lastTs > firstTs ? lastTs - firstTs : 0;
      const paceTarget = Math.min(p.targetCoins, Math.floor((elapsed / p.paceSecs) * p.targetCoins));
      if (
        probeMint === null &&
        roundTripped.size < paceTarget &&
        held.size <= 3 &&
        cashLeft > 0.1 &&
        orders.length < 14
      ) {
        let best: Pubkey | null = null;
        let bestRq = 0;
        for (const mint of tradedNow) {
          if (held.has(mint) || roundTripped.has(mint)) continue;
          const rq = reserveOf(mint);
          if (rq > 12 && rq < 75 && rq > bestRq) {
            best = mint;
            bestRq = rq;
          }
        }
        if (best) {
          probeMint = best;
          held.set(best, {
            lane: 'probe',
            opened: slot,
            invested: 0,
            sent: p.probeSol,
            peakValue: 0,
            lastAddSlot: slot,
            lastAddPrice: priceOf(best),
            harvestStage: 0,
            exiting: false,
            filled: false,
          });
          const id = nextId('b');
          pendingBuys.set(id, { mint: best, size: p.probeSol });
          orders.push({
            side: 'buy',
            client_id: id,
            mint: best,
            quote_lamports: BigInt(Math.floor(p.probeSol * SOL)),
            max_slippage_bps: 5000,
          });
        }
      }

      return orders.slice(0, 16);
    },
  };
}
