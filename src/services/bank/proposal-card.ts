// Renders bank facts and compact, persistent review controls in one Telegram card.
import Big from 'big.js';
import type { CurrencyCode } from '../../config/constants';
import type { BankProposalItem, BankProposalPayload } from '../../database/bank-proposals.types';
import type { MerchantGuess } from '../../database/repositories/merchant-decodings.repository';
import type { BankAccount, BankTransaction, Category, Expense } from '../../database/types';
import { escapeHtml } from '../../utils/html';
import { pluralize } from '../../utils/pluralize';
import { formatAmount } from '../currency/converter';
import { merchantGuessLine } from './merchant-decoder';
import { bankOriginalAmount } from './subscription-data';
import type { BankRelatedSeriesOption } from './subscription-types';

export interface ProposalCardInput {
  items: BankProposalItem[];
  itemId: number;
  categories: Category[];
  transactions: BankTransaction[];
  displayCurrency: CurrencyCode;
  accounts?: BankAccount[];
  expenses?: Expense[];
  categoryPage?: number;
  reviewTransactionId?: number;
  reviewExpensePage?: number;
  seriesPage?: number;
  sourcePage?: number;
  merchantGuess?: MerchantGuess | null;
}
export interface ProposalCard {
  text: string;
  reply_markup: { inline_keyboard: { text: string; callback_data: string }[][] };
}
type Button = ProposalCard['reply_markup']['inline_keyboard'][number][number];
export const BANK_PROPOSAL_MATCH_PAGE_SIZE = 3;
export const BANK_PROPOSAL_SERIES_PAGE_SIZE = 3;
export const BANK_PROPOSAL_SOURCE_PAGE_SIZE = 6;

/** A possible link may expose only expenses belonging to this proposal's group. */
export function bankProposalMatchingExpenses(
  item: BankProposalItem,
  transactionId: number,
  expenses: Expense[],
): Expense[] {
  const match = item.payload.possibleMatches?.find(
    (value) => value.transactionId === transactionId,
  );
  return expenses.filter(
    (expense) => expense.group_id === item.group_id && match?.expenseIds.includes(expense.id),
  );
}

function displayAmount(item: BankProposalItem): string {
  return item.payload.amount === null
    ? (item.payload.nativeAmounts ?? [])
        .map((native) => formatAmount(native.amount, native.currency))
        .join(' + ')
    : formatAmount(item.payload.amount, item.payload.currency);
}

function callback(action: string, item: BankProposalItem, ...extra: number[]): string {
  return ['bank_proposal', action, item.id, item.revision, ...extra].join(':');
}

function total(items: BankProposalItem[], currency: CurrencyCode): string {
  const amounts = items.map((item) => {
    if (item.payload.currency === currency) return item.payload.amount;
    if (currency === 'USD') return item.payload.usdAmount;
    if (currency === 'EUR') return item.payload.eurAmount;
    return null;
  });
  if (amounts.every((value): value is number => value !== null)) {
    return formatAmount(
      amounts.reduce((sum, amount) => sum.plus(amount), Big(0)).toNumber(),
      currency,
    );
  }
  const totals = new Map<string, Big>();
  for (const item of items) {
    for (const native of item.payload.amount === null
      ? (item.payload.nativeAmounts ?? [])
      : [{ currency: item.payload.currency, amount: item.payload.amount }]) {
      totals.set(native.currency, (totals.get(native.currency) ?? Big(0)).plus(native.amount));
    }
  }
  return [...totals].map(([code, amount]) => formatAmount(amount.toNumber(), code)).join(' + ');
}

function sourceLine(tx: BankTransaction, matched: boolean): string {
  const original = bankOriginalAmount(tx);
  const amountText = original
    ? formatAmount(original.amount, original.currency)
    : 'сумма не подтверждена';
  const date = `${tx.date.slice(8, 10)}.${tx.date.slice(5, 7)}`;
  const refund = tx.sign_type === 'credit' || tx.sign_type === 'reversal';
  return `${matched ? '✓ ' : ''}${date} · ${refund ? '−' : ''}${amountText}${refund ? ' · возврат' : matched ? ' · уже учтено' : ''}`;
}

function sourceControls(input: ProposalCardInput, item: BankProposalItem) {
  const ids = new Set([
    ...item.payload.transactionIds,
    ...item.payload.matchedTransactionIds,
    ...(item.payload.refundTransactionIds ?? []),
  ]);
  const matched = new Set(item.payload.matchedTransactionIds);
  const sources = input.transactions
    .filter((tx) => ids.has(tx.id))
    .sort((a, b) => a.date.localeCompare(b.date) || a.id - b.id);
  const lastPage = Math.max(0, Math.ceil(sources.length / BANK_PROPOSAL_SOURCE_PAGE_SIZE) - 1);
  const page = Math.max(0, Math.min(input.sourcePage ?? 0, lastPage));
  const start = page * BANK_PROPOSAL_SOURCE_PAGE_SIZE;
  const visible = sources.slice(start, start + BANK_PROPOSAL_SOURCE_PAGE_SIZE);
  const lines = visible.map((tx) =>
    sourceLine(
      tx,
      matched.has(tx.id) || tx.matched_expense_id !== null || tx.matched_receipt_id !== null,
    ),
  );
  const buttons: Button[] = [];
  if (lastPage > 0)
    lines.unshift(`Операции ${start + 1}–${start + visible.length} из ${sources.length}`);
  if (page > 0)
    buttons.push({ text: '← Операции', callback_data: callback('source_page', item, page - 1) });
  if (page < lastPage)
    buttons.push({ text: 'Операции →', callback_data: callback('source_page', item, page + 1) });
  if (matched.size > 0 && !sources.some((tx) => matched.has(tx.id))) {
    lines.push(
      `✓ Уже учтено: ${matched.size} ${pluralize(matched.size, 'списание', 'списания', 'списаний')}`,
    );
  }
  return { lines, rows: buttons.length ? [buttons] : [] };
}

function navigation(items: BankProposalItem[], index: number): Button[] {
  const buttons: Button[] = [];
  const previous = items[index - 1];
  const next = items[index + 1];
  if (previous) buttons.push({ text: '← Назад', callback_data: callback('view', previous) });
  if (next) buttons.push({ text: 'Дальше →', callback_data: callback('view', next) });
  return buttons;
}

function categoryButtons(item: BankProposalItem, categories: Category[], page: number): Button[][] {
  const byId = new Map(categories.map((category) => [category.id, category]));
  const shown =
    page < 0
      ? item.category_candidates
          .map((id) => byId.get(id))
          .filter((c): c is Category => c !== undefined)
      : categories.slice(Math.max(0, page) * 6, (Math.max(0, page) + 1) * 6);
  const rows: Button[][] = shown.map((category) => [
    {
      text: `${item.category_id === category.id ? '✓ ' : ''}${category.name.slice(0, 70)}`,
      callback_data: callback('choose', item, category.id),
    },
  ]);
  if (page < 0) {
    rows.push([{ text: 'Все категории', callback_data: callback('categories', item, 0) }]);
  } else {
    const nav: Button[] = [];
    if (page > 0)
      nav.push({ text: '← Категории', callback_data: callback('categories', item, page - 1) });
    if ((page + 1) * 6 < categories.length) {
      nav.push({ text: 'Категории →', callback_data: callback('categories', item, page + 1) });
    }
    if (nav.length) rows.push(nav);
  }
  rows.push([{ text: '← К списанию', callback_data: callback('view', item) }]);
  return rows;
}

function purposeButtons(item: BankProposalItem): Button[][] {
  if (!item.payload.purposeQuestion) return [];
  return [
    [
      {
        text:
          item.payload.kind === 'subscription' &&
          item.payload.seriesKey &&
          item.payload.intervalMonths
            ? 'Подписка, график верный'
            : 'Подписка',
        callback_data: callback('purpose_sub', item),
      },
      { text: 'Пополняю сам', callback_data: callback('purpose_manual', item) },
    ],
    [
      { text: 'Разовая покупка', callback_data: callback('purpose_once', item) },
      { text: 'Не знаю', callback_data: callback('purpose_unknown', item) },
    ],
  ];
}

function seriesAlternativeButtons(item: BankProposalItem): Button[][] {
  return [
    [
      { text: 'Новая подписка', callback_data: callback('rel_new', item) },
      { text: 'Не знаю', callback_data: callback('rel_unknown', item) },
    ],
  ];
}

function seriesChoiceLabel(option: BankRelatedSeriesOption): string {
  const interval =
    option.intervalMonths === 1
      ? 'ежемесячно'
      : option.intervalMonths === 12
        ? 'ежегодно'
        : `каждые ${option.intervalMonths} мес.`;
  return `${formatAmount(option.expectedAmount, option.currency)} · ${option.anchorDay}-го · ${interval}`;
}

function seriesChoiceDetails(option: BankRelatedSeriesOption, accounts: BankAccount[]): string {
  const date = option.lastTransactionDate;
  const account = accounts.find(
    (row) => row.connection_id === option.connectionId && row.account_id === option.accountId,
  );
  const title = account?.title
    .replace(/\d{12,19}/g, (value) => `••••${value.slice(-4)}`)
    .slice(0, 80);
  return `${seriesChoiceLabel(option)} · последнее ${date.slice(8, 10)}.${date.slice(5, 7)}.${date.slice(0, 4)}${title ? ` · ${title}` : ''}`;
}

function seriesControls(input: ProposalCardInput, item: BankProposalItem) {
  const options = item.payload.relatedSeriesOptions ?? [];
  const lastPage = Math.max(0, Math.ceil(options.length / BANK_PROPOSAL_SERIES_PAGE_SIZE) - 1);
  const page = Math.max(0, Math.min(input.seriesPage ?? 0, lastPage));
  const start = page * BANK_PROPOSAL_SERIES_PAGE_SIZE;
  const shown = options.slice(start, start + BANK_PROPOSAL_SERIES_PAGE_SIZE);
  const lines = [
    '',
    '<b>К какой подписке относится списание?</b>',
    `Подписки ${start + 1}–${start + shown.length} из ${options.length}`,
  ];
  const rows: Button[][] = shown.map((option, index) => {
    const number = start + index + 1;
    lines.push(`${number}. ${escapeHtml(seriesChoiceDetails(option, input.accounts ?? []))}`);
    return [
      {
        text: `${number}. ${seriesChoiceLabel(option)}`,
        callback_data: callback('series_choose', item, number),
      },
    ];
  });
  const pages: Button[] = [];
  if (page > 0)
    pages.push({ text: '← Подписки', callback_data: callback('series_page', item, page - 1) });
  if (page < lastPage)
    pages.push({ text: 'Подписки →', callback_data: callback('series_page', item, page + 1) });
  if (pages.length) rows.push(pages);
  rows.push(...seriesAlternativeButtons(item));
  rows.push([{ text: '← К списанию', callback_data: callback('view', item) }]);
  return { lines, rows };
}

function recordedRelationButtons(item: BankProposalItem): Button[][] {
  if ((item.payload.relatedSeriesOptions?.length ?? 0) > 1)
    return [
      [{ text: 'Выбрать существующую подписку', callback_data: callback('series_page', item, 0) }],
      ...seriesAlternativeButtons(item),
      ...purposeButtons(item)
        .map((row) =>
          row.filter(
            (button) =>
              !button.callback_data.includes(':purpose_sub:') &&
              !button.callback_data.includes(':purpose_unknown:'),
          ),
        )
        .filter((row) => row.length > 0),
    ];
  if (item.payload.purposeQuestion && !['off_cycle', 'amount_change'].includes(item.payload.kind))
    return purposeButtons(item);
  return [
    [
      ...(item.payload.seriesKey
        ? [{ text: 'Та же подписка', callback_data: callback('rel_same', item) }]
        : []),
      { text: 'Новая подписка', callback_data: callback('rel_new', item) },
    ],
    [{ text: 'Не знаю', callback_data: callback('rel_unknown', item) }],
    ...(item.payload.purposeQuestion
      ? purposeButtons(item)
          .map((row) => row.filter((b) => !b.callback_data.includes(':purpose_unknown:')))
          .filter((row) => row.length)
      : []),
  ];
}

function ordinaryButtons(item: BankProposalItem, categories: Category[]): Button[][] {
  if (item.status === 'recorded' && item.relation_state === 'pending')
    return recordedRelationButtons(item);
  if (item.status !== 'pending') return [];
  const category = categories.find((candidate) => candidate.id === item.category_id);
  const rows: Button[][] = [];
  if (item.payload.reviewRequired && item.payload.possibleMatches?.length) {
    const first =
      item.payload.possibleMatches?.[0]?.transactionId ?? item.payload.transactionIds[0];
    if (first)
      rows.push([{ text: 'Проверить совпадение', callback_data: callback('review', item, first) }]);
  } else if (
    !item.payload.reviewRequired &&
    item.payload.amount !== null &&
    item.payload.eurAmount !== null &&
    category
  ) {
    rows.push([
      { text: `Записать ${displayAmount(item)}`, callback_data: callback('record', item) },
    ]);
  }
  rows.push([
    {
      text: `Категория: ${category?.name.slice(0, 52) ?? 'выбрать'} ▾`,
      callback_data: callback('categories', item, -1),
    },
  ]);
  rows.push(...purposeButtons(item));
  rows.push([
    { text: 'Пропустить', callback_data: callback('skip', item) },
    { text: 'Больше не предлагать', callback_data: callback('suppress', item) },
  ]);
  return rows;
}

function reviewControls(
  input: ProposalCardInput,
  item: BankProposalItem,
): { lines: string[]; rows: Button[][] } {
  const txId = input.reviewTransactionId;
  const source = input.transactions.find(
    (tx) => tx.id === txId && item.payload.transactionIds.includes(tx.id),
  );
  if (!source) return { lines: [], rows: ordinaryButtons(item, input.categories) };
  const expenses = bankProposalMatchingExpenses(item, source.id, input.expenses ?? []);
  const lastPage = Math.max(0, Math.ceil(expenses.length / BANK_PROPOSAL_MATCH_PAGE_SIZE) - 1);
  const page = Math.max(0, Math.min(input.reviewExpensePage ?? 0, lastPage));
  const start = page * BANK_PROPOSAL_MATCH_PAGE_SIZE;
  const shown = expenses.slice(start, start + BANK_PROPOSAL_MATCH_PAGE_SIZE);
  const lines = ['', '<b>Это списание уже записано?</b>', sourceLine(source, false)];
  if (expenses.length)
    lines.push(`Совпадения ${start + 1}–${start + shown.length} из ${expenses.length}`);
  const rows: Button[][] = shown.map((expense) => {
    const label = `${expense.date.slice(8, 10)}.${expense.date.slice(5, 7)} · ${formatAmount(expense.amount, expense.currency)} · ${expense.category}`;
    lines.push(
      `• ${escapeHtml(label.slice(0, 180))}${expense.comment ? ` · ${escapeHtml(expense.comment.slice(0, 100))}` : ''}`,
    );
    return [
      {
        text: `Связать: ${label.slice(0, 60)}`,
        callback_data: callback('link', item, source.id, expense.id),
      },
    ];
  });
  if (!expenses.length) lines.push('Точное совпадение не подтверждено.');
  const pages: Button[] = [];
  if (page > 0)
    pages.push({
      text: '← Совпадения',
      callback_data: callback('review_page', item, source.id, page - 1),
    });
  if (page < lastPage)
    pages.push({
      text: 'Совпадения →',
      callback_data: callback('review_page', item, source.id, page + 1),
    });
  if (pages.length) rows.push(pages);
  rows.push([{ text: 'Это новый расход', callback_data: callback('newexpense', item, source.id) }]);
  const reviewSources =
    item.payload.possibleMatches?.map((value) => value.transactionId) ??
    item.payload.transactionIds;
  const current = reviewSources.indexOf(source.id);
  const nav: Button[] = [];
  const previous = reviewSources[current - 1];
  const next = reviewSources[current + 1];
  if (previous) nav.push({ text: '← Списание', callback_data: callback('review', item, previous) });
  if (next) nav.push({ text: 'Списание →', callback_data: callback('review', item, next) });
  if (nav.length) rows.push(nav);
  rows.push([{ text: '← К мерчанту', callback_data: callback('view', item) }]);
  return { lines, rows };
}

function amountStatusLines(item: BankProposalItem, recordedExpense: Expense | undefined): string[] {
  if (item.status === 'recorded') {
    const saved = recordedExpense
      ? `✓ Записано: ${formatAmount(recordedExpense.amount, recordedExpense.currency)}`
      : '✓ Записано · связанный расход недоступен';
    return [`<b>${saved}</b>`, `Списания в банке: ${displayAmount(item)}`];
  }
  const labels = {
    pending: item.payload.reviewRequired ? 'Нужно сверить' : 'К записи',
    matched: '✓ Уже учтено',
    skipped: 'Пропущено',
    suppressed: 'Для этого мерчанта отключено',
    stale: 'Данные изменились',
  };
  return [`<b>${labels[item.status]}: ${displayAmount(item)}</b>`];
}

function cardTitle(payload: BankProposalPayload): string {
  if (payload.kind === 'monthly') {
    const month = new Intl.DateTimeFormat('ru', { month: 'long', year: 'numeric', timeZone: 'UTC' })
      .format(new Date(`${payload.date.slice(0, 7)}-01T12:00:00Z`))
      .replace(' г.', '');
    return `Неучтённые списания · ${month}`;
  }
  const titles: Partial<Record<BankProposalPayload['kind'], string>> = {
    manual_payment: 'Ручное пополнение',
    one_off: 'Разовая покупка',
    possible_subscription: 'Возможная подписка',
    off_cycle: 'Дополнительное списание',
    amount_change: 'Сумма регулярного списания изменилась',
  };
  const title = titles[payload.kind];
  if (title) return title;
  return payload.purposeQuestion ||
    (payload.recurrenceSource === 'descriptor' && !payload.intervalMonths)
    ? 'Похоже на подписку'
    : 'Регулярное списание';
}

function accountLines(input: ProposalCardInput, item: BankProposalItem): string[] {
  const payload = item.payload;
  const scopes = payload.accountScopes ?? [
    { connectionId: payload.connectionId, accountId: payload.accountId },
  ];
  const accounts =
    input.accounts?.filter((candidate) =>
      scopes.some(
        (scope) =>
          candidate.connection_id === scope.connectionId &&
          candidate.account_id === scope.accountId,
      ),
    ) ?? [];
  if (!accounts.length) return [];
  return [
    escapeHtml(
      accounts
        .map((account) => account.title.replace(/\d{12,19}/g, (value) => `••••${value.slice(-4)}`))
        .join(' · ')
        .slice(0, 240),
    ),
  ];
}

function scheduleLines(payload: BankProposalPayload): string[] {
  if (!['subscription', 'off_cycle', 'amount_change'].includes(payload.kind)) return [];
  const lines: string[] = [];
  const currentPrice = payload.grossAmount ?? payload.amount;
  if (
    payload.expectedAmount !== undefined &&
    currentPrice !== null &&
    payload.expectedAmount !== currentPrice
  ) {
    lines.push(
      `Обычно: ${formatAmount(payload.expectedAmount, payload.currency)} · сейчас: ${formatAmount(currentPrice, payload.currency)}`,
    );
  }
  if (payload.anchorDay)
    lines.push(
      `Обычно ${payload.anchorDay}-го числа · списано ${Number(payload.date.slice(8, 10))}-го`,
    );
  return lines;
}

function pendingGuidance(item: BankProposalItem): string[] {
  if (item.status !== 'pending') return [];
  if (item.payload.reviewRequired && item.payload.possibleMatches?.length)
    return ['', 'Возможно, часть суммы уже записана. Сначала проверь совпадения.'];
  if (item.payload.eurAmount === null)
    return ['', 'Для записи нужен подтверждённый курс на дату списания.'];
  return [];
}

function deliveryGuidance(item: BankProposalItem): string[] {
  if (item.status !== 'recorded' || !item.sheet_state || item.sheet_state === 'synced') return [];
  const message =
    item.sheet_state === 'delete_unknown'
      ? 'Не удалось подтвердить удаление из таблицы. Расход и связи сохранены.'
      : item.sheet_state === 'pending'
        ? 'Расход сохранён. Таблица ещё не обновилась.'
        : 'Расход сохранён. Проверяем запись в таблице.';
  return ['', message];
}

function purposeGuidance(item: BankProposalItem): string[] {
  const recordedPending = item.status === 'recorded' && item.relation_state === 'pending';
  if (recordedPending && (item.payload.relatedSeriesOptions?.length ?? 0) > 1)
    return ['', 'Выбери существующую подписку или оставь связь неизвестной.'];
  if (item.payload.purposeQuestion && (item.status === 'pending' || recordedPending))
    return [
      '',
      'Что это за платёж? «Пополняю сам» запомнит такие пополнения по этому счёту и описанию. Можно записать расход без ответа.',
    ];
  if (recordedPending) return ['', 'Это та же подписка или отдельная? Можно оставить без выбора.'];
  return [];
}

function categoryLines(
  input: ProposalCardInput,
  item: BankProposalItem,
  recordedExpense: Expense | undefined,
): string[] {
  const category = input.categories.find((candidate) => candidate.id === item.category_id);
  const name = item.status === 'recorded' ? recordedExpense?.category : category?.name;
  return name ? [`Категория: ${escapeHtml(name.slice(0, 120))}`] : [];
}

function remainingLines(input: ProposalCardInput): string[] {
  const remaining = input.items.filter(
    (other) => other.status === 'pending' && !other.payload.reviewRequired,
  );
  const uncertain = input.items.filter(
    (other) => other.status === 'pending' && other.payload.reviewRequired,
  );
  const merchantCount = new Set(remaining.map((other) => other.merchant_key)).size;
  const lines = [
    '',
    `Осталось к записи: ${merchantCount} ${pluralize(merchantCount, 'мерчант', 'мерчанта', 'мерчантов')} · ${total(remaining, input.displayCurrency)}`,
  ];
  if (uncertain.length)
    lines.push(
      `Нужно сверить: ${uncertain.length} ${pluralize(uncertain.length, 'карточка', 'карточки', 'карточек')} · ${total(uncertain, input.displayCurrency)}`,
    );
  return lines;
}

function cardControls(
  input: ProposalCardInput,
  item: BankProposalItem,
): { lines: string[]; rows: Button[][] } {
  if (
    input.seriesPage !== undefined &&
    item.status === 'recorded' &&
    item.relation_state === 'pending' &&
    (item.payload.relatedSeriesOptions?.length ?? 0) > 1
  )
    return seriesControls(input, item);
  if (input.reviewTransactionId !== undefined && item.status === 'pending')
    return reviewControls(input, item);
  const rows =
    input.categoryPage !== undefined && item.status === 'pending'
      ? categoryButtons(item, input.categories, input.categoryPage)
      : ordinaryButtons(item, input.categories);
  return { lines: [], rows };
}

export function buildBankProposalCard(input: ProposalCardInput): ProposalCard {
  const index = input.items.findIndex((candidate) => candidate.id === input.itemId);
  const item = input.items[index];
  if (!item) return { text: 'Списаний для просмотра нет.', reply_markup: { inline_keyboard: [] } };
  const payload = item.payload;
  const recordedExpense = input.expenses?.find(
    (expense) => expense.id === item.expense_id && expense.group_id === item.group_id,
  );
  const controls = cardControls(input, item);
  const sources = sourceControls(input, item);
  const lines = [
    `<b>${cardTitle(payload)}</b>`,
    `<b>${escapeHtml(payload.merchantName.slice(0, 160))}</b> · ${index + 1} из ${input.items.length}`,
    ...(input.merchantGuess ? [merchantGuessLine(input.merchantGuess)] : []),
    ...accountLines(input, item),
    '',
    ...amountStatusLines(item, recordedExpense),
    ...sources.lines,
    ...scheduleLines(payload),
    ...(payload.reason ? ['', escapeHtml(payload.reason.slice(0, 650))] : []),
    ...pendingGuidance(item),
    ...deliveryGuidance(item),
    ...purposeGuidance(item),
    ...categoryLines(input, item, recordedExpense),
    ...remainingLines(input),
    ...controls.lines,
  ];
  const nav = navigation(input.items, index);
  controls.rows.push(...sources.rows);
  if (nav.length) controls.rows.push(nav);
  return { text: lines.join('\n'), reply_markup: { inline_keyboard: controls.rows } };
}
