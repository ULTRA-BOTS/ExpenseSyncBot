/** Merchant decodings repository — what a cryptic bank merchant probably is, per group */
import type { Database } from 'bun:sqlite';
import { z } from 'zod';
import { jsonCodec } from '../../utils/json-codec.ts';

const guessSchema = z.object({
  name: z.string(),
  description: z.string(),
  probability: z.number(),
});
/** One reading of a bank merchant string. */
export type MerchantGuess = z.infer<typeof guessSchema>;

const guessesCodec = jsonCodec(z.array(guessSchema));

export class MerchantDecodingsRepository {
  constructor(private db: Database) {}

  save(groupId: number, merchantKey: string, guesses: MerchantGuess[], expiresAt: Date): void {
    this.db
      .query<void, [number, string, string, string]>(
        `INSERT INTO merchant_decodings (group_id, merchant_key, guesses_json, expires_at)
         VALUES (?, ?, ?, ?) ON CONFLICT(group_id, merchant_key) DO UPDATE SET
         guesses_json = excluded.guesses_json, expires_at = excluded.expires_at`,
      )
      .run(groupId, merchantKey, JSON.stringify(guesses), expiresAt.toISOString());
  }

  /** Guesses, most likely first; an empty list means "looked up, nothing known", null means never. */
  find(groupId: number, merchantKey: string, now = new Date()): MerchantGuess[] | null {
    const row = this.db
      .query<{ guesses_json: string }, [number, string, string]>(
        `SELECT guesses_json FROM merchant_decodings
         WHERE group_id = ? AND merchant_key = ? AND expires_at > ?`,
      )
      .get(groupId, merchantKey, now.toISOString());
    return row ? guessesCodec.parse(row.guesses_json) : null;
  }
}
