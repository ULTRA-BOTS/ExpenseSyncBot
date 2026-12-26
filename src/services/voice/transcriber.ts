// Speech-to-text of the bot: Groq Whisper first, Hugging Face Whisper when Groq is absent or fails.
import {
  createTranscriber,
  groqWhisper,
  huggingFaceWhisper,
  type SpeechProvider,
  type Transcriber,
} from 'telegram-bot-kit/voice';
import { env } from '../../config/env';
import { createLogger } from '../../utils/logger.ts';

const logger = createLogger('voice');

/** Whisper reads at most 224 tokens of the prompt; Cyrillic takes about two characters a token. */
const MAX_PROMPT_CHARS = 350;

let transcriber: Transcriber | undefined;

export function voiceTranscriber(): Transcriber {
  if (!transcriber) {
    const providers: SpeechProvider[] = [];
    if (env.GROQ_API_KEY) providers.push(groqWhisper({ apiKey: env.GROQ_API_KEY }));
    providers.push(huggingFaceWhisper({ token: env.HF_TOKEN }));
    transcriber = createTranscriber({
      providers,
      onProviderError: ({ provider, error, willRetry }) =>
        logger.warn({ err: error, provider, willRetry }, 'Speech-to-text attempt failed'),
    });
  }
  return transcriber;
}

/** Spelling hints: the group's own categories are the words most often said and misheard. */
export function transcriptionPrompt(categoryNames: readonly string[]): string {
  let prompt = 'Расходы в динарах, евро, долларах, рублях, лари.';
  for (const name of categoryNames) {
    const next = `${prompt} ${name},`;
    if (next.length > MAX_PROMPT_CHARS) break;
    prompt = next;
  }
  return prompt;
}
