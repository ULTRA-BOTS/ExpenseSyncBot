// The agent redoes a reply that asks a bad question, and never repeats a run that changed data.
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import {
  ExpenseBotAgent,
  env,
  makeCtx,
  mockAiStreamRound,
  mockExecuteTool,
  mockStreamReturn,
  mockToolCallRound,
} from './agent-test-harness';

const bot = {
  api: {
    sendMessage: mock(async () => ({ message_id: 1 })),
    editMessageText: mock(async () => true),
    deleteMessage: mock(async () => true),
    sendChatAction: mock(async () => true),
  },
} as unknown as import('gramio').Bot;

describe('bad questions', () => {
  beforeEach(() => {
    mockAiStreamRound.mockReset();
    mockExecuteTool.mockReset();
    mockExecuteTool.mockResolvedValue({ success: true, output: 'ok' });
  });

  test('a typed confirmation is redone once, with the reason', async () => {
    mockToolCallRound('get_expenses');
    mockStreamReturn(['Удалить? Напиши «да»']);
    mockStreamReturn(['Удалил 13 EUR.']);
    const ctx = makeCtx({ isMention: true });
    const text = await new ExpenseBotAgent('k', ctx).run('убери последнюю трату', [], bot);
    expect(text).toBe('Удалил 13 EUR.');
    expect(mockAiStreamRound).toHaveBeenCalledTimes(3);
    const notes = JSON.stringify(mockAiStreamRound.mock.calls[2]?.[0].messages);
    expect(notes).toContain('ask_user with buttons');
    expect(ctx.question).toBeUndefined();
  });

  test('after a write the run is not repeated: the confirmation gets buttons', async () => {
    mockToolCallRound('add_expense');
    mockStreamReturn(['Записал. Удалить старый? Напиши «да»']);
    const ctx = makeCtx({ isMention: true });
    await new ExpenseBotAgent('k', ctx).run('запиши', [], bot);
    expect(mockAiStreamRound).toHaveBeenCalledTimes(2);
    expect(ctx.question?.options).toEqual(['Да', 'Нет']);
  });

  test('after a write a confirmation only Jev recognises gets buttons too', async () => {
    const originalFetch = globalThis.fetch;
    const originalKey = env.JEV_API_KEY;
    Object.assign(env, { JEV_API_KEY: 'k' });
    globalThis.fetch = mock(async () =>
      Response.json({
        model: 'typesafe-ai/jev-1.14.0',
        answers: [
          {
            type: 'choice',
            name: 'reply',
            choice: 'typed_confirmation',
            probabilities: [
              { value: 'typed_confirmation', probability: 0.94 },
              { value: 'ok', probability: 0.02 },
              { value: 'typed_choice', probability: 0.02 },
              { value: 'needless_question', probability: 0.02 },
            ],
          },
        ],
      }),
    ) as unknown as typeof fetch;
    try {
      mockToolCallRound('add_expense');
      mockStreamReturn(['Записал кофе. Удалить старый расход?']);
      const ctx = makeCtx({ isMention: true });
      await new ExpenseBotAgent('k', ctx).run('запиши кофе', [], bot);
      expect(mockAiStreamRound).toHaveBeenCalledTimes(2);
      expect(ctx.question).toEqual({ question: 'Удалить старый расход?', options: ['Да', 'Нет'] });
    } finally {
      globalThis.fetch = originalFetch;
      Object.assign(env, { JEV_API_KEY: originalKey });
    }
  });

  test('changes are remembered for later turns, reads are not', async () => {
    mockExecuteTool.mockResolvedValue({ success: true, output: 'Валюта: RSD' });
    mockToolCallRound('get_expenses');
    mockToolCallRound('update_group_setting');
    mockStreamReturn(['Готово.']);
    const onAction = mock((_summary: string) => {});
    await new ExpenseBotAgent('k', makeCtx({ isMention: true, onAction })).run('рсд', [], bot);
    expect(onAction.mock.calls).toEqual([['update_group_setting: Валюта: RSD']]);
  });

  test('nothing is changed after a question in the same round', async () => {
    const ctx = makeCtx({ isMention: true });
    mockExecuteTool.mockImplementation(async (name) => {
      if (name === 'ask_user') ctx.question = { question: 'Это 300?', options: ['Да', 'Нет'] };
      return { success: true, output: 'ok' };
    });
    mockToolCallRound('ask_user');
    mockToolCallRound('add_expense');
    mockStreamReturn(['']);
    await new ExpenseBotAgent('k', ctx).run('триста кофе', [], bot);
    expect(mockExecuteTool.mock.calls.map((call) => call[0])).toEqual(['ask_user']);
  });

  test('a turn that ends with a button question may have no text', async () => {
    const ctx = makeCtx({ isMention: true });
    mockExecuteTool.mockImplementationOnce(async () => {
      ctx.question = { question: 'Какую?', options: ['1', '2'] };
      return { success: true, output: 'ok' };
    });
    mockToolCallRound('ask_user');
    mockStreamReturn(['']);
    expect(await new ExpenseBotAgent('k', ctx).run('удали', [], bot)).toBe('');
  });
});
