// Button answers: only the person who was asked may answer, once, and only with an offered option.
import { beforeEach, expect, mock, test } from 'bun:test';
import { createMockLogger } from '../../../test-utils/mocks/logger';

const logMock = createMockLogger();
mock.module('../../../utils/logger.ts', () => ({ createLogger: () => logMock, logger: logMock }));
const sender = await import('../../../services/bank/telegram-sender');
mock.module('../../../services/bank/telegram-sender', () => ({
  ...sender,
  editMessageText: async () => null,
}));
const askAgent = mock(async (..._args: unknown[]) => {});
const ask = await import('../../commands/ask');
mock.module('../../commands/ask', () => ({ ...ask, askAgent }));
const { database } = await import('../../../database');
const { handleAgentQuestionAnswer } = await import('./agent-question');

let questionId = 0;
beforeEach(() => {
  askAgent.mockClear();
  database.exec('INSERT OR IGNORE INTO groups(id, telegram_group_id) VALUES (1, -1)');
  questionId = database.agentQuestions.create(1, {
    request: 'убери трату',
    question: 'Какую?',
    options: ['Кофе', 'Такси'],
    requesterId: 5,
  });
});

async function press(userId: number, option: number, ack = async () => true) {
  const args = {
    ctx: { from: { id: userId }, answerCallbackQuery: ack },
    params: [String(questionId), String(option)],
    bot: {},
    chatId: -1,
  };
  await handleAgentQuestionAnswer(
    args as unknown as Parameters<typeof handleAgentQuestionAnswer>[0],
  );
}

test('someone else and an unknown option do not use the question up', async () => {
  await press(6, 0);
  await press(5, 9);
  expect(askAgent).not.toHaveBeenCalled();
  await press(5, 1);
  expect(askAgent).toHaveBeenCalledTimes(1);
  expect(askAgent.mock.calls[0]?.[1]).toContain('Какую? — Такси');
  expect(askAgent.mock.calls[0]?.[1]).toContain('убери трату');
  await press(5, 1);
  expect(askAgent).toHaveBeenCalledTimes(1);
});

test('a lost acknowledgement does not lose the answer', async () => {
  await press(5, 0, async () => {
    throw new Error('query is too old');
  });
  expect(askAgent).toHaveBeenCalledTimes(1);
});
