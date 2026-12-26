/** Chat actions repository — changes the bot made in a chat, so later turns know what was done */
import type { Database } from 'bun:sqlite';

export interface ChatAction {
  summary: string;
  created_at: string;
}

/** Rows kept per chat and topic. */
const KEEP = 50;

export class ChatActionsRepository {
  constructor(private db: Database) {}

  record(groupId: number, threadId: number | null, summary: string): void {
    this.db.transaction(() => {
      this.db
        .query<void, [number, number | null, string]>(
          'INSERT INTO chat_actions (group_id, message_thread_id, summary) VALUES (?, ?, ?)',
        )
        .run(groupId, threadId, summary);
      this.db
        .query<void, [number, number | null, number, number | null, number]>(
          `DELETE FROM chat_actions WHERE group_id = ? AND message_thread_id IS ? AND id <= (
             SELECT id FROM chat_actions WHERE group_id = ? AND message_thread_id IS ?
             ORDER BY id DESC LIMIT 1 OFFSET ?)`,
        )
        .run(groupId, threadId, groupId, threadId, KEEP);
    })();
  }

  /** The newest actions of the last two days, oldest first. */
  recent(groupId: number, threadId: number | null, limit: number): ChatAction[] {
    return this.db
      .query<ChatAction, [number, number | null, number]>(
        `SELECT summary, created_at FROM chat_actions
         WHERE group_id = ? AND message_thread_id IS ? AND created_at >= datetime('now', '-2 days')
         ORDER BY id DESC LIMIT ?`,
      )
      .all(groupId, threadId, limit)
      .reverse();
  }
}
