/**
 * Throwaway: replays every real stored ESB user question through the REAL ExpenseBotAgent of the checked-out SHA
 * with a stub fetch; writes round-1 request bodies to $SAV_OUT (private dir, laptop only). No network.
 */
import { mock } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const OUT = process.env['SAV_OUT'] as string;
mkdirSync(OUT, { recursive: true });
const e = process.env;
e['BOT_TOKEN'] = '000:synthetic';
e['GOOGLE_CLIENT_ID'] = 'x';
e['GOOGLE_CLIENT_SECRET'] = 'x';
e['GOOGLE_REDIRECT_URI'] = 'http://localhost/cb';
e['ANTHROPIC_API_KEY'] = 'synthetic-zai';
e['AI_BASE_URL'] = 'https://zai.invalid/v4';
e['AI_MODEL'] = 'glm-5.1';
e['AI_FAST_MODEL'] = 'glm-4.5-flash';
e['HF_TOKEN'] = 'synthetic-hf';
e['HF_BASE_URL'] = 'https://hf.invalid/v1';
e['HF_MODEL'] = 'hf-model';
e['HF_FAST_MODEL'] = 'hf-fast';
e['HF_VISION_MODEL'] = 'hf-vision';
e['CLAUDE_API_TOKEN'] = 'synthetic-claude';
e['CLAUDE_BASE_URL'] = 'https://claude.invalid/v1/';
e['DATABASE_PATH'] = `${OUT}/_scratch.db`;
e['NODE_ENV'] = 'development';
e['AI_SMART_CHAIN'] = 'claude';
e['AI_FAST_CHAIN'] = 'claude';

let captured: Array<Record<string, unknown>> = [];
function sse(text: string): Response {
  const base = { id: 'c', object: 'chat.completion.chunk', created: 0, model: 'm' };
  const chunks = [
    { ...base, choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] },
    { ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
    { ...base, choices: [], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } },
  ];
  return new Response(`${chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('')}data: [DONE]\n\n`, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  if (!/\.invalid\//.test(url)) throw new Error(`blocked ${url}`);
  const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
  captured.push(body);
  const isAgent = Array.isArray(body['tools']);
  return sse(isAgent ? 'Вот ответ.' : 'APPROVE');
}) as typeof fetch;

mock.module(resolve('src/services/ai/tool-executor'), () => ({
  executeTool: async () => ({ success: true, output: 'OK' }),
}));
const bot = { api: new Proxy({}, { get: () => async () => ({ message_id: 1 }) }) } as never;
const { ExpenseBotAgent } = await import(resolve('src/services/ai/agent'));

const db = new Database(process.env['SAV_DB'] as string, { readonly: true });
const users = db.query('SELECT * FROM chat_messages WHERE role = ? ORDER BY id').all('user') as Array<Record<string, any>>;
const summary: Array<Record<string, unknown>> = [];
for (const m of users) {
  const group = db.query('SELECT * FROM groups WHERE id = ?').get(m.group_id) as Record<string, any>;
  const history = db
    .query('SELECT * FROM chat_messages WHERE group_id = ? AND message_thread_id IS ? AND id < ? ORDER BY id DESC LIMIT 20')
    .all(m.group_id, m.message_thread_id, m.id)
    .reverse();
  captured = [];
  const agent = new ExpenseBotAgent('synthetic', {
    groupId: group.id,
    userId: m.user_id,
    telegramUserId: 111,
    chatId: group.telegram_group_id,
    userName: `u${m.user_id}`,
    userFullName: `User ${m.user_id}`,
    customPrompt: group.custom_prompt ?? null,
    telegramGroupId: group.telegram_group_id,
    isMention: true,
    isForumWithoutTopic: false,
  });
  const realNow = Date.now;
  const at = new Date(`${String(m.created_at).replace(' ', 'T')}Z`).getTime();
  Date.now = () => at;
  try {
    await agent.run(`u${m.user_id}: ${m.content}`, history as never, bot);
  } catch {
    // validator/no-answer paths are irrelevant: round-1 body is already captured
  } finally {
    Date.now = realNow;
  }
  const r1 = captured.find((b) => Array.isArray(b['tools']));
  if (!r1) {
    summary.push({ id: m.id, error: 'no agent request' });
    continue;
  }
  writeFileSync(`${OUT}/${m.id}.json`, JSON.stringify(r1));
  summary.push({ id: m.id, group: m.group_id, hist: history.length, tools: (r1['tools'] as unknown[]).length });
}
writeFileSync(`${OUT}/_index.json`, JSON.stringify(summary));
console.log(`replayed ${summary.length}, with errors ${summary.filter((s) => s['error']).length}`);
