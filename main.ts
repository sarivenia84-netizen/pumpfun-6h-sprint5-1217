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
//   spot price) kept for the last KEEP slots, plus the CreateEvent slot, how
//   many entries this bot opened on it, and the slot of its last exit.
//
// Entry signal (a curve must hold ALL of; window = ENTRY_WINDOW slots):
//   - age >= MIN_AGE slots since its CreateEvent (fresh launches are dumps),
//   - real SOL reserve inside [MIN_RQ_SOL, MAX_RQ_SOL] (sane band),
//   - net SOL inflow over the window >= MIN_NET_SOL,
//   - >= MIN_BUYS buys from >= MIN_BUYERS distinct wallets in the window,
//   - acceleration: newer-half net inflow >= ACCEL x older-half inflow,
//   - price up between MIN_PRICE_UP and MAX_PRICE_UP since the window start
//     and within NEAR_HIGH of the window's high price,
//   - no single wallet paid more than MAX_BUYER_SHARE of the window's buy SOL,
//   - the drawdown gate is off (see risk below).
//
// Sizing (equity compounding): equity = cash + mark-to-market of all
// positions (net of curve fee and one tx fee). Each position targets
// STAKE_FRAC of equity; the first buy is INITIAL_FRAC of that target (partial),
// then pyramid adds of ADD_FRAC of the target while the entry signal still
// holds and price holds above the last entry price (by ADD_STEP), until the
// target stake is reached. Every buy is capped by the 1%-of-real-reserve rule
// (state.maxBuyLamports) and by free cash; momentum uses at most MAX_MAIN of
// caps.max_open_positions (the rest is left for probes).
//
// Completion rider: the bonding curve completes when its real SOL reserve
// reaches ~85 SOL (virtual 30 SOL / 1.073e15 tokens, real tokens 793.1e12 ->
// virtual SOL 115 at exhaustion). Once a held curve's reserve climbs into the
// top band (>= RIDE_RQ_SOL, ~82% of the way), the position is held to
// completion: no trailing stop, no stagnant exit — the harness pays completes
// out at final reserves. Only a catastrophic stop (RIDE_STOP) or a deeply
// negative flow (RIDE_FADE_SOL) still exits while riding.
//
// Exits (whole-position sells only, per-mint COOLDOWN after an exit):
//   - stop-loss on cost: value < cost * (1 - STOP_LOSS),
//   - trailing stop from best mark value, armed at cost * (1 + TRAIL_ARM):
//     value < best * (1 - TRAIL),
//   - fade exit: net SOL flow over FADE_WINDOW slots < -FADE_NET_SOL,
//   - stagnant exit: held > STAGNANT_SLOTS slots and value <= cost (recycles
//     the slot; the other exits protect winners, this one frees dead capital).
//
// Drawdown gate: track the running peak equity; while equity is more than
// DD_GATE below the peak, send no new buys at all (first entries or pyramid
// adds) — pause until equity makes a new peak (which resets the gap). Exits
// and guardrail probes are never gated.
//
// Guardrail probes (breadth): the run must end with >= 20 distinct coins
// traded in round trips of >= 0.01 SOL each. Measured against a pace set in
// block time (PACE_SECS), when my filled orders or distinct coins lag
// TARGET_FILLS / TARGET_COINS, buy PROBE_SOL (>= 0.01 SOL round trip) on a
// liquid, mature curve (>= PROBE_MIN_RQ_SOL real SOL, >= PROBE_MIN_TRADES
// recorded trades, age >= PROBE_MIN_AGE slots when known) and sell the whole
// probe as soon as its buy lands. At most MAX_PROBES in flight, so probes keep
// risk tiny.
//
// All chosen numbers (concrete defaults, see the constants below): window 30
// slots; net inflow 1.2 SOL; 4 buys / 5 buyers; rise band [+6%, +120%]; near
// high 97%; acceleration 1.2x; whale share <= 50%; reserve band [3, 55] SOL;
// age >= 500 slots; stake 14% of equity (40% first / 30% per add, step 0.2%);
// 4 momentum slots; min order 0.02 SOL; buy slippage 2000 bps, sells 10000;
// DD gate 15%; stop 18%; trail 25% armed at +5%; fade -1.5 SOL over 12 slots;
// stagnant after 1500 slots at/below cost; rider at 70 SOL real reserve with
// catastrophic stop 40% and deep fade -4 SOL; cooldown 150 slots; <= 2 entries
// per curve; probes 0.02 SOL, targets 24 coins / 200 fills over 6h.
//
// Money arithmetic: order amounts are BigInt lamports/token amounts on the
// wire; ratio/valuation math uses Number (all values far below 2^53) as the
// vendored baselines do. Runs under `node main.ts`: zero dependencies,
// erasable TypeScript only.
// ============================================================================

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS = 1e9;
/** Protocol 95 bps + creator 30 bps per side (hello.fees may differ slightly; this is for valuation). */
const CURVE_FEE = 0.0125;

// ---- entry signal -----------------------------------------------------------
const ENTRY_WINDOW = 30; // slots of tape the signal reads (12 s of chain time)
const MIN_NET_SOL = 1.2; // net SOL inflow over the window
const MIN_BUYS = 4; // buy trades in the window
const MIN_BUYERS = 5; // distinct buying wallets in the window
const MIN_PRICE_UP = 0.06; // rise over the window start, lower bound
const MAX_PRICE_UP = 1.2; // ...and upper bound (already-ran curves are chases)
const ACCEL = 1.2; // newer-half inflow >= ACCEL x older-half inflow
const NEAR_HIGH = 0.97; // price now >= 97% of the window high
const MAX_BUYER_SHARE = 0.5; // largest wallet <= 50% of window buy SOL
const MIN_RQ_SOL = 3; // real SOL reserve band, lower bound (also keeps the
const MAX_RQ_SOL = 55; // 1% cap >= 0.03 SOL >= MIN_BUY_SOL, and stops adds high)
const MIN_AGE = 500; // slots since CreateEvent (~3.3 min) before entries

// ---- sizing / slots ----------------------------------------------------------
const STAKE_FRAC = 0.14; // target stake per position, as a share of equity
const INITIAL_FRAC = 0.4; // first buy: this share of the target (partial entry)
const ADD_FRAC = 0.3; // each pyramid add: this share of the target
const ADD_STEP = 0.002; // adds only above the last entry price by this much
const MAX_MAIN = 4; // momentum positions; caps.max_open_positions minus this is
//                         left for probes (5 slots total, 1% reserve cap per buy)
const MIN_BUY_SOL = 0.02; // orders below this are not worth the tx fee; also
//                         keeps every round trip >= 0.02 SOL > 0.01 guardrail
const BUY_SLIP_BPS = 2000; // buys: reject fills 20% worse than decision reserves
const SELL_SLIP_BPS = 10_000; // sells: whole-position risk-off, accept any price

// ---- risk --------------------------------------------------------------------
const DD_GATE = 0.15; // pause new buying while equity is >15% under its peak
const STOP_LOSS = 0.18; // stop-loss: value < cost * 0.82
const TRAIL_ARM = 0.05; // trailing arms once value reached cost * 1.05
const TRAIL = 0.25; // ...and exits when value < best mark value * 0.75
const FADE_WINDOW = 12; // fade exit window (slots)
const FADE_NET_SOL = 1.5; // exit when net flow over the window < -1.5 SOL
const STAGNANT_SLOTS = 1500; // exit stale positions still at/below cost
const RIDE_RQ_SOL = 70; // rider band: real SOL reserve near the ~85 completion
const RIDE_STOP = 0.4; // riding: only value < cost * 0.6 ...
const RIDE_FADE_SOL = 4; // ...or flow < -4 SOL over FADE_WINDOW still exits

// ---- churn control -----------------------------------------------------------
const COOLDOWN = 150; // slots before the same curve may be entered again
const MAX_ENTRIES = 2; // entries per curve over the run
const KEEP = ENTRY_WINDOW + 10; // tape prune span (>= window, fade window)

// ---- guardrail probes (breadth) ----------------------------------------------
const PACE_SECS = 14_400; // the 6h window, in block-time seconds
const TARGET_COINS = 24; // distinct coins the pace asks for (> guardrail 20)
const TARGET_FILLS = 200; // my own filled orders (= 100 round trips of 2 fills)
const PROBE_SOL = 0.02; // probe buy size (>= 0.01 SOL round-trip guardrail)
const PROBE_MIN_RQ_SOL = 5; // probes only on liquid curves
const PROBE_MIN_TRADES = 50; // ...and mature ones (recorded trades so far)
const PROBE_MIN_AGE = 300; // skip curves younger than this (when creation known)
const MAX_PROBES = 2; // probes in flight at once
const MAX_ORDERS_SOFT_CAP = 16; // never send more than this many orders/reply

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

function createBot(): Bot {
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
    if (rqSol < MIN_RQ_SOL || rqSol > MAX_RQ_SOL) return false;
    if (t.created === null || now - t.created < MIN_AGE) return false;
    const from = now - ENTRY_WINDOW;
    const mid = now - ENTRY_WINDOW / 2;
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
    if (buys < MIN_BUYS || byUser.size < MIN_BUYERS) return false;
    if (buySol - sellSol < MIN_NET_SOL) return false;
    if (startPrice <= 0) return false;
    const up = last / startPrice - 1;
    if (up < MIN_PRICE_UP || up > MAX_PRICE_UP) return false;
    if (last < high * NEAR_HIGH) return false;
    if (netNew <= 0 || netNew < ACCEL * netOld) return false;
    let top = 0;
    for (const v of byUser.values()) if (v > top) top = v;
    if (top > MAX_BUYER_SHARE * buySol) return false;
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
      const cap = Math.min(state.hello.caps.max_orders_per_batch, MAX_ORDERS_SOFT_CAP);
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
      const horizon = now - KEEP;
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
      const ddPaused = dd > DD_GATE;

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
        const riding = rqSol >= RIDE_RQ_SOL;
        let exit = false;
        if (v < cost * (1 - (riding ? RIDE_STOP : STOP_LOSS))) exit = true;
        if (!exit && !riding && h.peakValue >= cost * (1 + TRAIL_ARM) && v < h.peakValue * (1 - TRAIL)) exit = true;
        if (!exit && netFlow(tapeOf(mint), now, FADE_WINDOW) < -(riding ? RIDE_FADE_SOL : FADE_NET_SOL)) exit = true;
        if (!exit && !riding && now - h.opened > STAGNANT_SLOTS && v <= cost) exit = true;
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
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIP_BPS });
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
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIP_BPS });
        if (!selling) probes.set(mint, true);
      }

      // ---- entries and pyramid adds (the drawdown gate pauses all new buys) ----
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let mainLeft = MAX_MAIN - held.size;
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
            if (t.entries >= MAX_ENTRIES || now - t.lastExit < COOLDOWN) continue;
            if (!entrySignal(t, now, rqSol)) continue;
            want = equity * STAKE_FRAC * INITIAL_FRAC; // first buy: partial
          } else {
            // Pyramid adds: only while the entry signal still holds, the price
            // holds above the last entry price, and the target stake is not met.
            if (h.exiting || !h.filled) continue;
            if (h.invested >= equity * STAKE_FRAC - MIN_BUY_SOL) continue;
            if (price < h.lastAddPrice * (1 + ADD_STEP)) continue;
            if (!entrySignal(t, now, rqSol)) continue;
            want = Math.min(equity * STAKE_FRAC * ADD_FRAC, equity * STAKE_FRAC - h.invested);
          }
          // Every buy within the 1%-of-real-reserve cap and free cash.
          const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
          let amount = Math.min(capSol, want);
          if (amount > free - tx) amount = free - tx;
          if (amount < MIN_BUY_SOL) continue;
          const lamports = BigInt(Math.floor(amount * LAMPORTS));
          orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: BUY_SLIP_BPS });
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
      if (probes.size < MAX_PROBES && slotsLeft > 0 && firstTime !== null && lastTime !== null && lastTime > firstTime) {
        const pace = Math.min(1, (lastTime - firstTime) / PACE_SECS);
        const needCoins = myCoins.size < Math.ceil(TARGET_COINS * pace);
        const needFills = myFills < Math.ceil(TARGET_FILLS * pace);
        if (needCoins || needFills) {
          for (const mint of state.curves.keys()) {
            if (orders.length >= cap || probes.size >= MAX_PROBES || slotsLeft <= 0) break;
            if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (needCoins && !needFills && myCoins.has(mint)) continue; // breadth: new coins first
            const curve = state.curves.get(mint)!;
            if (curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < PROBE_MIN_RQ_SOL) continue;
            if (curve.trades < PROBE_MIN_TRADES) continue;
            if (curve.created_slot !== null && now - curve.created_slot < PROBE_MIN_AGE) continue;
            if (free < PROBE_SOL + 2 * tx) break;
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(PROBE_SOL * LAMPORTS)), max_slippage_bps: BUY_SLIP_BPS });
            probes.set(mint, false);
            free -= PROBE_SOL + tx;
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

await runBot(createBot());
