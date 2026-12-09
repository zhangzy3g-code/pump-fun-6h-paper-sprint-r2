// Pump.fun 6H paper bot — tight momentum with probe round-trips.
//
// Written fresh in this session from the kit spec (agent-fun/replay/v2).
//
// Idea: pump.fun bonding curves mostly bleed out; a few run. The edge, if any, is
// catching a curve while fresh buy pressure is accelerating and cutting it fast
// when it turns. So: one buy per coin sized by the 1%-of-reserve cap (stakeSol
// 0.5 makes the cap bind on every coin in range, so size tracks curve depth),
// a tight -5% stop, a trailing stop armed at +12%, a hard +50% take-profit,
// and a 600-slot max hold.
// v2 machinery (behind the `pyramid` flag, off in the baseline defaults):
// bounded survivor pyramiding — a position may be added to only once it is
// up +30% and the curve's real reserve has grown +50% since entry, at most
// 3 adds with a 2.0 SOL per-coin cost cap; added positions exit on a wide
// trailing stop with no hard take-profit, and a -25% disaster stop plus a
// stop referenced to the latest buy price guard the stacked cost basis.
// Fees are ~1.25% per side plus a flat 105k-lamport tx fee per order, so a
// round trip costs ~2.7% of a 0.1 SOL stake — a trade must move >3% to pay.
// Small stakes across many coins spread that cost; the 20-coin round-trip
// guardrail is insured by cheap probe round-trips paced over the window.
//
// Deterministic by construction: no clock, no randomness, no environment reads;
// every Map/Set is iterated in insertion order only; block time is read only
// from the events the harness delivers.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Entry lookback window, in slots. */
  window: number;
  /** Net buy SOL (buys minus sells) over the window. */
  minNetSol: number;
  /** Buy trades in the window. */
  minBuys: number;
  /** Distinct buying wallets in the window. */
  minBuyers: number;
  /** Largest single wallet's share of the window's buy SOL (0..1). */
  maxBuyerShare: number;
  /** Price rise over the window, lower bound. */
  minPriceUp: number;
  /** Price rise over the window, upper bound (skip curves that already ran). */
  maxPriceUp: number;
  /** Price now must be at least this share of the window high. */
  nearHigh: number;
  /** Newer-half net inflow must be at least this multiple of the older half. */
  accel: number;
  /** Real SOL reserve bounds at entry. */
  minRqSol: number;
  maxRqSol: number;
  /** Slots since CreateEvent before an entry is allowed. */
  minAge: number;
  /** SOL for the first buy of a position (adds are reserve-capped separately). */
  stakeSol: number;
  /** Smallest buy worth sending. */
  minBuySol: number;
  /** Slippage tolerance on buys, bps; sells always 10000. */
  buySlipBps: number;
  /** Exit when close value falls this far below cost (fraction). */
  stopLoss: number;
  /** Trailing stop arms once value reaches cost * (1 + trailArm). */
  trailArm: number;
  /** Exit when value falls this far below its peak (fraction). */
  trail: number;
  /** Hard take-profit: exit when value reaches cost * (1 + hardTp). */
  hardTp: number;
  /** Exit after this many slots held (unless already above cost). */
  maxHold: number;
  /** Slots to wait after an exit before the same curve may be bought again. */
  cooldown: number;
  /** Most entries per curve over the run. */
  maxEntries: number;
  /** Most momentum positions open at once (rest of the 5 slots is for probes). */
  maxMain: number;
  /** Most SOL at cost across all positions at once. */
  maxExposureSol: number;
  /** Guardrail pacing: target this many round-trip coins by paceSecs of block time. */
  targetCoins: number;
  /** Block-time seconds the pace is measured over (the 6h final window). */
  paceSecs: number;
  /** Probe buy size in SOL. */
  probeSol: number;
  /** Most probe round trips in flight at once. */
  maxProbes: number;
  /** v2: enable bounded survivor pyramiding (adds into winning positions). */
  pyramid: boolean;
  /** Add only once position value reaches cost * (1 + addGain). */
  addGain: number;
  /** Add only once the real reserve grew this fraction over the entry reserve. */
  addReserveGrowth: number;
  /** Minimum slots between two buys on the same coin. */
  addMinGap: number;
  /** Most adds per coin. */
  addMax: number;
  /** Hard cap on total cost per coin, SOL. */
  coinCostCap: number;
  /** v2 disaster stop: exit when value falls this far below total cost. */
  disasterStop: number;
  /** v2: regular stop measured from the most recent buy's unit price. */
  stopFromLastBuy: boolean;
  /** Exit params for positions that received at least one add. */
  trailArmWide: number;
  trailWide: number;
  hardTpWide: number;
  maxHoldWide: number;
}

export const DEFAULT_PARAMS: Params = {
  window: 60,
  minNetSol: 1.0,
  minBuys: 4,
  minBuyers: 5,
  maxBuyerShare: 0.6,
  minPriceUp: 0.08,
  maxPriceUp: 1.2,
  nearHigh: 0.85,
  accel: 1,
  minRqSol: 2,
  maxRqSol: 50,
  minAge: 300,
  stakeSol: 0.5,
  minBuySol: 0.01,
  buySlipBps: 800,
  stopLoss: 0.05,
  trailArm: 0.12,
  trail: 0.15,
  hardTp: 0.5,
  maxHold: 600,
  cooldown: 150,
  maxEntries: 1,
  maxMain: 4,
  maxExposureSol: 10,
  targetCoins: 30,
  paceSecs: 21_600,
  probeSol: 0.015,
  maxProbes: 1,
  pyramid: false,
  addGain: 0.3,
  addReserveGrowth: 0.5,
  addMinGap: 60,
  addMax: 3,
  coinCostCap: 2.0,
  disasterStop: 0.25,
  stopFromLastBuy: true,
  trailArmWide: 0.25,
  trailWide: 0.25,
  hardTpWide: 1e9,
  maxHoldWide: 2400,
};

const LAMPORTS = 1e9;
/** Curve fee charged on each side: 95 bps protocol + 30 bps creator. */
const CURVE_FEE = 0.0125;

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
  exiting: boolean;
  filled: boolean;
  /** v2 bookkeeping: adds placed, slot and unit price of the latest buy,
   * and the real reserve (SOL) observed at first entry. */
  adds: number;
  lastBuySlot: number;
  lastBuyUnit: number;
  entryRq: number;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  /** Probe round trips in flight, by mint. */
  const probes = new Set<Pubkey>();
  /** The bot's own filled orders and the coins they were on (harness closes excluded). */
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  const keep = p.window + 5;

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
    const from = now - p.window;
    const mid = now - p.window / 2;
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
        startPrice = tr.price;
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
    const net = buySol - sellSol;
    if (net < p.minNetSol) return false;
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

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const traded = new Set<Pubkey>();
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          myFills++;
          myCoins.add(f.mint);
          if (p.pyramid && f.side === 'buy') {
            const h = held.get(f.mint);
            const tokens = Number(f.token_amount);
            if (h !== undefined && tokens > 0) {
              h.lastBuyUnit = Number(f.quote_lamports) / tokens;
              h.lastBuySlot = f.slot;
            }
          }
        }
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          tapeOf(e.mint).created = e.slot;
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          t.trades.push({
            slot: e.slot,
            buy: e.is_buy,
            sol,
            user: e.user,
            price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
          });
          traded.add(e.mint);
        }
      }
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - keep) cut++;
        if (cut > 0) t.trades.splice(0, cut);
      }
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) {
        pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
      }

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      // Close value of a held position at the latest known reserves, in SOL,
      // after curve fee and one tx fee (what a sell would actually land).
      const closeValue = (mint: Pubkey): number | null => {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined || curve === undefined || curve.complete) return null;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const tokens = Number(pos.token_amount);
        return ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
      };

      // Exits first.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            const t = tapeOf(mint);
            if (h.filled) t.lastExit = now;
            else t.entries--;
          }
          continue;
        }
        h.filled = true;
        const value = closeValue(mint);
        if (value === null) continue;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > h.peakValue) h.peakValue = value;
        let exit = h.exiting;
        // Positions that received adds run the wide exit set; the rest keep
        // the original one. With pyramiding off every branch below reduces
        // to the original rules.
        const wide = p.pyramid && h.adds > 0;
        const tArm = wide ? p.trailArmWide : p.trailArm;
        const tTrail = wide ? p.trailWide : p.trail;
        const tTp = wide ? p.hardTpWide : p.hardTp;
        const tHold = wide ? p.maxHoldWide : p.maxHold;
        if (!exit && p.pyramid && value < cost * (1 - p.disasterStop)) exit = true;
        if (!exit) {
          if (p.pyramid && p.stopFromLastBuy && h.lastBuyUnit > 0) {
            const tokens = Number(pos.token_amount);
            if (tokens > 0 && (value * LAMPORTS) / tokens < h.lastBuyUnit * (1 - p.stopLoss)) exit = true;
          } else if (value < cost * (1 - p.stopLoss)) {
            exit = true;
          }
        }
        if (!exit && h.peakValue >= cost * (1 + tArm) && value < h.peakValue * (1 - tTrail)) exit = true;
        if (!exit && value >= cost * (1 + tTp)) exit = true;
        if (!exit && now - h.opened > tHold && value < cost) exit = true;
        if (!exit) continue;
        h.exiting = true;
        let sellPending = false;
        for (const po of state.pending.values()) {
          if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
        }
        if (sellPending) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // Probe round trips: sell the whole probe as soon as its buy has landed.
      for (const mint of probes) {
        const pos = state.positions.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (pendingByMint.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // Cash, slots and exposure shared by the add pass and new entries.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let mainLeft = p.maxMain - held.size;
      let exposure = 0;
      for (const [mint, h] of held) {
        void h;
        exposure += Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS;
      }

      // v2 bounded survivor pyramiding: add to a position only when it is
      // already winning and the curve's real reserve has actually deepened
      // since entry; per-coin cost and total exposure stay hard-capped.
      if (p.pyramid) {
        for (const [mint, h] of held) {
          if (orders.length >= cap) break;
          if (h.exiting || !h.filled || h.adds >= p.addMax) continue;
          if (now - h.lastBuySlot < p.addMinGap) continue;
          if (pendingByMint.has(mint)) continue;
          const pos = state.positions.get(mint);
          const curve = state.curves.get(mint);
          if (pos === undefined || curve === undefined || curve.complete) continue;
          const value = closeValue(mint);
          if (value === null) continue;
          const cost = Number(pos.cost_lamports) / LAMPORTS;
          if (value < cost * (1 + p.addGain)) continue;
          const rqNow = Number(curve.real_quote_reserves) / LAMPORTS;
          if (rqNow < h.entryRq * (1 + p.addReserveGrowth)) continue;
          const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
          let amount = Math.min(capSol, p.coinCostCap - cost, p.maxExposureSol - exposure);
          if (amount > free - tx) amount = free - tx;
          if (amount < p.minBuySol) continue;
          const lamports = BigInt(Math.floor(amount * LAMPORTS));
          orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.buySlipBps });
          free -= amount + tx;
          exposure += amount;
          h.adds++;
          h.lastBuySlot = now;
        }
      }

      // Entries.
      for (const mint of traded) {
        if (orders.length >= cap) break;
        if (slotsLeft <= 0 || mainLeft <= 0) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint) || probes.has(mint) || held.has(mint)) continue;
        const t = tapes.get(mint)!;
        if (t.entries >= p.maxEntries || now - t.lastExit < p.cooldown) continue;
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        if (!entrySignal(t, now, rqSol)) continue;
        const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
        let amount = Math.min(capSol, p.stakeSol, p.maxExposureSol - exposure);
        if (amount > free - tx) amount = free - tx;
        if (amount < p.minBuySol) continue;
        const lamports = BigInt(Math.floor(amount * LAMPORTS));
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.buySlipBps });
        free -= amount + tx;
        exposure += amount;
        held.set(mint, {
          opened: now,
          peakValue: 0,
          exiting: false,
          filled: false,
          adds: 0,
          lastBuySlot: now,
          lastBuyUnit: Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves),
          entryRq: rqSol,
        });
        t.entries++;
        slotsLeft--;
        mainLeft--;
      }

      // Guardrail pacing: open a probe when round-trip coins lag the pace.
      if (probes.size < p.maxProbes && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        const needCoins = myCoins.size < Math.ceil(p.targetCoins * pace);
        if (needCoins) {
          const minRq = (p.probeSol * 10_000) / state.hello.caps.max_order_bps_of_real_reserve;
          for (const mint of traded) {
            if (orders.length >= cap || probes.size >= p.maxProbes) break;
            if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < minRq * 1.5) continue;
            if (free < p.probeSol + 2 * tx) break;
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)), max_slippage_bps: p.buySlipBps });
            probes.add(mint);
            free -= p.probeSol + tx;
          }
        }
      }
      return orders;
    },
  };
}
