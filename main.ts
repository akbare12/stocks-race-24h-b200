import { runBars } from './vendor/makefun-bars.ts';
import type { Batch, BarsState, OrderInput } from './vendor/makefun-bars.ts';

// VOLX sleeve bot. The hello names NVDAX, QQQX, SPYX and TSLAX; each batch is
// one bar, and the orders returned for a bar fill at the next bar open.
// A core QQQX/SPYX sleeve is held to bar 1308, one empty leg may join on a
// volatility-expansion plus momentum signal, and a small SPYX pacer flips
// on a fixed cadence until the filled-trade count reaches its target.

const MIC = 1_000_000n;
const BUY_BPS = 60;
const SELL_BPS = 120;
const SLEEVE_BAR = 34;
const EXIT_BAR = 1308;
const SLEEVE_EACH = 323n * MIC;
const VOLX_SIZE = 238n * MIC;
const PACER_SIZE = 6n * MIC;
const RESERVE = 42n * MIC;
const MIN_BUY = 1n * MIC;
const PACER_TARGET_FILLED = 26;
const MAX_ORDERS_PER_BAR = 16;

interface BarPoint { h: bigint; l: bigint; c: bigint }
interface Pending { role: string; symbol: string }

const history = new Map<string, BarPoint[]>();
const pending = new Map<string, Pending>();
const sleeveEntered = new Set<string>();
let filledCount = 0;
let pacerQty = 0n;
let volxSymbol: string | null = null;
let volxEntered = false;
let volxExiting = false;
let volxPeakGainBps = -100000;

function minBig(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}

function positionQty(state: BarsState, symbol: string): bigint {
  return state.positions.get(symbol)?.qty ?? 0n;
}

function rangeBps(points: BarPoint[], count: number): bigint {
  let total = 0n;
  for (let k = points.length - count; k < points.length; k++) {
    const p = points[k]!;
    if (p.c > 0n) total += ((p.h - p.l) * 10000n) / p.c;
  }
  return total / BigInt(count);
}

function momentumBps(points: BarPoint[]): bigint {
  const now = points[points.length - 1]!.c;
  const then = points[points.length - 21]!.c;
  if (then <= 0n) return -100000n;
  return (now * 10000n) / then - 10000n;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    const bar = state.seq - state.warmupBars;

    for (const fill of batch.fills) {
      const meta = pending.get(fill.client_id);
      pending.delete(fill.client_id);
      if (fill.status !== 'filled') {
        if (meta?.role === 'volx-buy') {
          volxSymbol = null;
          volxEntered = false;
        }
        continue;
      }
      filledCount += 1;
      const qty = BigInt(fill.qty);
      if (meta?.role === 'sleeve-buy') sleeveEntered.add(meta.symbol);
      if (meta?.role === 'volx-buy') volxEntered = true;
      if (meta?.role === 'pacer-buy') pacerQty += qty;
      if (meta?.role === 'pacer-sell') pacerQty = pacerQty > qty ? pacerQty - qty : 0n;
      if (meta?.role === 'exit' && meta.symbol === 'SPYX') pacerQty = 0n;
    }

    for (const b of batch.bars) {
      const points = history.get(b.symbol) ?? [];
      points.push({ h: BigInt(b.h), l: BigInt(b.l), c: BigInt(b.c) });
      if (points.length > 140) points.shift();
      history.set(b.symbol, points);
    }

    if (state.warmingUp || bar < 0) return [];

    const orders: OrderInput[] = [];
    let cashLeft = state.cash;
    const pendingBuy = new Map<string, bigint>();

    const addBuy = (role: string, symbol: string, desired: bigint): void => {
      const room = state.weightRoom(symbol) - (pendingBuy.get(symbol) ?? 0n);
      let amount = minBig(desired, room);
      amount = minBig(amount, cashLeft - RESERVE);
      if (amount < MIN_BUY) return;
      const clientId = `b${bar}-${role}-${symbol.toLowerCase()}`;
      orders.push({
        side: 'buy',
        symbol,
        notional_quote_units: amount,
        max_slippage_bps: BUY_BPS,
        client_id: clientId,
      });
      pending.set(clientId, { role: `${role}-buy`, symbol });
      pendingBuy.set(symbol, (pendingBuy.get(symbol) ?? 0n) + amount);
      cashLeft -= amount;
    };

    const addSell = (role: string, symbol: string, qty: bigint): void => {
      if (qty <= 0n) return;
      const clientId = `b${bar}-${role}-${symbol.toLowerCase()}`;
      orders.push({
        side: 'sell',
        symbol,
        qty,
        max_slippage_bps: SELL_BPS,
        client_id: clientId,
      });
      pending.set(clientId, { role: role === 'pacer' ? 'pacer-sell' : role, symbol });
    };

    if (bar >= EXIT_BAR) {
      for (const symbol of ['QQQX', 'SPYX', 'NVDAX', 'TSLAX']) {
        addSell('exit', symbol, positionQty(state, symbol));
      }
      return orders.slice(0, MAX_ORDERS_PER_BAR);
    }

    // Volatility leg exit: stop, or trailing give-back after arming.
    if (volxSymbol !== null && volxEntered) {
      const qty = positionQty(state, volxSymbol);
      const pos = state.positions.get(volxSymbol);
      if (qty > 0n && pos !== undefined && pos.cost > 0n) {
        const value = state.value(volxSymbol, qty);
        const gainBps = Number(((value - pos.cost) * 10000n) / pos.cost);
        if (gainBps > volxPeakGainBps) volxPeakGainBps = gainBps;
        const armed = volxPeakGainBps >= 124;
        if (volxExiting || gainBps <= -86 || (armed && volxPeakGainBps - gainBps >= 51)) {
          volxExiting = true;
          addSell('volx-exit', volxSymbol, qty);
        }
      } else if (volxExiting) {
        volxSymbol = null;
        volxExiting = false;
      }
    }

    // Core sleeve: equal QQQX and SPYX legs from bar 34, held to the exit bar.
    // A rejected sleeve order is retried on later bars for a bounded window.
    if (bar >= SLEEVE_BAR && bar <= 90) {
      for (const symbol of ['QQQX', 'SPYX']) {
        if (!sleeveEntered.has(symbol) && positionQty(state, symbol) === 0n) {
          addBuy('sleeve', symbol, SLEEVE_EACH);
        }
      }
    }

    // Volatility expansion: the strongest empty leg whose 20-bar average range
    // is at least 1.40 times its 100-bar average range, with 20-bar momentum
    // above +13 bps. Sized by the 50 percent weight room and the cash reserve.
    if (!volxEntered && volxSymbol === null && bar > SLEEVE_BAR) {
      let bestSymbol: string | null = null;
      let bestMomentum = 13n;
      for (const symbol of ['NVDAX', 'TSLAX']) {
        if (positionQty(state, symbol) > 0n) continue;
        const points = history.get(symbol) ?? [];
        if (points.length < 100) continue;
        const range20 = rangeBps(points, 20);
        const range100 = rangeBps(points, 100);
        if (range100 <= 0n || range20 * 100n < range100 * 140n) continue;
        const momentum = momentumBps(points);
        if (momentum > bestMomentum) {
          bestMomentum = momentum;
          bestSymbol = symbol;
        }
      }
      if (bestSymbol !== null) {
        volxSymbol = bestSymbol;
        volxPeakGainBps = -100000;
        addBuy('volx', bestSymbol, VOLX_SIZE);
        if (orders.length === 0 || pendingBuy.get(bestSymbol) === undefined) {
          volxSymbol = null;
        }
      }
    }

    // Pacer: a 6 USDC SPYX flip every 45 bars from bar 120, buying while flat
    // and selling its own full quantity while long, until 26 orders have filled.
    if (bar >= 120 && (bar - 120) % 45 === 0) {
      if (pacerQty > 0n) {
        const held = positionQty(state, 'SPYX');
        addSell('pacer', 'SPYX', minBig(pacerQty, held));
      } else if (filledCount < PACER_TARGET_FILLED) {
        addBuy('pacer', 'SPYX', PACER_SIZE);
      }
    }

    return orders.slice(0, MAX_ORDERS_PER_BAR);
  },
});
