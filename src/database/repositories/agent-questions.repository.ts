/** Agent questions repository — questions the AI asked with buttons, answered at most once */
import type { Database } from 'bun:sqlite';
import { z } from 'zod';
import { jsonCodec } from '../../utils/json-codec.ts';

export interface AgentQuestion {
  question: string;
  options: string[];
}

export interface StoredAgentQuestion extends AgentQuestion {
  /** The user's message that led to the question; a chat without history has no other copy. */
  request: string;
}

const optionsCodec = jsonCodec(z.array(z.string()));

export class AgentQuestionsRepository {
  constructor(private db: Database) {}

  create(groupId: number, question: StoredAgentQuestion): number {
    const row = this.db
      .query<{ id: number }, [number, string, string, string]>(
        `INSERT INTO agent_questions (group_id, request, question, options_json) VALUES (?, ?, ?, ?)
         RETURNING id`,
      )
      .get(groupId, question.request, question.question, JSON.stringify(question.options));
    if (!row) throw new Error('Failed to create agent question');
    return row.id;
  }

  /** Marks the question answered; null when it is unknown, foreign or already answered. */
  claim(id: number, groupId: number): StoredAgentQuestion | null {
    const row = this.db
      .query<{ request: string; question: string; options_json: string }, [number, number]>(
        `UPDATE agent_questions SET answered = 1 WHERE id = ? AND group_id = ? AND answered = 0
         RETURNING request, question, options_json`,
      )
      .get(id, groupId);
    return row
      ? {
          request: row.request,
          question: row.question,
          options: optionsCodec.parse(row.options_json),
        }
      : null;
  }
}
