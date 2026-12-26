/** Button answers to the AI's questions: the chosen option goes back to the agent as the user's turn */

import { database } from '../../../database';
import { editMessageText } from '../../../services/bank/telegram-sender';
import { chatStorage } from '../../../utils/chat-context';
import { escapeHtml } from '../../../utils/html';
import { parseIntSegment, type RouteHandler } from './shared';

export const handleAgentQuestionAnswer: RouteHandler = async ({ ctx, params, bot, chatId }) => {
  const questionId = parseIntSegment(params[0]);
  const optionIndex = parseIntSegment(params[1]);
  const group = chatId ? database.groups.findByTelegramGroupId(chatId) : null;
  const claimed =
    group && questionId !== null ? database.agentQuestions.claim(questionId, group.id) : null;
  const option = optionIndex === null ? undefined : claimed?.options[optionIndex];
  if (!chatId || !claimed || !option) {
    await ctx.answerCallbackQuery({ text: 'На этот вопрос уже ответили' });
    return;
  }
  await ctx.answerCallbackQuery();
  if (ctx.message?.id) {
    // Editing without reply_markup also removes the buttons.
    await editMessageText(
      ctx.message.id,
      `${escapeHtml(claimed.question)}\n\n✓ <b>${escapeHtml(option)}</b>`,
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
    `[Кнопка] ${claimed.question} — ${option}\n[Исходный запрос] ${claimed.request}`,
    bot,
    { isMention: true },
  );
};
