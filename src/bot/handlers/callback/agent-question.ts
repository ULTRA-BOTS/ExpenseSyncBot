/** Button answers to the AI's questions: the chosen option goes back to the agent as the user's turn */

import { database } from '../../../database';
import type { StoredAgentQuestion } from '../../../database/repositories/agent-questions.repository';
import { editMessageText } from '../../../services/bank/telegram-sender';
import { chatStorage } from '../../../utils/chat-context';
import { neutralizeHtml } from '../../../utils/html';
import { createLogger } from '../../../utils/logger.ts';
import { parseIntSegment, type RouteHandler } from './shared';

const logger = createLogger('agent-question');

/** Anonymous admins write as this account but press buttons as themselves. */
const ANONYMOUS_ADMIN_ID = 1087968824;

function openQuestion(chatId: number | undefined, questionId: number | null) {
  const group = chatId ? database.groups.findByTelegramGroupId(chatId) : null;
  return group && questionId !== null
    ? database.agentQuestions.findOpen(questionId, group.id)
    : null;
}

function mayAnswer(asked: StoredAgentQuestion, userId: number): boolean {
  return asked.requesterId === userId || asked.requesterId === ANONYMOUS_ADMIN_ID;
}

export const handleAgentQuestionAnswer: RouteHandler = async ({ ctx, params, bot, chatId }) => {
  const questionId = parseIntSegment(params[0]);
  const optionIndex = parseIntSegment(params[1]);
  const asked = openQuestion(chatId, questionId);
  const option = optionIndex === null ? undefined : asked?.options[optionIndex];
  if (asked && !mayAnswer(asked, ctx.from.id)) {
    await ctx.answerCallbackQuery({ text: 'Это вопрос не тебе' });
    return;
  }
  if (!chatId || !asked || !option || !database.agentQuestions.claim(Number(questionId))) {
    await ctx.answerCallbackQuery({ text: 'На этот вопрос уже ответили' });
    return;
  }
  // The answer is already taken: a lost acknowledgement must not stop it.
  await ctx
    .answerCallbackQuery()
    .catch((err: unknown) => logger.warn({ err }, 'Button press was not acknowledged'));
  if (ctx.message?.id) {
    // Editing without reply_markup also removes the buttons.
    await editMessageText(
      ctx.message.id,
      `${neutralizeHtml(asked.question)}\n\n✓ <b>${neutralizeHtml(option)}</b>`,
    );
  }
  const { askAgent } = await import('../../commands/ask');
  await askAgent(
    {
      chatId,
      chatType: ctx.message?.chat?.type,
      isForum: ctx.message?.chat?.isForum === true,
      threadId: chatStorage.getStore()?.threadId ?? undefined,
      from: ctx.from,
    },
    [
      `[Кнопка] ${asked.question} — ${option}`,
      `[Вопрос задан ${asked.askedAt} UTC: «последняя» и подобное считай на это время, более поздние записи не трогай]`,
      `[Исходный запрос, только для контекста: уже сделанное по нему не повторяй] ${asked.request}`,
    ].join('\n'),
    bot,
    { isMention: true },
  );
};
