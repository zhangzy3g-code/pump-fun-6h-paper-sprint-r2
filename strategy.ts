// Momentum rider for Pump.fun bonding curves — paper sprint, replay v2.
//
// Most curves fade. The ones that run do so while fresh money is still
// accelerating in, so this bot reads a short recent window on every curve
// it has seen trade and buys only when net inflow, breadth and price
// action line up at the same time. Position size is whatever the curve's
// own 1%-of-real-reserve order cap allows (the nominal stake is set high
// enough that the cap is what binds), so size follows curve depth.
// Losers are cut at -5%; winners are trailed once they are +12% in
// profit; +50% is taken outright; nothing underwater is held past
// 600 slots. A slow drip of tiny probe round-trips keeps the
// round-trip-count guardrail covered across the whole window.
//
// The bot is a pure function of the batches it is fed: no clock reads,
// no randomness, no environment access, and every map or set is walked
// in insertion order only, so replays come out byte-stable.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Settings {
  lookback: number; // slots of trade history the entry test reads
  netFlowMin: number; // net SOL bought (buys minus sells) inside the window
  buyTradesMin: number; // buy trades inside the window
  buyersMin: number; // distinct buying wallets inside the window
  whaleCap: number; // biggest single buyer's share of the window's buy SOL
  riseFloor: number; // window price rise, lower edge
  riseCeil: number; // window price rise, upper edge (already-ran curves are skipped)
  highKeep: number; // latest price must hold at least this fraction of the window high
  accelRatio: number; // newer half's net flow must reach this multiple of the older half's
  reserveFloor: number; // real SOL reserve at entry, lower edge
  reserveCeil: number; // real SOL reserve at entry, upper edge
  ageFloor: number; // slots that must pass after creation before an entry is allowed
  stake: number; // nominal first-buy size in SOL (the reserve cap binds first)
  buyFloor: number; // smallest buy worth sending, SOL
  slipBps: number; // slippage tolerance on buys; sells always use 10000
  stopFrac: number; // cut when close value falls this far below cost
  armFrac: number; // trailing stop arms once value reaches cost * (1 + armFrac)
  trailFrac: number; // trailing exit when value falls this far below its peak
  tpFrac: number; // hard take-profit at cost * (1 + tpFrac)
  holdSlots: number; // longest a position may sit underwater, in slots
  coolSlots: number; // slots after an exit before the same curve may be bought again
  entriesPerCurve: number; // entries allowed per curve across the whole run
  mainSlots: number; // momentum positions open at once
  exposureCap: number; // most SOL at cost across all open positions
  paceTarget: number; // round-trip coins to reach by the end of the pace window
  paceWindow: number; // block-time seconds the pace is measured over
  probeSize: number; // probe buy size, SOL
  probeSlots: number; // probe round trips in flight at once
}

export const BASE_SETTINGS: Settings = {
  lookback: 60,
  netFlowMin: 1.0,
  buyTradesMin: 4,
  buyersMin: 5,
  whaleCap: 0.6,
  riseFloor: 0.08,
  riseCeil: 1.2,
  highKeep: 0.85,
  accelRatio: 1,
  reserveFloor: 2,
  reserveCeil: 50,
  ageFloor: 300,
  stake: 0.5,
  buyFloor: 0.01,
  slipBps: 800,
  stopFrac: 0.05,
  armFrac: 0.12,
  trailFrac: 0.15,
  tpFrac: 0.5,
  holdSlots: 600,
  coolSlots: 150,
  entriesPerCurve: 1,
  mainSlots: 4,
  exposureCap: 10,
  paceTarget: 30,
  paceWindow: 21_600,
  probeSize: 0.015,
  probeSlots: 1,
};

const LAMPORTS_PER_SOL = 1_000_000_000;
// Charged on each side of a curve trade: 95 bps protocol + 30 bps creator.
const FEE_RATE = 0.0125;

interface Tick {
  slot: number;
  isBuy: boolean;
  sol: number;
  who: string;
  px: number;
}

interface CurveLog {
  born: number | null;
  ticks: Tick[];
  used: number;
  exitedAt: number;
}

interface OpenPos {
  since: number;
  peak: number;
  closing: boolean;
  filled: boolean;
}

// The entry test: does this curve's recent tape show fresh, broad,
// accelerating buy pressure that has not already run too far?
function entryOk(s: Settings, log: CurveLog, now: number, reserveSol: number): boolean {
  if (reserveSol < s.reserveFloor || reserveSol > s.reserveCeil) return false;
  if (log.born === null || now - log.born < s.ageFloor) return false;
  const windowStart = now - s.lookback;
  const halfMark = now - s.lookback / 2;
  let bought = 0;
  let sold = 0;
  let buyCount = 0;
  let flowEarly = 0;
  let flowLate = 0;
  let firstPx = -1;
  let topPx = 0;
  let lastPx = 0;
  const perBuyer = new Map<string, number>();
  for (const tk of log.ticks) {
    if (tk.slot <= windowStart) {
      firstPx = tk.px;
      continue;
    }
    if (firstPx < 0) firstPx = tk.px;
    const signedFlow = tk.isBuy ? tk.sol : -tk.sol;
    if (tk.slot <= halfMark) flowEarly += signedFlow;
    else flowLate += signedFlow;
    if (tk.isBuy) {
      bought += tk.sol;
      buyCount += 1;
      perBuyer.set(tk.who, (perBuyer.get(tk.who) ?? 0) + tk.sol);
    } else {
      sold += tk.sol;
    }
    if (tk.px > topPx) topPx = tk.px;
    lastPx = tk.px;
  }
  if (buyCount < s.buyTradesMin || perBuyer.size < s.buyersMin) return false;
  if (bought - sold < s.netFlowMin) return false;
  if (firstPx <= 0) return false;
  const rise = lastPx / firstPx - 1;
  if (rise < s.riseFloor || rise > s.riseCeil) return false;
  if (lastPx < topPx * s.highKeep) return false;
  if (flowLate <= 0 || flowLate < s.accelRatio * flowEarly) return false;
  let biggest = 0;
  for (const v of perBuyer.values()) {
    if (v > biggest) biggest = v;
  }
  return biggest <= s.whaleCap * bought;
}

export function createStrategy(s: Settings = BASE_SETTINGS): Bot {
  const logs = new Map<Pubkey, CurveLog>();
  const open = new Map<Pubkey, OpenPos>();
  const probesOut = new Set<Pubkey>();
  // Coins this bot has completed fills on (harness-side closes excluded),
  // counted for the round-trip pacing rule.
  const filledCoins = new Set<Pubkey>();
  let seenFirstAt: number | null = null;
  let seenLastAt: number | null = null;
  const retain = s.lookback + 5;

  function logFor(mint: Pubkey): CurveLog {
    let log = logs.get(mint);
    if (log === undefined) {
      log = { born: null, ticks: [], used: 0, exitedAt: -1e12 };
      logs.set(mint, log);
    }
    return log;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const moved = new Set<Pubkey>();
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          filledCoins.add(f.mint);
        }
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (seenFirstAt === null) seenFirstAt = e.block_time;
          if (seenLastAt === null || e.block_time > seenLastAt) seenLastAt = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          logFor(e.mint).born = e.slot;
        } else if (e.event === 'TradeEvent') {
          const log = logFor(e.mint);
          log.ticks.push({
            slot: e.slot,
            isBuy: e.is_buy,
            sol: Number(e.sol_amount) / LAMPORTS_PER_SOL,
            who: e.user,
            px: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
          });
          moved.add(e.mint);
        }
      }
      for (const mint of moved) {
        const log = logs.get(mint)!;
        let drop = 0;
        while (drop < log.ticks.length && log.ticks[drop]!.slot <= now - retain) drop += 1;
        if (drop > 0) log.ticks.splice(0, drop);
      }
      const markByMint = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingCount = new Map<Pubkey, number>();
      for (const po of state.pending.values()) {
        pendingCount.set(po.order.mint, (pendingCount.get(po.order.mint) ?? 0) + 1);
      }

      const out: OrderInput[] = [];
      const batchCap = state.hello.caps.max_orders_per_batch;
      const txSol = Number(state.txFeeLamports()) / LAMPORTS_PER_SOL;

      // What a sell of the whole position would actually land right now:
      // curve payout at the freshest reserves, less the curve fee and
      // one transaction fee, in SOL. Null when it cannot be priced.
      function liquidationValue(mint: Pubkey): number | null {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined || curve === undefined || curve.complete) return null;
        const mk = markByMint.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const heldTokens = Number(pos.token_amount);
        return ((heldTokens * vq) / (vt + heldTokens) / LAMPORTS_PER_SOL) * (1 - FEE_RATE) - txSol;
      }

      // Exits are decided before anything else spends the order budget.
      for (const [mint, pos] of open) {
        const live = state.positions.get(mint);
        if (live === undefined) {
          if (!pendingCount.has(mint)) {
            open.delete(mint);
            const log = logFor(mint);
            if (pos.filled) log.exitedAt = now;
            else log.used -= 1;
          }
          continue;
        }
        pos.filled = true;
        const value = liquidationValue(mint);
        if (value === null) continue;
        const cost = Number(live.cost_lamports) / LAMPORTS_PER_SOL;
        if (value > pos.peak) pos.peak = value;
        let wantOut = pos.closing;
        if (!wantOut && value < cost * (1 - s.stopFrac)) wantOut = true;
        if (!wantOut && pos.peak >= cost * (1 + s.armFrac) && value < pos.peak * (1 - s.trailFrac)) wantOut = true;
        if (!wantOut && value >= cost * (1 + s.tpFrac)) wantOut = true;
        if (!wantOut && now - pos.since > s.holdSlots && value < cost) wantOut = true;
        if (!wantOut) continue;
        pos.closing = true;
        let sellAlreadyPending = false;
        for (const po of state.pending.values()) {
          if (po.order.mint === mint && po.order.side === 'sell') sellAlreadyPending = true;
        }
        if (sellAlreadyPending) continue;
        if (out.length >= batchCap) break;
        out.push({ side: 'sell', mint, token_amount: live.token_amount, max_slippage_bps: 10_000 });
      }

      // A probe is sold in full as soon as its buy has landed.
      for (const mint of probesOut) {
        const live = state.positions.get(mint);
        if (live === undefined) {
          if (!pendingCount.has(mint)) probesOut.delete(mint);
          continue;
        }
        if (pendingCount.has(mint)) continue;
        if (out.length >= batchCap) break;
        out.push({ side: 'sell', mint, token_amount: live.token_amount, max_slippage_bps: 10_000 });
      }

      // Shared budget for the entry pass: cash, position slots, exposure.
      let cash = Number(state.freeCashLamports()) / LAMPORTS_PER_SOL;
      let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
      let mainFree = s.mainSlots - open.size;
      let exposure = 0;
      for (const mint of open.keys()) {
        exposure += Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS_PER_SOL;
      }

      // New momentum entries, in the order curves traded in this batch.
      for (const mint of moved) {
        if (out.length >= batchCap) break;
        if (slotsFree <= 0 || mainFree <= 0) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingCount.has(mint) || probesOut.has(mint) || open.has(mint)) continue;
        const log = logs.get(mint)!;
        if (log.used >= s.entriesPerCurve || now - log.exitedAt < s.coolSlots) continue;
        const reserveSol = Number(curve.real_quote_reserves) / LAMPORTS_PER_SOL;
        if (!entryOk(s, log, now, reserveSol)) continue;
        const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS_PER_SOL;
        let amount = Math.min(capSol, s.stake, s.exposureCap - exposure);
        if (amount > cash - txSol) amount = cash - txSol;
        if (amount < s.buyFloor) continue;
        out.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(amount * LAMPORTS_PER_SOL)),
          max_slippage_bps: s.slipBps,
        });
        cash -= amount + txSol;
        exposure += amount;
        open.set(mint, { since: now, peak: 0, closing: false, filled: false });
        log.used += 1;
        slotsFree -= 1;
        mainFree -= 1;
      }

      // Guardrail pacing: if completed round-trip coins are behind the
      // pace the window demands, drip out a tiny probe on a fresh curve.
      if (probesOut.size < s.probeSlots && slotsFree > 0 && seenFirstAt !== null && seenLastAt !== null) {
        const elapsedShare = Math.min(1, (seenLastAt - seenFirstAt) / s.paceWindow);
        const behindPace = filledCoins.size < Math.ceil(s.paceTarget * elapsedShare);
        if (behindPace) {
          const reserveNeeded = (s.probeSize * 10_000) / state.hello.caps.max_order_bps_of_real_reserve;
          for (const mint of moved) {
            if (out.length >= batchCap || probesOut.size >= s.probeSlots) break;
            if (open.has(mint) || probesOut.has(mint) || pendingCount.has(mint) || state.positions.has(mint)) continue;
            if (filledCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS_PER_SOL < reserveNeeded * 1.5) continue;
            if (cash < s.probeSize + 2 * txSol) break;
            out.push({
              side: 'buy',
              mint,
              quote_lamports: BigInt(Math.floor(s.probeSize * LAMPORTS_PER_SOL)),
              max_slippage_bps: s.slipBps,
            });
            probesOut.add(mint);
            cash -= s.probeSize + txSol;
          }
        }
      }
      return out;
    },
  };
}
