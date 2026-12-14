// Market session labels (Open, Pre, After, Night, Closed) shown on tiles and the enlarged chart.
import { setText, setAttr } from './util.js';

// TradingView's current_session values: [short label, full name, colour class].
const SESSIONS = {
  market: ['Open', 'Market open', 'open'],
  pre_market: ['Pre', 'Pre-market', 'ext'],
  post_market: ['After', 'After hours', 'ext'],
  night: ['Night', 'Night session', 'night'],
  out_of_session: ['Closed', 'Market closed', ''],
};
// TradingView's prices skip night-session trades; a night price older than this gets a tag.
const NIGHT_STALE_S = 30 * 60;
const lastTradeTime = new Intl.DateTimeFormat(undefined, { weekday: 'short', hour: '2-digit', minute: '2-digit' });

// "Price from <time>" when a night-session price is old, else null.
export function nightPriceTag(quote) {
  if (quote.current_session !== 'night' || quote.lp_time == null) {
    return null;
  }
  if (Date.now() / 1000 - quote.lp_time <= NIGHT_STALE_S) {
    return null;
  }
  return `Price from ${lastTradeTime.format(quote.lp_time * 1000)}`;
}

// Short label, full name and colour class for a session value; unknown values get a tidied label.
export function sessionInfo(s) {
  if (SESSIONS[s]) {
    return SESSIONS[s];
  }
  const words = String(s).replace(/_/g, ' ');
  const name = words.charAt(0).toUpperCase() + words.slice(1);
  return [name, name, ''];
}

// Shows a session value on a label element (the tile's and the enlarged chart's).
export function renderSession(el, s) {
  el.hidden = !s;
  if (!s) {
    return;
  }
  const [label, name, kind] = sessionInfo(s);
  setText(el, label);
  setAttr(el, 'class', `session ${kind}`.trim());
  setAttr(el, 'title', name);
}
