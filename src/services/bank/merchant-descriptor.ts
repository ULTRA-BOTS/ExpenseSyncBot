/** The part of a bank merchant string that is safe to send out, and the key its guesses are stored under */

/** Emails, handles, hidden characters and words that introduce an account or a payment reference. */
const PRIVATE =
  /@|\p{Cf}|(?:^|[^\p{L}\p{N}])(?:card|account|iban|transaction|invoice|reference|карта|счет|счёт)(?=$|[^\p{L}\p{N}])/iu;

/**
 * The part of a statement string that may leave the bot: order, card and phone numbers are cut.
 * Null when it holds private data or too little is left to search for.
 */
export function publicDescriptor(raw: string): string | null {
  const normalized = raw.normalize('NFKC');
  if (PRIVATE.test(normalized)) return null;
  const cleaned = normalized
    .replace(/(?:\p{Nd}[\s\p{P}\p{S}]*){7,}/gu, ' ')
    .replace(/\p{Nd}{4,}/gu, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[\s\p{P}\p{S}]+|[\s\p{P}\p{S}]+$/gu, '');
  return (cleaned.match(/\p{L}/gu)?.length ?? 0) >= 3 ? cleaned : null;
}

/** Money transfers: the counterparty may be a person. */
const TRANSFER_MCCS = new Set([4829, 6012, 6536, 6537, 6538, 6540]);

/** Order numbers differ in every charge of one shop, so they are not part of the key. */
export function decodingKey(merchantName: string, mcc: number | null): string | null {
  if (!mcc || TRANSFER_MCCS.has(mcc)) return null;
  const descriptor = publicDescriptor(merchantName);
  return descriptor ? `${descriptor.toLowerCase()}|${mcc}` : null;
}
