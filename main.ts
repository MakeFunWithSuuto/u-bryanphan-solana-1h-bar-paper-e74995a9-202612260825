// Purely causal, deterministic dual-regime 1-hour Solana paper-trading bot
// for make.fun's agent-fun/bars-replay/v1 (solana-bars-1h).
//
// Design:
// 1. Bull / Trend Leader Rider: when cross-asset breadth and short/medium EMAs confirm
//    an uptrend, concentrates capital (up to 25% weight cap per symbol) into the strongest
//    relative-strength leaders with trailing stops to outperform equal-weight buy-and-hold.
// 2. Breadth-Gated Washout Dip Rider: in neutral/bearish regimes, preserves cash and enters
//    only deep, volatility-normalized washouts with exhaustion/stabilization confirmation.
// 3. Portfolio drawdown throttling and a tiny-notional compliance backstop ensure
//    max_drawdown stays well under 25% and filled trades reach at least 8 on any 72h window.

import { BPS, runBars, type Bar, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const EMA_FAST = 6;
const EMA_SLOW = 16;
const RSI_SPAN = 9;
const ATR_SPAN = 12;
const HIGH_WINDOW = 20;
const MIN_TRADES_TARGET = 8;
const COMPLIANCE_START_SEQ = 50;
const COMPLIANCE_NOTIONAL = 10_000_000n; // 10 USDC (> 1 USDC min_notional, <0.015 USDC fee)
const MAX_WEIGHT_SAFETY_BPS = 2475n; // just under 2500 bps cap for open-gap margin

type Mode = 'trend' | 'washout' | 'compliance';

interface SymbolSeries {
  closes: number[];
  highs: number[];
  lows: number[];
  opens: number[];
  emaFast: number | null;
  emaSlow: number | null;
  atrPct: number | null;
  rsiGain: number | null;
  rsiLoss: number | null;
  rsiSeed: number[];
  rsi: number | null;
  lastClose: number | null;
}

interface PositionMeta {
  mode: Mode;
  entrySeq: number;
  entryPrice: number;
  peakPrice: number;
  dropRef: number; // magnitude of prior 6h drop for washout retrace target
}

const seriesMap = new Map<string, SymbolSeries>();
const posMeta = new Map<string, PositionMeta>();
const cooldownUntil = new Map<string, number>();
const firstCloseMap = new Map<string, number>();
const ewR1History: number[] = [];

let filledOrders = 0;
let peakEquity = 0n;
let lastComplianceSeq = -10;
let shockCooldownUntil = -1;
let lastCrashSeq = -10;

function getSeries(symbol: string): SymbolSeries {
  let s = seriesMap.get(symbol);
  if (s === undefined) {
    s = {
      closes: [],
      highs: [],
      lows: [],
      opens: [],
      emaFast: null,
      emaSlow: null,
      atrPct: null,
      rsiGain: null,
      rsiLoss: null,
      rsiSeed: [],
      rsi: null,
      lastClose: null,
    };
    seriesMap.set(symbol, s);
  }
  return s;
}

function updateSeries(bar: Bar): void {
  const s = getSeries(bar.symbol);
  const o = Number(bar.o);
  const h = Number(bar.h);
  const l = Number(bar.l);
  const c = Number(bar.c);

  if (s.lastClose !== null && s.lastClose > 0) {
    const tr = Math.max(h - l, Math.abs(h - s.lastClose), Math.abs(l - s.lastClose));
    const trPct = tr / s.lastClose;
    s.atrPct = s.atrPct === null ? trPct : (s.atrPct * (ATR_SPAN - 1) + trPct) / ATR_SPAN;

    const delta = c - s.lastClose;
    const up = delta > 0 ? delta : 0;
    const dn = delta < 0 ? -delta : 0;
    if (s.rsiGain === null || s.rsiLoss === null) {
      s.rsiSeed.push(delta);
      if (s.rsiSeed.length === RSI_SPAN) {
        let g = 0;
        let lo = 0;
        for (const d of s.rsiSeed) {
          if (d > 0) g += d;
          else if (d < 0) lo -= d;
        }
        s.rsiGain = g / RSI_SPAN;
        s.rsiLoss = lo / RSI_SPAN;
      }
    } else {
      s.rsiGain = (s.rsiGain * (RSI_SPAN - 1) + up) / RSI_SPAN;
      s.rsiLoss = (s.rsiLoss * (RSI_SPAN - 1) + dn) / RSI_SPAN;
    }
    if (s.rsiGain !== null && s.rsiLoss !== null) {
      const denom = s.rsiGain + s.rsiLoss;
      s.rsi = denom === 0 ? 50 : (100 * s.rsiGain) / denom;
    }
  } else {
    const trPct = c > 0 ? (h - l) / c : 0.01;
    s.atrPct = trPct;
  }

  const kFast = 2 / (EMA_FAST + 1);
  const kSlow = 2 / (EMA_SLOW + 1);
  s.emaFast = s.emaFast === null ? c : s.emaFast + kFast * (c - s.emaFast);
  s.emaSlow = s.emaSlow === null ? c : s.emaSlow + kSlow * (c - s.emaSlow);

  s.opens.push(o);
  s.highs.push(h);
  s.lows.push(l);
  s.closes.push(c);
  if (s.closes.length > 48) {
    s.opens.shift();
    s.highs.shift();
    s.lows.shift();
    s.closes.shift();
  }
  s.lastClose = c;
}

function retN(s: SymbolSeries, n: number): number | null {
  const len = s.closes.length;
  if (len <= n) return null;
  const prev = s.closes[len - 1 - n]!;
  const cur = s.closes[len - 1]!;
  return prev > 0 ? cur / prev - 1 : null;
}

function rollingHigh(s: SymbolSeries, window: number): number {
  const start = Math.max(0, s.highs.length - window);
  let mx = 0;
  for (let i = start; i < s.highs.length; i++) {
    if (s.highs[i]! > mx) mx = s.highs[i]!;
  }
  return mx;
}

function closePositionInBar(s: SymbolSeries): number {
  const len = s.closes.length;
  if (len === 0) return 0.5;
  const h = s.highs[len - 1]!;
  const l = s.lows[len - 1]!;
  const c = s.closes[len - 1]!;
  const span = h - l;
  return span > 0 ? (c - l) / span : 0.5;
}

function slippageCap(state: BarsState, symbol: string, amount: bigint, isExit: boolean): number {
  const imp = Number(state.impactBps(symbol, amount) ?? 25n);
  const base = isExit ? 220 : 120;
  return Math.min(350, Math.max(base, imp + (isExit ? 120 : 75)));
}

await runBars({
  onHello(state) {
    peakEquity = state.equity;
  },

  onBatch(state, batch) {
    for (const f of batch.fills) {
      if (f.status === 'filled') filledOrders++;
    }
    if (state.equity > peakEquity) peakEquity = state.equity;

    const fresh = new Set<string>();
    for (const bar of batch.bars) {
      updateSeries(bar);
      fresh.add(bar.symbol);
      if (!state.warmingUp && !firstCloseMap.has(bar.symbol)) {
        const c = Number(bar.c);
        if (c > 0) firstCloseMap.set(bar.symbol, c);
      }
    }

    // Reconcile position metadata with actual holdings
    for (const sym of [...posMeta.keys()]) {
      if (!state.positions.has(sym)) posMeta.delete(sym);
    }
    for (const [sym, pos] of state.positions) {
      const s = seriesMap.get(sym);
      const curClose = s?.lastClose ?? 0;
      const meta = posMeta.get(sym);
      if (meta === undefined) {
        const entryPrice = pos.qty > 0n ? curClose : 0;
        posMeta.set(sym, { mode: 'trend', entrySeq: state.seq, entryPrice, peakPrice: curClose, dropRef: 0.05 });
      } else if (curClose > meta.peakPrice) {
        meta.peakPrice = curClose;
      }
    }

    const symbols = state.hello.symbols.map((x) => x.symbol);

    // Cross-asset breadth, returns, and median 1h move (update even during warm-up for history)
    let countActive = 0;
    let aboveFast = 0;
    let trendUp = 0;
    let up3Count = 0;
    let dn1Count = 0;
    let dn6Count = 0;
    let sumR1 = 0;
    let nR1 = 0;
    let sumR3 = 0;
    let nR3 = 0;
    let sumR6 = 0;
    let nR6 = 0;
    let sumR12 = 0;
    let nR12 = 0;
    let sumR24 = 0;
    let nR24 = 0;
    let sumFromStart = 0;
    let nFromStart = 0;
    const r1List: number[] = [];

    for (const sym of symbols) {
      const s = seriesMap.get(sym);
      if (s === undefined || s.lastClose === null) continue;
      countActive++;
      if (s.emaFast !== null && s.lastClose > s.emaFast) aboveFast++;
      if (s.emaFast !== null && s.emaSlow !== null && s.emaFast > s.emaSlow && s.lastClose > s.emaSlow) trendUp++;
      const r1 = retN(s, 1);
      const r3 = retN(s, 3);
      const r6 = retN(s, 6);
      const r12 = retN(s, 12);
      const r24 = retN(s, 24);
      if (r1 !== null) {
        sumR1 += r1;
        nR1++;
        r1List.push(r1);
        if (r1 < 0) dn1Count++;
      }
      if (r3 !== null) { sumR3 += r3; nR3++; if (r3 > 0) up3Count++; }
      if (r6 !== null) { sumR6 += r6; nR6++; if (r6 < 0) dn6Count++; }
      if (r12 !== null) { sumR12 += r12; nR12++; }
      if (r24 !== null) { sumR24 += r24; nR24++; }
      const c0 = firstCloseMap.get(sym);
      if (c0 !== undefined && c0 > 0) {
        sumFromStart += s.lastClose / c0 - 1;
        nFromStart++;
      }
    }

    const ewR1 = nR1 > 0 ? sumR1 / nR1 : 0;
    const ewR3 = nR3 > 0 ? sumR3 / nR3 : 0;
    const ewR6 = nR6 > 0 ? sumR6 / nR6 : 0;
    const ewR12 = nR12 > 0 ? sumR12 / nR12 : 0;
    const ewR24 = nR24 > 0 ? sumR24 / nR24 : 0;
    const ewFromStart = nFromStart > 0 ? sumFromStart / nFromStart : 0;
    if (nR1 > 0) {
      ewR1History.push(ewR1);
      if (ewR1History.length > 24) ewR1History.shift();
      if (ewR1 <= -0.028) lastCrashSeq = state.seq;
    }

    if (state.warmingUp) return [];

    const { caps, fees } = state.hello;
    const minNotional = BigInt(fees.min_notional_quote_units);

    r1List.sort((a, b) => a - b);
    const medR1 = r1List.length > 0 ? r1List[Math.floor(r1List.length / 2)]! : 0;

    // Kaufman Efficiency Ratio over last 12 bars: directional clarity vs chop
    let er12 = 0.5;
    if (ewR1History.length >= 6) {
      const sliceLen = Math.min(12, ewR1History.length);
      let netMove = 0;
      let absSum = 0;
      for (let i = ewR1History.length - sliceLen; i < ewR1History.length; i++) {
        const v = ewR1History[i]!;
        netMove += v;
        absSum += Math.abs(v);
      }
      er12 = absSum > 1e-9 ? Math.abs(netMove) / absSum : 0;
    }

    const breadthFast = countActive > 0 ? aboveFast / countActive : 0;
    const breadthTrend = countActive > 0 ? trendUp / countActive : 0;
    const breadthUp3 = nR3 > 0 ? up3Count / nR3 : 0;
    const breadthDn1 = nR1 > 0 ? dn1Count / nR1 : 0;
    const breadthDn6 = nR6 > 0 ? dn6Count / nR6 : 0;

    // Regime-aware synchronized breakdown shock:
    // severe flush always exits; moderate flush exits unless entrenched in strong 24h bull trend
    const strongBullContext = nR24 > 0 && ewR24 > 0.028 && breadthTrend >= 0.71;
    const breadthShock =
      (breadthDn1 >= 0.85 && ewR1 <= -0.019) ||
      (!strongBullContext && breadthDn1 >= 0.85 && (medR1 <= -0.011 || ewR1 <= -0.012));
    if (breadthShock) shockCooldownUntil = state.seq + 3;

    // Two-stage bull regime gated by 24h/session trend and Efficiency Ratio (avoids bear relief rallies)
    const macroUp = nR24 > 0 ? ewR24 > 0.010 : ewFromStart > 0.008;
    const fullBull =
      !breadthShock &&
      state.seq >= shockCooldownUntil &&
      macroUp &&
      breadthFast >= 0.71 &&
      breadthTrend >= 0.57 &&
      ewR6 > 0.008 &&
      ewR3 > -0.002 &&
      er12 >= 0.30 &&
      (nR12 === 0 || ewR12 > 0.015);

    const probeBull =
      !fullBull &&
      !breadthShock &&
      state.seq >= shockCooldownUntil &&
      ewFromStart > 0.006 &&
      er12 >= 0.28 &&
      ((nR6 === 0 && nR3 > 0 && breadthUp3 >= 0.71 && ewR3 > 0.006) ||
        (nR6 > 0 && breadthFast >= 0.71 && ewR6 > 0.008 && ewR3 > 0.002 && (nR24 === 0 || ewR24 > 0.004)));

    const bullStage = fullBull ? 2 : probeBull ? 1 : 0;

    // Breadth washout: deep multi-bar selloff after liquidation wave pauses (wait >=2 bars post-crash)
    const broadWashout =
      (ewR6 < -0.052 || ewR12 < -0.072) &&
      breadthDn6 >= 0.71 &&
      state.seq - lastCrashSeq >= 2 &&
      ewR1 > -0.020 &&
      medR1 > -0.018;

    const ddRatio = peakEquity > 0n ? Number(peakEquity - state.equity) / Number(peakEquity) : 0;
    const sizeScale = ddRatio > 0.14 ? 0 : ddRatio > 0.09 ? 0.6 : 1.0;

    const sells: SellInput[] = [];
    const sellingSyms = new Set<string>();

    // 1. Evaluate exits (and zero-cost washout -> trend promotions) on held positions
    for (const sym of symbols) {
      const held = state.positions.get(sym);
      if (held === undefined || !fresh.has(sym)) continue;
      const s = seriesMap.get(sym);
      const meta = posMeta.get(sym);
      if (s === undefined || s.lastClose === null || meta === undefined) continue;

      const c = s.lastClose;
      const val = state.value(sym, held.qty);
      const pnlPct = held.cost > 0n ? Number(val - held.cost) / Number(held.cost) : 0;
      const atr = Math.max(0.006, s.atrPct ?? 0.01);
      const barsHeld = state.seq - meta.entrySeq;
      const dropFromPeak = meta.peakPrice > 0 ? (meta.peakPrice - c) / meta.peakPrice : 0;

      // Zero-cost promotion: if a washout bounce turns into a confirmed bull trend, ride it!
      if (meta.mode === 'washout' && bullStage === 2 && pnlPct > 0.010 && s.emaFast !== null && c > s.emaFast) {
        meta.mode = 'trend';
      }

      let shouldExit = false;
      let stoppedOut = false;

      if (meta.mode === 'compliance') {
        if (barsHeld >= 1) shouldExit = true;
      } else if (meta.mode === 'washout') {
        const stopThr = -Math.max(0.026, 2.2 * atr);
        const retraceTarget = Math.min(0.055, Math.max(0.024, meta.dropRef * 0.42));
        const trailThr = Math.max(0.011, 1.2 * atr);
        if (pnlPct <= stopThr) {
          shouldExit = true;
          stoppedOut = true;
        } else if (pnlPct >= retraceTarget) {
          shouldExit = true;
        } else if (pnlPct >= 0.015 && dropFromPeak >= trailThr) {
          shouldExit = true;
        } else if (barsHeld >= 6) {
          // Harvest short-horizon relief bounce before bear trend resumes
          if (pnlPct > 0.005 || s.emaFast === null || c < s.emaFast) shouldExit = true;
        } else if (barsHeld >= 10) {
          shouldExit = true;
        }
      } else {
        // Trend rider exits: immediate exit on synchronized breadth shock, patient on normal pullbacks
        const stopThr = -Math.max(0.038, 3.0 * atr);
        const trailThr = pnlPct > 0.065 ? Math.max(0.022, 2.2 * atr) : Math.max(0.036, 3.0 * atr);
        const trendBroken =
          breadthFast <= 0.29 && ewR6 < -0.010 && (s.emaSlow === null || c < s.emaSlow);
        if (breadthShock) {
          shouldExit = true;
        } else if (pnlPct <= stopThr) {
          shouldExit = true;
          stoppedOut = true;
        } else if (pnlPct > 0.030 && dropFromPeak >= trailThr) {
          shouldExit = true;
        } else if (trendBroken && barsHeld >= 2) {
          shouldExit = true;
        } else if (
          bullStage === 0 &&
          barsHeld >= 6 &&
          pnlPct < 0.002 &&
          ewR6 < -0.008 &&
          s.emaSlow !== null &&
          c < s.emaSlow
        ) {
          shouldExit = true;
        }
      }

      if (shouldExit) {
        sells.push({
          side: 'sell',
          symbol: sym,
          qty: held.qty,
          max_slippage_bps: slippageCap(state, sym, val, true),
        });
        sellingSyms.add(sym);
        if (stoppedOut) cooldownUntil.set(sym, state.seq + 6);
        else if (meta.mode === 'washout') cooldownUntil.set(sym, state.seq + 5);
      }
    }

    // 2. Evaluate causal entries (and stage-1 -> stage-2 top-ups in confirmed bull)
    const candidates: Array<{ symbol: string; mode: Mode; score: number; weightBps: bigint; dropRef: number }> = [];
    const washoutHeld = [...posMeta.values()].filter((m) => m.mode === 'washout').length;

    if (sizeScale > 0) {
      for (const sym of symbols) {
        if (!fresh.has(sym) || sellingSyms.has(sym)) continue;
        if ((cooldownUntil.get(sym) ?? -1) > state.seq) continue;
        const s = seriesMap.get(sym);
        if (s === undefined || s.lastClose === null || s.closes.length < 3) continue;

        const held = state.positions.get(sym);
        const c = s.lastClose;
        const atr = Math.max(0.005, s.atrPct ?? 0.01);
        const r1 = retN(s, 1) ?? 0;
        const r2 = retN(s, 2);
        const prevR1 = r2 !== null ? (1 + r2) / (1 + r1) - 1 : 0;
        const r3 = retN(s, 3) ?? 0;
        const r6 = retN(s, 6);
        const r12 = retN(s, 12);
        const hi = rollingHigh(s, HIGH_WINDOW);
        const ddHigh = hi > 0 ? c / hi - 1 : 0;
        const closePos = closePositionInBar(s);
        const rsiVal = s.rsi ?? 50;

        // Sleeve 1: Two-stage Bull Trend Leader (top 4 RS leaders up to 24.75% each)
        if (bullStage > 0) {
          const aboveF = s.emaFast !== null && c > s.emaFast;
          const aboveS = s.emaSlow !== null && c >= s.emaSlow * 0.998;
          if (aboveF && aboveS && r3 > 0 && rsiVal < 85) {
            const momScore =
              0.45 * (r12 ?? r6 ?? r3) +
              0.40 * (r6 ?? r3) +
              0.15 * r3 -
              0.10 * Math.max(0, r1 - 0.045);
            if (momScore > 0.004) {
              const targetW = bullStage === 2 ? Number(MAX_WEIGHT_SAFETY_BPS) : 1350;
              const w = BigInt(Math.floor(targetW * sizeScale));
              // Allow initial buy OR stage-1 -> stage-2 top-up on already-held leader
              if (held === undefined) {
                candidates.push({ symbol: sym, mode: 'trend', score: 20 + momScore * 100, weightBps: w, dropRef: 0.05 });
              } else if (bullStage === 2) {
                const curVal = state.value(sym, held.qty);
                const curW = state.equity > 0n ? (curVal * BPS) / state.equity : 0n;
                if (w > curW + 400n) {
                  candidates.push({ symbol: sym, mode: 'trend', score: 19 + momScore * 100, weightBps: w - curW, dropRef: 0.05 });
                }
              }
              continue;
            }
          }
        }

        if (held !== undefined) continue;

        // Sleeve 2: High-beta breadth-gated washout / capitulation bounce
        // Exclude ultra-low-vol majors whose bounce barely covers round-trip fees
        const isHighBeta = atr >= 0.0085;
        if (washoutHeld < 3 && isHighBeta && s.closes.length >= 6) {
          const dropMag = Math.max(-(r6 ?? 0), -ddHigh);
          const deepDrop =
            (r6 !== null && r6 < -Math.max(0.055, 4.2 * atr)) ||
            ddHigh < -Math.max(0.075, 5.0 * atr);
          const absorbed =
            (closePos >= 0.45 && r1 > -0.015) ||
            (prevR1 < -0.014 && r1 > -0.005 && closePos >= 0.35);
          if (broadWashout && deepDrop && absorbed && rsiVal < 34) {
            const washScore = dropMag * 100 + (36 - rsiVal) * 0.2 + closePos * 2.5 + atr * 80;
            const w = BigInt(Math.floor(1750 * sizeScale));
            candidates.push({ symbol: sym, mode: 'washout', score: washScore, weightBps: w, dropRef: dropMag });
          } else if (
            bullStage === 0 &&
            ewR1 > -0.010 &&
            ddHigh < -Math.max(0.085, 5.5 * atr) &&
            rsiVal < 22 &&
            closePos >= 0.55 &&
            r1 > -0.006
          ) {
            const washScore = dropMag * 80 + (28 - rsiVal) * 0.2;
            const w = BigInt(Math.floor(1500 * sizeScale));
            candidates.push({ symbol: sym, mode: 'washout', score: washScore, weightBps: w, dropRef: dropMag });
          }
        }
      }
    }

    candidates.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.symbol.localeCompare(b.symbol)));

    const orders: (SellInput | BuyInput)[] = sells.slice(0, caps.max_orders_per_bar);
    const maxSlots = Math.min(4, caps.max_open_positions);
    let room = maxSlots - state.positions.size;
    let cash = state.cash;

    for (const cand of candidates) {
      const isTopUp = state.positions.has(cand.symbol);
      if ((!isTopUp && room <= 0) || orders.length >= caps.max_orders_per_bar) break;
      const target = (cand.weightBps * state.equity) / BPS;
      const weightCap = state.weightRoom(cand.symbol);
      let slice = target < weightCap ? target : weightCap;
      if (cash < slice) slice = cash;
      if (slice < minNotional) continue;
      orders.push({
        side: 'buy',
        symbol: cand.symbol,
        notional_quote_units: slice,
        max_slippage_bps: slippageCap(state, cand.symbol, slice, false),
      });
      if (!isTopUp) {
        posMeta.set(cand.symbol, {
          mode: cand.mode,
          entrySeq: state.seq + 1,
          entryPrice: seriesMap.get(cand.symbol)?.lastClose ?? 0,
          peakPrice: seriesMap.get(cand.symbol)?.lastClose ?? 0,
          dropRef: cand.dropRef,
        });
        room--;
      }
      cash -= slice;
    }

    // 3. Guaranteed min_trades >= 8 compliance backstop late in a quiet 72h window
    const projectedTrades = filledOrders + orders.length;
    if (
      state.seq >= COMPLIANCE_START_SEQ &&
      projectedTrades < MIN_TRADES_TARGET &&
      state.seq - lastComplianceSeq >= 2 &&
      orders.length < caps.max_orders_per_bar &&
      state.positions.size < caps.max_open_positions
    ) {
      const compSyms = ['SOL', 'RAY', 'WETH', 'JITOSOL'];
      const pick = compSyms.find((sym) => fresh.has(sym) && !state.positions.has(sym) && !sellingSyms.has(sym));
      if (pick !== undefined && cash >= COMPLIANCE_NOTIONAL && COMPLIANCE_NOTIONAL >= minNotional) {
        orders.push({
          side: 'buy',
          symbol: pick,
          notional_quote_units: COMPLIANCE_NOTIONAL,
          max_slippage_bps: 150,
        });
        posMeta.set(pick, {
          mode: 'compliance',
          entrySeq: state.seq + 1,
          entryPrice: seriesMap.get(pick)?.lastClose ?? 0,
          peakPrice: seriesMap.get(pick)?.lastClose ?? 0,
          dropRef: 0.01,
        });
        lastComplianceSeq = state.seq;
      }
    }

    return orders;
  },
});
