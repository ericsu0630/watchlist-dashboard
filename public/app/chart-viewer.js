import { $, setText, setAttr, splitSymbol, decimalsFor, fmt } from './util.js';
import { state, tfPreset, isIntraday } from './state.js';
import { CandleSeries, createChartView, applyChartPriceFormat } from './chart.js';
import { createIndicatorRenderer } from './indicators.js';
import { createDividendLayer } from './dividend-layer.js';
import { setupDividendPanel } from './dividend-panel.js';
import { setupIndicatorSettings } from './indicator-settings.js';
import { suggestPriceLinePrice } from './price-lines.js';
import { syncTfButtons } from './timeframe.js';
import { sendWatch } from './live.js';
import { renderSession } from './session.js';

export const chartViewer = {
  dialog: $('#chart-viewer'), host: $('#chart-viewer-chart'), title: $('#chart-viewer-title'), meta: $('#chart-viewer-meta'), close: $('#chart-viewer-close'),
  price: $('#chart-viewer-price'), change: $('#chart-viewer-change'), session: $('#chart-viewer-session'),
  intervals: $('#chart-viewer-tf'), status: $('#chart-viewer-status'),
  tile: null, tf: null, series: null, returnFocus: null, dividendLayer: null,
};
let indicators;
let dividendPanel;

export function updateChartViewerHeader(tile) {
  if (chartViewer.tile !== tile) {
    return;
  }
  const [exchange, symbol] = splitSymbol(tile.symbol);
  const description = tile.info?.description || tile.quote.description || tile.ui.name.textContent;
  const viewedClose = chartViewer.tf === state.tf ? null : chartViewer.series?.candleData.at(-1)?.close;
  const price = tile.quote.lp == null && viewedClose != null
    ? fmt(viewedClose, tile.decimals ?? decimalsFor(0, viewedClose))
    : tile.ui.price.textContent;
  setText(chartViewer.title, symbol);
  setText(chartViewer.meta, [exchange, description].filter(Boolean).join(' · '));
  renderSession(chartViewer.session, tile.quote.current_session);
  setText(chartViewer.price, price);
  const title = `${symbol} · ${price}`;
  if (document.title !== title) {
    document.title = title;
  }
  setText(chartViewer.change, tile.ui.change.textContent);
  setAttr(chartViewer.change, 'class', tile.ui.change.className);
  setAttr(chartViewer.change, 'aria-label', tile.ui.change.getAttribute('aria-label') ?? '');
  setAttr(chartViewer.close, 'aria-label', `Close ${symbol} enlarged chart`);
}

// Latest candle near the right edge, leaving room for an announced dividend if one is coming soon.
const UPCOMING_ROOM_MAX = 40; // candles; a dividend further out than this is left for the user to scroll to
function resetChartViewerRange() {
  const ts = chartViewer.series.chart.timeScale();
  ts.applyOptions({ barSpacing: Math.max(state.zoom, 6) });
  const ahead = chartViewer.dividendLayer?.upcomingAhead() || 0;
  ts.scrollToPosition(ahead && ahead <= UPCOMING_ROOM_MAX ? ahead + 3 : 2, false);
}

function showChartViewerStatus(message) {
  setText(chartViewer.status, message);
  chartViewer.status.hidden = !message;
}

function seedChartViewer() {
  const { tile, series, tf } = chartViewer;
  if (tf === state.tf && tile.lastTime != null) {
    series.replaceData(tile.candleData.slice(), tile.volumeData.slice(), tile.lastTime, tile.provisional);
    showChartViewerStatus('');
    resetChartViewerRange();
    return;
  }
  series.replaceData();
  if (tf === state.tf && tile.el.classList.contains('error')) {
    showChartViewerStatus(tile.ui.state.textContent);
  } else if (tf === state.tf && tile.el.classList.contains('ready') && !tile.el.classList.contains('switching')) {
    showChartViewerStatus('No price history for this timeframe.');
  } else {
    showChartViewerStatus('Loading chart…');
  }
}

// `dividend`: an ex-date whose dividend panel opens with the chart (a tap on a tile's D badge).
export function openChartViewer(tile, { dividend = null } = {}) {
  if (!tile.candleData.length || chartViewer.dialog.open) {
    return;
  }
  chartViewer.tile = tile;
  chartViewer.tf = state.tf;
  chartViewer.returnFocus = tile.ui.chart;
  syncTfButtons(chartViewer.intervals, chartViewer.tf);
  updateChartViewerHeader(tile);
  chartViewer.dialog.showModal();
  chartViewer.series = Object.assign(new CandleSeries(), createChartView(chartViewer.host, true, chartViewer.tf));
  applyChartPriceFormat(chartViewer.series.candles, tile);
  const series = chartViewer.series;
  const initialClose = tile.candleData.at(-1).close;
  const renderIndicators = createIndicatorRenderer(series, { editPriceLine: indicators.editPriceLine });
  indicators.open(tile.symbol, (settings, selectedPriceLine) => {
    renderIndicators(settings, selectedPriceLine);
    tile.setGridIndicators(settings);
  }, (lines) => {
    const lastClose = series.candleData.at(-1)?.close ?? tile.candleData.at(-1)?.close ?? initialClose;
    return suggestPriceLinePrice(series, lines, lastClose);
  });
  chartViewer.dividendLayer = createDividendLayer(chartViewer.series, { interval: () => tfPreset(chartViewer.tf).interval, upcoming: true });
  chartViewer.dividendLayer.setEvents(tile.dividends);
  dividendPanel.attach(chartViewer.series, chartViewer.dividendLayer);
  seedChartViewer();
  sendWatch();
  chartViewer.close.focus();
  if (dividend) {
    dividendPanel.open(dividend);
  }
}

// New dividend data for a tile that's open in the enlarged chart.
export function updateChartViewerDividends(tile) {
  if (chartViewer.tile === tile && chartViewer.dividendLayer) {
    chartViewer.dividendLayer.setEvents(tile.dividends);
  }
}

export function setChartViewerTimeframe(id) {
  if (!chartViewer.dialog.open || id === chartViewer.tf) {
    return;
  }
  chartViewer.tf = id;
  syncTfButtons(chartViewer.intervals, id);
  const { chart } = chartViewer.series;
  chart.applyOptions({ timeScale: { timeVisible: isIntraday(id) } });
  chart.priceScale('right').applyOptions({ autoScale: true });
  seedChartViewer();
  sendWatch();
}

export function closeChartViewer(tile = null, restoreFocus = true) {
  if (tile && chartViewer.tile !== tile) {
    return;
  }
  if (!restoreFocus) {
    chartViewer.returnFocus = null;
  }
  if (chartViewer.dialog.open) {
    chartViewer.dialog.close();
  }
}

export function handleChartViewerMessage(msg) {
  const { tile, tf, series, dialog } = chartViewer;
  if (!dialog.open || msg.symbol !== tile?.symbol || msg.tf !== tf) {
    return;
  }
  if (msg.type === 'bars') {
    const ts = series.chart.timeScale();
    const pos = msg.full && series.lastTime != null ? ts.scrollPosition() : null;
    series.setBars(msg.bars, msg.full);
    if (msg.full) {
      showChartViewerStatus(series.lastTime == null ? 'No price history for this timeframe.' : '');
      if (pos != null) {
        ts.scrollToPosition(pos, false);
      } else if (series.lastTime != null) {
        resetChartViewerRange();
      }
    }
    series.applyLive(tile.live, tfPreset(tf).interval);
    if (tf !== state.tf && tile.quote.lp == null) {
      updateChartViewerHeader(tile);
    }
  } else if (msg.type === 'error') {
    series.replaceData();
    showChartViewerStatus(msg.message);
  } else if (msg.type === 'retrying' && series.lastTime == null) {
    showChartViewerStatus(msg.message);
  }
}

export function setupChartViewer() {
  const defaultTitle = document.title;
  indicators = setupIndicatorSettings(chartViewer.dialog);
  dividendPanel = setupDividendPanel(chartViewer.dialog);
  chartViewer.close.addEventListener('click', () => closeChartViewer());
  chartViewer.dialog.addEventListener('pointerdown', (e) => {
    if (e.target === chartViewer.dialog) {
      closeChartViewer();
    }
  });
  chartViewer.dialog.addEventListener('close', () => {
    const returnFocus = chartViewer.returnFocus;
    dividendPanel.detach();
    chartViewer.dividendLayer?.detach();
    chartViewer.series?.chart.remove();
    indicators.close();
    chartViewer.tile = chartViewer.tf = chartViewer.series = chartViewer.returnFocus = chartViewer.dividendLayer = null;
    document.title = defaultTitle;
    sendWatch();
    if (returnFocus?.isConnected) {
      returnFocus.focus();
    }
  });
}
