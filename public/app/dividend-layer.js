// Dividend badges on a chart: a "D" at the bottom of the price pane under each ex-dividend candle, and a
// dotted line at the selected one. Drawn by a series primitive on the candle series.
import { COLORS, CHART_FONT } from './theme.js';
import { toLocal, fromLocal, periodIndex } from './chart.js';

const TPE = 8 * 3600;
const INTRADAY = new Set(['60', '240']);
const ID_PREFIX = 'div:';

// Ex-dividend dates are Taipei calendar days; trading starts at 09:00.
const exDateTime = (exDate) => Date.parse(`${exDate}T09:00:00+08:00`) / 1000;
const taipeiDay = (t) => Math.floor((t + TPE) / 86400);

/**
 * Index of the candle an ex-date belongs to, or -1: the last candle starting at or before 09:00 Taipei on
 * the ex-date, as long as the ex-date is inside its period (on 1H/4H, the ex-date's first candle).
 */
export function candleIndexFor(candles, exDate, interval) {
  if (!candles.length) {
    return -1;
  }
  const exRaw = exDateTime(exDate);
  const exShifted = toLocal(exRaw);
  let lo = 0;
  let hi = candles.length - 1;
  if (candles[0].time > exShifted) {
    return -1;
  }
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (candles[mid].time <= exShifted) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  let i = lo;
  if (INTRADAY.has(interval) && taipeiDay(fromLocal(candles[i].time)) !== taipeiDay(exRaw)) {
    // No candle at 09:00 that day: use the day's first one.
    i += 1;
    if (i >= candles.length || taipeiDay(fromLocal(candles[i].time)) !== taipeiDay(exRaw)) {
      return -1;
    }
    return i;
  }
  if (i === candles.length - 1 && periodIndex(fromLocal(candles[i].time), interval) !== periodIndex(exRaw, interval)) {
    return -1; // after the newest candle (an announced future ex-date)
  }
  return i;
}

// Weekdays after `fromDay` up to and including `toDay` (Taipei day numbers). Taiwan holidays aren't known here.
function weekdaysBetween(fromDay, toDay) {
  let n = 0;
  for (let d = fromDay + 1; d <= toDay; d++) {
    const weekday = (d + 4) % 7; // day 0 (1 Jan 1970) was a Thursday
    if (weekday !== 0 && weekday !== 6) {
      n++;
    }
  }
  return n;
}

/**
 * For an announced ex-date after the newest candle: roughly how many candles later its candle will be
 * (trading days on 1D, sessions of five 1H or two 4H candles), or null if it isn't after it.
 */
export function candlesAhead(lastTime, exDate, interval) {
  const lastRaw = fromLocal(lastTime);
  const exRaw = exDateTime(exDate);
  const lastDay = taipeiDay(lastRaw);
  const exDay = taipeiDay(exRaw);
  let n;
  if (INTRADAY.has(interval)) {
    const perDay = interval === '60' ? 5 : 2;
    const hour = Math.floor(((lastRaw + TPE) % 86400) / 3600);
    const leftToday = interval === '60' ? Math.max(0, 13 - hour) : (hour < 13 ? 1 : 0);
    n = exDay > lastDay ? leftToday + perDay * Math.max(0, weekdaysBetween(lastDay, exDay) - 1) + 1 : 0;
  } else if (interval === 'D') {
    n = weekdaysBetween(lastDay, exDay);
  } else {
    n = periodIndex(exRaw, interval) - periodIndex(lastRaw, interval);
  }
  return n >= 1 ? n : null;
}

/**
 * Attaches dividend badges to `view` (a Tile or the enlarged chart's CandleSeries: chart, candles, candleData).
 * `interval()` gives the chart's TradingView interval. With `upcoming`, announced ex-dates after the newest candle
 * are drawn too, where their candle will be. Returns { setEvents, select, selected, clusterAt, marks, detach, … }.
 */
export function createDividendLayer(view, { compact = false, interval, upcoming = false }) {
  const radius = compact ? 6 : 9;
  const fontSize = compact ? 8 : 11;
  let events = [];
  let groups = []; // [{ logical, time?, upcoming?, events }] per candle, oldest first
  let groupsKey = '';
  let clusters = []; // [{ key, x, events }] badges as drawn (close ones merged)
  let selectedExDate = null;
  let paneHeight = 0;
  let requestUpdate = () => {};

  function regroup() {
    const data = view.candleData;
    const key = `${interval()}|${data.length}|${data[0]?.time}|${data.at(-1)?.time}|${events.length}`;
    if (key === groupsKey) {
      return;
    }
    groupsKey = key;
    const byIndex = new Map(); // logical index -> events
    for (const event of events) {
      let i = candleIndexFor(data, event.exDate, interval());
      if (i < 0 && upcoming && data.length) {
        const ahead = candlesAhead(data.at(-1).time, event.exDate, interval());
        i = ahead == null ? -1 : data.length - 1 + ahead;
      }
      if (i < 0) {
        continue;
      }
      if (!byIndex.has(i)) {
        byIndex.set(i, []);
      }
      byIndex.get(i).push(event);
    }
    groups = [...byIndex.entries()].sort((a, b) => a[0] - b[0]).map(([i, list]) => (
      i < data.length ? { logical: i, time: data[i].time, events: list } : { logical: i, upcoming: true, events: list }
    ));
  }

  function layout() {
    regroup();
    const ts = view.chart.timeScale();
    clusters = [];
    for (const group of groups) {
      const x = group.upcoming ? ts.logicalToCoordinate(group.logical) : ts.timeToCoordinate(group.time);
      if (x == null) {
        continue;
      }
      const last = clusters.at(-1);
      if (last && x - last.x < radius * 2 + 2) {
        last.events.push(...group.events);
        last.upcoming ||= group.upcoming;
        continue;
      }
      const key = group.upcoming ? `${ID_PREFIX}next:${group.events[0].exDate}` : `${ID_PREFIX}${group.time}`;
      clusters.push({ key, x, upcoming: !!group.upcoming, events: [...group.events] });
    }
  }

  const badgeY = () => paneHeight - radius - 4;
  const isSelected = (cluster) => selectedExDate != null && cluster.events.some((e) => e.exDate === selectedExDate);

  const renderer = {
    draw(target) {
      target.useBitmapCoordinateSpace(({ context: ctx, mediaSize, horizontalPixelRatio: hpr, verticalPixelRatio: vpr }) => {
        paneHeight = mediaSize.height;
        const y = badgeY();
        for (const cluster of clusters) {
          const selected = isSelected(cluster);
          const cx = Math.round(cluster.x * hpr);
          if (selected) {
            ctx.save();
            ctx.strokeStyle = COLORS.dividend;
            ctx.lineWidth = Math.max(1, Math.floor(hpr));
            ctx.setLineDash([3 * hpr, 3 * hpr]);
            ctx.beginPath();
            ctx.moveTo(cx + 0.5, 0);
            ctx.lineTo(cx + 0.5, (y - radius) * vpr);
            ctx.stroke();
            ctx.restore();
          }
          ctx.beginPath();
          ctx.arc(cx, y * vpr, radius * hpr, 0, Math.PI * 2);
          ctx.fillStyle = selected ? COLORS.dividend : COLORS.tile;
          ctx.fill();
          ctx.lineWidth = 1.5 * hpr;
          ctx.strokeStyle = COLORS.dividend;
          if (cluster.upcoming && !selected) {
            // Announced but not yet reached: a dashed ring.
            ctx.setLineDash([2.5 * hpr, 2 * hpr]);
          }
          ctx.stroke();
          ctx.setLineDash([]);
          ctx.fillStyle = selected ? COLORS.dividendInk : COLORS.dividend;
          ctx.font = `700 ${fontSize * vpr}px ${CHART_FONT}`;
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText('D', cx, (y + 0.5) * vpr);
        }
      });
    },
  };
  const paneView = { zOrder: () => 'top', renderer: () => renderer };

  const primitive = {
    attached(param) {
      requestUpdate = param.requestUpdate;
    },
    detached() {
      requestUpdate = () => {};
    },
    updateAllViews() {
      layout();
    },
    paneViews() {
      return [paneView];
    },
    hitTest(x, y) {
      const hit = clusterAtPoint(x, y);
      return hit ? { externalId: hit.key, zOrder: 'top', cursorStyle: 'pointer', itemType: 'primitive' } : null;
    },
  };

  function clusterAtPoint(x, y) {
    const reach = radius + 3; // a little slack for fingers
    if (Math.abs(y - badgeY()) > reach) {
      return null;
    }
    return clusters.find((c) => Math.abs(c.x - x) <= reach) || null;
  }

  const onData = () => {
    groupsKey = '';
  };
  view.candles.subscribeDataChanged(onData);
  view.candles.attachPrimitive(primitive);

  return {
    setEvents(list) {
      events = list || [];
      groupsKey = '';
      requestUpdate();
    },
    // Selects the dividend with this ex-date (its badge fills and gets a dotted line), or none.
    select(exDate) {
      selectedExDate = exDate;
      requestUpdate();
    },
    selected() {
      return selectedExDate;
    },
    // The badge a chart click landed on, or null. Touch taps carry no hovered object, so fall back to the point.
    clusterAt(param) {
      const id = param?.hoveredInfo?.objectId ?? param?.hoveredObjectId;
      if (typeof id === 'string' && id.startsWith(ID_PREFIX)) {
        return clusters.find((c) => c.key === id) || null;
      }
      if (!param?.point || (param.paneIndex ?? 0) !== 0) {
        return null;
      }
      return clusterAtPoint(param.point.x, param.point.y);
    },
    // The badge showing the dividend with this ex-date right now ({ key, x, y, radius, events }), or null.
    clusterFor(exDate) {
      const c = clusters.find((cluster) => cluster.events.some((e) => e.exDate === exDate));
      return c ? { key: c.key, x: c.x, y: badgeY(), radius, events: c.events } : null;
    },
    // How many candles past the newest one the nearest announced dividend sits, or 0 if none is shown.
    upcomingAhead() {
      regroup();
      const next = groups.find((g) => g.upcoming);
      return next ? next.logical - (view.candleData.length - 1) : 0;
    },
    // For tests: the badges as drawn.
    marks() {
      return clusters.map((c) => ({ key: c.key, x: c.x, y: badgeY(), exDates: c.events.map((e) => e.exDate), selected: isSelected(c), upcoming: c.upcoming }));
    },
    detach() {
      view.candles.unsubscribeDataChanged(onData);
      view.candles.detachPrimitive(primitive);
    },
  };
}
