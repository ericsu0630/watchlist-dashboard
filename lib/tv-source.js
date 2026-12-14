// Live data from TradingView via @mathieuc/tradingview (v4).
// Everything shares one websocket connection, re-created automatically after a
// disconnect. Candles use the data API (one chart session per symbol and
// interval); prices for every symbol go through a single shared quote session.

import { watchCandles, searchMarkets } from '@mathieuc/tradingview';
import { createConnection } from './tv-connection.js';
import { warnEvery } from './log.js';
import { yahooTwNews, yahooTicker } from './yahoo-tw-news.js';
import { watchYahooQuote, yahooQuoteTicker } from './yahoo-tw-quotes.js';
import { watchYahooMinutes, createLiveMerger } from './yahoo-tw-intraday.js';
import { fetchYahooDividends } from './yahoo-tw-dividends.js';

// Candle length in seconds for the intervals whose Taiwan candles are built from Yahoo's minutes.
const INTRADAY_STEP = { 60: 3600, 240: 14400 };
// Yahoo minute data older than this (failed polls) gives way to TradingView's delayed candles.
// Longer than the after-hours poll (5 min) so closed markets don't flip back and forth.
const INTRADAY_STALE_MS = 7 * 60_000;

// A Yahoo price older than this (failed or missing updates) gives way to TradingView's.
// Longer than the after-hours poll interval (60 s), so closed markets don't flip back and forth.
const YAHOO_STALE_MS = 150_000;

// TradingView's public headline feeds (unofficial, like the rest of this library's data).
// The second is the newer news-flow feed, tried if the first fails.
const NEWS_URLS = (symbol) => [
  `https://news-headlines.tradingview.com/v2/headlines?client=web&lang=en&streaming=false&symbol=${encodeURIComponent(symbol)}`,
  `https://news-mediator.tradingview.com/news-flow/v2/news?filter=lang%3Aen&filter=symbol%3A${encodeURIComponent(symbol)}&client=web&streaming=false`,
];
const NEWS_HEADERS = {
  Accept: 'application/json',
  Origin: 'https://www.tradingview.com',
  Referer: 'https://www.tradingview.com/',
  'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0 Safari/537.36',
};

// Maps one feed item to { id, title, source, published (Unix s), url, symbols }; null if unusable.
function normalizeStory(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const title = typeof raw.title === 'string' ? raw.title.trim() : '';
  let published = raw.published ?? raw.publishedAt ?? raw.date;
  if (typeof published === 'string') published = /^\d+$/.test(published) ? Number(published) : Date.parse(published) / 1000;
  if (typeof published === 'number' && published > 1e12) published /= 1000; // milliseconds
  if (!title || !Number.isFinite(published)) return null;
  const provider = raw.provider;
  const source = raw.source || (typeof provider === 'string' ? provider : provider?.name) || null;
  const url = raw.link || (raw.storyPath ? `https://www.tradingview.com${raw.storyPath}` : null);
  const symbols = (raw.relatedSymbols || raw.symbols || [])
    .map((s) => (typeof s === 'string' ? s : s?.symbol))
    .filter((s) => typeof s === 'string');
  return { id: raw.id ? String(raw.id) : null, title, source, published: Math.floor(published), url, symbols };
}

async function tradingViewNews(symbol) {
  let lastError;
  const signal = AbortSignal.timeout(8500); // one budget for both feeds
  for (const url of NEWS_URLS(symbol)) {
    try {
      const res = await fetch(url, { headers: NEWS_HEADERS, signal });
      if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status}`), { code: 'HTTP_ERROR' });
      const data = await res.json();
      const items = Array.isArray(data) ? data : data?.items ?? data?.data?.items;
      if (!Array.isArray(items)) throw Object.assign(new Error('Unexpected response shape'), { code: 'PARSE_ERROR' });
      return items.map(normalizeStory).filter(Boolean);
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError;
}

const QUOTE_FIELDS = [
  'lp', 'ch', 'chp', 'lp_time', 'currency_code', 'description', 'exchange', 'short_name',
  'pro_name', 'pricescale', 'current_session', 'update_mode', 'type',
];

export function createTradingViewSource({ credentials, connectionOptions } = {}) {
  // One shared connection; it reconnects (and logs outages) on its own. See tv-connection.js.
  const connection = createConnection({ credentials, ...connectionOptions });
  const getClient = () => connection.get();
  let quoteSession = null;

  // One quote session for all symbols, recreated along with the connection.
  function getQuoteSession() {
    const c = getClient();
    if (!quoteSession || quoteSession.isDeleted || quoteSession.client !== c) {
      quoteSession = c.createQuoteSession({ fields: QUOTE_FIELDS });
      quoteSession.on('error', (err) => {
        if (!connection.isConnectionError(err)) console.error('[tradingview quotes]', err.code, err.message);
      });
    }
    return quoteSession;
  }

  return {
    connection,

    async search(text) {
      const results = await searchMarkets(text);
      return results.map((r) => ({
        id: r.id,
        symbol: r.symbol,
        exchange: r.exchange,
        description: r.description,
        type: r.type,
        currency: r.currency,
        country: r.country,
      }));
    },

    // `session`: TradingView trading session, e.g. '23h' for US night trading (default: regular hours).
    async watchCandles(symbol, timeframe, count, { onData, onError }, { session } = {}) {
      const step = INTRADAY_STEP[timeframe];
      if (!step || !yahooQuoteTicker(symbol)) {
        const watcher = await watchCandles(
          { symbol, timeframe, count, session, client: getClient(), timeoutMs: 25_000 },
          { onData, onError },
        );
        return { stop: () => watcher.stop(), closed: watcher.closed, info: watcher.symbolInfo };
      }

      // Taiwan listings on 1H / 4H: the current session's candles come from Yahoo股市's minute data
      // (live), the history before it from TradingView. If Yahoo goes quiet, TradingView's (delayed)
      // candles take over again. Switching between the two sends a full snapshot (`forceFull`).
      let tv = null, usingLive = false;
      const liveBars = createLiveMerger(step);
      const emit = () => {
        if (!tv) return;
        const merged = liveBars.isFresh(INTRADAY_STALE_MS) ? liveBars.merge(tv) : null;
        const out = merged || tv.slice();
        if (!!merged !== usingLive) { usingLive = !!merged; out.forceFull = true; }
        onData(out);
      };
      const watcher = await watchCandles(
        { symbol, timeframe, count, client: getClient(), timeoutMs: 25_000 },
        { onData: (candles) => { tv = candles; emit(); }, onError },
      );
      const unwatch = watchYahooMinutes(symbol, (d) => { liveBars.update(d); emit(); });
      const staleCheck = setInterval(() => { if (usingLive && !liveBars.isFresh(INTRADAY_STALE_MS)) emit(); }, 30_000);
      const stopLive = () => { clearInterval(staleCheck); unwatch(); };
      watcher.closed.then(stopLive);
      return { stop: () => { stopLive(); return watcher.stop(); }, closed: watcher.closed, info: watcher.symbolInfo };
    },

    // Subscribes one symbol on the shared quote session. Resolves once the first quote
    // arrives; `closed` resolves if the connection drops, so the caller can resubscribe.
    // Taiwan listings take their price and day change from Yahoo股市 instead (live, where
    // TradingView's free data is 15 minutes late), falling back to TradingView if Yahoo goes quiet.
    async watchQuote(symbol, { onData: emit, onError }) {
      let tv = {};
      let live = null;
      const merged = () => {
        if (!live || Date.now() - live.at > YAHOO_STALE_MS) return tv;
        return {
          ...tv, lp: live.lp, ch: live.ch ?? tv.ch, chp: live.chp ?? tv.chp, lp_time: live.time ?? tv.lp_time,
          day_open: live.dayOpen, day_high: live.dayHigh, day_low: live.dayLow,
          update_mode: 'streaming', price_source: 'Yahoo股市',
        };
      };
      const onData = (quote) => { tv = { ...quote }; emit(merged()); };
      const sub = getQuoteSession().subscribe(symbol);
      let markClosed;
      const closed = new Promise((resolve) => (markClosed = resolve));
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          sub.close();
          reject(Object.assign(new Error(`No quote for ${symbol} after 25 s`), { code: 'TIMEOUT' }));
        }, 25_000);
        sub.once('loaded', () => { clearTimeout(timer); resolve(); });
        sub.on('error', (err) => {
          if (!sub.isLoaded) { clearTimeout(timer); sub.close(); reject(err); }
          else if (sub.isClosed) markClosed();
          else onError?.(err);
        });
      });
      sub.on('data', (quote) => onData(quote));
      onData(sub.data);
      let wasLive = false;
      const unwatchYahoo = watchYahooQuote(symbol, (q) => {
        live = q;
        wasLive = true;
        emit(merged());
      });
      // If Yahoo stops answering, switch the tile back to TradingView's price (and its delay tag).
      const staleCheck = yahooQuoteTicker(symbol) && setInterval(() => {
        if (wasLive && Date.now() - live.at > YAHOO_STALE_MS) { wasLive = false; emit(merged()); }
      }, 15_000);
      const stopYahoo = () => { clearInterval(staleCheck); unwatchYahoo(); };
      closed.then(stopYahoo); // the server resubscribes after a disconnect without stopping this one
      return { stop: async () => { stopYahoo(); sub.close(); markClosed(); }, closed };
    },

    // TradingView headlines for every symbol; Taiwan listings (TWSE, TPEX) also get Yahoo股市's
    // (Traditional Chinese). Fails only if every source fails for the symbol.
    async news(symbol) {
      const sources = [tradingViewNews(symbol)];
      if (yahooTicker(symbol)) sources.push(yahooTwNews(symbol));
      const results = await Promise.allSettled(sources);
      const ok = results.filter((r) => r.status === 'fulfilled');
      results.forEach((r, i) => {
        if (r.status !== 'rejected' || !ok.length) return;
        const name = i === 0 ? 'TradingView' : 'Yahoo股市';
        warnEvery(`news-source:${name}`, 10 * 60_000, `[news] ${name} headlines unavailable (${r.reason?.message}); showing the other source's`);
      });
      if (!ok.length) throw results[0].reason;
      return ok.flatMap((r) => r.value);
    },

    // Dividend history: Taiwan listings only (Yahoo股市); [] for everything else.
    async dividends(symbol) {
      return fetchYahooDividends(symbol);
    },

    async close() {
      await connection.close();
    },
  };
}
