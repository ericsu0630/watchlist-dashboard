// Market session dots (open, pre-market, after hours, night, closed) on tiles and the enlarged chart.
import { setAttr } from './util.js';

// TradingView's current_session values: [name, colour class].
const SESSIONS = {
  market: ['Market open', 'open'],
  pre_market: ['Pre-market', 'pre'],
  post_market: ['After hours', 'after'],
  night: ['Night session', 'night'],
  out_of_session: ['Market closed', ''],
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

// Name and colour class for a session value; unknown values get a tidied name and grey.
export function sessionInfo(s) {
  if (SESSIONS[s]) {
    return SESSIONS[s];
  }
  const words = String(s).replace(/_/g, ' ');
  return [words.charAt(0).toUpperCase() + words.slice(1), ''];
}

// Shows a session value on a dot (the tile's and the enlarged chart's); hover shows its name.
export function renderSession(el, s) {
  el.hidden = !s;
  if (!s) {
    return;
  }
  const [name, kind] = sessionInfo(s);
  setAttr(el, 'class', `session ${kind}`.trim());
  setAttr(el, 'title', name);
  setAttr(el, 'aria-label', name);
}
