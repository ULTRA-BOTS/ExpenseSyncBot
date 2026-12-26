/**
 * Memory of what the bot did in a chat. The stored dialogue holds only texts, so an expense saved
 * without the AI, or a tool that ran in an earlier turn, was invisible to the next one: on
 * 2026-12-25 the bot denied a setting change it had made and did not know what "убери" meant.
 */
import { database } from '../../database';
import { createLogger } from '../../utils/logger.ts';

const logger = createLogger('chat-actions');

const MAX_SUMMARY_CHARS = 1500;
const RECENT_LIMIT = 15;

/** Never throws: a lost memory row must not fail the action it describes. */
export function recordChatAction(groupId: number, threadId: number | null, summary: string): void {
  try {
    database.chatActions.record(groupId, threadId, summary.slice(0, MAX_SUMMARY_CHARS));
  } catch (err) {
    logger.error({ err }, 'Failed to record a chat action');
  }
}

/** "2026-12-25 23:55 UTC — …" lines, oldest first. */
export function recentChatActions(groupId: number, threadId: number | null): string[] {
  try {
    return database.chatActions
      .recent(groupId, threadId, RECENT_LIMIT)
      .map((action) => `${action.created_at.slice(0, 16)} UTC — ${action.summary}`);
  } catch (err) {
    logger.error({ err }, 'Failed to read recent chat actions');
    return [];
  }
}
