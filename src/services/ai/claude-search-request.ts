// Sends one non-streaming Claude request with the server-side web search tool and records its usage.
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { env } from '../../config/env';
import { withClaudeCredentials } from './claude-client-pool';
import { claudeClient, hasClaudeCredentials } from './clients';
import { recordAiUsage } from './usage-recorder';

const nativeUsageSchema = z.object({
  model: z.string(),
  usage: z.object({
    input_tokens: z.number().int().nonnegative().optional(),
    cache_creation_input_tokens: z.number().int().nonnegative().optional(),
    cache_read_input_tokens: z.number().int().nonnegative().optional(),
    output_tokens: z.number().int().nonnegative().optional(),
  }),
});

function recordAttempt(
  purpose: string,
  started: number,
  credentialId: string,
  requestId: string,
  raw?: unknown,
  error?: unknown,
): void {
  const parsed = nativeUsageSchema.safeParse(raw);
  const usage = parsed.success ? parsed.data.usage : undefined;
  const status = z.object({ status: z.number().int() }).safeParse(error);
  const httpStatus = status.success ? status.data.status : null;
  const input = usage?.input_tokens;
  const cacheWrite = usage?.cache_creation_input_tokens;
  const cached = usage?.cache_read_input_tokens;
  recordAiUsage([
    {
      at: started,
      provider: 'claude',
      model: parsed.success ? parsed.data.model : env.CLAUDE_FAST_MODEL,
      chain: 'fast',
      purpose,
      outcome: error ? 'error' : 'ok',
      errorClass: error ? 'other' : null,
      httpStatus,
      durationMs: Date.now() - started,
      promptTokens:
        input == null || cacheWrite == null || cached == null ? null : input + cacheWrite + cached,
      completionTokens: usage?.output_tokens ?? null,
      reasoningTokens: null,
      cachedTokens: cached ?? null,
      freshInputTokens: input ?? null,
      cacheWriteTokens: cacheWrite ?? null,
      credentialId,
      firstTokenMs: null,
      generationMs: null,
      promptSize: null,
      requestId,
      role: null,
      preset: null,
      costMicroUsd: null,
    },
  ]);
}

/** Web search exists only in the native Messages API. */
export function canSearchWeb(): boolean {
  return hasClaudeCredentials() && (env.AI_CLAUDE_TRANSPORT ?? 'native') === 'native';
}

export async function postClaudeSearch(
  body: object,
  options: { purpose: string; timeoutMs: number; signal?: AbortSignal },
): Promise<unknown> {
  const requestId = randomUUID();
  return withClaudeCredentials(
    claudeClient(),
    async (client, attemptSignal) => {
      const started = Date.now();
      // Non-authenticating correlation of a high-entropy API key; never the credential itself.
      // codeql[js/insufficient-password-hash] Correlation only: a random API key is not a stored password.
      const credentialId = createHash('sha256').update(client.apiKey).digest('hex').slice(0, 12);
      try {
        const response = await client.post('/messages', {
          signal: attemptSignal,
          body,
          headers: {
            authorization: null,
            'x-api-key': client.apiKey,
            'anthropic-version': '2023-06-01',
          },
        });
        recordAttempt(options.purpose, started, credentialId, requestId, response);
        return response;
      } catch (error) {
        recordAttempt(options.purpose, started, credentialId, requestId, undefined, error);
        throw error;
      }
    },
    { ...(options.signal ? { signal: options.signal } : {}), timeoutMs: options.timeoutMs },
  );
}
