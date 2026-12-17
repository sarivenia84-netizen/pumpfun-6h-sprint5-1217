import { pathToFileURL } from 'node:url';
import { runBot } from './vendor/makefun-bot.ts';
import type {
  Batch,
  Bot,
  BotState,
  Curve,
  Holding,
  OrderInput,
  Pubkey,
} from './vendor/makefun-bot.ts';

export interface Params {
  window: number;
  minAge: number;
  minRqSol: number;
  maxRqSol: number;
  minNetSol: number;
  minBuys: number;
  minBuyers: number;
  accel: number;
  minPriceUp: number;
  maxPriceUp: number;
  nearHigh: number;
  maxBuyerShare: number;
  maxSellToBuy: number;
  maxEntries: number;

  targetEquityShare: number;
  initialTargetShare: number;
  addTargetShare: number;
  addStep: number;
  maxMain: number;
  minBuySol: number;
  buySlipBps: number;
  sellSlipBps: number;
  curveFee: number;
  flowScale: number;
  flowRefSol: number;

  stopValue: number;
  trailArm: number;
  looseTrail: number;
  fadeWindow: number;
  fadeNetSol: number;
  maxHold: number;
  cooldown: number;

  firstBankGain: number;
  secondBankGain: number;
  bankShare: number;
  bankedTrail: number;

  rideRqSol: number;
  rideStopValue: number;
  rideFadeNetSol: number;
  drawdown: number;

  targetCoins: number;
  targetFills: number;
  paceSecs: number;
  probeSol: number;
  probeMinRqSol: number;
  probeMinTrades: number;
  probeMinAge: number;
  maxProbes: number;
  probeCooldown: number;
  orderSoftCap: number;
}

export const DEFAULT_PARAMS: Params = {
  window: 30,
  minAge: 800,
  minRqSol: 3,
  maxRqSol: 45,
  minNetSol: 2.5,
  minBuys: 4,
  minBuyers: 9,
  accel: 1.2,
  minPriceUp: 0.06,
  maxPriceUp: 1.2,
  nearHigh: 0.95,
  maxBuyerShare: 0.5,
  maxSellToBuy: 0.7,
  maxEntries: 1,

  targetEquityShare: 0.1,
  initialTargetShare: 0.15,
  addTargetShare: 0.3,
  addStep: 0.002,
  maxMain: 4,
  minBuySol: 0.02,
  buySlipBps: 1000,
  sellSlipBps: 10_000,
  curveFee: 0.0125,
  flowScale: 0,
  flowRefSol: 5,

  stopValue: 0.82,
  trailArm: 1.05,
  looseTrail: 0.75,
  fadeWindow: 40,
  fadeNetSol: 2,
  maxHold: 1500,
  cooldown: 150,

  firstBankGain: 1.4,
  secondBankGain: 3,
  bankShare: 0.25,
  bankedTrail: 0.88,

  rideRqSol: 70,
  rideStopValue: 0.6,
  rideFadeNetSol: 4,
  drawdown: 0.15,

  targetCoins: 24,
  targetFills: 120,
  paceSecs: 14_400,
  probeSol: 0.02,
  probeMinRqSol: 5,
  probeMinTrades: 50,
  probeMinAge: 300,
  maxProbes: 2,
  probeCooldown: 14_400,
  orderSoftCap: 16,
};

const LAMPORTS = 1e9;
const KEEP_EXTRA_SLOTS = 5;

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
}

interface Held {
  opened: number;
  peakValue: number;
  invested: number;
  filled: boolean;
  exiting: boolean;
  lastEntryPrice: number;
  lastValue: number;
  bankRungs: number;
}

type OrderNote =
  | { kind: 'main-buy'; mint: Pubkey; price: number }
  | { kind: 'bank'; mint: Pubkey };

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  const probes = new Set<Pubkey>();
  const probeLast = new Map<Pubkey, number>();
  const notes = new Map<string, OrderNote>();
  const myCoins = new Set<Pubkey>();

  let myFills = 0;
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  let peakEquity = 0;
  let drawdownBlocked = false;
  let nextOrderId = 1;
  let probeCursor = 0;
  const keep = Math.max(p.window, p.fadeWindow) + KEEP_EXTRA_SLOTS;

  const tapeOf = (mint: Pubkey): Tape => {
    let tape = tapes.get(mint);
    if (tape === undefined) {
      tape = { created: null, trades: [], entries: 0, lastExit: -1e12 };
      tapes.set(mint, tape);
    }
    return tape;
  };

  const entrySignal = (tape: Tape, now: number, rqSol: number): boolean => {
    if (rqSol < p.minRqSol || rqSol > p.maxRqSol) return false;
    if (tape.created === null || now - tape.created < p.minAge) return false;

    const from = now - p.window;
    const mid = now - p.window / 2;
    const byBuyer = new Map<string, number>();
    let buySol = 0;
    let sellSol = 0;
    let buys = 0;
    let oldFlow = 0;
    let newFlow = 0;
    let startPrice = -1;
    let high = 0;
    let last = 0;

    for (const trade of tape.trades) {
      if (trade.slot <= from) {
        startPrice = trade.price;
        continue;
      }
      if (startPrice < 0) startPrice = trade.price;
      const signed = trade.buy ? trade.sol : -trade.sol;
      if (trade.slot <= mid) oldFlow += signed;
      else newFlow += signed;
      if (trade.buy) {
        buySol += trade.sol;
        buys++;
        byBuyer.set(trade.user, (byBuyer.get(trade.user) ?? 0) + trade.sol);
      } else {
        sellSol += trade.sol;
      }
      if (trade.price > high) high = trade.price;
      last = trade.price;
    }

    if (buys < p.minBuys || byBuyer.size < p.minBuyers) return false;
    if (buySol - sellSol < p.minNetSol) return false;
    if (newFlow <= 0 || newFlow < p.accel * oldFlow) return false;
    if (startPrice <= 0 || last <= 0) return false;
    const up = last / startPrice - 1;
    if (up < p.minPriceUp || up > p.maxPriceUp) return false;
    if (last < high * p.nearHigh) return false;
    let largestBuyer = 0;
    for (const sol of byBuyer.values()) if (sol > largestBuyer) largestBuyer = sol;
    if (largestBuyer > p.maxBuyerShare * buySol) return false;
    if (sellSol > p.maxSellToBuy * buySol) return false;
    return true;
  };

  const netFlow = (tape: Tape, now: number, window: number): number => {
    let net = 0;
    for (let i = tape.trades.length - 1; i >= 0; i--) {
      const trade = tape.trades[i]!;
      if (trade.slot <= now - window) break;
      net += trade.buy ? trade.sol : -trade.sol;
    }
    return net;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const traded = new Set<Pubkey>();
      const txFee = state.txFeeLamports();
      const txSol = Number(txFee) / LAMPORTS;

      for (const fill of batch.fills) {
        if (fill.status === 'filled' && !fill.client_id.startsWith('_')) {
          myFills++;
          myCoins.add(fill.mint);
        }
        const note = notes.get(fill.client_id);
        if (note === undefined) continue;
        notes.delete(fill.client_id);
        if (note.kind === 'main-buy') {
          const position = held.get(note.mint);
          if (position !== undefined && fill.status === 'filled') {
            position.filled = true;
            position.invested += Number(fill.quote_lamports) / LAMPORTS;
            position.lastEntryPrice = note.price;
          }
        } else {
          const position = held.get(note.mint);
          if (position !== undefined && fill.status === 'filled') {
            position.bankRungs++;
            const remaining = state.positions.get(note.mint)?.token_amount ?? 0n;
            const sold = BigInt(fill.token_amount);
            const beforeBank = remaining + sold;
            // Preserve the remainder's best mark on a comparable post-bank token basis.
            position.peakValue =
              beforeBank > 0n
                ? position.peakValue * (Number(remaining) / Number(beforeBank))
                : 0;
          }
        }
      }

      for (const event of batch.events) {
        if (event.block_time !== null) {
          if (firstTime === null) firstTime = event.block_time;
          if (lastTime === null || event.block_time > lastTime) lastTime = event.block_time;
        }
        if (event.event === 'CreateEvent') {
          tapeOf(event.mint).created = event.slot;
        } else if (event.event === 'TradeEvent') {
          const tape = tapeOf(event.mint);
          const virtualTokens = Number(event.virtual_token_reserves);
          tape.trades.push({
            slot: event.slot,
            buy: event.is_buy,
            sol: Number(event.sol_amount) / LAMPORTS,
            user: event.user,
            price: virtualTokens > 0 ? Number(event.virtual_quote_reserves) / virtualTokens : 0,
          });
          traded.add(event.mint);
        }
      }

      for (const tape of tapes.values()) {
        let cut = 0;
        while (cut < tape.trades.length && tape.trades[cut]!.slot <= now - keep) cut++;
        if (cut > 0) tape.trades.splice(0, cut);
      }
      for (const [mint, probedAt] of probeLast) {
        if (now - probedAt >= p.probeCooldown) probeLast.delete(mint);
      }

      const pendingByMint = new Map<Pubkey, number>();
      for (const pending of state.pending.values()) {
        pendingByMint.set(pending.order.mint, (pendingByMint.get(pending.order.mint) ?? 0) + 1);
      }
      const hasPendingSide = (mint: Pubkey, side: 'buy' | 'sell'): boolean => {
        for (const pending of state.pending.values()) {
          if (pending.order.mint === mint && pending.order.side === side) return true;
        }
        return false;
      };

      const marks = new Map(batch.marks.map((mark) => [mark.mint, mark] as const));
      const freshestReserves = (curve: Curve) => {
        const mark = marks.get(curve.mint);
        return mark !== undefined && mark.slot > curve.reserves_slot ? mark : curve;
      };
      const valueOf = (mint: Pubkey, position: Holding): number => {
        const curve = state.curves.get(mint);
        if (curve === undefined) return 0;
        const reserves = freshestReserves(curve);
        const tokens = Number(position.token_amount);
        const virtualTokens = Number(reserves.virtual_token_reserves);
        if (tokens <= 0 || virtualTokens + tokens <= 0) return 0;
        const virtualQuote = Number(reserves.virtual_quote_reserves);
        const gross = (tokens * virtualQuote) / (virtualTokens + tokens) / LAMPORTS;
        return gross * (1 - p.curveFee) - txSol;
      };

      let equity = Number(state.cash) / LAMPORTS;
      for (const [mint, position] of state.positions) equity += valueOf(mint, position);
      if (equity > peakEquity) {
        peakEquity = equity;
        drawdownBlocked = false;
      } else if (equity < peakEquity * (1 - p.drawdown)) {
        drawdownBlocked = true;
      }
      const buysAllowed = !drawdownBlocked;

      const orders: OrderInput[] = [];
      const orderCap = Math.min(p.orderSoftCap, state.hello.caps.max_orders_per_batch);
      let availableCash = state.freeCashLamports();
      const send = (order: Omit<OrderInput, 'client_id'>, note?: OrderNote): boolean => {
        if (orders.length >= orderCap) return false;
        const clientId = `a${nextOrderId++}`;
        const withId = { ...order, client_id: clientId } as OrderInput;
        orders.push(withId);
        availableCash -= txFee;
        if (withId.side === 'buy') availableCash -= BigInt(withId.quote_lamports);
        if (note !== undefined) notes.set(clientId, note);
        return true;
      };

      // Full exits always have priority and are never subject to the drawdown gate.
      for (const [mint, position] of held) {
        const accountPosition = state.positions.get(mint);
        if (accountPosition === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            const tape = tapeOf(mint);
            if (position.filled) tape.lastExit = now;
            else tape.entries = Math.max(0, tape.entries - 1);
          }
          continue;
        }
        position.filled = true;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;

        const value = valueOf(mint, accountPosition);
        const cost = Number(accountPosition.cost_lamports) / LAMPORTS;
        if (value > position.peakValue) position.peakValue = value;
        position.lastValue = value;
        const tape = tapeOf(mint);
        const riding = Number(freshestReserves(curve).real_quote_reserves) / LAMPORTS >= p.rideRqSol;
        let exit = position.exiting;

        if (riding) {
          if (value < cost * p.rideStopValue) exit = true;
          if (netFlow(tape, now, p.fadeWindow) < -p.rideFadeNetSol) exit = true;
        } else {
          if (value < cost * p.stopValue) exit = true;
          if (position.bankRungs > 0) {
            if (value < position.peakValue * p.bankedTrail) exit = true;
          } else if (
            position.peakValue >= cost * p.trailArm &&
            value < position.peakValue * p.looseTrail
          ) {
            exit = true;
          }
          if (netFlow(tape, now, p.fadeWindow) < -p.fadeNetSol) exit = true;
          if (now - position.opened > p.maxHold && value <= cost) exit = true;
        }

        if (!exit) continue;
        position.exiting = true;
        if (hasPendingSide(mint, 'sell')) continue;
        send({
          side: 'sell',
          mint,
          token_amount: accountPosition.token_amount,
          max_slippage_bps: p.sellSlipBps,
        });
      }

      // Each rung sells one quarter of the tokens held at that rung. The account's remaining
      // cost basis is used for the second rung's +300% test.
      for (const [mint, position] of held) {
        if (orders.length >= orderCap) break;
        if (position.exiting || position.bankRungs >= 2 || pendingByMint.has(mint)) continue;
        const accountPosition = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (accountPosition === undefined || curve === undefined || curve.complete) continue;
        const cost = Number(accountPosition.cost_lamports) / LAMPORTS;
        const requiredGain = position.bankRungs === 0 ? p.firstBankGain : p.secondBankGain;
        if (position.lastValue < cost * (1 + requiredGain)) continue;
        const tokens = (accountPosition.token_amount * BigInt(Math.floor(p.bankShare * 100))) / 100n;
        if (tokens <= 0n || tokens >= accountPosition.token_amount) continue;
        send(
          {
            side: 'sell',
            mint,
            token_amount: tokens,
            max_slippage_bps: p.sellSlipBps,
          },
          { kind: 'bank', mint },
        );
      }

      // A probe is closed on the first batch in which its tokens are visible and no order is pending.
      for (const mint of probes) {
        if (orders.length >= orderCap) break;
        const accountPosition = state.positions.get(mint);
        if (accountPosition === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        send({
          side: 'sell',
          mint,
          token_amount: accountPosition.token_amount,
          max_slippage_bps: p.sellSlipBps,
        });
      }

      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let mainCount = held.size;
      const minBuyLamports = BigInt(Math.floor(p.minBuySol * LAMPORTS));

      if (buysAllowed) {
        const buyMints = new Set(traded);
        // Adds remain eligible between trades while their rolling signal holds; entries stay trade-driven.
        for (const mint of held.keys()) buyMints.add(mint);
        for (const mint of buyMints) {
          if (orders.length >= orderCap) break;
          if (pendingByMint.has(mint) || probes.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          const tape = tapeOf(mint);
          const position = held.get(mint);
          const virtualTokens = Number(curve.virtual_token_reserves);
          if (virtualTokens <= 0) continue;
          const price = Number(curve.virtual_quote_reserves) / virtualTokens;
          const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
          const target = equity * p.targetEquityShare;
          let want = 0;
          let isEntry = false;

          if (position === undefined) {
            if (state.positions.has(mint) || slotsLeft <= 0 || mainCount >= p.maxMain) continue;
            if (tape.entries >= p.maxEntries || now - tape.lastExit < p.cooldown) continue;
            if (!entrySignal(tape, now, rqSol)) continue;
            want = target * p.initialTargetShare;
            isEntry = true;
          } else {
            const accountPosition = state.positions.get(mint);
            if (accountPosition === undefined || position.exiting || !position.filled) continue;
            if (position.invested >= target) continue;
            if (price < position.lastEntryPrice * (1 + p.addStep)) continue;
            if (!entrySignal(tape, now, rqSol)) continue;
            want = Math.min(target * p.addTargetShare, target - position.invested);
          }

          let amount = BigInt(Math.floor(want * LAMPORTS));
          const reserveCap = state.maxBuyLamports(mint);
          if (amount > reserveCap) amount = reserveCap;
          if (availableCash - txFee < amount) amount = availableCash - txFee;
          if (amount < minBuyLamports || amount <= 0n) continue;
          if (
            !send(
              {
                side: 'buy',
                mint,
                quote_lamports: amount,
                max_slippage_bps: p.buySlipBps,
              },
              { kind: 'main-buy', mint, price },
            )
          ) {
            break;
          }

          if (isEntry) {
            held.set(mint, {
              opened: now,
              peakValue: 0,
              invested: 0,
              filled: false,
              exiting: false,
              lastEntryPrice: price,
              lastValue: 0,
              bankRungs: 0,
            });
            tape.entries++;
            slotsLeft--;
            mainCount++;
          }
        }
      }

      // Probes use event timestamps from the stream, never a system clock. Rotation and the long
      // per-mint cooldown spread round trips over many coins.
      if (
        probes.size < p.maxProbes &&
        slotsLeft > 0 &&
        firstTime !== null &&
        lastTime !== null
      ) {
        const pace = Math.min(1, Math.max(0, (lastTime - firstTime) / p.paceSecs));
        const needCoins = myCoins.size < Math.ceil(p.targetCoins * pace);
        const needFills = myFills < Math.ceil(p.targetFills * pace);
        const probeLamports = BigInt(Math.floor(p.probeSol * LAMPORTS));
        const mints = Array.from(state.curves.keys());

        const findProbe = (newCoinOnly: boolean): Pubkey | null => {
          if (mints.length === 0) return null;
          for (let step = 0; step < mints.length; step++) {
            const index = (probeCursor + step) % mints.length;
            const mint = mints[index]!;
            if (newCoinOnly && myCoins.has(mint)) continue;
            if (
              held.has(mint) ||
              probes.has(mint) ||
              state.positions.has(mint) ||
              pendingByMint.has(mint)
            ) {
              continue;
            }
            const lastProbe = probeLast.get(mint);
            if (lastProbe !== undefined && now - lastProbe < p.probeCooldown) continue;
            const curve = state.curves.get(mint)!;
            if (
              curve.complete ||
              curve.created_slot === null ||
              now - curve.created_slot < p.probeMinAge ||
              curve.trades < p.probeMinTrades ||
              Number(curve.real_quote_reserves) / LAMPORTS < p.probeMinRqSol ||
              state.maxBuyLamports(mint) < probeLamports
            ) {
              continue;
            }
            probeCursor = (index + 1) % mints.length;
            return mint;
          }
          return null;
        };

        while (
          (needCoins || needFills) &&
          probes.size < p.maxProbes &&
          slotsLeft > 0 &&
          orders.length < orderCap &&
          availableCash >= probeLamports + txFee
        ) {
          let mint = findProbe(needCoins);
          if (mint === null && needFills) mint = findProbe(false);
          if (mint === null) break;
          if (
            !send({
              side: 'buy',
              mint,
              quote_lamports: probeLamports,
              max_slippage_bps: p.buySlipBps,
            })
          ) {
            break;
          }
          probes.add(mint);
          probeLast.set(mint, now);
          slotsLeft--;
        }
      }

      return orders;
    },
  };
}

const entryScript = process.argv[1];
if (entryScript !== undefined && import.meta.url === pathToFileURL(entryScript).href) {
  await runBot(createStrategy());
}
