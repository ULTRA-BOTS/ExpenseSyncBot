// Scoped, versioned actions for persistent bank review cards.
import { database } from '../../../database';
import type { BankProposalItem, BankProposalPayload } from '../../../database/bank-proposals.types';
import type { Group } from '../../../database/types';
import {
  BANK_PROPOSAL_MATCH_PAGE_SIZE,
  BANK_PROPOSAL_SERIES_PAGE_SIZE,
  BANK_PROPOSAL_SOURCE_PAGE_SIZE,
  bankProposalMatchingExpenses,
} from '../../../services/bank/proposal-card';
import {
  refreshBankProposal,
  refreshBankProposalCard,
  refreshBankProposalRelation,
} from '../../../services/bank/proposal-service';
import { flushBankProposalSheetDelivery } from '../../../services/bank/proposal-sheet-delivery';
import { bankOriginalAmount } from '../../../services/bank/subscription-data';
import { formatAmount } from '../../../services/currency/converter';
import { recordBankProposalExpense } from '../../../services/expense-recorder';

export interface BankProposalCallbackRequest {
  chatId: number | undefined;
  telegramId: number;
  messageId: number | undefined;
  threadId: number | null;
  params: string[];
  answer: (text?: string) => Promise<unknown>;
}

const actions = new Map<string, number>([
  ['record', 0],
  ['view', 0],
  ['categories', 1],
  ['choose', 1],
  ['skip', 0],
  ['suppress', 0],
  ['review', 1],
  ['review_page', 2],
  ['link', 2],
  ['newexpense', 1],
  ['series_page', 1],
  ['source_page', 1],
  ['series_choose', 1],
  ['rel_same', 0],
  ['rel_new', 0],
  ['rel_unknown', 0],
  ['purpose_sub', 0],
  ['purpose_manual', 0],
  ['purpose_once', 0],
  ['purpose_unknown', 0],
]);

function integer(value: string | undefined, minimum = 1): number | null {
  if (value === undefined || !/^-?\d+$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= minimum ? parsed : null;
}

function commentFor(groupId: number, payload: BankProposalPayload): string {
  const sources = database.bankProposals
    .sources(groupId, [...payload.transactionIds, ...(payload.refundTransactionIds ?? [])])
    .sort((a, b) => a.date.localeCompare(b.date) || a.id - b.id);
  const accounts = database.bankAccounts.findByGroupId(groupId);
  return [
    payload.merchantName,
    ...sources.map((tx) => {
      const original = bankOriginalAmount(tx);
      const amountText = original
        ? formatAmount(original.amount, original.currency)
        : 'сумма не подтверждена';
      const refund = tx.sign_type === 'credit' || tx.sign_type === 'reversal';
      const account = accounts.find(
        (row) => row.connection_id === tx.connection_id && row.account_id === tx.account_id,
      );
      const accountText = account
        ? ` · ${account.title.replace(/\d{12,19}/g, (value) => `••••${value.slice(-4)}`)}`
        : '';
      return `${tx.date} — ${refund ? '−' : ''}${amountText}${refund ? ' (возврат)' : ''}${accountText}`;
    }),
  ].join('\n');
}

/** A changed source or reconciliation result must be shown before a new financial decision. */
function stillCurrent(item: BankProposalItem, group: Group): boolean {
  const current = refreshBankProposal(item, group);
  if (!current) {
    database.bankProposals.markStale(item.id, group.id);
    return false;
  }
  if (JSON.stringify(current) === JSON.stringify(item.payload)) return true;
  database.bankProposals.upsert(group.id, item.batch_id, current);
  return false;
}

interface CallbackAction {
  action: string;
  id: number;
  revision: number;
  first: number;
  second: number;
}
interface CallbackContext extends CallbackAction {
  request: BankProposalCallbackRequest;
  group: Group;
  item: BankProposalItem;
  userId: number;
  messageId: number;
}

function extraMinimum(action: string | undefined, index: number): number {
  if (action === 'categories') return -1;
  if (action === 'series_page' || action === 'source_page') return 0;
  if (action === 'review_page' && index === 1) return 0;
  return 1;
}

function parseAction(params: string[]): CallbackAction | null {
  const [action, idText, revisionText, ...extraText] = params;
  if (!action) return null;
  const expected = actions.get(action);
  const id = integer(idText);
  const revision = integer(revisionText);
  const extra = extraText.map((value, index) => integer(value, extraMinimum(action, index)));
  if (
    expected === undefined ||
    extra.length !== expected ||
    !id ||
    !revision ||
    extra.some((value) => value === null)
  )
    return null;
  return { action, id, revision, first: extra[0] ?? 0, second: extra[1] ?? 0 };
}

async function callbackContext(
  request: BankProposalCallbackRequest,
): Promise<CallbackContext | null> {
  const parsed = parseAction(request.params);
  if (!parsed) {
    await request.answer('Кнопка недействительна');
    return null;
  }
  const group = request.chatId ? database.groups.findByTelegramGroupId(request.chatId) : null;
  const user = database.users.findByTelegramId(request.telegramId);
  if (
    !group ||
    !user ||
    (!database.groupMembers.isMember(request.telegramId, group.id) && user.group_id !== group.id)
  ) {
    await request.answer('Нет доступа к этой карточке');
    return null;
  }
  const item = database.bankProposals.find(parsed.id, group.id);
  const batch = item ? database.bankProposals.batch(item.batch_id, group.id) : null;
  if (
    !item ||
    !batch ||
    !request.messageId ||
    batch.telegram_message_id !== request.messageId ||
    batch.message_thread_id !== request.threadId
  ) {
    await request.answer('Эта карточка больше не активна');
    return null;
  }
  return { ...parsed, request, group, item, userId: user.id, messageId: request.messageId };
}

function matchPageAvailable(item: BankProposalItem, sourceId: number, page: number): boolean {
  const expenses = database.expenses.findByGroupId(item.group_id, 100000);
  const matches = bankProposalMatchingExpenses(item, sourceId, expenses);
  const lastPage = Math.max(0, Math.ceil(matches.length / BANK_PROPOSAL_MATCH_PAGE_SIZE) - 1);
  return page <= lastPage;
}

function seriesPageAvailable(item: BankProposalItem, page: number): boolean {
  const count = item.payload.relatedSeriesOptions?.length ?? 0;
  return (
    item.status === 'recorded' &&
    item.relation_state === 'pending' &&
    count > 1 &&
    page < Math.ceil(count / BANK_PROPOSAL_SERIES_PAGE_SIZE)
  );
}

function sourcePageAvailable(item: BankProposalItem, page: number): boolean {
  const ids = [
    ...item.payload.transactionIds,
    ...item.payload.matchedTransactionIds,
    ...(item.payload.refundTransactionIds ?? []),
  ];
  const count = database.bankProposals.sources(item.group_id, ids).length;
  return page < Math.max(1, Math.ceil(count / BANK_PROPOSAL_SOURCE_PAGE_SIZE));
}

function navigationError(context: CallbackContext): string | null {
  const { action, first, second, group, item } = context;
  if (action === 'series_page' && !seriesPageAvailable(item, first)) return 'Страница не найдена';
  if (action === 'source_page' && !sourcePageAvailable(item, first)) return 'Страница не найдена';
  if (
    action === 'categories' &&
    first > Math.ceil(database.categories.findByGroupId(group.id).length / 6)
  )
    return 'Страница не найдена';
  if (
    (action === 'review' || action === 'review_page') &&
    !item.payload.transactionIds.includes(first)
  )
    return 'Списание не найдено';
  if (action === 'review_page' && !matchPageAvailable(item, first, second))
    return 'Страница не найдена';
  return null;
}

async function navigateCard(context: CallbackContext): Promise<boolean> {
  const { action, id, first, second, request, group } = context;
  if (
    !['view', 'categories', 'review', 'review_page', 'series_page', 'source_page'].includes(action)
  )
    return false;
  const error = navigationError(context);
  if (error) {
    await request.answer(error);
    return true;
  }
  await request.answer();
  await refreshBankProposalCard(
    id,
    group,
    action === 'categories' ? first : undefined,
    action === 'review' || action === 'review_page' ? first : undefined,
    action === 'review_page' ? second : undefined,
    action === 'series_page' ? first : undefined,
    action === 'source_page' ? first : undefined,
  );
  return true;
}

function saveExpense(
  context: CallbackContext,
  payload: BankProposalPayload,
  category: string,
): number {
  if (payload.amount === null || payload.eurAmount === null)
    throw new Error('Bank amount is unavailable');
  return recordBankProposalExpense(
    database.expenses,
    context.group.id,
    context.userId,
    {
      date: payload.date,
      category,
      comment: commentFor(context.group.id, payload),
      amount: payload.amount,
      currency: payload.currency,
    },
    payload.eurAmount,
  ).id;
}

async function confirmExpense(context: CallbackContext): Promise<void> {
  const { id, revision, request, group, item, messageId } = context;
  const result = database.bankProposals.confirm(
    id,
    group.id,
    revision,
    messageId,
    request.threadId,
    () => refreshBankProposal(item, group),
    (payload, category) => saveExpense(context, payload, category),
  );
  const messages = {
    recorded: 'Расход сохранён',
    already_recorded: 'Этот расход уже сохранён',
    stale: 'Данные изменились. Проверь сумму и нажми ещё раз.',
    unavailable: 'Карточка больше не доступна',
    category_required: 'Выбери категорию',
    rate_required: 'Нужен курс на дату списания',
    review_required: 'Сначала проверь возможные совпадения',
  };
  await request.answer(messages[result.status]);
  if (result.status === 'recorded' || result.status === 'already_recorded')
    await flushBankProposalSheetDelivery(group.id);
  await refreshBankProposalCard(id, group);
}

const purposes: ReadonlyMap<string, 'subscription' | 'manual' | 'one_off' | 'unknown'> = new Map([
  ['purpose_sub', 'subscription'],
  ['purpose_manual', 'manual'],
  ['purpose_once', 'one_off'],
  ['purpose_unknown', 'unknown'],
]);
const relations: ReadonlyMap<string, 'same' | 'new' | 'unknown'> = new Map([
  ['rel_same', 'same'],
  ['rel_new', 'new'],
  ['rel_unknown', 'unknown'],
]);

function sameRelationCurrent(item: BankProposalItem, group: Group): boolean {
  const current = refreshBankProposalRelation(item, group);
  return current !== null && JSON.stringify(current) === JSON.stringify(item.payload);
}

function applyCardChoice(context: CallbackContext): boolean {
  const { action, id, revision, first, second, group, item } = context;
  if (action === 'series_choose')
    return database.bankProposals.resolveSeriesChoice(
      id,
      group.id,
      revision,
      first,
      context.messageId,
      context.request.threadId,
      () => refreshBankProposalRelation(item, group),
    );
  if (action === 'choose')
    return database.bankProposals.selectCategory(id, group.id, revision, first);
  if (action === 'skip' || action === 'suppress')
    return database.bankProposals.dismiss(
      id,
      group.id,
      revision,
      action === 'skip' ? 'skipped' : 'suppressed',
    );
  const purpose = purposes.get(action);
  if (purpose) {
    return database.transaction(
      () =>
        (item.status === 'recorded' || stillCurrent(item, group)) &&
        database.bankProposals.resolvePurpose(id, group.id, revision, purpose),
    );
  }
  const relation = relations.get(action);
  if (relation)
    return database.transaction(
      () =>
        (relation !== 'same' || sameRelationCurrent(item, group)) &&
        database.bankProposals.resolveRelation(id, group.id, revision, relation),
    );
  if (action === 'newexpense' || action === 'link') {
    return database.transaction(
      () =>
        stillCurrent(item, group) &&
        database.bankProposals.reviewSource(
          id,
          group.id,
          revision,
          first,
          action === 'link' ? second : null,
        ),
    );
  }
  return false;
}

function choiceMessage(action: string, changed: boolean): string | undefined {
  if (!changed)
    return action === 'series_choose'
      ? 'Данные списания или подписок изменились; связь не сохранена.'
      : 'Данные изменились. Проверь карточку.';
  if (action === 'link') return 'Связано с записанным расходом';
  if (action === 'suppress') return 'Для этого мерчанта предложения отключены';
  return undefined;
}

export async function handleBankProposalCallback(
  request: BankProposalCallbackRequest,
): Promise<void> {
  const context = await callbackContext(request);
  if (!context || (await navigateCard(context))) return;
  if (context.action === 'record') {
    await confirmExpense(context);
    return;
  }
  const { id, revision, item, group } = context;
  if (item.revision !== revision) {
    await request.answer('Карточка обновилась. Проверь данные и нажми ещё раз.');
    await refreshBankProposalCard(id, group);
    return;
  }
  const changed = applyCardChoice(context);
  await request.answer(choiceMessage(context.action, changed));
  await refreshBankProposalCard(id, group);
}
