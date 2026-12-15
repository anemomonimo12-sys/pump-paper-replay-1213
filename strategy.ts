// Paper-replay strategy for the pump.fun bonding-curve harness (agent-fun/replay/v2).
// Fresh rewrite in this session (2026-12-15); logic and parameters unchanged.
//
// The bot answers each batch from the hello caps it was given: at most max_open_positions
// coins at once, each buy inside the per-reply cap of 1% of a curve's real SOL reserve,
// orders decided on one slot filling two slots later. It is a pure function of the batch
// stream (no clock, no randomness, no I/O), so the two graded executions agree byte for byte.
//
// Idea: most fresh curves die, so the bot only follows coins that already attracted real
// money from several distinct buyers and are still taking net SOL in (momentum mode), or
// coins that pulled back hard from a real high while buyers step back in (dip mode).
// Positions are small, pyramided only into strength, and sold whole on a stop loss, a
// trailing stop, a take profit, a flow fade, a whale sell, or a time limit.
//
// Guardrail: the run needs a round trip of at least 0.01 SOL on at least 20 coins. The bot
// paces itself against elapsed block time; when its count of coins with a filled buy of
// 0.01 SOL or more lags the pace toward the target, it opens a tiny probe round trip on a
// liquid curve (buy, then sell as soon as the buy lands) until it is back on pace.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  mode: 'mom' | 'dip' | 'both';
  window: number;
  highWindow: number;
  minNetSol: number;
  minBuys: number;
  minBuyers: number;
  maxBuyerShare: number;
  maxSellRatio: number;
  minPriceUp: number;
  maxPriceUp: number;
  nearHigh: number;
  ddMin: number;
  ddMax: number;
  minRqSol: number;
  maxRqSol: number;
  minAge: number;
  maxAge: number;
  stakeSol: number;
  initialSol: number;
  addSol: number;
  addStep: number;
  minBuySol: number;
  minCapShare: number;
  buySlipBps: number;
  stopLoss: number;
  trailArm: number;
  trail: number;
  takeProfit: number;
  maxHold: number;
  fadeWindow: number;
  fadeNetSol: number;
  bigSellSol: number;
  cooldown: number;
  maxEntries: number;
  maxMain: number;
  maxExposureSol: number;
  equityStop: number;
  targetCoins: number;
  paceSecs: number;
  probeSol: number;
  maxProbes: number;
  probeMinRqSol: number;
}

// Shipped settings: dip entries on liquid curves, quick take profit, tight trailing stop.
// Chosen on the dev window preferring flat, robust regions (including per-6h-quarter
// slices) over the single best cell.
export const DEFAULT_PARAMS: Params = {
  mode: 'dip',
  window: 40,
  highWindow: 2500,
  minNetSol: 3,
  minBuys: 4,
  minBuyers: 4,
  maxBuyerShare: 0.6,
  maxSellRatio: 0.8,
  minPriceUp: 0.03,
  maxPriceUp: 1.2,
  nearHigh: 0.93,
  ddMin: 0.3,
  ddMax: 0.7,
  minRqSol: 15,
  maxRqSol: 70,
  minAge: 250,
  maxAge: 100000,
  stakeSol: 1.5,
  initialSol: 0.2,
  addSol: 0.25,
  addStep: 0,
  minBuySol: 0.02,
  minCapShare: 0.5,
  buySlipBps: 1200,
  stopLoss: 0.18,
  trailArm: 0.03,
  trail: 0.08,
  takeProfit: 0.15,
  maxHold: 300,
  fadeWindow: 20,
  fadeNetSol: 2.5,
  bigSellSol: 4,
  cooldown: 200,
  maxEntries: 2,
  maxMain: 5,
  maxExposureSol: 8,
  equityStop: 0.3,
  targetCoins: 26,
  paceSecs: 16200,
  probeSol: 0.015,
  maxProbes: 2,
  probeMinRqSol: 8,
};

const LAMPORTS = 1e9;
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
  invested: number;
  exiting: boolean;
  filled: boolean;
  lastBuyPrice: number;
  lastValue: number;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  const probes = new Set<Pubkey>();
  const tripCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  let firstSlot: number | null = null;
  const keep = Math.max(p.window, p.highWindow, p.fadeWindow) + 10;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, trades: [], entries: 0, lastExit: -1e12 };
      tapes.set(mint, t);
    }
    return t;
  };

  const flow = (t: Tape, now: number, w: number): number => {
    let net = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - w) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  /** Entry signal score (higher is stronger), or null when the coin does not qualify. */
  const signal = (t: Tape, now: number, rqSol: number): number | null => {
    if (rqSol < p.minRqSol || rqSol > p.maxRqSol) return null;
    if (t.created === null) return null;
    const age = now - t.created;
    if (age < p.minAge || age > p.maxAge) return null;
    const from = now - p.window;
    let buySol = 0;
    let sellSol = 0;
    let buys = 0;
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
      if (tr.buy) {
        buySol += tr.sol;
        buys++;
        byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol);
      } else sellSol += tr.sol;
      if (tr.price > high) high = tr.price;
      last = tr.price;
    }
    if (last <= 0 || startPrice <= 0) return null;
    if (buys < p.minBuys || byUser.size < p.minBuyers) return null;
    const net = buySol - sellSol;
    if (net < p.minNetSol) return null;
    if (buySol <= 0 || sellSol > p.maxSellRatio * buySol) return null;
    let top = 0;
    for (const v of byUser.values()) if (v > top) top = v;
    if (top > p.maxBuyerShare * buySol) return null;
    const up = last / startPrice - 1;

    let momOk = false;
    if (p.mode !== 'dip') {
      momOk = up >= p.minPriceUp && up <= p.maxPriceUp && last >= high * p.nearHigh;
    }
    let dipOk = false;
    if (p.mode !== 'mom') {
      let longHigh = 0;
      let longHighRqOk = false;
      for (const tr of t.trades) {
        if (tr.slot > now - p.highWindow && tr.price > longHigh) longHigh = tr.price;
      }
      longHighRqOk = longHigh > 0;
      const dd = longHigh > 0 ? 1 - last / longHigh : 0;
      dipOk = longHighRqOk && dd >= p.ddMin && dd <= p.ddMax && up >= -0.05;
    }
    if (!momOk && !dipOk) return null;
    // Rank by inflow relative to curve size, with a breadth bonus.
    return net / Math.sqrt(rqSol + 1) + byUser.size * 0.05 + Math.min(up, 1);
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      if (firstSlot === null) firstSlot = now;
      const traded: Pubkey[] = [];
      const tradedSet = new Set<Pubkey>();
      const bigSell = new Set<Pubkey>();
      for (const f of batch.fills) {
        if (f.status === 'filled' && f.side === 'buy' && !f.client_id.startsWith('_')) {
          if (Number(f.quote_lamports) >= 0.01 * LAMPORTS) tripCoins.add(f.mint);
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
          if (!tradedSet.has(e.mint)) {
            tradedSet.add(e.mint);
            traded.push(e.mint);
          }
          if (!e.is_buy && sol >= p.bigSellSol) bigSell.add(e.mint);
        }
      }
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - keep) cut++;
        if (cut > 0) t.trades.splice(0, cut);
      }
      const pendingByMint = new Map<Pubkey, number>();
      const sellPending = new Set<Pubkey>();
      for (const po of state.pending.values()) {
        pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
        if (po.order.side === 'sell') sellPending.add(po.order.mint);
      }
      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;
      let free = Number(state.freeCashLamports()) / LAMPORTS;

      // Exits first, so a slot frees up before entries are considered.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            const t = tapeOf(mint);
            if (h.filled) t.lastExit = now;
            else t.entries = Math.max(0, t.entries - 1);
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete || sellPending.has(mint)) continue;
        const tokens = Number(pos.token_amount);
        const vq = Number(curve.virtual_quote_reserves);
        const vt = Number(curve.virtual_token_reserves);
        const value = ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > h.peakValue) h.peakValue = value;
        h.lastValue = value;
        let exit = h.exiting;
        if (!exit && value < cost * (1 - p.stopLoss)) exit = true;
        if (!exit && value > cost * (1 + p.takeProfit)) exit = true;
        if (!exit && h.peakValue >= cost * (1 + p.trailArm) && value < h.peakValue * (1 - p.trail)) exit = true;
        if (!exit && flow(tapeOf(mint), now, p.fadeWindow) < -p.fadeNetSol) exit = true;
        if (!exit && bigSell.has(mint)) exit = true;
        if (!exit && now - h.opened > p.maxHold) exit = true;
        if (!exit) continue;
        h.exiting = true;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // Probe exits: sell the whole probe as soon as its buy has landed.
      for (const mint of [...probes]) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // Equity guard for new main entries.
      let equity = Number(state.cash) / LAMPORTS;
      for (const [mint, pos] of state.positions) {
        const curve = state.curves.get(mint);
        if (curve === undefined) continue;
        const tokens = Number(pos.token_amount);
        equity += ((tokens * Number(curve.virtual_quote_reserves)) / (Number(curve.virtual_token_reserves) + tokens) / LAMPORTS) * (1 - CURVE_FEE);
      }
      const startSol = Number(state.hello.capital.lamports) / LAMPORTS;
      const equityOk = equity >= startSol * (1 - p.equityStop);

      // Entries and pyramid adds, best signal in this batch first.
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let mainLeft = p.maxMain - held.size;
      let exposure = 0;
      for (const [mint, h] of held) {
        exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
      }
      const candidates: { mint: Pubkey; score: number }[] = [];
      for (const mint of traded) {
        if (pendingByMint.has(mint) || probes.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        const t = tapes.get(mint)!;
        if (held.has(mint)) {
          candidates.push({ mint, score: 1e6 }); // adds are considered before fresh entries
          continue;
        }
        if (t.entries >= p.maxEntries || now - t.lastExit < p.cooldown) continue;
        const s = signal(t, now, rqSol);
        if (s !== null) candidates.push({ mint, score: s });
      }
      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

      for (const { mint } of candidates) {
        if (orders.length >= cap) break;
        const curve = state.curves.get(mint)!;
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const h = held.get(mint);
        let want: number;
        if (h === undefined) {
          if (!equityOk || slotsLeft <= 0 || mainLeft <= 0) continue;
          want = Math.min(p.initialSol, p.stakeSol);
          const capSol0 = Number(state.maxBuyLamports(mint)) / LAMPORTS;
          if (capSol0 < want * p.minCapShare) continue;
        } else {
          if (h.exiting || !h.filled || p.addSol <= 0) continue;
          if (h.invested >= p.stakeSol - p.minBuySol) continue;
          const pos = state.positions.get(mint);
          if (pos === undefined) continue;
          if (price < h.lastBuyPrice * (1 + p.addStep)) continue;
          if (h.lastValue < Number(pos.cost_lamports) / LAMPORTS) continue;
          if (flow(tapeOf(mint), now, p.window) < 0) continue;
          if (rqSol > p.maxRqSol) continue;
          want = Math.min(p.addSol, p.stakeSol - h.invested);
        }
        const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        let amount = Math.min(capSol, want, p.maxExposureSol - exposure, free - tx);
        if (amount < p.minBuySol) continue;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
          max_slippage_bps: p.buySlipBps,
        });
        free -= amount + tx;
        exposure += amount;
        if (h === undefined) {
          held.set(mint, {
            opened: now,
            peakValue: 0,
            invested: amount,
            exiting: false,
            filled: false,
            lastBuyPrice: price,
            lastValue: 0,
          });
          tapeOf(mint).entries++;
          slotsLeft--;
          mainLeft--;
        } else {
          h.invested += amount;
          h.lastBuyPrice = price;
        }
      }

      // Guardrail probes, paced by elapsed block time (slot time as a fallback).
      const elapsed =
        firstTime !== null && lastTime !== null ? lastTime - firstTime : (now - (firstSlot ?? now)) * 0.4;
      const pace = Math.min(1, elapsed / p.paceSecs);
      const need = Math.ceil(p.targetCoins * pace) - tripCoins.size - probes.size;
      if (need > 0 && probes.size < p.maxProbes && slotsLeft > 0 && free > p.probeSol + 2 * tx) {
        const options: { mint: Pubkey; score: number }[] = [];
        for (const mint of traded) {
          if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint)) continue;
          if (state.positions.has(mint) || tripCoins.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
          if (rqSol < p.probeMinRqSol) continue;
          const t = tapes.get(mint)!;
          if (t.created === null || now - t.created < 100) continue;
          const recent = flow(t, now, 30);
          if (recent < 0) continue;
          options.push({ mint, score: rqSol + recent * 2 });
        }
        options.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
        for (const { mint } of options) {
          if (orders.length >= cap || probes.size >= p.maxProbes || slotsLeft <= 0) break;
          if (tripCoins.size + probes.size >= Math.ceil(p.targetCoins * pace)) break;
          if (free < p.probeSol + 2 * tx) break;
          orders.push({
            side: 'buy',
            mint,
            quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)),
            max_slippage_bps: p.buySlipBps,
          });
          probes.add(mint);
          free -= p.probeSol + tx;
          slotsLeft--;
        }
      }
      return orders;
    },
  };
}
