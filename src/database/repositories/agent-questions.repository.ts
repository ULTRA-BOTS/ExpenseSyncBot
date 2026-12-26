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
  /** Only this person's press counts. */
  requesterId: number;
}

export interface OpenAgentQuestion extends StoredAgentQuestion {
  /** UTC, `YYYY-MM-DD HH:MM:SS`. */
  askedAt: string;
}

const optionsCodec = jsonCodec(z.array(z.string()));

export class AgentQuestionsRepository {
  constructor(private db: Database) {}

  create(groupId: number, question: StoredAgentQuestion): number {
    const row = this.db
      .query<{ id: number }, [number, string, string, string, number]>(
        `INSERT INTO agent_questions (group_id, request, question, options_json, requester_telegram_id)
         VALUES (?, ?, ?, ?, ?)
         RETURNING id`,
      )
      .get(
        groupId,
        question.request,
        question.question,
        JSON.stringify(question.options),
        question.requesterId,
      );
    if (!row) throw new Error('Failed to create agent question');
    return row.id;
  }

  /** A new message of the person replaces their unanswered questions: a late press must do nothing. */
  closeOpen(groupId: number, requesterId: number): void {
    this.db
      .query<void, [number, number]>(
        `UPDATE agent_questions SET answered = 1
         WHERE group_id = ? AND requester_telegram_id = ? AND answered = 0`,
      )
      .run(groupId, requesterId);
  }

  /** An open question of the group; null when it is unknown, foreign, answered or a day old. */
  findOpen(id: number, groupId: number): OpenAgentQuestion | null {
    const row = this.db
      .query<
        {
          request: string;
          question: string;
          options_json: string;
          requester_telegram_id: number;
          created_at: string;
        },
        [number, number]
      >(
        `SELECT request, question, options_json, requester_telegram_id, created_at FROM agent_questions
         WHERE id = ? AND group_id = ? AND answered = 0
           AND created_at > datetime('now', '-1 day')`,
      )
      .get(id, groupId);
    return row
      ? {
          request: row.request,
          question: row.question,
          options: optionsCodec.parse(row.options_json),
          requesterId: row.requester_telegram_id,
          askedAt: row.created_at,
        }
      : null;
  }

  /** Marks the question answered; false when another press was first. */
  claim(id: number): boolean {
    return (
      this.db
        .query<{ id: number }, [number]>(
          'UPDATE agent_questions SET answered = 1 WHERE id = ? AND answered = 0 RETURNING id',
        )
        .get(id) !== null
    );
  }
}
