// Offline twin of the pump.fun replay market, built from RULES.txt and the kit harness
// description. It replays the dev dataset through strategy.ts with the same settlement
// rules the grader uses: orders land two slots after the decision, our own trades move
// the curve persistently, curve fees apply from the landing trade, every order pays the
// 105k-lamport tx fee, and a seeded 2% draw can fail a transaction. Positions left open
// are closed when a curve completes and flattened at the end of the window.
//
// This file is a research aid only. The score that matters comes from
// `agentfun grade-local`, which runs main.ts, not this file.
//
//   node tools/sim.ts [--params '{"tpBps":3000}'] [--verbose] [--per-mint] [--kit <dir>]

import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { BotState, type Batch, type Fill, type Hello, type Mark, type Order } from '../vendor/agentfun-bot.ts';
import { createStrategy, DEFAULT_PARAMS, type Params } from '../strategy.ts';

/** Virtual + real reserves of one curve at one moment. */
interface Curve {
  vq: bigint;
  vt: bigint;
  rq: bigint;
  rt: bigint;
}

/** How far our own filled trades have pushed a curve away from the raw tape. */
interface Drift {
  quote: bigint;
  tokens: bigint;
}

/** Everything the replay tracks about one mint. */
interface MintBook {
  curve: Curve;
  curveSlot: number;
  lastTrade: any | null;
  lastTradeSlot: number;
  complete: boolean;
  drift: Drift;
}

/** An order the strategy sent, waiting for its fill slot. */
interface InFlight {
  order: Order;
  seq: number;
  index: number;
  decidedSlot: number;
  fillSlot: number;
  reject: string | null;
  decision: Curve | null;
}

export interface SimResult {
  net: bigint;
  /** Net PnL split by whether the coin was created in the first or second half. */
  halves: [bigint, bigint];
  fills: number;
  mints: number;
  failed: number;
  rejected: Record<string, number>;
  maxDD: number;
  perMint: Map<string, bigint>;
  log: string[];
}

const BPS = 10_000n;
const MASK64 = (1n << 64n) - 1n;
const GOLDEN = 0x9e3779b97f4a7c15n;

/** SplitMix64-style finalizer; the harness keys its seeded draws on this. */
function scramble(input: bigint): bigint {
  let z = input & MASK64;
  z = ((z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n) & MASK64;
  z = ((z ^ (z >> 27n)) * 0x94d049bb133111ebn) & MASK64;
  return z ^ (z >> 31n);
}

function keyedHash(seed: bigint, ...parts: bigint[]): bigint {
  let h = scramble((seed + GOLDEN) & MASK64);
  for (const part of parts) h = scramble((h ^ (part & MASK64)) + GOLDEN);
  return h;
}

const FAILED_TX_TAG = 0x6661696c65642d74n;
const FAIL_KEY_TAG = 0x6661696c2d6b6579n;

const ceilDiv = (a: bigint, b: bigint): bigint => (a + b - 1n) / b;
const feeOf = (amount: bigint, bps: bigint): bigint => ceilDiv(amount * bps, BPS);

/** Apply our persistent drift to a raw curve, clamping the scale so reserves stay sane. */
function driftedCurve(raw: Curve, drift: Drift): Curve {
  let num = 1n;
  let den = 1n;
  if (drift.tokens > raw.rt) {
    num = raw.rt;
    den = drift.tokens;
  }
  if (drift.quote < 0n && raw.rq * den < num * -drift.quote) {
    num = raw.rq;
    den = -drift.quote;
  }
  const scale = (x: bigint): bigint => (num === den ? x : x >= 0n ? (x * num) / den : -((-x * num) / den));
  const q = scale(drift.quote);
  const t = scale(drift.tokens);
  return { vq: raw.vq + q, rq: raw.rq + q, vt: raw.vt - t, rt: raw.rt - t };
}

/** What spending `spend` lamports buys against this curve, after protocol + creator fees. */
function priceBuy(spend: bigint, curve: Curve, protoBps: bigint, creatorBps: bigint) {
  const net0 = (spend * BPS) / (BPS + protoBps + creatorBps);
  const protoFee = feeOf(net0, protoBps);
  const creatorFee = feeOf(net0, creatorBps);
  const over = net0 + protoFee + creatorFee > spend ? net0 + protoFee + creatorFee - spend : 0n;
  const q = net0 - over;
  const t = q <= 1n ? 0n : ((q - 1n) * curve.vt) / (curve.vq + q - 1n);
  if (t > curve.rt) {
    const capped = curve.rt;
    if (capped === 0n) return { q: 0n, t: 0n, fee: 0n, cf: 0n, paid: 0n };
    const qq = (capped * curve.vq) / (curve.vt - capped) + 1n;
    const f2 = feeOf(qq, protoBps);
    const c2 = feeOf(qq, creatorBps);
    return { q: qq, t: capped, fee: f2, cf: c2, paid: qq + f2 + c2 };
  }
  return { q, t, fee: protoFee, cf: creatorFee, paid: q + protoFee + creatorFee };
}

/** What selling `tokens` against this curve pays, after protocol + creator fees. */
function priceSell(tokens: bigint, curve: Curve, protoBps: bigint, creatorBps: bigint) {
  const q = (tokens * curve.vq) / (curve.vt + tokens);
  const protoFee = feeOf(q, protoBps);
  const creatorFee = feeOf(q, creatorBps);
  return { q, fee: protoFee, cf: creatorFee, proceeds: q - protoFee - creatorFee };
}

const PART_FILE = /^events\/part-\d{5}\.ndjson\.gz$/;

/**
 * All events of the kit dataset, in order: the paths manifest.json lists, in that
 * order (the same order the grader reads), or every events/part-NNNNN.ndjson.gz
 * sorted by name when the manifest lists none. The collector splits a window into
 * 50,000-event parts, so part-00000 alone is only the beginning.
 */
export function readDatasetEvents(kit: string, manifest: any): any[] {
  const dir = `${kit}/dataset`;
  const listed: unknown = manifest?.files;
  const paths = Array.isArray(listed) && listed.length > 0
    ? listed.map((f: any) => String(f?.path))
    : readdirSync(`${dir}/events`).map((n) => `events/${n}`).filter((p) => PART_FILE.test(p)).sort();
  if (paths.length === 0) throw new Error(`${dir}/events holds no part-NNNNN.ndjson.gz`);
  const events: any[] = [];
  for (const p of paths) {
    if (!PART_FILE.test(p)) throw new Error(`${dir}/manifest.json lists ${JSON.stringify(p)}, not an events/part-NNNNN.ndjson.gz`);
    for (const line of gunzipSync(readFileSync(`${dir}/${p}`)).toString('utf8').split('\n')) {
      if (line.length > 0) events.push(JSON.parse(line));
    }
  }
  return events;
}

const kitCache = new Map<string, { manifest: any; events: any[] }>();

function loadKit(kit: string) {
  let cached = kitCache.get(kit);
  if (cached === undefined) {
    const manifest = JSON.parse(readFileSync(`${kit}/dataset/manifest.json`, 'utf8'));
    cached = { manifest, events: readDatasetEvents(kit, manifest) };
    kitCache.set(kit, cached);
  }
  return cached;
}

export function simulate(kit: string, params: Params, verbose = false): SimResult {
  const { manifest, events } = loadKit(kit);
  const sample = manifest.universe.sample;

  // The sampled universe: SOL-quote, non-mayhem, non-cashback creates whose
  // sha256(mint) lands on the manifest's residue class.
  const universe = new Set<string>();
  for (const e of events) {
    if (e.event !== 'CreateEvent') continue;
    if (e.quote_mint !== '11111111111111111111111111111111' || e.is_mayhem_mode || e.is_cashback_enabled) continue;
    const digest = BigInt(`0x${createHash('sha256').update(e.mint, 'utf8').digest('hex')}`);
    if (digest % BigInt(sample.modulus) === BigInt(sample.residue)) universe.add(e.mint);
  }

  // Group the tape into one batch per slot, preserving event order.
  const batches: { slot: number; events: any[] }[] = [];
  for (const e of events) {
    if (!universe.has(e.mint)) continue;
    const tail = batches[batches.length - 1];
    if (tail !== undefined && tail.slot === e.slot) tail.events.push(e);
    else batches.push({ slot: e.slot, events: [e] });
  }

  const endSlot: number = manifest.window.end_slot;
  const hello: Hello = {
    type: 'hello',
    protocol: 'agent-fun/replay/v2',
    seed: '1351489192800835981',
    universe: { program: '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P', quote: 'SOL', mayhem: 'excluded', exclude_cashback: true, sample },
    capital: { lamports: '10000000000' },
    caps: { max_open_positions: 5, max_order_bps_of_real_reserve: 100, max_orders_per_batch: 16, shorts: false, leverage: false },
    latency_slots: 2,
    fees: { protocol_bps_fallback: 95, creator_bps_fallback: 30, base_fee_lamports: '5000', priority_fee_lamports: '100000', failed_tx_bps: 200 },
  };
  const failKey = keyedHash(BigInt(hello.seed), FAIL_KEY_TAG);
  const txFee = 105_000n;
  const start = 10_000_000_000n;
  let cash = start;
  const books = new Map<string, MintBook>();
  const positions = new Map<string, { tokens: bigint; cost: bigint }>();
  const inflight: InFlight[] = [];
  const usedIds = new Set<string>();
  let undelivered: Fill[] = [];
  const perMint = new Map<string, bigint>();
  const log: string[] = [];
  const rejected: Record<string, number> = {};
  let fills = 0;
  let failed = 0;
  const filledMints = new Set<string>();
  let closeCounter = 0;
  const spent = { seq: -1, byMint: new Map<string, bigint>() };
  let peak = 0n;
  let maxDD = 0;

  const addPnl = (mint: string, delta: bigint) => perMint.set(mint, (perMint.get(mint) ?? 0n) + delta);
  const liveCurve = (book: MintBook) => driftedCurve(book.curve, book.drift);
  const feeSchedule = (landing: any | null) =>
    landing !== null && BigInt(landing.fee_basis_points) > 0n
      ? { p: BigInt(landing.fee_basis_points), c: BigInt(landing.creator_fee_basis_points), fallback: false }
      : { p: 95n, c: 30n, fallback: true };
  const blankFill = (p: InFlight): Fill => ({
    client_id: p.order.client_id,
    mint: p.order.mint,
    side: p.order.side,
    status: 'rejected',
    reason: null,
    decided_slot: p.decidedSlot,
    slot: p.fillSlot,
    quote_lamports: '0',
    token_amount: '0',
    fee_lamports: '0',
    tx_fee_lamports: '0',
    fee_fallback: false,
  });
  const failOrder = (p: InFlight, reason: string) => {
    rejected[reason] = (rejected[reason] ?? 0) + 1;
    undelivered.push({ ...blankFill(p), reason: reason as any });
  };
  const openPositions = () => positions.size;
  const drawFailed = (p: InFlight) => keyedHash(failKey, FAILED_TX_TAG, BigInt(p.seq), BigInt(p.index)) % 10_000n < 200n;

  /** Settle one order at its fill slot: validate, price, apply, and report the fill. */
  const settle = (p: InFlight, curSlot: number) => {
    if (p.reject !== null) return failOrder(p, p.reject);
    const book = books.get(p.order.mint)!;
    if (book.complete) return failOrder(p, 'token_complete');
    const landing = book.lastTradeSlot === p.fillSlot ? book.lastTrade : null;
    const fees = feeSchedule(landing);
    const slip = BigInt(p.order.max_slippage_bps);
    const curve = liveCurve(book);
    if (p.order.side === 'sell') {
      const pos = positions.get(p.order.mint);
      const tokens = BigInt(p.order.token_amount);
      if (pos === undefined || pos.tokens < tokens) return failOrder(p, 'insufficient_tokens');
      const quote = priceSell(tokens, curve, fees.p, fees.c);
      if (quote.q > curve.rq) return failOrder(p, 'max_order_size');
      if (quote.proceeds <= 0n) return failOrder(p, 'zero_amount');
      const expected = priceSell(tokens, p.decision!, fees.p, fees.c).proceeds;
      if (quote.proceeds * BPS < expected * (BPS - slip)) return failOrder(p, 'max_slippage');
      if (cash < txFee) return failOrder(p, 'insufficient_cash');
      if (drawFailed(p)) {
        cash -= txFee;
        addPnl(p.order.mint, -txFee);
        failed++;
        undelivered.push({ ...blankFill(p), status: 'failed', tx_fee_lamports: txFee.toString() });
        return;
      }
      cash += quote.proceeds - txFee;
      addPnl(p.order.mint, quote.proceeds - txFee);
      const removed = pos.tokens === tokens ? pos.cost : (pos.cost * tokens) / pos.tokens;
      pos.tokens -= tokens;
      pos.cost -= removed;
      book.drift = { quote: book.drift.quote - quote.q, tokens: book.drift.tokens - tokens };
      if (pos.tokens === 0n) positions.delete(p.order.mint);
      fills++;
      filledMints.add(p.order.mint);
      if (verbose) log.push(`${curSlot} SELL ${p.order.mint.slice(0, 6)} ${p.order.client_id} tokens=${tokens} proceeds=${Number(quote.proceeds) / 1e9}`);
      undelivered.push({
        ...blankFill(p),
        status: 'filled',
        quote_lamports: quote.proceeds.toString(),
        token_amount: tokens.toString(),
        fee_lamports: (quote.fee + quote.cf).toString(),
        tx_fee_lamports: txFee.toString(),
        fee_fallback: fees.fallback,
      });
      return;
    }
    const spend = BigInt(p.order.quote_lamports);
    const held = positions.get(p.order.mint);
    if (held === undefined && openPositions() >= 5) return failOrder(p, 'max_open_positions');
    if (spent.seq !== p.seq) {
      spent.seq = p.seq;
      spent.byMint.clear();
    }
    const total = (spent.byMint.get(p.order.mint) ?? 0n) + spend;
    if (total * BPS > p.decision!.rq * 100n) return failOrder(p, 'max_order_size');
    spent.byMint.set(p.order.mint, total);
    const bought = priceBuy(spend, curve, fees.p, fees.c);
    if (bought.t === 0n) return failOrder(p, 'zero_amount');
    const expected = priceBuy(spend, p.decision!, fees.p, fees.c).t;
    if (bought.t * BPS < expected * (BPS - slip)) return failOrder(p, 'max_slippage');
    if (cash < spend + txFee) return failOrder(p, 'insufficient_cash');
    if (drawFailed(p)) {
      cash -= txFee;
      addPnl(p.order.mint, -txFee);
      failed++;
      undelivered.push({ ...blankFill(p), status: 'failed', tx_fee_lamports: txFee.toString() });
      return;
    }
    cash -= bought.paid + txFee;
    addPnl(p.order.mint, -(bought.paid + txFee));
    const pos = held ?? { tokens: 0n, cost: 0n };
    pos.tokens += bought.t;
    pos.cost += bought.paid;
    positions.set(p.order.mint, pos);
    book.drift = { quote: book.drift.quote + bought.q, tokens: book.drift.tokens + bought.t };
    fills++;
    filledMints.add(p.order.mint);
    if (verbose) log.push(`${curSlot} BUY  ${p.order.mint.slice(0, 6)} ${p.order.client_id} paid=${Number(bought.paid) / 1e9} rq=${Number(curve.rq) / 1e9}`);
    undelivered.push({
      ...blankFill(p),
      status: 'filled',
      quote_lamports: bought.paid.toString(),
      token_amount: bought.t.toString(),
      fee_lamports: (bought.fee + bought.cf).toString(),
      tx_fee_lamports: txFee.toString(),
      fee_fallback: fees.fallback,
    });
  };

  /** What a forced close of `tokens` would pay, net of the tx fee; abandon if it nets <= 0. */
  const closeValue = (book: MintBook, tokens: bigint) => {
    const curve = liveCurve(book);
    const fees = feeSchedule(book.lastTrade);
    const quote = priceSell(tokens, curve, fees.p, fees.c);
    const q = quote.q > curve.rq ? curve.rq : quote.q;
    const proceeds = q - feeOf(q, fees.p) - feeOf(q, fees.c);
    return { q, proceeds, net: proceeds - txFee, abandon: proceeds - txFee <= 0n };
  };

  /** Close a whole position at once (curve completed, or window flattened at the end). */
  const unwind = (mint: string, why: string, slot: number) => {
    const pos = positions.get(mint)!;
    const book = books.get(mint)!;
    const closed = closeValue(book, pos.tokens);
    const n = closeCounter++;
    if (!closed.abandon) {
      cash += closed.net;
      addPnl(mint, closed.net);
      book.drift = { quote: book.drift.quote - closed.q, tokens: book.drift.tokens - pos.tokens };
    }
    if (verbose) log.push(`${slot} CLOSE(${why}) ${mint.slice(0, 6)} net=${Number(closed.net) / 1e9}`);
    positions.delete(mint);
    undelivered.push({
      client_id: `_${closed.abandon ? 'writeoff' : why}_${n}`,
      mint,
      side: 'sell',
      status: 'filled',
      reason: null,
      decided_slot: slot,
      slot,
      quote_lamports: closed.abandon ? '0' : closed.proceeds.toString(),
      token_amount: pos.tokens.toString(),
      fee_lamports: '0',
      tx_fee_lamports: closed.abandon ? '0' : txFee.toString(),
      fee_fallback: false,
    });
  };

  /** Cash plus the forced-close value of every open position. */
  const netWorth = () => {
    let total = cash;
    for (const [mint, pos] of positions) {
      const closed = closeValue(books.get(mint)!, pos.tokens);
      if (!closed.abandon) total += closed.net;
    }
    return total;
  };

  const notePeak = (equity: bigint) => {
    if (equity > peak) peak = equity;
    if (peak > 0n) {
      const dd = Number(peak - equity) / Number(peak);
      if (dd > maxDD) maxDD = dd;
    }
  };

  const snapshot = () => ({
    cash_lamports: cash.toString(),
    positions: [...positions.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([mint, pos]) => ({ mint, token_amount: pos.tokens.toString(), cost_lamports: pos.cost.toString() })),
  });

  const botState = new BotState(hello);
  const strategy = createStrategy(params);
  notePeak(cash);
  let seq = 0;
  for (const b of batches) {
    const slot = b.slot;
    while (inflight.length > 0 && inflight[0]!.fillSlot < slot) {
      const p = inflight.shift()!;
      settle(p, p.fillSlot);
    }
    const completed: string[] = [];
    for (const e of b.events) {
      if (e.event === 'CreateEvent') {
        books.set(e.mint, {
          curve: { vq: BigInt(e.virtual_quote_reserves), vt: BigInt(e.virtual_token_reserves), rq: 0n, rt: BigInt(e.real_token_reserves) },
          curveSlot: slot,
          lastTrade: null,
          lastTradeSlot: -1,
          complete: false,
          drift: { quote: 0n, tokens: 0n },
        });
      } else if (e.event === 'TradeEvent') {
        const book = books.get(e.mint)!;
        book.curve = { vq: BigInt(e.virtual_quote_reserves), vt: BigInt(e.virtual_token_reserves), rq: BigInt(e.real_quote_reserves), rt: BigInt(e.real_token_reserves) };
        book.curveSlot = slot;
        book.lastTrade = e;
        book.lastTradeSlot = slot;
      } else {
        books.get(e.mint)!.complete = true;
        completed.push(e.mint);
      }
    }
    for (const mint of completed) if (positions.has(mint)) unwind(mint, 'complete', slot);
    while (inflight.length > 0 && inflight[0]!.fillSlot === slot) settle(inflight.shift()!, slot);
    const wanted = new Set<string>(positions.keys());
    for (const p of inflight) if (books.has(p.order.mint)) wanted.add(p.order.mint);
    const marks: Mark[] = [...wanted].sort().map((mint) => {
      const book = books.get(mint)!;
      const curve = liveCurve(book);
      return { mint, slot: book.curveSlot, virtual_token_reserves: curve.vt.toString(), virtual_quote_reserves: curve.vq.toString(), real_token_reserves: curve.rt.toString(), real_quote_reserves: curve.rq.toString() };
    });
    const batch: Batch = { type: 'batch', seq, slot, events: b.events, marks, fills: undelivered, account: snapshot() };
    undelivered = [];
    notePeak(netWorth());
    botState.applyBatch(batch);
    const orders = botState.toOrders(strategy.onBatch(botState, batch));
    botState.recordOrders(orders);
    orders.forEach((order, index) => {
      let rej: string | null = null;
      const amount = order.side === 'buy' ? order.quote_lamports : order.token_amount;
      if (index >= 16) rej = 'max_orders_per_batch';
      else if (usedIds.has(order.client_id)) rej = 'duplicate_client_id';
      else if (amount === '0') rej = 'zero_amount';
      else if (!books.has(order.mint)) rej = 'not_in_universe';
      usedIds.add(order.client_id);
      const book = books.get(order.mint);
      inflight.push({ order, seq, index, decidedSlot: slot, fillSlot: slot + 2, reject: rej, decision: book ? liveCurve(book) : null });
    });
    seq++;
  }
  while (inflight.length > 0) {
    const p = inflight.shift()!;
    if (p.fillSlot > endSlot) failOrder(p, 'after_end');
    else settle(p, endSlot);
  }
  for (const mint of [...positions.keys()].sort()) unwind(mint, 'flatten', endSlot);
  notePeak(cash);
  const mid = (manifest.window.start_slot + endSlot) / 2;
  const halves: [bigint, bigint] = [0n, 0n];
  for (const e of events) if (e.event === 'CreateEvent' && perMint.has(e.mint)) halves[e.slot < mid ? 0 : 1] += perMint.get(e.mint)!;
  return { net: cash - start, halves, fills, mints: filledMints.size, failed, rejected, maxDD, perMint, log };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  const flagValue = (flag: string) => {
    const i = args.indexOf(flag);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const kit = flagValue('--kit') ?? './kit';
  const params: Params = { ...DEFAULT_PARAMS, ...JSON.parse(flagValue('--params') ?? '{}') };
  const verbose = args.includes('--verbose');
  const result = simulate(kit, params, verbose);
  if (verbose) for (const line of result.log) console.log(line);
  if (args.includes('--per-mint')) {
    const rows = [...result.perMint.entries()].sort((a, b) => (a[1] < b[1] ? -1 : 1));
    for (const [mint, value] of rows) console.log(mint.slice(0, 8), (Number(value) / 1e9).toFixed(6));
  }
  console.log(
    `net ${(Number(result.net) / 1e9).toFixed(6)} SOL  halves ${(Number(result.halves[0]) / 1e9).toFixed(3)}/${(Number(result.halves[1]) / 1e9).toFixed(3)}  fills ${result.fills}  mints ${result.mints}  failed ${result.failed}  maxDD ${result.maxDD.toFixed(4)}  rejected ${JSON.stringify(result.rejected)}`,
  );
}
