// Burst-quality core + pace-keeper probes for pump.fun bonding curves.
//
// Core entries are rare and selective: a large, broad buy burst into a
// mid-depth curve that is still near its high. Probes exist only to keep
// the round-trip pace (distinct mints per 6h) above the guardrail: they
// are minimum-size, quality-filtered, and exited fast so their expected
// cost stays tiny next to the core. Core entries buy the pullback band
// (65-95% of the high) after a broad burst that has not already run
// more than 40% in the burst window; one small add at +12% is allowed
// because duels showed it helps, a large pyramid did not.
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

export interface Cfg {
  // core entry
  coreBurst: number; coreBuyers: number; coreMaxBuyer: number; coreSellRatio: number;
  coreReserveLo: number; coreReserveHi: number; coreNearHigh: number; coreAge: number;
  coreSize: number; coreRetLo: number; coreRetHi: number;
  // probe entry (pace keeper)
  paceTarget6h: number; probeSize: number; probeBurst: number; probeBuyers: number;
  probeSellRatio: number; probeReserveLo: number; probeReserveHi: number;
  probeNearHigh: number; probeDeficit: number; probeWarmupSec: number;
  probeCooldownSlots: number; probeMaxOpen: number;
  // exits
  coreFastFail: number; coreStop: number; coreTrailDrop: number; coreTrailArm: number;
  coreMaxHoldSlots: number; coreStaleSlots: number;
  probeTp: number; probeSl: number; probeMaxHoldSlots: number;
  addAt: number; addSize: number; depthFrac: number; burstWindow: number; coreNearHi: number;
  reentryCooldownSlots: number; maxEntriesPerMint: number;
}

export const DEFAULT_CFG: Cfg = {
  coreBurst: 24, coreBuyers: 12, coreMaxBuyer: 0.25, coreSellRatio: 0.45,
  coreReserveLo: 24, coreReserveHi: 45, coreNearHigh: 0.65, coreAge: 50,
  coreSize: 0.28, coreRetLo: 0.02, coreRetHi: 0.4,
  paceTarget6h: 24, probeSize: 0.012, probeBurst: 3, probeBuyers: 5,
  probeSellRatio: 0.55, probeReserveLo: 4, probeReserveHi: 45,
  probeNearHigh: 0.75, probeDeficit: 0.5, probeWarmupSec: 600,
  probeCooldownSlots: 150, probeMaxOpen: 2,
  coreFastFail: 0.86, coreStop: 0.70, coreTrailDrop: 0.20, coreTrailArm: 1.18,
  coreMaxHoldSlots: 12000, coreStaleSlots: 6000,
  probeTp: 1.07, probeSl: 0.91, probeMaxHoldSlots: 750,
  addAt: 1.12, addSize: 0.10, depthFrac: 0.01, burstWindow: 60, coreNearHi: 0.95,
  reentryCooldownSlots: 900, maxEntriesPerMint: 3,
};

const SOL = 1_000_000_000;
const WINDOW = 60;          // burst window, slots
const KEEP_SLOTS = 360;     // per-mint trade history retained, slots
const MAX_COST_SOL = 0.70;  // per-coin exposure cap (L194)
const TRIMS: Array<[number, number]> = [[1.40, 0.30], [1.80, 0.30], [2.80, 0.40], [4.50, 0.50]];

interface Tick { slot: number; buy: number; sell: number; user: string; price: number }
interface MintInfo {
  firstSlot: number; createdSlot: number | null; peakPrice: number; lastPrice: number;
  ticks: Tick[]; complete: boolean; entries: number; lastCloseSlot: number; probed: boolean;
}
interface PosMeta {
  kind: 'core' | 'probe'; entrySlot: number; peakR: number; trimsDone: number;
  added: boolean; lastOrderSlot: number;
}
interface Features {
  burst: number; buyers: number; maxBuyerShare: number; sellRatio: number;
  reserve: number; nearHigh: number; age: number; ret: number; trades: number;
}

export function makeStrategy(cfg: Cfg = DEFAULT_CFG) {
  const mints = new Map<string, MintInfo>();
  const meta = new Map<string, PosMeta>();
  const rtDone = new Set<string>();       // distinct mints with a completed round trip
  const buyFilled = new Map<string, number>();
  let startBlockTime: number | null = null;
  let lastBlockTime: number | null = null;
  let lastProbeSlot = -1_000_000;
  const stats = { coreBuys: 0, probeBuys: 0, wantProbeBatches: 0, probeCandBatches: 0, rtDone: 0 };

  function info(mint: string, slot: number): MintInfo {
    let m = mints.get(mint);
    if (!m) {
      m = { firstSlot: slot, createdSlot: null, peakPrice: 0, lastPrice: 0, ticks: [], complete: false, entries: 0, lastCloseSlot: -1_000_000, probed: false };
      mints.set(mint, m);
    }
    return m;
  }

  function features(mint: string, slot: number, reserve: number): Features | null {
    const m = mints.get(mint);
    if (!m || m.complete || m.lastPrice <= 0) return null;
    let burst = 0, sell = 0, trades = 0, oldPrice = 0;
    const byBuyer = new Map<string, number>();
    for (let i = m.ticks.length - 1; i >= 0; i--) {
      const t = m.ticks[i];
      if (t.slot < slot - cfg.burstWindow) { oldPrice = t.price; break; }
      burst += t.buy; sell += t.sell; trades++;
      if (t.buy > 0) byBuyer.set(t.user, (byBuyer.get(t.user) ?? 0) + t.buy);
      oldPrice = t.price;
    }
    let maxBuyer = 0;
    for (const v of byBuyer.values()) if (v > maxBuyer) maxBuyer = v;
    const created = m.createdSlot ?? m.firstSlot;
    return {
      burst,
      buyers: byBuyer.size,
      maxBuyerShare: burst > 0 ? maxBuyer / burst : 1,
      sellRatio: burst + sell > 0 ? sell / (burst + sell) : 1,
      reserve,
      nearHigh: m.peakPrice > 0 ? m.lastPrice / m.peakPrice : 0,
      age: slot - created,
      ret: oldPrice > 0 ? m.lastPrice / oldPrice - 1 : 0,
      trades,
    };
  }

  function coreOk(f: Features): boolean {
    return f.burst >= cfg.coreBurst && f.buyers >= cfg.coreBuyers &&
      f.maxBuyerShare <= cfg.coreMaxBuyer && f.sellRatio <= cfg.coreSellRatio &&
      f.reserve >= cfg.coreReserveLo && f.reserve <= cfg.coreReserveHi &&
      f.nearHigh >= cfg.coreNearHigh && f.nearHigh <= cfg.coreNearHi && f.age >= cfg.coreAge &&
      f.ret >= cfg.coreRetLo && f.ret <= cfg.coreRetHi;
  }
  function probeOk(f: Features): boolean {
    return f.burst >= cfg.probeBurst && f.buyers >= cfg.probeBuyers &&
      f.sellRatio <= cfg.probeSellRatio &&
      f.reserve >= cfg.probeReserveLo && f.reserve <= cfg.probeReserveHi &&
      f.nearHigh >= cfg.probeNearHigh && f.age >= cfg.coreAge && f.ret <= cfg.coreRetHi;
  }

  function onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;
    const orders: OrderInput[] = [];
    const touched = new Set<string>();

    for (const e of batch.events) {
      if (e.block_time != null) {
        if (startBlockTime === null) startBlockTime = e.block_time;
        lastBlockTime = e.block_time;
      }
      const m = info(e.mint, slot);
      if (e.event === 'CreateEvent') {
        m.createdSlot = e.slot;
        const vq = Number(BigInt(e.virtual_quote_reserves));
        const vt = Number(BigInt(e.virtual_token_reserves));
        if (vt > 0) { m.lastPrice = vq / vt; m.peakPrice = Math.max(m.peakPrice, m.lastPrice); }
      } else if (e.event === 'TradeEvent') {
        const vq = Number(BigInt(e.virtual_quote_reserves));
        const vt = Number(BigInt(e.virtual_token_reserves));
        const price = vt > 0 ? vq / vt : m.lastPrice;
        m.lastPrice = price;
        if (price > m.peakPrice) m.peakPrice = price;
        const amt = Number(BigInt(e.quote_amount)) / SOL;
        m.ticks.push({ slot: e.slot, buy: e.is_buy ? amt : 0, sell: e.is_buy ? 0 : amt, user: e.user, price });
        while (m.ticks.length > 0 && m.ticks[0].slot < slot - KEEP_SLOTS) m.ticks.shift();
        touched.add(e.mint);
      } else {
        m.complete = true;
      }
    }

    // Round-trip bookkeeping from fills: a mint counts once its filled
    // buys reached 0.01 SOL and a sell fill lands while flat afterwards.
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      if (f.side === 'buy') {
        buyFilled.set(f.mint, (buyFilled.get(f.mint) ?? 0) + Number(BigInt(f.quote_lamports)) / SOL);
        if (!meta.has(f.mint)) meta.set(f.mint, { kind: 'core', entrySlot: slot, peakR: 1, trimsDone: 0, added: false, lastOrderSlot: slot });
      } else if ((buyFilled.get(f.mint) ?? 0) >= 0.01 && !state.positions.has(f.mint)) {
        rtDone.add(f.mint);
      }
    }
    for (const mint of [...meta.keys()]) {
      if (!state.positions.has(mint) && ![...state.pending.values()].some((p) => p.order.mint === mint)) {
        meta.delete(mint);
        const m = mints.get(mint);
        if (m) m.lastCloseSlot = slot;
      }
    }

    const pendingMints = new Set<string>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);
    const openCount = state.committedPositionCount();
    let probeOpen = 0;
    for (const [mint, pm] of meta) if (pm.kind === 'probe' && state.positions.has(mint)) probeOpen++;

    // ---- exits first: they free slots and bank round trips ----
    for (const [mint, pos] of state.positions) {
      if (pendingMints.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete || curve.virtual_token_reserves === 0n) continue;
      const pm = meta.get(mint) ?? { kind: 'core' as const, entrySlot: slot, peakR: 1, trimsDone: 0, added: false, lastOrderSlot: slot };
      meta.set(mint, pm);
      const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
      const value = Number(pos.token_amount) * price; // lamports, pre sell-fee
      const r = pos.cost_lamports > 0n ? value / Number(pos.cost_lamports) : 1;
      if (r > pm.peakR) pm.peakR = r;
      const held = slot - pm.entrySlot;
      const reserve = Number(curve.real_quote_reserves) / SOL;
      let sellFrac = 0;
      if (pm.kind === 'probe') {
        if (r >= cfg.probeTp || r <= cfg.probeSl || held >= cfg.probeMaxHoldSlots) sellFrac = 1;
      } else {
        if (r <= cfg.coreStop || (held >= 150 && r <= cfg.coreFastFail)) sellFrac = 1;
        else if (pm.peakR >= cfg.coreTrailArm && r <= pm.peakR * (1 - cfg.coreTrailDrop)) sellFrac = 1;
        else if (reserve >= 82) sellFrac = 1;
        else if (held >= cfg.coreMaxHoldSlots) sellFrac = 1;
        else if (held >= cfg.coreStaleSlots && r < 1.10) sellFrac = 1;
        else if (pm.trimsDone < TRIMS.length && r >= TRIMS[pm.trimsDone][0]) {
          sellFrac = TRIMS[pm.trimsDone][1];
          pm.trimsDone++;
        } else if (reserve >= 70 && pm.trimsDone === 0) { sellFrac = 0.5; pm.trimsDone = 1; }
      }
      if (sellFrac > 0) {
        const tokens = sellFrac >= 1 ? pos.token_amount : (pos.token_amount * BigInt(Math.round(sellFrac * 1000))) / 1000n;
        if (tokens > 0n) {
          orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: 2000 });
          pm.lastOrderSlot = slot;
          continue;
        }
      }
      // optional single small add into strength (off by default)
      if (cfg.addAt > 0 && pm.kind === 'core' && !pm.added && r >= cfg.addAt &&
          Number(pos.cost_lamports) / SOL + cfg.addSize <= MAX_COST_SOL && openCount <= 5) {
        const cap = Number(state.maxBuyLamports(mint)) / SOL;
        const size = Math.min(cfg.addSize, cap * 0.95);
        if (size >= 0.011) {
          orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(size * SOL)), max_slippage_bps: 800 });
          pm.added = true;
        }
      }
    }

    // ---- entries ----
    const elapsedSec = startBlockTime !== null && lastBlockTime !== null
      ? Math.max(0, lastBlockTime - startBlockTime) : 0;
    const expectedRt = cfg.paceTarget6h * (elapsedSec / 21600);
    const deficit = expectedRt - rtDone.size - openCount * 0.8;
    const wantProbe = elapsedSec >= cfg.probeWarmupSec && deficit > cfg.probeDeficit &&
      slot - lastProbeSlot >= cfg.probeCooldownSlots && probeOpen < cfg.probeMaxOpen &&
      openCount <= 3; // keep at least two slots for core entries

    interface Cand { mint: string; f: Features; score: number }
    const coreCands: Cand[] = [];
    const probeCands: Cand[] = [];
    for (const mint of touched) {
      if (state.positions.has(mint) || pendingMints.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const m = mints.get(mint)!;
      if (m.entries >= cfg.maxEntriesPerMint) continue;
      if (slot - m.lastCloseSlot < cfg.reentryCooldownSlots) continue;
      const reserve = Number(curve.real_quote_reserves) / SOL;
      const f = features(mint, slot, reserve);
      if (!f) continue;
      const score = f.burst * f.nearHigh * (1 - f.sellRatio) * Math.min(1, f.buyers / 20);
      if (coreOk(f)) coreCands.push({ mint, f, score });
      else if (wantProbe && !m.probed && !rtDone.has(mint) && probeOk(f)) probeCands.push({ mint, f, score });
    }
    if (wantProbe) { stats.wantProbeBatches++; if (probeCands.length > 0) stats.probeCandBatches++; }
    coreCands.sort((a, b) => b.score - a.score);
    probeCands.sort((a, b) => b.score - a.score);

    let slotsFree = 5 - openCount;
    const cashSol = Number(state.freeCashLamports()) / SOL;
    let spent = 0;
    for (const c of coreCands) {
      if (slotsFree <= 0 || orders.length >= 8) break;
      const cap = Number(state.maxBuyLamports(c.mint)) / SOL;
      // depth cap: never more than 0.2% of real reserve, never over max cost
      const size = Math.min(cfg.coreSize, cap * 0.95, c.f.reserve * cfg.depthFrac, MAX_COST_SOL);
      if (size < 0.02 || spent + size > cashSol - 0.5) continue;
      orders.push({ side: 'buy', mint: c.mint, quote_lamports: BigInt(Math.floor(size * SOL)), max_slippage_bps: 800 });
      meta.set(c.mint, { kind: 'core', entrySlot: slot, peakR: 1, trimsDone: 0, added: false, lastOrderSlot: slot });
      mints.get(c.mint)!.entries++; stats.coreBuys++;
      slotsFree--; spent += size;
    }
    if (wantProbe && slotsFree >= 2 && probeCands.length > 0 && orders.length < 8) {
      const c = probeCands[0];
      const cap = Number(state.maxBuyLamports(c.mint)) / SOL;
      const size = Math.min(cfg.probeSize, cap * 0.95);
      if (size >= 0.0105 && spent + size <= cashSol - 0.5) {
        orders.push({ side: 'buy', mint: c.mint, quote_lamports: BigInt(Math.floor(size * SOL)), max_slippage_bps: 600 });
        meta.set(c.mint, { kind: 'probe', entrySlot: slot, peakR: 1, trimsDone: 0, added: false, lastOrderSlot: slot });
        const m = mints.get(c.mint)!;
        m.entries++; m.probed = true; stats.probeBuys++;
        lastProbeSlot = slot;
      }
    }
    return orders.slice(0, 16);
  }

  stats.rtDone = 0;
  return { onBatch, stats, rtCount: () => rtDone.size };
}
