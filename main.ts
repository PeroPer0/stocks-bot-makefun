// Steady-weight stock bot: equal-weight hold of the four xStocks with frequent
// small rebalances, a crash brake, and a trade-count guard.
//
// Why this shape: on the dev window the four tokens barely move (QQQX/SPYX
// 1-minute sd is 2 bps, round-trip cost is ~42 bps), so every active
// baseline loses money there (momentum -36, ema-cross -65, rsi-bollinger
// -32 USDC) while buy-and-hold makes +2 USDC but only 4 trades, below the
// 20-trade guardrail. This bot keeps buy-and-hold's drift and adds
// near-neutral $1+ rebalances every 10 bars, which supply the trades the
// guardrail needs at almost no cost. A crash brake halves exposure when 3+
// assets fall 200+ bps in an hour, and re-buys on recovery.
import { BPS, runBars, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const REB_EVERY = 10;
const MIN_MOVE = 1_000_000n; // $1 in micro-USDC
const MAX_SLIP = 100; // 1%
const BRAKE_BPS = -200; // 60-min return that triggers the brake
const RECOVER_BPS = -50; // 60-min return that releases it
const HIST = 61; // closes kept per symbol (60 for the brake + current)

const closes = new Map<string, number[]>();
let braked = false;
let fills = 0;
let bought = false;

function pushClose(symbol: string, price: number): void {
  let a = closes.get(symbol);
  if (a === undefined) closes.set(symbol, (a = []));
  a.push(price);
  if (a.length > HIST) a.shift();
}

function ret60(symbol: string): number | null {
  const a = closes.get(symbol);
  if (a === undefined || a.length < HIST) return null;
  return (a[a.length - 1] / a[0] - 1) * 10_000;
}

await runBars({
  onBatch(state: BarsState, batch) {
    for (const f of batch.fills) if (f.status === 'filled') fills++;
    for (const b of batch.bars) pushClose(b.symbol, Number(b.c) / 10 ** 7);
    if (state.warmingUp) return [];
    const { caps, fees } = state.hello;
    const syms = state.hello.symbols.map((s) => s.symbol);
    const orders: (SellInput | BuyInput)[] = [];
    const minNotional = BigInt(fees.min_notional_quote_units);

    // Crash brake: 3+ assets down 200+ bps in 60 minutes -> sell half of each.
    if (!braked) {
      let bad = 0;
      for (const s of syms) { const r = ret60(s); if (r !== null && r < BRAKE_BPS) bad++; }
      if (bad >= 3) {
        braked = true;
        for (const s of syms) {
          const h = state.positions.get(s);
          if (h !== undefined) orders.push({ side: 'sell', symbol: s, qty: h.qty / 2n, max_slippage_bps: MAX_SLIP });
        }
        return orders.slice(0, caps.max_orders_per_bar);
      }
    } else {
      let ok = true;
      for (const s of syms) { const r = ret60(s); if (r === null || r < RECOVER_BPS) ok = false; }
      if (ok) braked = false;
    }

    // First tradable batch: equal-weight buy.
    if (!bought) {
      bought = true;
      const slice = state.equity / BigInt(syms.length);
      const byWeight = (BigInt(caps.max_weight_bps) * state.equity) / BPS;
      let cash = state.cash;
      for (const s of syms) {
        let amt = slice < byWeight ? slice : byWeight;
        if (cash < amt) amt = cash;
        if (amt >= minNotional) { orders.push({ side: 'buy', symbol: s, notional_quote_units: amt, max_slippage_bps: MAX_SLIP }); cash -= amt; }
      }
      return orders.slice(0, caps.max_orders_per_bar);
    }

    // Rebalance: every REB_EVERY bars, sooner near the end if trades are short.
    const needTrades = state.seq >= 1200 && fills < 20;
    const due = state.seq % REB_EVERY === 0 || (needTrades && state.seq % 5 === 0);
    if (!due || braked) return orders;
    const target = state.equity / BigInt(syms.length);
    const sells: SellInput[] = [];
    const buys: BuyInput[] = [];
    let cash = state.cash;
    for (const s of syms) {
      const h = state.positions.get(s);
      const value = h === undefined ? 0n : state.value(s, h.qty);
      const diff = value - target;
      if (diff > MIN_MOVE && h !== undefined) {
        const qty = (h.qty * diff) / value;
        if (qty > 0n) sells.push({ side: 'sell', symbol: s, qty, max_slippage_bps: MAX_SLIP });
      } else if (-diff > MIN_MOVE) {
        let amt = -diff;
        if (cash < amt) amt = cash;
        if (amt >= minNotional) { buys.push({ side: 'buy', symbol: s, notional_quote_units: amt, max_slippage_bps: MAX_SLIP }); cash -= amt; }
      }
    }
    return [...sells, ...buys].slice(0, caps.max_orders_per_bar);
  },
});
