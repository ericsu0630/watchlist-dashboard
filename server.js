// Local portfolio dashboard server.
// - Serves the UI from ./public
// - GET /api/search?q=...  -> TradingView symbol search
// - WebSocket /ws          -> live candles + quotes for the symbols the page is showing
//
// Run:  npm start          (live TradingView data)
//       npm run demo       (synthetic data, no network needed)

import { createServer } from 'node:http';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import express from 'express';
import { WebSocketServer } from 'ws';
import { createTradingViewSource } from './lib/tv-source.js';
import { createDemoSource } from './lib/demo-source.js';
import { TIMEFRAMES, DEFAULT_TIMEFRAME } from './public/timeframes.js';
import { createNewsService, NEWS_WINDOW_HOURS } from './lib/news.js';
import { createSearchCache } from './lib/search-cache.js';
import { warnEvery } from './lib/log.js';
import { isSymbol, isUsListing, EXTENDED_SESSION } from './public/symbols.js';
import { createNightPrice } from './lib/night-price.js';
import { createAccounts } from './lib/accounts.js';
import { accountRouter } from './lib/account-routes.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
loadDotEnv(path.join(__dirname, '.env'));
// The Mac app keeps its writable files outside the app bundle, so it reads a .env from the data folder too.
if (process.env.PD_DATA_DIR) loadDotEnv(path.join(path.resolve(process.env.PD_DATA_DIR), '.env'));

const DEMO = process.argv.includes('--demo') || process.env.DEMO === '1';
const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '127.0.0.1';

// PD_TEST_SOURCE: a module whose createSource() stands in for TradingView (used by the tests only).
const source = process.env.PD_TEST_SOURCE
  ? (await import(path.resolve(process.env.PD_TEST_SOURCE))).createSource()
  : DEMO
  ? createDemoSource()
  : createTradingViewSource({
      credentials: process.env.TV_SESSION && process.env.TV_SIGNATURE
        ? { session: process.env.TV_SESSION, signature: process.env.TV_SIGNATURE }
        : undefined,
    });

// ---------------------------------------------------------------- HTTP
const app = express();
app.use(express.static(path.join(__dirname, 'public')));
// Third-party files come straight from node_modules and only change on `npm update`, so let the browser cache them.
const vendorCache = { maxAge: '7d' };
app.get('/vendor/lightweight-charts.js', (_req, res) => {
  res.sendFile(path.join(__dirname, 'node_modules/lightweight-charts/dist/lightweight-charts.standalone.production.js'), vendorCache);
});
for (const family of ['barlow-semi-condensed', 'inter-tight']) {
  app.use(`/fonts/${family}`, express.static(path.join(__dirname, `node_modules/@fontsource/${family}/files`), vendorCache));
}
app.get('/api/config', (_req, res) => res.json({ demo: DEMO }));
// Accounts: a username and password lets the board sync between devices. Stored in ./data (or PD_DATA_DIR).
// PD_SIGNUP=off stops new accounts being created from the page.
const accounts = createAccounts({
  dir: process.env.PD_DATA_DIR ? path.resolve(process.env.PD_DATA_DIR) : path.join(__dirname, 'data'),
  signupOpen: !/^(off|0|false|no)$/i.test(process.env.PD_SIGNUP || ''),
});
app.use('/api/account', accountRouter(accounts));
const news = createNewsService(source);
const newsSymbols = (req) => [...new Set(String(req.query.symbols || '').split(',').map((s) => s.trim()).filter(isSymbol))].slice(0, 80);
// Latest headlines (last 24 hours) for the given symbols: /api/news?symbols=NASDAQ:AAPL,TWSE:2330
// Answers at once from recent headlines (`refreshing: true` while newer ones load); add &fresh=1 to wait for them.
app.get('/api/news', async (req, res) => {
  const symbols = newsSymbols(req);
  if (!symbols.length) return res.json({ items: [], failed: [], windowHours: NEWS_WINDOW_HOURS, fetchedAt: Math.floor(Date.now() / 1000) });
  try {
    res.json(await news.headlines(symbols, { fresh: req.query.fresh === '1' }));
  } catch (err) {
    console.error('[news]', err.code || '', err.message);
    res.status(502).json({ error: 'Headlines are unavailable right now.' });
  }
});
// Starts loading headlines in the background so the News view opens instantly later.
app.post('/api/news/warm', (req, res) => {
  news.warm(newsSymbols(req));
  res.status(204).end();
});
const searches = createSearchCache((text) => source.search(text)); // remembered for 10 minutes
app.get('/api/search', async (req, res) => {
  const q = String(req.query.q || '').trim();
  if (!q) return res.json([]);
  try {
    const results = await searches.get(q);
    res.json(results.slice(0, 30));
  } catch (err) {
    console.error('[search]', err.code || '', err.message);
    res.status(502).json({ error: 'Search is unavailable right now. Check your internet connection.' });
  }
});

// Dividend history per symbol: /api/dividends?symbols=TWSE:0056,TPEX:6488
// -> { dividends: { [symbol]: [{ exDate, cash, stock, payDate, stockPayDate, period }] }, failed: [symbol] }
// Remembered for 12 hours; at most 4 lookups run at once; a symbol that fails is listed in `failed`.
const dividendCache = createSearchCache(async (symbol) => (source.dividends ? source.dividends(symbol) : []), { ttlMs: 12 * 3600_000, maxEntries: 500 });
const DIVIDEND_LOOKUPS_AT_ONCE = 4;
app.get('/api/dividends', async (req, res) => {
  const symbols = newsSymbols(req);
  const dividends = {};
  const failed = [];
  const queue = [...symbols];
  const worker = async () => {
    while (queue.length) {
      const symbol = queue.shift();
      try {
        dividends[symbol] = await dividendCache.get(symbol);
      } catch (err) {
        failed.push(symbol);
        warnEvery('dividends', 10 * 60_000, `[dividends] dividend data unavailable (${err.code || ''} ${err.message}); charts show none for now`);
      }
    }
  };
  await Promise.all(Array.from({ length: DIVIDEND_LOOKUPS_AT_ONCE }, worker));
  res.json({ dividends, failed });
});

const server = createServer(app);

// ---------------------------------------------------------------- Streams
// One upstream stream per (symbol, timeframe) for candles and one per symbol
// for quotes, shared by every open browser tab and reference counted.

// How long a stream keeps running after its last tab stops watching it, so switching back
// to an interval (or re-adding a symbol) is instant instead of reloading from TradingView.
const LINGER_MS = 60_000;

const FATAL = new Set(['SYMBOL_ERROR', 'SERIES_ERROR', 'INVALID_ARGUMENT', 'CRITICAL_ERROR', 'NO_DATA', 'QUOTE_ERROR']);

// The shared upstream connection (TradingView's; the demo has none). When it drops, it logs once
// and reconnects by itself; streams then wait for it instead of each retrying and logging on its own.
const connection = source.connection;

// Streams waiting for the connection resume a few at a time once it's back, not all at once.
const RESUME_AT_ONCE = 6;
const resumeQueue = [];
let resuming = 0;
function resumeLater(stream) {
  resumeQueue.push(stream);
  pumpResumes();
}
function pumpResumes() {
  while (resuming < RESUME_AT_ONCE && resumeQueue.length) {
    const s = resumeQueue.shift();
    if (!s.waiting || streams.get(s.key) !== s) continue; // stopped or restarted meanwhile
    s.waiting = false;
    resuming++;
    s.start().finally(() => { resuming--; pumpResumes(); });
  }
}

class Stream {
  constructor(key, startFn) {
    this.key = key;
    this.startFn = startFn;
    this.sockets = new Set();
    this.handle = null;
    this.retry = 0;
    this.timer = null;
    this.waiting = false; // waiting for the shared connection to come back
    this.error = null;
    // Last messages, replayed to newly joined sockets. Values are JSON strings,
    // or functions that build one (so large snapshots are only serialized when needed).
    this.cache = {};
  }
  add(ws) {
    clearTimeout(this.lingerTimer);
    this.lingerTimer = null;
    this.sockets.add(ws);
    this.replay(ws);
    if (!this.handle && !this.timer && !this.waiting) this.start();
  }
  replay(ws) {
    for (const entry of Object.values(this.cache)) sendRaw(ws, typeof entry === 'function' ? entry() : entry);
    if (this.error) send(ws, this.error);
  }
  remove(ws) {
    this.sockets.delete(ws);
    if (this.sockets.size === 0 && !this.lingerTimer) this.lingerTimer = setTimeout(() => this.stop(), LINGER_MS);
  }
  // Serializes once, however many tabs are listening. With `cacheAs`, a message identical to the last
  // one of its kind isn't sent again (Taiwan prices re-send unchanged Yahoo numbers on every delayed
  // TradingView tick; measured 64-74% repeats).
  broadcast(msg, cacheAs) {
    const raw = JSON.stringify(msg);
    if (cacheAs) {
      if (this.cache[cacheAs] === raw) return;
      this.cache[cacheAs] = raw;
    }
    for (const ws of this.sockets) sendRaw(ws, raw);
  }
  async start() {
    this.timer = null;
    const token = (this.token = {});
    try {
      const handle = await this.startFn(this);
      if (token !== this.token || this.sockets.size === 0) return handle.stop();
      this.handle = handle;
      this.retry = 0;
      this.error = null;
      handle.closed?.then(() => {
        if (this.handle !== handle) return;
        this.handle = null;
        // Upstream stopped (disconnect, sleep, network loss): reconnect unless the symbol itself is bad.
        if (this.sockets.size && !this.error && !this.timer) this.scheduleRetry();
      });
    } catch (err) {
      if (token !== this.token) return;
      if (!this.fail(err) && this.sockets.size) {
        const [kind, symbol, tf] = this.key.split('|');
        if (kind === 'bars') this.broadcast({ type: 'retrying', symbol, tf, message: 'Can’t reach TradingView. Retrying' });
        this.scheduleRetry();
      }
    }
  }
  // Returns true when the error is permanent for this symbol (no retry).
  fail(err) {
    const code = err?.code || 'ERROR';
    // A lost connection is reported once by the connection itself, not by every stream.
    if (connection?.isConnectionError(err)) return false;
    console.error(`[${this.key}]`, code, err?.message);
    if (FATAL.has(code)) {
      this.error = this.errorMessage(code, err);
      this.broadcast(this.error);
      return true;
    }
    return false;
  }
  scheduleRetry() {
    clearTimeout(this.timer);
    this.timer = null;
    if (connection && connection.state === 'down') {
      // Nothing to gain from retrying while the connection is down: wait for it, then queue up.
      if (this.waiting) return;
      this.waiting = true;
      connection.whenUp().then(() => resumeLater(this));
      return;
    }
    const delay = Math.min(30_000, 1000 * 2 ** this.retry++) + Math.random() * 500;
    this.timer = setTimeout(() => this.start(), delay);
  }
  stop() {
    this.token = null;
    clearTimeout(this.lingerTimer);
    this.lingerTimer = null;
    clearTimeout(this.timer);
    this.timer = null;
    this.waiting = false;
    const h = this.handle;
    this.handle = null;
    this.cache = {};
    this.error = null;
    h?.stop().catch(() => {});
    streams.delete(this.key);
  }
}

const streams = new Map();
// Intervals shorter than a day, where extended hours add candles.
const INTRADAY_TFS = new Set(TIMEFRAMES.filter((t) => /^\d+$/.test(t.interval)).map((t) => t.id));

// `session`: a TradingView session such as '23h' (US extended hours), or null for regular hours.
function candleStream(symbol, tf, session = null) {
  const key = `bars|${symbol}|${tf}${session ? `|${session}` : ''}`;
  if (streams.has(key)) return streams.get(key);
  const preset = TIMEFRAMES.find((t) => t.id === tf) || TIMEFRAMES.find((t) => t.id === DEFAULT_TIMEFRAME);
  const s = new Stream(key, async (stream) => {
    let prevLastTime = null;
    let prevTail = null; // last tail sent, so an unchanged one isn't sent again
    const handle = await source.watchCandles(symbol, preset.interval, preset.count, {
      onData(candles) {
        const lastTime = candles.at(-1)?.time;
        // Same series and only the latest one or two bars moved: send just the tail. A source that
        // swapped in candles from elsewhere (forceFull) needs everything sent again.
        const tail = !candles.forceFull && prevLastTime != null && (lastTime === prevLastTime || candles.at(-2)?.time === prevLastTime);
        prevLastTime = lastTime;
        // New tabs get the full snapshot, built only when one actually joins.
        let fullRaw = null;
        const full = () => (fullRaw ??= JSON.stringify({ type: 'bars', symbol, tf, full: true, bars: candles.map(toBar) }));
        stream.cache.bars = full;
        if (!stream.sockets.size) { prevTail = null; return; }
        const raw = tail ? JSON.stringify({ type: 'bars', symbol, tf, full: false, bars: candles.slice(-2).map(toBar) }) : full();
        if (tail && raw === prevTail) return;
        prevTail = tail ? raw : null;
        for (const ws of stream.sockets) sendRaw(ws, raw);
      },
      onError(err) {
        stream.fail(err);
      },
    }, session ? { session } : undefined);
    if (handle.info) stream.broadcast({ type: 'info', symbol, info: pickInfo(handle.info) }, 'info');
    return handle;
  });
  s.errorMessage = (code) => ({
    type: 'error', symbol, tf, code,
    message: code === 'SYMBOL_ERROR' ? 'Symbol not found on TradingView.'
      : code === 'NO_DATA' ? 'No price history for this timeframe.'
      : code === 'SERIES_ERROR' ? 'This timeframe is not available without a TradingView login.'
      : 'Chart data was refused for this symbol.',
  });
  streams.set(key, s);
  return s;
}

// `extended`: during the US night session, take the price from night candles (lib/night-price.js).
function quoteStream(symbol, extended = false) {
  const key = `quote|${symbol}${extended ? '|ext' : ''}`;
  if (streams.has(key)) return streams.get(key);
  const s = new Stream(key, async (stream) => {
    let latest = null;
    const sendQuote = () => {
      const quote = night ? night.apply(latest) : latest;
      stream.broadcast({ type: 'quote', symbol, quote: pickQuote(quote) }, 'quote');
    };
    const night = extended ? createNightPrice(source, symbol, () => {
      if (latest) {
        sendQuote();
      }
    }) : null;
    let handle;
    try {
      handle = await source.watchQuote(symbol, {
        onData(quote) {
          latest = quote;
          sendQuote();
        },
        onError(err) {
          stream.fail(err);
        },
      });
    } catch (err) {
      night?.stop();
      throw err;
    }
    if (!night) {
      return handle;
    }
    handle.closed?.then(() => night.stop());
    return { ...handle, stop: () => { night.stop(); return handle.stop(); } };
  });
  // A failed quote should not show an error on the tile; the chart still works.
  s.errorMessage = (code) => ({ type: 'quote_error', symbol, code });
  streams.set(key, s);
  return s;
}

function toBar(c) {
  return { time: c.time, open: c.open, high: c.high, low: c.low, close: c.close, volume: c.volume ?? 0 };
}
function pickInfo(i) {
  return {
    description: i.description, exchange: i.exchange, listed_exchange: i.listed_exchange,
    pro_name: i.pro_name, currency_code: i.currency_code, type: i.type, pricescale: i.pricescale, minmov: i.minmov,
  };
}
function pickQuote(q) {
  return {
    lp: q.lp, ch: q.ch, chp: q.chp, currency_code: q.currency_code, description: q.description,
    exchange: q.exchange, short_name: q.short_name, pricescale: q.pricescale,
    current_session: q.current_session, update_mode: q.update_mode, lp_time: q.lp_time,
    night_price: q.night_price === true, // price taken from US night-session candles
    price_source: q.price_source ?? null, // set when the price comes from somewhere other than TradingView
    // With a live price source: today's open, high and low, for drawing the current candle.
    day_open: q.day_open ?? null, day_high: q.day_high ?? null, day_low: q.day_low ?? null,
  };
}

// ---------------------------------------------------------------- WebSocket
const wss = new WebSocketServer({ server, path: '/ws' });

wss.on('connection', (ws) => {
  ws.subs = new Map(); // key -> Stream
  send(ws, { type: 'hello', demo: DEMO });

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    if (msg.type !== 'watch' || !Array.isArray(msg.symbols)) return;
    const tf = TIMEFRAMES.some((t) => t.id === msg.tf) ? msg.tf : DEFAULT_TIMEFRAME;
    const gridIntervalChanged = tf !== ws.gridInterval;
    ws.gridInterval = tf;
    const symbols = [...new Set(msg.symbols.filter(isSymbol))].slice(0, 80);
    // Extended hours: US listings get 23-hour candles on 1H and 4H, and night-session prices.
    const extended = msg.extended === true;
    const addBars = (sym, t) => {
      const session = extended && isUsListing(sym) && INTRADAY_TFS.has(t) ? EXTENDED_SESSION : null;
      wanted.set(`bars|${sym}|${t}${session ? `|${session}` : ''}`, () => candleStream(sym, t, session));
    };

    const wanted = new Map();
    for (const sym of symbols) {
      addBars(sym, tf);
      const ext = extended && isUsListing(sym);
      wanted.set(`quote|${sym}${ext ? '|ext' : ''}`, () => quoteStream(sym, ext));
    }
    const viewer = msg.viewer;
    if (symbols.includes(viewer?.symbol) && TIMEFRAMES.some((t) => t.id === viewer.tf)) {
      addBars(viewer.symbol, viewer.tf);
    }
    for (const [key, stream] of ws.subs) {
      if (!wanted.has(key)) { stream.remove(ws); ws.subs.delete(key); }
    }
    for (const [key, make] of wanted) {
      const current = ws.subs.get(key);
      if (current) {
        // A grid interval can already be streaming for the enlarged chart.
        if (gridIntervalChanged && key.startsWith('bars|') && key.split('|')[2] === tf) {
          current.replay(ws);
        }
        continue;
      }
      const stream = make();
      ws.subs.set(key, stream);
      stream.add(ws);
    }
  });

  ws.on('close', () => {
    for (const stream of ws.subs.values()) stream.remove(ws);
    ws.subs.clear();
  });
});

function send(ws, msg) {
  sendRaw(ws, JSON.stringify(msg));
}
function sendRaw(ws, raw) {
  if (ws.readyState === 1) ws.send(raw);
}

// ws re-emits the HTTP server's errors, so a busy port surfaces here.
wss.on('error', (err) => {
  if (err.code !== 'EADDRINUSE') throw err;
  console.error(`\n  Port ${PORT} is already in use. Stop the other server or set PORT to a free port.\n`);
  process.exit(2);
});
server.listen(PORT, HOST, () => {
  console.log(`\n  Portfolio dashboard running at http://localhost:${PORT}${DEMO ? '  (demo data)' : ''}\n`);
});

const shutdown = async () => {
  for (const s of [...streams.values()]) s.stop();
  await source.close?.();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

function loadDotEnv(file) {
  if (!existsSync(file)) return;
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/i);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
  }
}
