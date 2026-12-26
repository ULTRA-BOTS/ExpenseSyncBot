/** Voice handler — transcribes voice messages and video notes, then routes the text like a typed one */
import {
  downloadTelegramFile,
  renderTranscript,
  type Transcript,
  VoiceTooLargeError,
} from 'telegram-bot-kit/voice';
import { env } from '../../config/env';
import { database } from '../../database';
import type { Group } from '../../database/types';
import { sendMessage } from '../../services/bank/telegram-sender';
import { transcriptionPrompt, voiceTranscriber } from '../../services/voice/transcriber';
import { createLogger } from '../../utils/logger.ts';
import { handleAskQuestion } from '../commands/ask';
import type { BotInstance, Ctx } from '../types';
import { handleExpenseMessage, sendPrivateChatRedirect } from './message.handler';

const logger = createLogger('voice.handler');

const MAX_DURATION_SECONDS = 5 * 60;

interface Recording {
  fileId: string;
  duration: number;
  mimeType: string;
}

function readRecording(ctx: Ctx['Message']): Recording | null {
  if (ctx.voice) {
    const { fileId, duration, mimeType } = ctx.voice;
    return { fileId, duration, mimeType: mimeType ?? 'audio/ogg' };
  }
  if (ctx.videoNote) {
    const { fileId, duration } = ctx.videoNote;
    return { fileId, duration, mimeType: 'video/mp4' };
  }
  return null;
}

/** The configured group whose topic the message belongs to; null when it is not for the bot. */
function listeningGroup(ctx: Ctx['Message']): Group | null {
  const group = database.groups.findByTelegramGroupId(ctx.chat.id);
  if (!group || !database.groups.hasCompletedSetup(ctx.chat.id)) return null;
  const threadId = ctx.update?.message?.message_thread_id;
  if (group.active_topic_id && threadId !== group.active_topic_id) return null;
  return group;
}

async function setReaction(bot: BotInstance, ctx: Ctx['Message'], emoji: '👀' | null) {
  await bot.api
    .setMessageReaction({
      chat_id: ctx.chat.id,
      message_id: ctx.id,
      reaction: emoji ? [{ type: 'emoji', emoji }] : [],
    })
    .catch((err: unknown) => logger.warn({ err }, '[VOICE] Failed to set the reaction'));
}

/** Transcribes the recording; null after the user was told why there is no text. */
async function transcribe(recording: Recording, group: Group): Promise<Transcript | null> {
  try {
    const data = await downloadTelegramFile({ botToken: env.BOT_TOKEN, fileId: recording.fileId });
    const transcript = await voiceTranscriber().transcribe(
      { data, mimeType: recording.mimeType },
      { prompt: transcriptionPrompt(database.categories.getCategoryNames(group.id)) },
    );
    if (/[\p{L}\p{N}]/u.test(transcript.text)) return transcript;
    await sendMessage('🎤 Не расслышал речь в записи.');
  } catch (err) {
    logger.error({ err }, '[VOICE] Transcription failed');
    await sendMessage(
      err instanceof VoiceTooLargeError
        ? '🎤 Запись слишком большая. Пришли покороче.'
        : '🎤 Не получилось распознать запись. Попробуй ещё раз или напиши текстом.',
    );
  }
  return null;
}

/** Handles a voice message or video note. `addressed`: a reply to the bot or a caption mention. */
export async function handleVoiceMessage(
  ctx: Ctx['Message'],
  bot: BotInstance,
  options: { allowDirectAI: boolean; addressed: boolean },
): Promise<void> {
  const recording = readRecording(ctx);
  if (!recording) return;
  if (ctx.chat.type === 'private') {
    await sendPrivateChatRedirect(ctx.from.id);
    return;
  }
  // The same rule as for text: a forum without /topic answers only when addressed.
  if (!options.allowDirectAI && !options.addressed) return;
  const group = listeningGroup(ctx);
  if (!group) return;

  logger.info({ duration: recording.duration, messageId: ctx.id }, '[VOICE] Received recording');
  if (recording.duration > MAX_DURATION_SECONDS) {
    await sendMessage('🎤 Разбираю записи до 5 минут. Раздели эту на части.');
    return;
  }

  await setReaction(bot, ctx, '👀');
  const transcript = await transcribe(recording, group);
  if (!transcript) {
    await setReaction(bot, ctx, null);
    return;
  }
  await sendMessage(renderTranscript(transcript.text), {
    reply_parameters: { message_id: ctx.id, allow_sending_without_reply: true },
    disable_notification: true,
  });

  // Whisper ends every phrase with a full stop, which would become part of a category or comment.
  const text = transcript.text.replace(/[.\s]+$/u, '');
  const voice = { text, uncertain: transcript.confidence === 'low' };
  // A recorded expense leaves its own reaction; otherwise the 👀 must not outlive the answer.
  if (await handleExpenseMessage(ctx, bot, voice)) return;
  await handleAskQuestion(ctx, text, bot, options.addressed, voice);
  await setReaction(bot, ctx, null);
}
