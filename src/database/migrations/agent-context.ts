// Migrations 062-065: what the bot already did in a chat, its button questions, decoded merchants.
import type { Migration } from './types';

export const agentContextMigrations: Migration[] = [
  {
    name: '062_create_chat_actions',
    up: (db) => {
      db.exec(`
        CREATE TABLE chat_actions (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          group_id INTEGER NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
          message_thread_id INTEGER,
          summary TEXT NOT NULL,
          created_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
        CREATE INDEX chat_actions_recent ON chat_actions(group_id, message_thread_id, id);
      `);
    },
  },
  {
    name: '063_create_agent_questions',
    up: (db) => {
      db.exec(`
        CREATE TABLE agent_questions (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          group_id INTEGER NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
          request TEXT NOT NULL,
          question TEXT NOT NULL,
          options_json TEXT NOT NULL,
          answered INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
      `);
    },
  },
  {
    name: '064_create_merchant_decodings',
    up: (db) => {
      db.exec(`
        CREATE TABLE merchant_decodings (
          group_id INTEGER NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
          merchant_key TEXT NOT NULL,
          guesses_json TEXT NOT NULL,
          expires_at TEXT NOT NULL,
          PRIMARY KEY (group_id, merchant_key)
        );
      `);
    },
  },
  {
    name: '065_agent_questions_requester',
    up: (db) => {
      db.exec('ALTER TABLE agent_questions ADD COLUMN requester_telegram_id INTEGER');
    },
  },
];
