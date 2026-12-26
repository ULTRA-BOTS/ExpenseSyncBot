// Chat actions, button questions and merchant decodings against a migrated in-memory database.

import type { Database } from 'bun:sqlite';
import { beforeEach, expect, test } from 'bun:test';
import { createTestDb } from '../../test-utils/db';
import { AgentQuestionsRepository } from './agent-questions.repository';
import { ChatActionsRepository } from './chat-actions.repository';
import { MerchantDecodingsRepository } from './merchant-decodings.repository';

let db: Database;
beforeEach(() => {
  db = createTestDb();
  db.exec('INSERT INTO groups(id, telegram_group_id) VALUES (1, -1), (2, -2)');
});

test('actions are separated by topic, newest last, and old rows are pruned', () => {
  const actions = new ChatActionsRepository(db);
  actions.record(1, 7, 'other topic');
  for (let i = 0; i < 55; i++) actions.record(1, null, `a${i}`);
  expect(actions.recent(1, null, 2).map((a) => a.summary)).toEqual(['a53', 'a54']);
  expect(actions.recent(1, 7, 5)).toHaveLength(1);
  expect(actions.recent(1, null, 100)).toHaveLength(50);
});

test('a question is answered once and only in its own group', () => {
  const questions = new AgentQuestionsRepository(db);
  const question = { request: 'убери', question: 'Какую?', options: ['A', 'B'], requesterId: 5 };
  const id = questions.create(1, question);
  expect(questions.findOpen(id, 2)).toBeNull();
  expect(questions.findOpen(id, 1)).toMatchObject(question);
  expect(questions.claim(id)).toBe(true);
  expect(questions.claim(id)).toBe(false);
  expect(questions.findOpen(id, 1)).toBeNull();
});

test('a new message of the person closes only their own questions', () => {
  const questions = new AgentQuestionsRepository(db);
  const asked = { request: 'убери', question: 'Какую?', options: ['A', 'B'] };
  const mine = questions.create(1, { ...asked, requesterId: 5 });
  const other = questions.create(1, { ...asked, requesterId: 6 });
  questions.closeOpen(1, 5);
  expect(questions.findOpen(mine, 1)).toBeNull();
  expect(questions.findOpen(other, 1)).not.toBeNull();
});

test('decodings expire and stay inside the group', () => {
  const decodings = new MerchantDecodingsRepository(db);
  const guess = { name: 'Wolt', description: 'доставка еды', probability: 0.9 };
  decodings.save(1, 'wlt', [guess], new Date('2027-01-01'));
  expect(decodings.find(1, 'wlt', new Date('2026-12-26'))).toEqual([guess]);
  expect(decodings.find(2, 'wlt', new Date('2026-12-26'))).toBeNull();
  expect(decodings.find(1, 'wlt', new Date('2027-02-01'))).toBeNull();
});
