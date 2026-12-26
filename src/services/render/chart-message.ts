/** Sends an AI-requested chart to the current chat as a photo */
import type { ChartInput } from './chart-schema';

export async function sendChartMessage(chart: ChartInput): Promise<void> {
  const { renderChartPng } = await import('./chart-image');
  const png = await renderChartPng(chart);
  const { sendPhoto } = await import('../bank/telegram-sender');
  const file = new File([new Uint8Array(png)], 'chart.png', { type: 'image/png' });
  // sendPhoto reports a failed upload with null, not with an exception.
  if (!(await sendPhoto(file, chart.title))) throw new Error('Telegram did not accept the chart');
}
