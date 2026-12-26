// Chart validation and a real render: the PNG must exist and have the expected width.
import { expect, test } from 'bun:test';
import sharp from 'sharp';
import { renderChartPng } from './chart-image';
import { chartSchema } from './chart-schema';

const bar = {
  type: 'bar',
  title: 'Траты за декабрь',
  unit: 'EUR',
  labels: ['Еда', 'Квартира <аренда>'],
  series: [{ name: 'Факт', values: [270, 0] }],
};

test.each(['bar', 'line'])('renders a %s chart', async (type) => {
  const png = await renderChartPng(chartSchema.parse({ ...bar, type }));
  expect((await sharp(png).metadata()).width).toBe(1000);
});

test('refuses data that would draw a wrong chart', () => {
  const series = (values: number[]) => ({ ...bar, series: [{ name: 'a', values }] });
  expect(chartSchema.safeParse(series([1])).success).toBe(false);
  expect(chartSchema.safeParse(series([1, -5])).success).toBe(false);
  expect(
    chartSchema.safeParse({
      ...bar,
      type: 'line',
      labels: ['x'],
      series: [{ name: 'a', values: [1] }],
    }).success,
  ).toBe(false);
});

test('a line of equal or negative values still has a scale', async () => {
  for (const values of [
    [0, 0],
    [-5, -3],
  ]) {
    const chart = chartSchema.parse({ ...bar, type: 'line', series: [{ name: 'a', values }] });
    expect((await renderChartPng(chart)).length).toBeGreaterThan(1000);
  }
});
