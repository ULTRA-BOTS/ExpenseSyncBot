// Voice routing: which recordings are transcribed, and where the text goes.
import { beforeEach, expect, mock, test } from 'bun:test';
import {
  fakeBotWithReactions,
  fakeMessageCtx,
  handleAskQuestionMock,
  handleWizardInputMock,
  logMock,
  makeGroup,
  makeUser,
  mockCategories,
  mockGroups,
  mockUsers,
  resetAllMocks,
  resolveOtpForGroupMock,
  saveExpenseBatchMock,
  sendMessageMock,
} from './message.test-support';

let transcript: { text: string; confidence: string } | Error;
const transcribeMock = mock(async () => {
  if (transcript instanceof Error) throw transcript;
  return { ...transcript, provider: 'groq' };
});
mock.module('../../services/voice/transcriber', () => ({
  voiceTranscriber: () => ({ transcribe: transcribeMock }),
  transcriptionPrompt: () => 'prompt',
}));
const kit = await import('telegram-bot-kit/voice');
mock.module('telegram-bot-kit/voice', () => ({
  ...kit,
  downloadTelegramFile: async () => new Uint8Array([1]),
}));
const { handleVoiceMessage } = await import('./voice.handler');

const direct = { allowDirectAI: true, addressed: false };
function voiceCtx(overrides: Parameters<typeof fakeMessageCtx>[1] = {}, duration = 5) {
  return Object.assign(fakeMessageCtx('', overrides), {
    text: undefined,
    voice: { fileId: 'f', duration, mimeType: 'audio/ogg' },
  });
}

beforeEach(() => {
  resetAllMocks();
  transcribeMock.mockClear();
  logMock.error.mockClear();
  transcript = { text: 'Сколько ушло на еду?', confidence: 'high' };
  mockGroups.findByTelegramGroupId.mockReturnValue(makeGroup());
  mockUsers.findByTelegramId.mockReturnValue(makeUser());
});

test('shows the transcript and asks the agent, then clears the reaction', async () => {
  const { bot, setReaction } = fakeBotWithReactions();
  await handleVoiceMessage(voiceCtx(), bot, direct);
  expect(sendMessageMock.mock.calls[0]?.[0]).toContain('Сколько ушло на еду?');
  expect(handleAskQuestionMock.mock.calls[0]?.slice(1)).toEqual([
    'Сколько ушло на еду?',
    bot,
    false,
    { text: 'Сколько ушло на еду?', uncertain: false },
  ] as never);
  expect(setReaction.mock.calls.at(-1)?.[0]).toMatchObject({ reaction: [] });
});

test('a spoken expense with a known category is saved without the AI', async () => {
  transcript = { text: '300 RSD еда кофе.', confidence: 'high' };
  mockCategories.exists.mockReturnValue(true);
  await handleVoiceMessage(voiceCtx(), fakeBotWithReactions().bot, direct);
  expect(saveExpenseBatchMock).toHaveBeenCalledTimes(1);
  expect(handleAskQuestionMock).not.toHaveBeenCalled();
});

test.each([
  ['2 часа назад купил кофе', 'high', false],
  ['300 RSD еда', 'low', true],
])('%p (%s confidence) goes to the AI', async (text, confidence, categoryExists) => {
  transcript = { text, confidence };
  mockCategories.exists.mockReturnValue(categoryExists);
  await handleVoiceMessage(voiceCtx(), fakeBotWithReactions().bot, direct);
  expect(saveExpenseBatchMock).not.toHaveBeenCalled();
  expect(handleAskQuestionMock).toHaveBeenCalledTimes(1);
});

test('speech is never taken as bank credentials or a one-time code', async () => {
  await handleVoiceMessage(voiceCtx(), fakeBotWithReactions().bot, direct);
  expect(handleWizardInputMock).not.toHaveBeenCalled();
  expect(resolveOtpForGroupMock).not.toHaveBeenCalled();
});

test('a recording that is not for the bot is not transcribed', async () => {
  const { bot } = fakeBotWithReactions();
  await handleVoiceMessage(voiceCtx(), bot, { allowDirectAI: false, addressed: false });
  mockGroups.findByTelegramGroupId.mockReturnValue(makeGroup({ active_topic_id: 7 }));
  await handleVoiceMessage(voiceCtx({ threadId: 8 }), bot, direct);
  expect(transcribeMock).not.toHaveBeenCalled();
});

test('a long recording, silence and a failure are explained', async () => {
  const { bot } = fakeBotWithReactions();
  await handleVoiceMessage(voiceCtx({}, 301), bot, direct);
  expect(transcribeMock).not.toHaveBeenCalled();
  transcript = { text: '', confidence: 'unknown' };
  await handleVoiceMessage(voiceCtx(), bot, direct);
  transcript = new Error('down');
  await handleVoiceMessage(voiceCtx(), bot, direct);
  expect(sendMessageMock.mock.calls.map((c) => c[0])).toEqual([
    expect.stringContaining('5 минут'),
    expect.stringContaining('Не расслышал'),
    expect.stringContaining('Не получилось'),
  ]);
  expect(handleAskQuestionMock).not.toHaveBeenCalled();
  expect(logMock.error).toHaveBeenCalledTimes(1);
});
