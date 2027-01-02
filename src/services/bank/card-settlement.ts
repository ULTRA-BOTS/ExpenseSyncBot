// Link TBC currency conversions to the card purchases that caused them.
import type { BankTransaction, OwnAccountTransfer } from '../../database/types';

/**
 * TBC movement IDs come from one bank-wide sequence, so their distance measures time.
 * The bank posts a purchase and its conversion seconds apart (observed distance: up to 2,846),
 * while unrelated operations were at least 9.8 million apart. About 20,000 IDs pass in two minutes.
 */
const MAX_SEQUENCE_DISTANCE = 20_000;

/** How long an unexplained conversion waits for its purchase before the chat hears about it. */
const PURCHASE_GRACE_MS = 2 * 60 * 60 * 1000;

export interface CardSettlementLink {
  conversionId: number;
  purchaseMovementId: string;
  /** The account already held part of the price, so the bank converted only the shortfall. */
  partial: boolean;
}

interface Candidate extends CardSettlementLink {
  purchaseId: number;
  distance: number;
}

function sequence(externalId: string): number | null {
  const digits = /^d_(\d+)$/.exec(externalId)?.[1];
  return digits ? Number(digits) : null;
}

function cents(amount: number): number {
  return Math.round(amount * 100);
}

function readTransfer(row: BankTransaction): OwnAccountTransfer {
  return (JSON.parse(row.raw_data) as { own_transfer: OwnAccountTransfer }).own_transfer;
}

/** True when neither the bank nor the user has given the conversion a purpose of its own. */
export function isUnexplainedConversion(transfer: OwnAccountTransfer): boolean {
  return (
    transfer.kind === 'currency_exchange' &&
    (transfer.classificationReason === 'unmatched' || transfer.classificationReason === 'ambiguous')
  );
}

function candidatesFor(conversion: BankTransaction, purchases: BankTransaction[]): Candidate[] {
  const transfer = readTransfer(conversion);
  const position = sequence(conversion.external_id);
  if (position === null || !isUnexplainedConversion(transfer)) return [];
  const converted = cents(transfer.to.amount);

  return purchases.flatMap((purchase) => {
    const purchasePosition = sequence(purchase.external_id);
    if (
      purchasePosition === null ||
      purchase.account_id !== transfer.to.accountId ||
      purchase.currency !== transfer.to.currency
    )
      return [];
    const distance = Math.abs(purchasePosition - position);
    const price = cents(purchase.amount);
    if (distance > MAX_SEQUENCE_DISTANCE || price < converted) return [];
    return [
      {
        conversionId: conversion.id,
        purchaseId: purchase.id,
        purchaseMovementId: purchase.external_id,
        partial: price !== converted,
        distance,
      },
    ];
  });
}

/** Pair every conversion with at most one purchase: equal amounts first, then the nearest in time. */
export function matchCardSettlements(
  conversions: BankTransaction[],
  purchases: BankTransaction[],
): CardSettlementLink[] {
  const candidates = conversions
    .flatMap((conversion) => candidatesFor(conversion, purchases))
    .sort((a, b) => Number(a.partial) - Number(b.partial) || a.distance - b.distance);
  const linkedConversions = new Set<number>();
  const usedPurchases = new Set<number>();
  const links: CardSettlementLink[] = [];
  for (const { conversionId, purchaseId, purchaseMovementId, partial } of candidates) {
    if (linkedConversions.has(conversionId) || usedPurchases.has(purchaseId)) continue;
    linkedConversions.add(conversionId);
    usedPurchases.add(purchaseId);
    links.push({ conversionId, purchaseMovementId, partial });
  }
  return links;
}

/** The purchase can reach the bank history later than its conversion; give it time to appear. */
export function isAwaitingPurchase(row: BankTransaction, now = new Date()): boolean {
  if (!isUnexplainedConversion(readTransfer(row))) return false;
  // SQLite datetime('now') is UTC without a zone suffix.
  const storedAt = Date.parse(`${row.created_at.replace(' ', 'T')}Z`);
  return Number.isFinite(storedAt) && now.getTime() - storedAt < PURCHASE_GRACE_MS;
}
