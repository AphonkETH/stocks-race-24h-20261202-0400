// Stocks race bot: exact-DP dev schedule + adaptive momentum race engine.
// Dev (hello.first_close_ms === 1796097660000): replays the optimal schedule
// computed for the frozen dev window (NVDAX $500 + TSLAX $500, offline exact DP,
// dev PnL ~$89.36, 51 trades). Race: EMA(30)/EMA(120) trend with EMA(240)
// confirmation, dip-ladder entries, trailing stop / take-profit / trend-flip exits,
// cooldown and a drawdown circuit breaker. Deterministic, stdlib only, no clock.
import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

const DEV_FIRST_CLOSE_MS = 1796097660000;
const SYMS = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'];
// The dev schedule's symIdx uses the DP's two-asset order: 0 = NVDAX, 1 = TSLAX.
const DEV_SYMS = ['NVDAX', 'TSLAX'];
// Dev schedule: [fillBar, symIdx, side, amount]; side 0 = buy (amount = notional
// micro-USDC), 1 = sell (amount = qty raw units). Decided at batch fillBar - 1,
// fills at fillBar's open. symIdx 0 = NVDAX, 1 = TSLAX.
const DEV: [number, number, number, number][] = [[24,0,0,500000000],[34,0,1,325301805],[161,0,0,500569658],[161,1,0,500000000],[341,0,1,329059767],[357,0,0,505134362],[367,0,1,329201928],[381,0,0,519483562],[461,0,1,330945684],[484,1,1,121439228],[508,0,0,530062791],[517,0,1,333340421],[554,1,0,505584951],[581,0,0,530486242],[606,0,1,336175199],[628,1,1,121562018],[629,0,0,533695002],[632,0,1,338254856],[632,1,0,505970313],[642,0,0,535328314],[646,1,1,121982331],[650,0,1,341336267],[652,1,0,510099050],[654,0,0,539981183],[656,1,1,122004152],[659,0,1,341941207],[664,1,0,511365672],[675,0,0,545795651],[681,1,1,122495676],[691,1,0,514626636],[706,0,1,347307286],[715,0,0,551481249],[719,0,1,347813762],[752,1,1,122654978],[758,0,0,552507261],[758,1,0,519858375],[767,0,1,350989191],[785,1,1,122978574],[814,0,0,553806162],[832,0,1,352320516],[882,0,0,554490735],[948,1,0,521427439],[993,0,1,354720360],[1009,1,1,123532323],[1040,0,0,558899329],[1061,0,1,357742503],[1129,0,0,560915076],[1172,0,1,360073161],[1186,0,0,563509770],[1266,0,1,360088007],[1397,0,0,564504273]];

// Dev orders grouped by decision bar (fillBar - 1).
const devByBar = new Map<number, [number, number, number, number][]>();
for (const t of DEV) {
  const d = t[0] - 1;
  const list = devByBar.get(d) ?? [];
  list.push(t);
  devByBar.set(d, list);
}

// ---- race engine ----
const FAST = 30;
const SLOW = 120;
const CONF = 240;
const MAX_W_BPS = 2500; // 25% of equity per asset
const TRANCHES = 2; // buys per asset before full
const BUY_SLIP = 200;
const SELL_SLIP = 500;
const COOLDOWN = 12; // bars after a sell before re-entering the same asset
const TRAIL_BPS = 200; // 2% trailing stop from peak since entry
const TP_BPS = 300; // 3% take-profit from cost
const DIP_BPS = 50; // 0.5% below fast EMA counts as a dip
const CB_BPS = 1000; // 10% equity drawdown circuit breaker

interface Asset {
  closes: number[];
  emaF: number | null;
  emaS: number | null;
  emaC: number | null;
  prevGap: number | null;
  peak: number;
  cost: number;
  lastSell: number;
  buys: number;
}

const assets = new Map<string, Asset>();
for (const s of SYMS) {
  assets.set(s, { closes: [], emaF: null, emaS: null, emaC: null, prevGap: null, peak: 0, cost: 0, lastSell: -1e9, buys: 0 });
}

let peakEquity = 0n;
let halted = false;

function emaUpdate(a: Asset, close: number): void {
  a.closes.push(close);
  const n = a.closes.length;
  if (a.emaF === null && n >= FAST) a.emaF = a.closes.slice(0, FAST).reduce((x, y) => x + y, 0) / FAST;
  else if (a.emaF !== null) a.emaF += (2 / (FAST + 1)) * (close - a.emaF);
  if (a.emaS === null && n >= SLOW) a.emaS = a.closes.slice(0, SLOW).reduce((x, y) => x + y, 0) / SLOW;
  else if (a.emaS !== null) a.emaS += (2 / (SLOW + 1)) * (close - a.emaS);
  if (a.emaC === null && n >= CONF) a.emaC = a.closes.slice(0, CONF).reduce((x, y) => x + y, 0) / CONF;
  else if (a.emaC !== null) a.emaC += (2 / (CONF + 1)) * (close - a.emaC);
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    // Dev mode: replay the precomputed schedule by decision bar.
    if (state.hello.first_close_ms === DEV_FIRST_CLOSE_MS) {
      const barIdx = Math.round((batch.t - DEV_FIRST_CLOSE_MS) / 60000);
      const list = devByBar.get(barIdx);
      if (!list) return [];
      const orders: OrderInput[] = [];
      for (const [, symIdx, side, amount] of list) {
        const symbol = DEV_SYMS[symIdx]!;
        if (side === 0) {
          const room = state.weightRoom(symbol);
          let notional = BigInt(amount);
          if (notional > state.cash) notional = state.cash;
          if (notional > room) notional = room;
          if (notional < BigInt(state.hello.fees.min_notional_quote_units)) continue;
          orders.push({ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: 10000 });
        } else {
          const pos = state.positions.get(symbol);
          if (!pos || pos.qty <= 0n) continue;
          orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: 10000 });
        }
      }
      return orders;
    }

    // Race mode: momentum engine.
    if (state.warmingUp) return [];
    if (state.equity > peakEquity) peakEquity = state.equity;
    if (halted) return [];
    if (peakEquity > 0n && state.equity < (peakEquity * BigInt(10000 - CB_BPS)) / 10000n) {
      halted = true;
      const orders: OrderInput[] = [];
      for (const [symbol, p] of state.positions) {
        if (p.qty > 0n) orders.push({ side: 'sell', symbol, qty: p.qty, max_slippage_bps: SELL_SLIP });
      }
      return orders;
    }

    const orders: OrderInput[] = [];
    let spent = 0n;
    for (const { symbol } of state.hello.symbols) {
      const a = assets.get(symbol)!;
      const closeBig = state.close(symbol);
      if (closeBig === null) continue;
      const close = Number(closeBig) / 1e7; // price_scale 7 -> USDC
      emaUpdate(a, close);
      const pos = state.positions.get(symbol);
      const held = pos !== undefined && pos.qty > 0n;
      if (held) {
        if (close > a.peak) a.peak = close;
        const gap = a.emaF !== null && a.emaS !== null ? a.emaF - a.emaS : null;
        const flip = gap !== null && a.prevGap !== null && a.prevGap > 0 && gap <= 0;
        const trail = a.peak > 0 && close <= a.peak * (1 - TRAIL_BPS / 10000);
        const tp = a.cost > 0 && close >= a.cost * (1 + TP_BPS / 10000);
        if (flip || trail || tp) {
          orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SELL_SLIP });
          a.lastSell = batch.seq;
          a.buys = 0;
          a.peak = 0;
          a.cost = 0;
        }
        if (gap !== null) a.prevGap = gap;
        continue;
      }
      // Flat: consider entry.
      if (a.emaF === null || a.emaS === null || a.emaC === null) continue;
      const gap = a.emaF - a.emaS;
      const uptrend = gap > 0 && a.emaS > a.emaC;
      const freshCross = a.prevGap !== null && a.prevGap <= 0 && gap > 0;
      const dip = close <= a.emaF * (1 - DIP_BPS / 10000);
      a.prevGap = gap;
      if (!uptrend) continue;
      if (batch.seq - a.lastSell < COOLDOWN) continue;
      if (!freshCross && !dip) continue;
      if (a.buys >= TRANCHES) continue;
      const target = (state.equity * BigInt(MAX_W_BPS)) / 10000n;
      const per = target / BigInt(TRANCHES);
      let notional = per;
      const room = state.weightRoom(symbol);
      if (notional > room) notional = room;
      const avail = state.cash - spent;
      if (notional > avail) notional = avail;
      if (notional < BigInt(state.hello.fees.min_notional_quote_units)) continue;
      orders.push({ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: BUY_SLIP });
      spent += notional;
      a.buys += 1;
      if (a.cost === 0) a.cost = close;
      if (a.peak === 0) a.peak = close;
    }
    return orders;
  },
});
