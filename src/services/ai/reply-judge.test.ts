// Replies from the 2026-12-25 dialogue: what must be rejected before the user sees it.
import { describe, expect, mock, test } from 'bun:test';
import { createMockLogger } from '../../test-utils/mocks/logger';

const logMock = createMockLogger();
mock.module('../../utils/logger.ts', () => ({ createLogger: () => logMock, logger: logMock }));
const { asksToTypeConfirmation, confirmationQuestion, judgeReply } = await import('./reply-judge');

const base = { userMessage: 'Убери', dialogue: [], recentActions: ['expense saved: 13 EUR'] };
const decide = (value: string, probability: number) => {
  const rest = ['ok', 'typed_confirmation', 'typed_choice', 'needless_question'].filter(
    (v) => v !== value,
  );
  return mock(async () =>
    Response.json({
      model: 'typesafe-ai/jev-1.14.0',
      answers: [
        {
          type: 'choice',
          name: 'reply',
          choice: value,
          probabilities: [
            { value, probability },
            ...rest.map((v) => ({ value: v, probability: (1 - probability) / 3 })),
          ],
        },
      ],
    }),
  );
};

describe('asksToTypeConfirmation', () => {
  test.each([
    'Удалить её? Напишите «да», и я удалю.',
    'Ответь да',
    'Подтвердите "да"',
    'Reply "yes" to continue',
  ])('rejects %p', (reply) => expect(asksToTypeConfirmation(reply)).toBe(true));

  test.each([
    'Скажи, если нужно ещё.',
    'Напиши дату покупки.',
    'Да, удалил.',
    'Ты ответил «Да» — удалил кофе.',
  ])('accepts %p', (reply) => expect(asksToTypeConfirmation(reply)).toBe(false));
});

test.each([
  ['Записал 3.50 €. Удалить старый кофе 13.00 €? Напиши «да»', 'Удалить старый кофе 13.00 €?'],
  ['Записал. Напиши «да», если верно.', null],
])('the buttons ask the last question of %p', (reply, question) => {
  expect(confirmationQuestion(reply)).toBe(question);
});

describe('judgeReply', () => {
  test('a typed confirmation needs no model', async () => {
    const fetchFn = decide('ok', 1);
    const verdict = await judgeReply({ ...base, reply: 'Напиши «да»' }, { apiKey: 'k', fetchFn });
    expect(verdict).toBe('typed_confirmation');
    expect(fetchFn).not.toHaveBeenCalled();
  });

  test('a reply that asks nothing is not judged', async () => {
    const fetchFn = decide('needless_question', 1);
    expect(await judgeReply({ ...base, reply: 'Удалил.' }, { apiKey: 'k', fetchFn })).toBe('ok');
    expect(fetchFn).not.toHaveBeenCalled();
  });

  test('Jev rejects a needless question only when it is sure', async () => {
    const reply = 'Не понял, что убрать?';
    const sure = { apiKey: 'k', fetchFn: decide('needless_question', 0.9) };
    const unsure = { apiKey: 'k', fetchFn: decide('needless_question', 0.5) };
    expect(await judgeReply({ ...base, reply }, sure)).toBe('needless_question');
    expect(await judgeReply({ ...base, reply }, unsure)).toBe('ok');
  });

  test('a choice to be typed is rejected too', async () => {
    const reply = { ...base, reply: 'Какую удалить: 1, 2 или 3?' };
    const options = { apiKey: 'k', fetchFn: decide('typed_choice', 0.9) };
    expect(await judgeReply(reply, options)).toBe('typed_choice');
  });

  test('an unavailable judge lets the reply through', async () => {
    const fetchFn = mock(async () => new Response('', { status: 500 }));
    expect(await judgeReply({ ...base, reply: 'Что убрать?' }, { apiKey: 'k', fetchFn })).toBe(
      'ok',
    );
    expect(logMock.warn).toHaveBeenCalled();
  });
});
