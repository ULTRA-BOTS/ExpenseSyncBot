// Persist automatic legacy-card delivery without confusing a summary with an individual card.
import type { Migration } from './types';

export const bankCardDeliveryMigration: Migration = {
  name: '061_bank_card_delivery',
  up(db) {
    db.transaction(() => {
      db.exec(`
        ALTER TABLE bank_transactions ADD COLUMN card_delivery_state TEXT NOT NULL DEFAULT 'pending'
          CHECK(card_delivery_state IN ('pending', 'sending', 'sent', 'unknown'));
        ALTER TABLE bank_transactions ADD COLUMN card_summary_message_id INTEGER;
        UPDATE bank_transactions SET card_delivery_state = CASE
          WHEN telegram_message_id IS NOT NULL THEN 'sent'
          WHEN prefill_category IS NOT NULL THEN 'unknown'
          ELSE 'pending' END;
      `);
    })();
  },
};
