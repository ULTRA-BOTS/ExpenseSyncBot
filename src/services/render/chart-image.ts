/** Draws an AI-requested chart as a PNG: horizontal bars for categories, lines for change over time */
import sharp from 'sharp';
import { escapeHtml } from '../../utils/html';
import type { ChartInput } from './chart-schema';

const WIDTH = 1000;
const MARGIN = 40;
const SURFACE = '#ffffff';
const INK = '#191919';
const MUTED = '#666666';
const GRID = '#e6e6e6';
/** Fixed order; the three together stay distinguishable for color-blind readers. */
const COLORS = ['#257de0', '#f47230', '#00b894'] as const;
const FONT = 'Liberation Sans, DejaVu Sans, Arial, sans-serif';

const numberFormat = new Intl.NumberFormat('ru', { maximumFractionDigits: 2 });

function text(
  x: number,
  y: number,
  value: string,
  options: {
    size?: number;
    color?: string;
    anchor?: 'start' | 'middle' | 'end';
    bold?: boolean;
  } = {},
): string {
  const { size = 24, color = INK, anchor = 'start', bold = false } = options;
  return `<text x="${x}" y="${y}" font-family="${FONT}" font-size="${size}" fill="${color}" text-anchor="${anchor}"${bold ? ' font-weight="bold"' : ''}>${escapeHtml(value)}</text>`;
}

function shorten(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

/** Title, unit and, for several series, the legend. Returns the y where the plot may start. */
function header(chart: ChartInput, parts: string[]): number {
  parts.push(text(MARGIN, 58, shorten(chart.title, 56), { size: 34, bold: true }));
  let y = 58;
  if (chart.unit) {
    y += 36;
    parts.push(text(MARGIN, y, chart.unit, { color: MUTED }));
  }
  if (chart.series.length > 1) {
    y += 44;
    chart.series.forEach((series, i) => {
      const x = MARGIN + i * 300;
      parts.push(`<circle cx="${x + 8}" cy="${y - 8}" r="8" fill="${COLORS[i]}"/>`);
      parts.push(text(x + 26, y, shorten(series.name, 20)));
    });
  }
  return y + 34;
}

/** Horizontal bar: square at the baseline, rounded at the data end. */
function barPath(x: number, y: number, width: number, height: number): string {
  const r = Math.min(4, width);
  return `M${x} ${y}h${width - r}a${r} ${r} 0 0 1 ${r} ${r}v${height - 2 * r}a${r} ${r} 0 0 1 ${-r} ${r}h${r - width}z`;
}

function drawBars(chart: ChartInput, parts: string[]): number {
  const top = header(chart, parts);
  const barHeight = 24;
  const rowHeight = chart.series.length * (barHeight + 2) + 22;
  const labelWidth = 260;
  const valueWidth = 170;
  const x0 = MARGIN + labelWidth;
  const plotWidth = WIDTH - MARGIN - valueWidth - x0;
  const max = Math.max(...chart.series.flatMap((s) => s.values)) || 1;
  chart.labels.forEach((label, row) => {
    const y = top + row * rowHeight;
    const middle = y + (chart.series.length * (barHeight + 2)) / 2 + 8;
    parts.push(text(x0 - 16, middle, shorten(label, 18), { anchor: 'end' }));
    chart.series.forEach((series, i) => {
      const value = series.values[row] ?? 0;
      const barY = y + i * (barHeight + 2);
      const width = (value / max) * plotWidth;
      if (width >= 1)
        parts.push(`<path d="${barPath(x0, barY, width, barHeight)}" fill="${COLORS[i]}"/>`);
      parts.push(text(x0 + width + 12, barY + 20, numberFormat.format(value)));
    });
  });
  return top + chart.labels.length * rowHeight + 10;
}

/** Round step (1, 2 or 5 × 10ⁿ) giving about four grid lines. */
function gridStep(range: number): number {
  const raw = range / 4;
  const power = 10 ** Math.floor(Math.log10(raw));
  const factor = [1, 2, 5, 10].find((f) => f * power >= raw) ?? 10;
  return factor * power;
}

function drawLines(chart: ChartInput, parts: string[]): number {
  const top = header(chart, parts) + 10;
  const height = 420;
  const x0 = MARGIN + 110;
  const x1 = WIDTH - MARGIN - 30;
  const values = chart.series.flatMap((s) => s.values);
  const low = Math.min(0, ...values);
  const high = Math.max(0, ...values);
  const step = gridStep(high - low || 1);
  const min = Math.floor(low / step) * step;
  const max = Math.max(Math.ceil(high / step) * step, min + step);
  const xAt = (i: number) => x0 + (i / (chart.labels.length - 1)) * (x1 - x0);
  const yAt = (v: number) => top + ((max - v) / (max - min)) * height;

  const lines = Math.round((max - min) / step);
  for (let i = 0; i <= lines; i++) {
    const value = min + i * step;
    const y = yAt(value);
    parts.push(
      `<line x1="${x0}" x2="${x1}" y1="${y}" y2="${y}" stroke="${GRID}" stroke-width="2"/>`,
    );
    parts.push(
      text(x0 - 14, y + 8, numberFormat.format(value), { size: 22, color: MUTED, anchor: 'end' }),
    );
  }
  const every = Math.ceil(chart.labels.length / 8);
  chart.labels.forEach((label, i) => {
    if (i % every !== 0) return;
    parts.push(
      text(xAt(i), top + height + 40, shorten(label, 11), {
        size: 22,
        color: MUTED,
        anchor: 'middle',
      }),
    );
  });
  chart.series.forEach((series, i) => {
    const points = series.values.map((v, j) => `${xAt(j)},${yAt(v)}`).join(' ');
    parts.push(
      `<polyline points="${points}" fill="none" stroke="${COLORS[i]}" stroke-width="4" stroke-linejoin="round" stroke-linecap="round"/>`,
    );
    const last = series.values.length - 1;
    const value = series.values[last] ?? 0;
    parts.push(
      `<circle cx="${xAt(last)}" cy="${yAt(value)}" r="8" fill="${COLORS[i]}" stroke="${SURFACE}" stroke-width="3"/>`,
    );
    // One series has room for its last value; several would collide, the axis reads them.
    if (chart.series.length === 1)
      parts.push(
        text(xAt(last), yAt(value) - 20, numberFormat.format(value), { anchor: 'end', bold: true }),
      );
  });
  return top + height + 70;
}

export async function renderChartPng(chart: ChartInput): Promise<Buffer> {
  const parts: string[] = [];
  const height = chart.type === 'bar' ? drawBars(chart, parts) : drawLines(chart, parts);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${height}"><rect width="100%" height="100%" fill="${SURFACE}"/>${parts.join('')}</svg>`;
  return sharp(Buffer.from(svg)).png().toBuffer();
}
