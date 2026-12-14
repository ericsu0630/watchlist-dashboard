// Shared by the server and the browser: what a TradingView symbol id looks like (EXCHANGE:SYMBOL).
export const SYMBOL_RE = /^[\w.!&\-]+:[\w.!&\-]+$/;
export const isSymbol = (s) => typeof s === 'string' && SYMBOL_RE.test(s);

// US listings, whose 1H and 4H candles can include pre-market, after-hours and night trading.
const US_EXCHANGES = new Set(['NASDAQ', 'NYSE', 'AMEX', 'BATS', 'CBOE']);
export const isUsListing = (s) => isSymbol(s) && US_EXCHANGES.has(s.split(':')[0]);
// TradingView's session for US extended hours: 23 hours, night trading included.
export const EXTENDED_SESSION = '23h';
