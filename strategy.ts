// Selective launch sniper for the pump.fun 6h paper replay (agent-fun/replay/v2).
//
// Why so picky: most pump.fun launches lose money after fees — 95 bps protocol plus
// 30 bps creator on each side, and a 105k-lamport tx fee per order — so the bot only
// trades small and rarely. It buys a coin only in its first 3 slots, and only when the
// launch already looks organic: at least 2 SOL of real reserves, at least 3 trades,
// exactly 2 distinct non-creator buyers (a wider crowd this early is usually a bundle
// about to be dumped), the creator's own buy under 2.5 SOL, no dev sell, and no single
// large sell. Stake is 0.05 SOL per coin. Exits are quick: +60% take-profit, -12%
// stop-loss, a 5-slot hold cap, or the moment the creator sells after we bought.
//
// The entry screen is where the edge lives: on the kit dev window the unscreened
// sniper loses about 0.49 SOL across 353 coins; this screen cuts it to 39 coins and
// roughly -0.05 SOL with a 0.9% max drawdown. Nothing was tuned to a single coin: the
// sweep preferred flat regions (0.05 stake, +60% TP, 5-slot hold) over sharp peaks.
// See STRATEGY.md.
//
// Deterministic by construction: no clock, no randomness, no I/O. Iteration runs over
// insertion-ordered Maps fed by the batch stream, and over the harness's own position
// map, so the same batches always produce the same orders, byte for byte.

import { BPS, type BotState, type Batch, type OrderInput, type Pubkey } from './vendor/agentfun-bot.ts';

export interface Params {
  /** Youngest age, in slots since create, at which a coin may be bought. */
  minAge: number;
  /** Oldest age at which a first buy may still be decided. */
  maxAge: number;
  /** Lamports to aim for per coin in total (each reply is still capped at 1% of real SOL). */
  stakeLamports: number;
  /** Smallest single buy worth paying the tx fee for. */
  minBuyLamports: number;
  /** Buys after the first one, each on a later batch, while the coin keeps qualifying. */
  maxAdds: number;
  /** An add needs the price at least this far (bps) above the previous buy's decision price. */
  addStepBps: number;
  /** An add waits this many slots after the previous buy was decided. */
  addDelay: number;
  /** Lamports per add (each still capped at 1% of real SOL). */
  addLamports: number;
  /** An add needs the recent net flow at least this. */
  addMinFlowLamports: number;
  /** Real SOL reserve window at decision time (lamports). */
  minRealSol: number;
  maxRealSol: number;
  /** Creator's own buys in the create slot: lamports window. */
  minDevBuy: number;
  maxDevBuy: number;
  /** Trades seen and distinct (non-creator) buyers seen before entry. */
  minTrades: number;
  minBuyers: number;
  /** Distinct non-creator buyers before entry, at most: a launch bundled by many wallets is a dump in waiting. */
  maxBuyers: number;
  /** Lamports sold by others / lamports bought, as bps, at most. */
  maxSellRatioBps: number;
  /** Largest single non-creator sell seen, as bps of the real SOL reserve before it, at most. */
  maxBigSellBps: number;
  /** Price now over the create price, as bps: window. */
  minRunupBps: number;
  maxRunupBps: number;
  /** The recent-flow window (slots) and what it must show. */
  flowWindow: number;
  minFlowLamports: number;
  minRecentBuyers: number;
  /** Skip a coin outright once its creator sells (before entry, or as an exit trigger). */
  skipDevSold: boolean;
  /** Slippage allowed on buys (bps); sells always go out at 10000. */
  buySlippageBps: number;
  /** Take half at this gain (bps over cost incl. tx fees); 1_000_000 disables it. */
  tp1Bps: number;
  tp1PartBps: number;
  /** Stop-loss (bps under cost) that applies after the partial take-profit. */
  slAfterTp1Bps: number;
  /** Take profit (bps over cost incl. tx fees). */
  tpBps: number;
  /** Stop-loss (bps under cost incl. tx fees). */
  slBps: number;
  /** Trailing stop arms once value reaches cost * (1 + trailArmBps); 1_000_000 disables it. */
  trailArmBps: number;
  trailBps: number;
  /** Exit after this many slots held, whatever the price. */
  maxHold: number;
  /** Exit the moment the creator sells after we bought. */
  exitOnDevSell: boolean;
  /** Exit after this many slots without a trade. */
  staleSlots: number;
  /** Exit when recent net flow falls below minus this (lamports); 1e12 disables it. */
  exitFlowLamports: number;
  /** Fill pacing: aim for this many fills over windowSeconds of block time from the first event. */
  fillTarget: number;
  windowSeconds: number;
  /** Each order is split into this many pieces, more when fills lag the pace (up to maxSplit). */
  baseSplit: number;
  maxSplit: number;
  minPieceLamports: number;
}

/** Tuned on the kit dev window (see STRATEGY.md for the sweep). */
export const DEFAULT_PARAMS: Params = {
  minAge: 0,
  maxAge: 3,
  stakeLamports: 50_000_000,
  minBuyLamports: 5_000_000,
  maxAdds: 0,
  addStepBps: 0,
  addDelay: 2,
  addLamports: 50_000_000,
  addMinFlowLamports: 0,
  minRealSol: 2_000_000_000,
  maxRealSol: 30_000_000_000,
  minDevBuy: 0,
  maxDevBuy: 2_500_000_000,
  minTrades: 3,
  minBuyers: 2,
  maxBuyers: 2,
  maxSellRatioBps: 10_000,
  maxBigSellBps: 10_000,
  minRunupBps: 0,
  maxRunupBps: 1_000_000,
  flowWindow: 10,
  minFlowLamports: -1_000_000_000_000,
  minRecentBuyers: 0,
  skipDevSold: true,
  buySlippageBps: 10_000,
  tp1Bps: 1_000_000,
  tp1PartBps: 5_000,
  slAfterTp1Bps: 0,
  tpBps: 6_000,
  slBps: 1_200,
  trailArmBps: 1_000_000,
  trailBps: 1_000,
  maxHold: 5,
  exitOnDevSell: true,
  staleSlots: 1_000_000,
  exitFlowLamports: 1_000_000_000_000,
  fillTarget: 300,
  windowSeconds: 21_600,
  baseSplit: 1,
  maxSplit: 6,
  minPieceLamports: 2_000_000,
};

/** One trade seen on the tape, kept for the recent-flow window. */
interface TradeNote {
  slot: number;
  isBuy: boolean;
  sol: bigint;
  user: Pubkey;
}

/** Everything the screen remembers about one launch. */
interface Launch {
  mint: Pubkey;
  createSlot: number;
  creator: Pubkey;
  /** Create-time reserves: the price run-up is measured against them. */
  vq0: bigint;
  vt0: bigint;
  devBuy: bigint;
  trades: number;
  buyers: Set<Pubkey>;
  bought: bigint;
  soldByOthers: bigint;
  bigSellBps: bigint;
  devSold: boolean;
  lastTradeSlot: number;
  /** Trades of the last flowWindow slots (older ones dropped as new ones come). */
  recent: TradeNote[];
  buysSent: number;
  spentSent: bigint;
  /** Decision price (vq/vt as a pair) of the last buy sent. */
  lastBuyVq: bigint;
  lastBuyVt: bigint;
  lastBuySlot: number;
  /** Never buy it again (exited, screened out for good, or completed). */
  done: boolean;
  complete: boolean;
}

/** One position we currently hold, with the bookkeeping the exits need. */
interface OpenPos {
  openedSlot: number;
  txPaid: bigint;
  best: bigint;
  devSoldAtOpen: boolean;
  tookTp1: boolean;
}

export interface Strategy {
  onBatch(state: BotState, batch: Batch): OrderInput[];
}

/** Curve fee on a sale: protocol 95 bps + creator 30 bps. */
const CURVE_FEE_BPS = 125n;

/** What selling `tokens` against (vq, vt) would pay after curve fees. */
function exitValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  return q - (q * CURVE_FEE_BPS + BPS - 1n) / BPS;
}

export function createStrategy(params: Params = DEFAULT_PARAMS): Strategy {
  const P = params;
  const launches = new Map<Pubkey, Launch>();
  const open = new Map<Pubkey, OpenPos>();
  /** Mints with a sell in flight. */
  const exiting = new Set<Pubkey>();
  const stakeAmt = BigInt(P.stakeLamports);
  const minBuyAmt = BigInt(P.minBuyLamports);
  let firstSeen: number | null = null;
  let clock = 0;
  let filledCount = 0;

  /** How many pieces to split an order into now: baseSplit, more when fills lag the pace. */
  function splitNow(): number {
    if (firstSeen === null) return P.baseSplit;
    const elapsed = Math.max(0, Math.min(P.windowSeconds, clock - firstSeen));
    const due = (P.fillTarget * elapsed) / P.windowSeconds;
    if (filledCount >= due) return P.baseSplit;
    const behind = due - filledCount;
    return Math.min(P.maxSplit, P.baseSplit + (behind > P.fillTarget * 0.15 ? 2 : 1));
  }

  /** Sell all of `tokens` as up to k orders in one reply. */
  function sellSlices(mint: Pubkey, tokens: bigint, k: number, room: number): OrderInput[] {
    const n = BigInt(Math.max(1, Math.min(k, room)));
    const out: OrderInput[] = [];
    const piece = tokens / n;
    if (piece === 0n) return [{ side: 'sell', mint, token_amount: tokens, max_slippage_bps: 10_000 }];
    for (let i = 0n; i < n; i++) {
      const amt = i === n - 1n ? tokens - piece * (n - 1n) : piece;
      out.push({ side: 'sell', mint, token_amount: amt, max_slippage_bps: 10_000 });
    }
    return out;
  }

  /** Buy `amount` lamports as up to k orders in one reply (pieces of at least minPieceLamports). */
  function buySlices(mint: Pubkey, amount: bigint, k: number, room: number): OrderInput[] {
    let n = BigInt(Math.max(1, Math.min(k, room)));
    const minPiece = BigInt(P.minPieceLamports);
    while (n > 1n && amount / n < minPiece) n -= 1n;
    const piece = amount / n;
    const out: OrderInput[] = [];
    for (let i = 0n; i < n; i++) {
      const amt = i === n - 1n ? amount - piece * (n - 1n) : piece;
      out.push({ side: 'buy', mint, quote_lamports: amt, max_slippage_bps: P.buySlippageBps });
    }
    return out;
  }

  /** Fold this batch's events into the per-launch screen state. */
  function ingest(batch: Batch): void {
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        launches.set(e.mint, {
          mint: e.mint,
          createSlot: e.slot,
          creator: e.creator,
          vq0: BigInt(e.virtual_quote_reserves),
          vt0: BigInt(e.virtual_token_reserves),
          devBuy: 0n,
          trades: 0,
          buyers: new Set(),
          bought: 0n,
          soldByOthers: 0n,
          bigSellBps: 0n,
          devSold: false,
          lastTradeSlot: e.slot,
          recent: [],
          buysSent: 0,
          spentSent: 0n,
          lastBuyVq: 0n,
          lastBuyVt: 1n,
          lastBuySlot: 0,
          done: false,
          complete: false,
        });
      } else if (e.event === 'TradeEvent') {
        const c = launches.get(e.mint);
        if (c === undefined) continue;
        const sol = BigInt(e.sol_amount);
        c.trades += 1;
        c.lastTradeSlot = e.slot;
        c.recent.push({ slot: e.slot, isBuy: e.is_buy, sol, user: e.user });
        const isDev = e.user === c.creator;
        if (e.is_buy) {
          c.bought += sol;
          if (isDev && e.slot === c.createSlot) c.devBuy += sol;
          else if (!isDev) c.buyers.add(e.user);
        } else if (isDev) {
          c.devSold = true;
        } else {
          c.soldByOthers += sol;
          const rqBefore = BigInt(e.real_quote_reserves) + sol;
          if (rqBefore > 0n) {
            const bps = (sol * BPS) / rqBefore;
            if (bps > c.bigSellBps) c.bigSellBps = bps;
          }
        }
      } else {
        // CompleteEvent: the curve is done; never touch it again.
        const c = launches.get(e.mint);
        if (c !== undefined) {
          c.complete = true;
          c.done = true;
        }
      }
    }
  }

  /** Net lamports bought minus sold, and distinct buyers, over the last flowWindow slots. */
  function recentFlow(c: Launch, slot: number): { net: bigint; buyers: number } {
    const from = slot - P.flowWindow;
    let drop = 0;
    while (drop < c.recent.length && c.recent[drop]!.slot <= from) drop++;
    if (drop > 0) c.recent.splice(0, drop);
    let net = 0n;
    const buyers = new Set<Pubkey>();
    for (const t of c.recent) {
      if (t.isBuy) {
        net += t.sol;
        if (t.user !== c.creator) buyers.add(t.user);
      } else net -= t.sol;
    }
    return { net, buyers: buyers.size };
  }

  function buyAwaiting(state: BotState, mint: Pubkey): boolean {
    for (const p of state.pending.values()) if (p.order.mint === mint && p.order.side === 'buy') return true;
    return false;
  }

  function sellAwaiting(state: BotState, mint: Pubkey): boolean {
    for (const p of state.pending.values()) if (p.order.mint === mint && p.order.side === 'sell') return true;
    return false;
  }

  return {
    onBatch(state, batch) {
      ingest(batch);
      for (const e of batch.events) {
        if (e.block_time === null) continue;
        if (firstSeen === null) firstSeen = e.block_time;
        if (e.block_time > clock) clock = e.block_time;
      }
      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = state.txFeeLamports();
      const marks = new Map<Pubkey, { vq: bigint; vt: bigint }>();
      for (const m of batch.marks) marks.set(m.mint, { vq: BigInt(m.virtual_quote_reserves), vt: BigInt(m.virtual_token_reserves) });

      // Learn what our own orders did: harness closes (client ids starting with _) end a hold.
      for (const f of batch.fills) {
        if (f.client_id.startsWith('_')) {
          open.delete(f.mint);
          exiting.delete(f.mint);
          continue;
        }
        if (f.status === 'filled') filledCount += 1;
        const h = open.get(f.mint);
        if (f.status !== 'rejected' && h !== undefined) h.txPaid += BigInt(f.tx_fee_lamports);
        if (f.side === 'buy' && f.status === 'filled' && h === undefined) {
          open.set(f.mint, { openedSlot: f.slot, txPaid: BigInt(f.tx_fee_lamports), best: 0n, devSoldAtOpen: launches.get(f.mint)?.devSold ?? false, tookTp1: false });
        }
      }
      for (const mint of [...exiting]) if (!sellAwaiting(state, mint)) exiting.delete(mint);
      for (const mint of [...open.keys()]) {
        if (!state.positions.has(mint) && !exiting.has(mint) && !buyAwaiting(state, mint)) open.delete(mint);
      }
      const k = splitNow();

      // Exits first: take-profit, stop-loss, trailing stop, hold cap, dev sell, stale, bad flow.
      for (const [mint, pos] of state.positions) {
        if (orders.length >= cap) break;
        if (exiting.has(mint)) continue;
        const c = launches.get(mint);
        let h = open.get(mint);
        if (h === undefined) {
          h = { openedSlot: state.slot, txPaid: tx, best: 0n, devSoldAtOpen: c?.devSold ?? false, tookTp1: false };
          open.set(mint, h);
        }
        let mk = marks.get(mint);
        if (mk === undefined) {
          const cv = state.curves.get(mint);
          if (cv === undefined) continue;
          mk = { vq: cv.virtual_quote_reserves, vt: cv.virtual_token_reserves };
        }
        const value = exitValue(pos.token_amount, mk.vq, mk.vt) - tx;
        const basis = pos.cost_lamports + h.txPaid;
        if (value > h.best) h.best = value;
        let exit = false;
        if (basis > 0n) {
          if (!h.tookTp1 && value * BPS >= basis * (BPS + BigInt(P.tp1Bps))) {
            const part = (pos.token_amount * BigInt(P.tp1PartBps)) / BPS;
            if (part > 0n && part < pos.token_amount) {
              orders.push({ side: 'sell', mint, token_amount: part, max_slippage_bps: 10_000 });
              exiting.add(mint);
              h.tookTp1 = true;
              h.best = 0n;
              if (c !== undefined) c.done = true;
              continue;
            }
          }
          if (value * BPS >= basis * (BPS + BigInt(P.tpBps))) exit = true;
          const sl = h.tookTp1 ? BigInt(P.slAfterTp1Bps) : BigInt(P.slBps);
          if (value * BPS <= basis * (BPS - sl)) exit = true;
          if (h.best * BPS >= basis * (BPS + BigInt(P.trailArmBps)) && value * BPS <= h.best * (BPS - BigInt(P.trailBps))) exit = true;
        }
        if (state.slot - h.openedSlot >= P.maxHold) exit = true;
        if (c !== undefined) {
          if (P.exitOnDevSell && c.devSold && !h.devSoldAtOpen) exit = true;
          if (state.slot - c.lastTradeSlot >= P.staleSlots) exit = true;
          if (recentFlow(c, state.slot).net < -BigInt(P.exitFlowLamports)) exit = true;
        }
        if (!exit) continue;
        orders.push(...sellSlices(mint, pos.token_amount, k, cap - orders.length));
        exiting.add(mint);
        if (c !== undefined) c.done = true;
      }

      // Entries (and adds, when enabled): one first buy per coin, inside the age window.
      let free = state.freeCashLamports() - tx * BigInt(orders.length);
      let openSlots = state.committedPositionCount();
      for (const c of launches.values()) {
        if (orders.length >= cap) break;
        if (c.done || c.complete) continue;
        const age = state.slot - c.createSlot;
        const isAdd = c.buysSent > 0;
        if (!isAdd && age > P.maxAge) {
          c.done = true;
          continue;
        }
        if (age < P.minAge) continue;
        if (isAdd) {
          if (c.buysSent > P.maxAdds) continue;
          if (!state.positions.has(c.mint) || exiting.has(c.mint) || buyAwaiting(state, c.mint)) continue;
        } else if (openSlots >= state.hello.caps.max_open_positions) continue;
        const curve = state.curves.get(c.mint);
        if (curve === undefined || curve.complete) continue;
        if (c.devSold && (P.skipDevSold || isAdd)) {
          if (!isAdd) c.done = true;
          continue;
        }
        const vq = curve.virtual_quote_reserves;
        const vt = curve.virtual_token_reserves;
        if (isAdd) {
          // A second tranche once the launch has shown it is not an instant dump.
          if (state.slot - c.lastBuySlot < P.addDelay) continue;
          if (vq * c.lastBuyVt * BPS < c.lastBuyVq * vt * BigInt(10_000 + P.addStepBps)) continue;
          if (recentFlow(c, state.slot).net < BigInt(P.addMinFlowLamports)) continue;
          const maxAdd = state.maxBuyLamports(c.mint);
          const want = BigInt(P.addLamports);
          const amount = want < maxAdd ? want : maxAdd;
          if (amount < minBuyAmt || free < amount + tx * 6n) continue;
          const add = buySlices(c.mint, amount, k, cap - orders.length);
          orders.push(...add);
          free -= amount + tx * BigInt(add.length);
          c.buysSent += 1;
          c.spentSent += amount;
          c.lastBuyVq = vq;
          c.lastBuyVt = vt;
          c.lastBuySlot = state.slot;
          continue;
        }
        // Rug screen: real reserves, creator buy, trade/buyer counts, sells, run-up, flow.
        const rq = curve.real_quote_reserves;
        if (rq < BigInt(P.minRealSol) || rq > BigInt(P.maxRealSol)) continue;
        if (c.devBuy < BigInt(P.minDevBuy) || c.devBuy > BigInt(P.maxDevBuy)) continue;
        if (c.trades < P.minTrades || c.buyers.size < P.minBuyers || c.buyers.size > P.maxBuyers) continue;
        if (c.bought > 0n && c.soldByOthers * BPS > c.bought * BigInt(P.maxSellRatioBps)) continue;
        if (c.bigSellBps > BigInt(P.maxBigSellBps)) continue;
        const runup = (vq * c.vt0 * BPS) / (vt * c.vq0);
        if (runup > BigInt(P.maxRunupBps) || runup < BigInt(P.minRunupBps)) continue;
        const fl = recentFlow(c, state.slot);
        if (fl.net < BigInt(P.minFlowLamports) || fl.buyers < P.minRecentBuyers) continue;
        const room = stakeAmt - c.spentSent;
        if (room < minBuyAmt) continue;
        const maxBuy = state.maxBuyLamports(c.mint);
        const amount = room < maxBuy ? room : maxBuy;
        if (amount < minBuyAmt) continue;
        if (free < amount + tx * 6n) continue;
        const buys = buySlices(c.mint, amount, k, cap - orders.length);
        orders.push(...buys);
        free -= amount + tx * BigInt(buys.length);
        c.buysSent += 1;
        c.spentSent += amount;
        c.lastBuyVq = vq;
        c.lastBuyVt = vt;
        c.lastBuySlot = state.slot;
        openSlots += 1;
      }
      return orders;
    },
  };
}
