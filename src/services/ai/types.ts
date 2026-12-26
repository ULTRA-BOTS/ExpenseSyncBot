/**
 * Types for the Anthropic AI agent
 */
import type { AgentQuestion } from '../../database/repositories/agent-questions.repository';
import type { ChartInput } from '../render/chart-schema';
import type { TableMessageInput } from '../render/table-message';

export interface ToolResult {
  success: boolean;
  output?: string;
  error?: string;
  /** Structured payload for tools that return machine-readable data (bank tools). */
  data?: unknown;
  /** Human-readable summary appended alongside data. */
  summary?: string;
}

export interface ToolCallResult {
  id: string;
  result: ToolResult;
}

/**
 * Minimal writer interface used by the agent loop.
 * TelegramStreamWriter (real-time streaming) and BufferStreamWriter (batch mode) both implement this.
 */
export interface AgentStreamWriter {
  appendText(delta: string): void;
  setToolLabel(name: string, input?: Record<string, unknown>): void;
  flush(force?: boolean): Promise<void>;
  markToolResult(success: boolean): void;
  commitIntermediate(): void;
  finalize(): Promise<void>;
  getText(): string;
  reset(): void;
  deleteSentMessage(): Promise<void>;
  sendRemainingChunks(): Promise<void>;
}

export interface AgentContext {
  groupId: number;
  userId: number;
  /** Telegram id of the asking user — the key of the AI_ROUTING_USER_IDS canary. */
  telegramUserId: number;
  chatId: number;
  userName: string;
  userFullName: string;
  customPrompt: string | null;
  telegramGroupId: number;
  /** Send a markdown table to the chat (native rich-message table). Used by render_table tool. */
  sendTable?: (table: TableMessageInput) => Promise<void>;
  /** True when the message was sent via explicit @mention — never skip in this case. */
  isMention?: boolean;
  /** Send a chart to the chat as a picture. Used by the show_chart tool. */
  sendChart?: (chart: ChartInput) => Promise<void>;
  /** Changes already made in this chat, oldest first (chat-actions.ts). */
  recentActions?: string[];
  /** Remembers a change made in this run for later turns. */
  onAction?: (summary: string) => void;
  /** Set by the ask_user tool: sent with buttons after the reply, and the turn ends. */
  question?: AgentQuestion;
  /** Set when the message is a transcribed voice message; `uncertain`: recognition was unsure. */
  voice?: { uncertain: boolean };
  /** True when the group is a forum and /topic has not been configured yet. */
  isForumWithoutTopic?: boolean;
}
