import { z } from "zod";
import { accountTypes, currencies } from "@/domain/accounts/types";
import { transactionTypes } from "@/domain/transactions/types";

export const currency = z.enum(currencies);
export const month = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/);
export const accountStatus = z.enum(["active", "archived", "all"]);
export const categoryKind = z.enum(["income", "expense"]);
export const recurringStatus = z.enum([
  "active",
  "paused",
  "completed",
  "cancelled",
  "all",
]);
export const recurringKind = z.enum(["subscription", "external_installment"]);
const amount = z.string().regex(/^-?\d+(?:\.\d+)?$/);
const count = z.number().int().nonnegative();

const account = z.strictObject({
  id: z.uuid(),
  name: z.string(),
  type: z.enum(accountTypes),
  currency,
  opening_balance: amount,
  current_balance: amount,
  archived_at: z.string().nullable(),
});
export const accountsResponse = z.strictObject({
  accounts: z.array(account),
});
export type ReadAccount = z.infer<typeof account>;

export const transactionFilters = z
  .strictObject({
    fromDate: z.iso
      .date()
      .optional()
      .describe("First transaction date, inclusive"),
    toDate: z.iso
      .date()
      .optional()
      .describe("Last transaction date, inclusive"),
    type: z.enum(transactionTypes).optional(),
    accountId: z
      .uuid()
      .optional()
      .describe("Account ID on either side of a movement"),
    categoryId: z.uuid().optional(),
    category: z.string().trim().min(1).max(80).optional(),
    currency: currency
      .optional()
      .describe("Currency on either side of a movement"),
    recurringId: z.uuid().optional().describe("Recurring commitment ID"),
    search: z
      .string()
      .trim()
      .min(1)
      .max(160)
      .optional()
      .describe(
        "Literal, case-insensitive text in the description, notes, account or category",
      ),
    limit: z.number().int().min(1).max(100).optional(),
    offset: z.number().int().min(0).max(2147483647).optional(),
  })
  .refine(
    (filters) =>
      !filters.fromDate ||
      !filters.toDate ||
      filters.fromDate <= filters.toDate,
    "The end date must follow the start date.",
  );

const metadata = z.strictObject({
  recurring_commitment_id: z.string().optional(),
  recurring_kind: z.string().optional(),
  payment_method: z.string().optional(),
  fx_pair: z.string().optional(),
  clp_per_usd: z.string().optional(),
  fx_source: z.string().optional(),
});
const transaction = z.strictObject({
  id: z.uuid(),
  type: z.enum(transactionTypes),
  date: z.iso.date(),
  description: z.string(),
  notes: z.string().nullable(),
  created_at: z.string(),
  account_id: z.uuid(),
  account_name: z.string(),
  category_id: z.uuid().nullable(),
  category_name: z.string().nullable(),
  direction: z.enum(["inflow", "outflow"]),
  amount,
  currency,
  destination_account_id: z.uuid().nullable(),
  destination_account_name: z.string().nullable(),
  destination_amount: amount.nullable(),
  destination_currency: currency.nullable(),
  metadata,
});
export const transactionsResponse = z.strictObject({
  transactions: z.array(transaction),
  totalCount: count,
  totalsByCurrency: z.array(
    z.strictObject({ currency, count, income: amount, expense: amount }),
  ),
});

const commitment = z.strictObject({
  id: z.uuid(),
  kind: recurringKind,
  name: z.string(),
  amount,
  currency,
  frequency: z.enum(["weekly", "monthly", "yearly"]),
  starts_on: z.iso.date(),
  next_due_on: z.iso.date(),
  ends_on: z.iso.date().nullable(),
  installment_count: count.nullable(),
  installments_completed: count.nullable(),
  status: z.enum(["active", "paused", "completed", "cancelled"]),
  account_id: z.uuid().nullable(),
  destination_account_id: z.uuid().nullable(),
  payment_method: z.enum(["external_expense", "savings_reimbursement"]),
});
export type ReadCommitment = z.infer<typeof commitment>;
export const recurringResponse = z.strictObject({
  commitments: z.array(commitment),
});
export const scheduleResponse = z.strictObject({
  commitment: commitment.nullable(),
  payments: z.array(transaction),
});

export const categoriesResponse = z.strictObject({
  categories: z.array(
    z.strictObject({
      id: z.uuid(),
      name: z.string(),
      kind: categoryKind,
      parent_category_id: z.uuid().nullable(),
      archived_at: z.string().nullable(),
    }),
  ),
});

const budget = z.strictObject({
  id: z.uuid(),
  category_id: z.uuid(),
  category_name: z.string(),
  currency,
  month: z.iso.date(),
  amount,
});
const activity = z.strictObject({
  date: z.iso.date(),
  type: categoryKind,
  currency,
  category_id: z.uuid().nullable(),
  category_name: z.string().nullable(),
  amount,
});
export const budgetResponse = z.strictObject({
  budgets: z.array(budget),
  activity: z.array(activity),
});
export type ReadBudget = z.infer<typeof budget>;
export type ReadActivity = z.infer<typeof activity>;
export const overviewResponse = z.strictObject({
  ...accountsResponse.shape,
  ...recurringResponse.shape,
  ...budgetResponse.shape,
});
export const reportResponse = z.strictObject({
  ...accountsResponse.shape,
  activity: z.array(activity),
});
