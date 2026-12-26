// A chart Telegram refused must not be reported to the agent as sent.
import { expect, mock, test } from 'bun:test';

const sendPhoto = mock(async (): Promise<unknown> => null);
mock.module('../bank/telegram-sender', () => ({ sendPhoto }));
mock.module('./chart-image', () => ({ renderChartPng: async () => Buffer.from('png') }));
const { sendChartMessage } = await import('./chart-message');

const chart = {
  type: 'bar' as const,
  title: 'Траты',
  unit: '€',
  labels: ['Еда'],
  series: [{ name: 'EUR', values: [10] }],
};

test('a refused upload is an error, an accepted one is not', async () => {
  await expect(sendChartMessage(chart)).rejects.toThrow('did not accept');
  sendPhoto.mockResolvedValueOnce({ message_id: 1 });
  await sendChartMessage(chart);
  expect(sendPhoto).toHaveBeenCalledTimes(2);
});
