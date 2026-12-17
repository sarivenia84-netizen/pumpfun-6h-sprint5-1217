// ============================================================================
// pump.fun 6H paper-trading bot — agent-fun/replay/v2, deterministic.
//
// Strategy: selective momentum with equity-compounding sizing, a completion
// rider, a drawdown gate and guardrail probes. Everything is derived from the
// batch stream only — no clock, no Math.random, no environment reads; all maps
// are insertion-ordered, so two runs produce byte-identical action logs.
//
// Curve ledger (per mint, insertion-ordered Map, pruned by slot):
//   a rolling tape of recorded TradeEvents (slot, side, net SOL, buyer wallet,
//   spot price) kept for the last keep slots, plus the CreateEvent slot, how
//   many entries this bot opened on it, and the slot of its last exit.
//
// Entry signal (a curve must hold ALL of; window = p.entryWindow slots):
//   - age >= minAge slots since its CreateEvent (fresh launches are dumps),
//   - real SOL reserve inside [minRqSol, maxRqSol] (sane band),
//   - net SOL inflow over the window >= minNetSol,
//   - >= minBuys buys from >= minBuyers distinct wallets in the window,
//   - acceleration: newer-half net inflow >= accel x older-half inflow,
//   - price up between minPriceUp and maxPriceUp since the window start and
//     within nearHigh of the window's high price,
//   - no single wallet paid more than maxBuyerShare of the window's buy SOL,
//   - the drawdown gate is off (see risk below).
//
// Sizing (equity compounding): equity = cash + mark-to-market of all
// positions (net of curve fee and one tx fee). Each position targets
// stakeFrac of equity; the first buy is initialFrac of that target (partial),
// then pyramid adds of addFrac of the target while the entry signal still
// holds and price holds above the last entry price (by addStep), until the
// target stake is reached. Every buy is capped by the 1%-of-real-reserve rule
// (state.maxBuyLamports) and by free cash; momentum uses at most maxMain of
// caps.max_open_positions (the rest is left for probes).
//
// Completion rider: the bonding curve completes when its real SOL reserve
// reaches ~85 SOL (virtual 30 SOL / 1.073e15 tokens, real tokens 793.1e12 ->
// virtual SOL 115 at exhaustion). Once a held curve's reserve climbs into the
// top band (>= rideRqSol, ~82% of the way), the position is held to
// completion: no trailing stop, no stagnant exit — the harness pays completes
// out at final reserves. Only a catastrophic stop (rideStop) or a deeply
// negative flow (rideFadeSol) still exits while riding.
//
// Exits (whole-position sells only, per-mint cooldown after an exit):
//   - stop-loss on cost: value < cost * (1 - stopLoss),
//   - trailing stop from best mark value, armed at cost * (1 + trailArm):
//     value < best * (1 - trail),
//   - fade exit: net SOL flow over fadeWindow slots < -fadeNetSol,
//   - stagnant exit: held > stagnantSlots slots and value <= cost (recycles
//     the slot; the other exits protect winners, this one frees dead capital).
//
// Drawdown gate: track the running peak equity; while equity is more than
// ddGate below the peak, send no new buys at all (first entries or pyramid
// adds) — pause until equity makes a new peak (which resets the gap). Exits
// and guardrail probes are never gated.
//
// Guardrail probes (breadth): the run must end with >= 20 distinct coins
// traded in round trips of >= 0.01 SOL each. Measured against a pace set in
// block time (paceSecs), when my filled orders or distinct coins lag
// targetFills / targetCoins, buy probeSol (>= 0.01 SOL round trip) on a
// liquid, mature curve (>= probeMinRqSol real SOL, >= probeMinTrades recorded
// trades, age >= probeMinAge slots when known) and sell the whole probe as
// soon as its buy lands. At most maxProbes in flight, so probes keep risk
// tiny.
//
// Money arithmetic: order amounts are BigInt lamports/token amounts on the
// wire; ratio/valuation math uses Number (all values far below 2^53) as the
// vendored baselines do. All tunables live in DEFAULT_PARAMS (one place,
// picked with the kit's local engine port on the dev window); runs under
// `node main.ts`: zero dependencies, erasable TypeScript only.
// ============================================================================

import { runBot } from './vendor/makefun-bot.ts';
import { pathToFileURL } from 'node:url';
import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS = 1e9;
/** Protocol 95 bps + creator 30 bps per side (hello.fees may differ slightly; this is for valuation). */
const CURVE_FEE = 0.0125;

export interface Params {
  // ---- entry signal ----
  /** Slots of tape the signal reads. */
  entryWindow: number;
  /** Net SOL inflow over the window. */
  minNetSol: number;
  /** Buy trades in the window. */
  minBuys: number;
  /** Distinct buying wallets in the window. */
  minBuyers: number;
  /** Rise over the window start, lower bound ... */
  minPriceUp: number;
  /** ...and upper bound (already-ran curves are chases). */
  maxPriceUp: number;
  /** Newer-half inflow >= accel x older-half inflow. */
  accel: number;
  /** Price now >= nearHigh x the window high. */
  nearHigh: number;
  /** Largest wallet <= maxBuyerShare of window buy SOL. */
  maxBuyerShare: number;
  /** Real SOL reserve band, lower bound (also keeps the 1% cap >= minBuySol). */
  minRqSol: number;
  /** ...and upper bound (stops adds high). */
  maxRqSol: number;
  /** Slots since CreateEvent before entries are allowed. */
  minAge: number;

  // ---- sizing / slots ----
  /** Target stake per position, as a share of equity. */
  stakeFrac: number;
  /** First buy: this share of the target (partial entry). */
  initialFrac: number;
  /** Each pyramid add: this share of the target. */
  addFrac: number;
  /** Adds only above the last entry price by this much. */
  addStep: number;
  /** Momentum positions; the rest of caps.max_open_positions is for probes. */
  maxMain: number;
  /** Orders below this are not worth the tx fee; keeps every round trip > 0.01 SOL. */
  minBuySol: number;
  /** Buys: reject fills this much worse (bps) than decision reserves. */
  buySlipBps: number;
  /** Sells: whole-position risk-off, accept any price. */
  sellSlipBps: number;

  // ---- risk ----
  /** Pause new buying while equity is more than this under its running peak. */
  ddGate: number;
  /** Stop-loss: value < cost * (1 - stopLoss). */
  stopLoss: number;
  /** Trailing arms once value reached cost * (1 + trailArm). */
  trailArm: number;
  /** ...and exits when value < best mark value * (1 - trail). */
  trail: number;
  /** Fade exit window (slots). */
  fadeWindow: number;
  /** Exit when net flow over the window < -fadeNetSol. */
  fadeNetSol: number;
  /** Exit stale positions still at/below cost after this many slots. */
  stagnantSlots: number;
  /** Rider band: real SOL reserve near the ~85 SOL completion reserve. */
  rideRqSol: number;
  /** Riding: only value < cost * (1 - rideStop) still exits. */
  rideStop: number;
  /** ...or flow < -rideFadeSol over fadeWindow. */
  rideFadeSol: number;

  // ---- churn control ----
  /** Slots before the same curve may be entered again. */
  cooldown: number;
  /** Entries per curve over the run. */
  maxEntries: number;

  // ---- guardrail probes (breadth) ----
  /** The 6h window, in block-time seconds (the pace's unit). */
  paceSecs: number;
  /** Distinct coins the pace asks for (> guardrail 20). */
  targetCoins: number;
  /** My own filled orders the pace asks for (= 100 round trips of 2 fills). */
  targetFills: number;
  /** Probe buy size (>= 0.01 SOL round-trip guardrail). */
  probeSol: number;
  /** Probes only on liquid curves (real SOL reserve). */
  probeMinRqSol: number;
  /** ...and mature ones (recorded trades so far). */
  probeMinTrades: number;
  /** Skip curves younger than this (when creation is known). */
  probeMinAge: number;
  /** Probes in flight at once. */
  maxProbes: number;
  /** Never send more than this many orders per reply (grader cap may be lower). */
  maxOrdersSoftCap: number;
}

export const DEFAULT_PARAMS: Params = {
  // ---- entry signal ----
  entryWindow: 30, // 12 s of chain time
  minNetSol: 2.5,
  minBuys: 4,
  minBuyers: 9,
  minPriceUp: 0.06,
  maxPriceUp: 1.2,
  accel: 1.2,
  nearHigh: 0.95,
  maxBuyerShare: 0.5,
  minRqSol: 3,
  maxRqSol: 45,
  minAge: 800,

  // ---- sizing / slots ----
  stakeFrac: 0.1,
  initialFrac: 0.15,
  addFrac: 0.3,
  addStep: 0.002,
  maxMain: 4,
  minBuySol: 0.02,
  buySlipBps: 1000,
  sellSlipBps: 10_000,

  // ---- risk ----
  ddGate: 0.15,
  stopLoss: 0.18,
  trailArm: 0.05,
  trail: 0.25,
  fadeWindow: 40,
  fadeNetSol: 2,
  stagnantSlots: 1500,
  rideRqSol: 70,
  rideStop: 0.4,
  rideFadeSol: 4,

  // ---- churn control ----
  cooldown: 150,
  maxEntries: 1,

  // ---- guardrail probes (breadth) ----
  paceSecs: 14_400,
  targetCoins: 24,
  targetFills: 120,
  probeSol: 0.02,
  probeMinRqSol: 5,
  probeMinTrades: 50,
  probeMinAge: 300,
  maxProbes: 2,
  maxOrdersSoftCap: 16,
};

// ------------------------------------------------------------------------------

interface Trade {
  slot: number;
  buy: boolean;
  /** SOL side of the recorded trade, curve fees included. */
  sol: number;
  user: string;
  /** Spot price (virtual quote / virtual token) after the trade. */
  price: number;
}

/** Per-mint rolling tape: the curve ledger. */
interface Tape {
  created: number | null;
  trades: Trade[];
  entries: number;
  lastExit: number;
}

/** One of this bot's open positions (probe positions are tracked separately). */
interface Held {
  opened: number;
  /** Best mark-to-market value seen (SOL, net of curve fee and one tx fee). */
  peakValue: number;
  /** SOL sent in buys for this position so far (fees included). */
  invested: number;
  /** Any buy of this position filled. */
  filled: boolean;
  /** An exit sell has been decided (blocks adds). */
  exiting: boolean;
  /** Recorded price when the last buy was decided. */
  lastAddPrice: number;
  lastValue: number;
}

/** Mark-to-market value of a held position (SOL, net of curve fee and tx fee). */
function valueOf(state: BotState, mint: Pubkey, tokenAmount: bigint): number {
  const curve = state.curves.get(mint);
  if (curve === undefined) return 0;
  const tokens = Number(tokenAmount);
  const vq = Number(curve.virtual_quote_reserves);
  const vt = Number(curve.virtual_token_reserves);
  if (vt + tokens <= 0) return 0;
  const gross = (tokens * vq) / (vt + tokens); // constant-product sell-out, pre-fee
  const tx = Number(state.txFeeLamports());
  return Math.max(0, gross * (1 - CURVE_FEE) - tx) / LAMPORTS;
}

export function createBot(p: Params = DEFAULT_PARAMS): Bot {
  const keep = p.entryWindow + 10; // tape prune span (>= window, fade window)
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  /** Probe round trips in flight, by mint: false while buying, true once selling. */
  const probes = new Map<Pubkey, boolean>();
  /** Coins this bot has traded (its own fills; harness closes excluded). */
  const myCoins = new Set<Pubkey>();
  let myFills = 0;
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  let peakEquity = 0;
  let batches = 0;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, trades: [], entries: 0, lastExit: -1e12 };
      tapes.set(mint, t);
    }
    return t;
  };

  /** Entry signal on a curve's tape at slot `now`. */
  const entrySignal = (t: Tape, now: number, rqSol: number): boolean => {
    if (rqSol < p.minRqSol || rqSol > p.maxRqSol) return false;
    if (t.created === null || now - t.created < p.minAge) return false;
    const from = now - p.entryWindow;
    const mid = now - p.entryWindow / 2;
    let buySol = 0;
    let sellSol = 0;
    let buys = 0;
    let netOld = 0;
    let netNew = 0;
    let startPrice = -1;
    let high = 0;
    let last = 0;
    const byUser = new Map<string, number>();
    for (const tr of t.trades) {
      if (tr.slot <= from) {
        startPrice = tr.price; // price at the window start
        continue;
      }
      if (startPrice < 0) startPrice = tr.price;
      const signed = tr.buy ? tr.sol : -tr.sol;
      if (tr.slot <= mid) netOld += signed;
      else netNew += signed;
      if (tr.buy) {
        buySol += tr.sol;
        buys++;
        byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol);
      } else {
        sellSol += tr.sol;
      }
      if (tr.price > high) high = tr.price;
      last = tr.price;
    }
    if (buys < p.minBuys || byUser.size < p.minBuyers) return false;
    if (buySol - sellSol < p.minNetSol) return false;
    if (startPrice <= 0) return false;
    const up = last / startPrice - 1;
    if (up < p.minPriceUp || up > p.maxPriceUp) return false;
    if (last < high * p.nearHigh) return false;
    if (netNew <= 0 || netNew < p.accel * netOld) return false;
    let top = 0;
    for (const v of byUser.values()) if (v > top) top = v;
    if (top > p.maxBuyerShare * buySol) return false;
    return true;
  };

  /** Net recorded SOL (buys minus sells) over the last `w` slots. */
  const netFlow = (t: Tape, now: number, w: number): number => {
    let net = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - w) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  return {
    onHello(state: BotState): void {
      peakEquity = Number(state.hello.capital.lamports) / LAMPORTS;
      console.error(
        `[bot] hello: capital ${Number(state.hello.capital.lamports) / LAMPORTS} SOL, ` +
          `caps ${JSON.stringify(state.hello.caps)}, latency ${state.hello.latency_slots} slots, ` +
          `tx fee ${state.txFeeLamports()} lamports/order, seed ${state.hello.seed}`,
      );
    },

    onBatch(state: BotState, batch: Batch): OrderInput[] {
      batches++;
      const now = batch.slot;
      const cap = Math.min(state.hello.caps.max_orders_per_batch, p.maxOrdersSoftCap);
      const tx = Number(state.txFeeLamports()) / LAMPORTS;
      const orders: OrderInput[] = [];

      // My own fills (harness closes have `_` client ids and are excluded).
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          myFills++;
          myCoins.add(f.mint);
        }
      }

      // Fold events into the ledger; track block time for the probe pace.
      const traded = new Set<Pubkey>();
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          tapeOf(e.mint).created = e.slot;
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          t.trades.push({
            slot: e.slot,
            buy: e.is_buy,
            sol: Number(e.sol_amount) / LAMPORTS,
            user: e.user,
            price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
          });
          traded.add(e.mint);
        }
      }
      // Prune tapes by slot (insertion-ordered maps; only hot mints need pruning).
      const horizon = now - keep;
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= horizon) cut++;
        if (cut > 0) t.trades.splice(0, cut);
      }

      // Orders still in flight, by mint: never stack orders on one mint in a reply.
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) {
        pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
      }

      // Equity and the drawdown gate. Equity = cash + mark-to-market of every
      // position (net of curve fee and one tx fee). A new peak resets the gate.
      let equity = Number(state.cash) / LAMPORTS;
      for (const [mint, pos] of state.positions) {
        const v = valueOf(state, mint, pos.token_amount);
        equity += v;
        const h = held.get(mint);
        if (h !== undefined) {
          h.lastValue = v;
          if (v > h.peakValue) h.peakValue = v;
        }
      }
      if (equity > peakEquity) peakEquity = equity;
      const dd = peakEquity > 0 ? (peakEquity - equity) / peakEquity : 0;
      const ddPaused = dd > p.ddGate;

      // ---- exits first (whole-position sells) ----
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        if (pos === undefined) {
          // Position gone: our sell filled, the harness closed it (complete /
          // flatten) or wrote it off. Cooldown applies to real round trips only.
          if (!pendingByMint.has(mint)) {
            const t = tapes.get(mint);
            if (t !== undefined) {
              if (h.filled) t.lastExit = now;
              else t.entries--; // the entry never filled; give the slot back
            }
            held.delete(mint);
          }
          continue;
        }
        h.filled = true;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue; // harness closes completes
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        const v = h.lastValue;
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        const riding = rqSol >= p.rideRqSol;
        let exit = false;
        if (v < cost * (1 - (riding ? p.rideStop : p.stopLoss))) exit = true;
        if (!exit && !riding && h.peakValue >= cost * (1 + p.trailArm) && v < h.peakValue * (1 - p.trail)) exit = true;
        if (!exit && netFlow(tapeOf(mint), now, p.fadeWindow) < -(riding ? p.rideFadeSol : p.fadeNetSol)) exit = true;
        if (!exit && !riding && now - h.opened > p.stagnantSlots && v <= cost) exit = true;
        if (!exit) continue;
        h.exiting = true;
        if (pendingByMint.has(mint)) {
          // A sell already in flight: wait for it. (A buy in flight is fine:
          // sell what we hold now; the later buy fill gets sold next batch.)
          let sellPending = false;
          for (const po of state.pending.values()) {
            if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
          }
          if (sellPending) continue;
        }
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: p.sellSlipBps });
      }

      // ---- probe round trips: sell the whole probe once its buy has landed ----
      for (const [mint, selling] of probes) {
        const pos = state.positions.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint); // rejected/failed: retry later
          continue;
        }
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: p.sellSlipBps });
        if (!selling) probes.set(mint, true);
      }

      // ---- entries and pyramid adds (the drawdown gate pauses all new buys) ----
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let mainLeft = p.maxMain - held.size;
      if (!ddPaused) {
        for (const mint of traded) {
          if (orders.length >= cap) break;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          if (pendingByMint.has(mint) || probes.has(mint)) continue;
          const t = tapes.get(mint)!;
          const h = held.get(mint);
          const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
          const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
          let want: number;
          if (h === undefined) {
            if (slotsLeft <= 0 || mainLeft <= 0) continue;
            if (t.entries >= p.maxEntries || now - t.lastExit < p.cooldown) continue;
            if (!entrySignal(t, now, rqSol)) continue;
            want = equity * p.stakeFrac * p.initialFrac; // first buy: partial
          } else {
            // Pyramid adds: only while the entry signal still holds, the price
            // holds above the last entry price, and the target stake is not met.
            if (h.exiting || !h.filled) continue;
            if (h.invested >= equity * p.stakeFrac - p.minBuySol) continue;
            if (price < h.lastAddPrice * (1 + p.addStep)) continue;
            if (!entrySignal(t, now, rqSol)) continue;
            want = Math.min(equity * p.stakeFrac * p.addFrac, equity * p.stakeFrac - h.invested);
          }
          // Every buy within the 1%-of-real-reserve cap and free cash.
          const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
          let amount = Math.min(capSol, want);
          if (amount > free - tx) amount = free - tx;
          if (amount < p.minBuySol) continue;
          const lamports = BigInt(Math.floor(amount * LAMPORTS));
          orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.buySlipBps });
          free -= amount + tx;
          if (h === undefined) {
            held.set(mint, { opened: now, peakValue: 0, invested: amount, filled: false, exiting: false, lastAddPrice: price, lastValue: 0 });
            t.entries++;
            slotsLeft--;
            mainLeft--;
          } else {
            h.invested += amount;
            h.lastAddPrice = price;
          }
        }
      }

      // ---- guardrail probes: keep breadth/fill pace in block time ----
      if (probes.size < p.maxProbes && slotsLeft > 0 && firstTime !== null && lastTime !== null && lastTime > firstTime) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        const needCoins = myCoins.size < Math.ceil(p.targetCoins * pace);
        const needFills = myFills < Math.ceil(p.targetFills * pace);
        if (needCoins || needFills) {
          for (const mint of state.curves.keys()) {
            if (orders.length >= cap || probes.size >= p.maxProbes || slotsLeft <= 0) break;
            if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (needCoins && !needFills && myCoins.has(mint)) continue; // breadth: new coins first
            const curve = state.curves.get(mint)!;
            if (curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < p.probeMinRqSol) continue;
            if (curve.trades < p.probeMinTrades) continue;
            if (curve.created_slot !== null && now - curve.created_slot < p.probeMinAge) continue;
            if (free < p.probeSol + 2 * tx) break;
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)), max_slippage_bps: p.buySlipBps });
            probes.set(mint, false);
            free -= p.probeSol + tx;
            slotsLeft--;
          }
        }
      }

      if (batches % 10_000 === 0) {
        console.error(
          `[bot] batch ${batches} slot ${now}: equity ${equity.toFixed(4)} SOL (peak ${peakEquity.toFixed(4)}, dd ${(dd * 100).toFixed(1)}%${ddPaused ? ', GATED' : ''}), ` +
            `held ${held.size}, probes ${probes.size}, fills ${myFills}, coins ${myCoins.size}`,
        );
      }
      return orders;
    },

    onDone(state: BotState, done): void {
      const final = Number(done.account.cash_lamports) / LAMPORTS;
      const start = Number(state.hello.capital.lamports) / LAMPORTS;
      console.error(
        `[bot] done (${done.reason}) after ${batches} batches: final cash ${final.toFixed(6)} SOL, ` +
          `net PnL ${(final - start).toFixed(6)} SOL, my fills ${myFills}, distinct coins ${myCoins.size}`,
      );
    },
  };
}

// Start the wire loop only when executed directly (`node main.ts`), so the kit's
// offline engine port can import this file and sweep DEFAULT_PARAMS.
if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await runBot(createBot());
}
