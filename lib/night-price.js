// US night-session prices. TradingView's quotes skip night trades (20:00–04:00 New York), but its
// 23-hour candles have them, so while a symbol is in the night session its price comes from a
// one-minute 23-hour candle stream instead.

const NIGHT_COUNT = 1000; // one-minute candles: covers after hours plus a full night, back to the regular close
const REGULAR_OPEN = 9 * 60 + 30;
const REGULAR_CLOSE = 16 * 60;
const nyClock = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

// Minutes since midnight in New York for a Unix time in seconds.
function nyMinutes(time) {
  const parts = nyClock.formatToParts(new Date(time * 1000));
  const get = (type) => Number(parts.find((p) => p.type === type).value);
  return get('hour') * 60 + get('minute');
}

// Close of the newest candle inside regular hours (09:30–16:00 New York), or null.
export function lastRegularClose(candles) {
  for (let i = candles.length - 1; i >= 0; i--) {
    const m = nyMinutes(candles[i].time);
    if (m >= REGULAR_OPEN && m < REGULAR_CLOSE) {
      return candles[i].close;
    }
  }
  return null;
}

// The quote with its price taken from the newest night candle, when that is newer than the quote's.
// The change is measured from the last regular-session close.
export function nightQuote(quote, candles) {
  const last = candles?.at(-1);
  if (quote.current_session !== 'night' || !last || last.time < (quote.lp_time ?? 0)) {
    return { ...quote, night_price: false };
  }
  const base = lastRegularClose(candles) ?? (quote.lp != null && quote.ch != null ? quote.lp - quote.ch : null);
  const ch = base ? last.close - base : null;
  return {
    ...quote,
    lp: last.close,
    lp_time: last.time,
    ch,
    chp: base ? (ch / base) * 100 : null,
    night_price: true,
  };
}

// Keeps a one-minute 23-hour candle stream open while the symbol's quotes say it's in the night
// session. Call apply(quote) with every quote; onChange() runs when new night candles arrive.
export function createNightPrice(source, symbol, onChange) {
  let candles = null;
  let handle = null;
  let token = null; // the current start attempt; a newer one or end() makes older attempts stand down
  let stopped = false;

  async function start() {
    const mine = (token = {});
    try {
      const h = await source.watchCandles(symbol, '1', NIGHT_COUNT, {
        onData(data) {
          if (token === mine) {
            candles = data;
            onChange();
          }
        },
        onError() {},
      }, { session: '23h' });
      if (token !== mine) {
        h.stop()?.catch(() => {});
        return;
      }
      handle = h;
      h.closed?.then(() => {
        if (handle === h) {
          handle = null;
          candles = null;
          token = null;
        }
      });
    } catch {
      // No night price this time; the quote's own price stays and the next quote tries again.
      if (token === mine) {
        token = null;
      }
    }
  }
  function end() {
    token = null;
    candles = null;
    handle?.stop()?.catch(() => {});
    handle = null;
  }

  return {
    // The quote to send: patched with the night price when there is one.
    apply(quote) {
      if (quote.current_session === 'night') {
        if (!token && !stopped) {
          start();
        }
      } else if (token) {
        end();
      }
      return nightQuote(quote, candles);
    },
    stop() {
      stopped = true;
      end();
    },
  };
}
