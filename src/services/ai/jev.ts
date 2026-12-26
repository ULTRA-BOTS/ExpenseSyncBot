// One bounded choice made by Jev, a decision model behind the Vercel AI Gateway. It only ranks the
// supplied options, so it can never introduce a value of its own.
import { z } from 'zod';
import { recordAiUsage } from './usage-recorder';

type FetchDecision = (url: string, init: RequestInit) => Promise<Response>;
export interface JevOptions {
  apiKey: string;
  fetchFn?: FetchDecision;
  signal?: AbortSignal;
}
export interface JevQuestion {
  name: string;
  instructions: string;
  /** Untrusted data the decision is based on. */
  input: object;
  choices: { value: string; description: string }[];
}
export interface DecisionUsage {
  model: string;
  inputTokens: number | null;
  outputTokens: number | null;
  durationMs: number;
  httpStatus: number | null;
}
export type JevDecision =
  | {
      status: 'decided';
      choice: string;
      /** Every offered value, most probable first. */
      ranked: { value: string; probability: number }[];
      usage: DecisionUsage;
    }
  | { status: 'unavailable'; reason: string; usage?: DecisionUsage };

const MODEL = 'typesafe-ai/jev-1.14.0';
const ENDPOINT = 'https://ai-gateway.vercel.sh/v1/decisions';
const TIMEOUT_MS = 8000;
const MAX_INPUT_CHARS = 24000;
const MAX_REPLY_CHARS = 32000;

const responseSchema = z.object({
  model: z.literal(MODEL),
  answers: z
    .array(
      z.object({
        type: z.literal('choice'),
        name: z.string(),
        choice: z.string(),
        probabilities: z
          .array(z.object({ value: z.string(), probability: z.number().finite().min(0).max(1) }))
          .max(101),
      }),
    )
    .length(1),
  usage: z
    .object({
      input_tokens: z.number().int().nonnegative().optional(),
      output_tokens: z.number().int().nonnegative().optional(),
    })
    .optional(),
});

/** Null unless the reply ranks exactly the offered values and picks the most probable one. */
function readDecision(raw: unknown, question: JevQuestion) {
  const parsed = responseSchema.safeParse(raw);
  if (!parsed.success) return null;
  const answer = parsed.data.answers[0];
  if (answer?.name !== question.name) return null;
  const allowed = new Set(question.choices.map((choice) => choice.value));
  const values = answer.probabilities.map((p) => p.value);
  if (
    values.length !== allowed.size ||
    new Set(values).size !== values.length ||
    values.some((value) => !allowed.has(value))
  )
    return null;
  const total = answer.probabilities.reduce((sum, p) => sum + p.probability, 0);
  if (Math.abs(total - 1) > 0.05) return null;
  const ranked = [...answer.probabilities].sort((a, b) => b.probability - a.probability);
  const selected = ranked.find((p) => p.value === answer.choice);
  if (!selected || selected.probability < (ranked[0]?.probability ?? 0)) return null;
  return { choice: answer.choice, ranked, usage: parsed.data.usage };
}

export async function askJev(question: JevQuestion, options: JevOptions): Promise<JevDecision> {
  const apiKey = options.apiKey.trim();
  if (!apiKey) return { status: 'unavailable', reason: 'missing_api_key' };
  const input = JSON.stringify(question.input);
  if (input.length > MAX_INPUT_CHARS) return { status: 'unavailable', reason: 'input_too_large' };
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  const started = Date.now();
  const usage: DecisionUsage = {
    model: MODEL,
    inputTokens: null,
    outputTokens: null,
    durationMs: 0,
    httpStatus: null,
  };
  try {
    const response = await (options.fetchFn ?? fetch)(ENDPOINT, {
      method: 'POST',
      redirect: 'error',
      signal,
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: MODEL,
        input,
        questions: [
          {
            type: 'choice',
            name: question.name,
            instructions: question.instructions,
            choices: question.choices,
          },
        ],
        providerOptions: { gateway: { zeroDataRetention: true, disallowPromptTraining: true } },
      }),
    });
    usage.httpStatus = response.status;
    if (!response.ok)
      return { status: 'unavailable', reason: `gateway_http_${response.status}`, usage };
    const text = await response.text();
    if (text.length > MAX_REPLY_CHARS)
      return { status: 'unavailable', reason: 'reply_too_large', usage };
    const decision = readDecision(JSON.parse(text), question);
    if (!decision) return { status: 'unavailable', reason: 'invalid_response', usage };
    usage.inputTokens = decision.usage?.input_tokens ?? null;
    usage.outputTokens = decision.usage?.output_tokens ?? null;
    return { status: 'decided', choice: decision.choice, ranked: decision.ranked, usage };
  } catch {
    return { status: 'unavailable', reason: signal.aborted ? 'aborted' : 'request_failed', usage };
  } finally {
    usage.durationMs = Date.now() - started;
  }
}

/** One usage row per HTTP decision; a decision refused before HTTP leaves none. */
export function recordJevUsage(
  purpose: string,
  ok: boolean,
  usage: DecisionUsage | undefined,
): void {
  if (!usage) return;
  recordAiUsage([
    {
      at: Date.now() - usage.durationMs,
      provider: 'jev',
      model: usage.model,
      chain: 'decision',
      purpose,
      outcome: ok ? 'ok' : 'error',
      errorClass: ok ? null : 'other',
      httpStatus: ok ? null : usage.httpStatus,
      durationMs: usage.durationMs,
      promptTokens: usage.inputTokens,
      completionTokens: usage.outputTokens,
      reasoningTokens: null,
      cachedTokens: null,
      firstTokenMs: null,
      generationMs: null,
      promptSize: null,
      requestId: null,
      role: null,
      preset: null,
      costMicroUsd: null,
    },
  ]);
}
