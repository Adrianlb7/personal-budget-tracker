import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { accountTypes, currencies } from "@/domain/accounts/types";
import { accountSchema } from "@/domain/accounts/validation";
import { isValidAccountEmoji } from "@/domain/accounts/icon-validation";
import { budgetSchema } from "@/domain/budgets/validation";
import { transactionSchema } from "@/domain/transactions/validation";
import type { FinancialManagementRPC } from "@/domain/expense-pilot/rpc";
import { respond } from "@/domain/expense-pilot/server";
import { month } from "@/domain/financial-read/schemas";
import { decimal } from "@/lib/money/decimal";

const id = z.uuid();
const date = z.iso.date();
const amount = transactionSchema.shape.amount;
const category = transactionSchema.shape.category;
const icon = z
  .string()
  .trim()
  .refine(isValidAccountEmoji, "Choose one emoji.")
  .nullable()
  .optional();
const transactionInput = z.strictObject({
  action: z.enum(["edit", "delete"]),
  transactionId: id.describe("Exact transaction ID from list_transactions"),
  description: transactionSchema.shape.description.optional(),
  date: date.optional(),
  notes: transactionSchema.shape.notes.nullable().optional(),
  accountId: id.optional().describe("New payment, receiving or source account"),
  amount: amount.optional(),
  category: category.optional(),
  destinationAccountId: id.optional(),
  clpPerUsd: amount
    .refine(
      (value) => decimal(value).lessThan("100000000"),
      "Bank rate is too large.",
    )
    .nullable()
    .optional(),
  iconEmoji: icon,
  linkedPaymentAction: z
    .enum(["keep_plan", "undo_payment"])
    .optional()
    .describe(
      "For a linked deletion, choose the intended effect on the commitment",
    ),
  restoreDueOn: date
    .optional()
    .describe(
      "Original due date to restore when undoing an older web-recorded payment",
    ),
});
const accountInput = z.strictObject({
  action: z.enum(["create", "edit", "archive", "restore", "delete"]),
  accountId: id.optional().describe("Exact account ID for an existing account"),
  name: z.string().trim().min(1).max(80).optional(),
  type: z.enum(accountTypes).optional(),
  currency: z.enum(currencies).optional(),
  openingBalance: accountSchema.shape.openingBalance.optional(),
  targetCurrentBalance: accountSchema.shape.openingBalance
    .optional()
    .describe(
      "Explicitly requested current balance correction; recalculates the opening balance in PostgreSQL",
    ),
  iconEmoji: icon,
});
const recurringInput = z.strictObject({
  action: z.enum(["create", "edit", "status", "delete"]),
  commitmentId: id
    .optional()
    .describe("Exact commitment ID for an existing plan"),
  kind: z.enum(["subscription", "external_installment"]).optional(),
  name: z.string().trim().min(1).max(120).optional(),
  amount: amount.optional(),
  frequency: z.enum(["weekly", "monthly", "yearly"]).optional(),
  startsOn: date.optional(),
  nextDueOn: date.optional(),
  endsOn: date.nullable().optional(),
  installmentCount: z.number().int().min(1).max(2147483647).optional(),
  installmentsCompleted: z.number().int().min(0).max(2147483647).optional(),
  status: z
    .enum(["active", "paused", "cancelled"])
    .optional()
    .describe(
      "Resume with active, pause with paused, or cancel with cancelled",
    ),
  iconEmoji: icon,
});
const budgetInput = z.strictObject({
  action: z.enum(["set", "delete"]),
  budgetId: id.optional().describe("Existing budget ID for removal"),
  category: budgetSchema.shape.category.optional(),
  month: month.optional(),
  currency: budgetSchema.shape.currency.optional(),
  amount: amount.optional(),
});
const categoryInput = z.strictObject({
  action: z.enum(["create", "rename", "archive", "restore", "delete"]),
  categoryId: id
    .optional()
    .describe("Exact category ID for an existing category"),
  name: category.optional(),
  kind: z.enum(["income", "expense"]).optional(),
});

const operations = z.enum([
  "transaction_edit",
  "transaction_delete",
  "account_create",
  "account_edit",
  "account_archive",
  "account_restore",
  "account_delete",
  "recurring_create",
  "recurring_edit",
  "recurring_status",
  "recurring_delete",
  "budget_set",
  "budget_delete",
  "category_create",
  "category_rename",
  "category_archive",
  "category_restore",
  "category_delete",
]);
const record = z.record(z.string(), z.unknown());
const review = z.strictObject({
  operation: operations,
  before: record.nullable(),
  after: record.nullable(),
  balanceEffects: z
    .array(
      z.strictObject({
        accountId: id,
        accountName: z.string(),
        currency: z.enum(currencies),
        before: z.string(),
        delta: z.string(),
        after: z.string(),
      }),
    )
    .optional(),
  relatedPlan: record.nullable().optional(),
  categoryEffect: z.enum(["create", "restore"]).nullable().optional(),
  insufficientFunds: z.boolean().optional(),
});
const draft = z.strictObject({ draftId: id });
const preview = draft.extend({
  review,
  expiresAt: z.iso.datetime({ offset: true }),
});
const receipt = z.strictObject({
  recordId: id,
  operation: operations,
  verified: z.literal(true),
  replayed: z.boolean(),
});
const draftAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  openWorldHint: false,
};

function prepare(
  rpc: FinancialManagementRPC,
  resource: string,
  input: { action: string } & Record<string, unknown>,
) {
  const { action, ...fields } = input;
  return respond(async () => ({
    ...preview.parse(
      await rpc("preview", {
        operation: `${resource}_${action}`,
        input: fields,
      }),
    ),
    status: "awaiting_confirmation",
  }));
}

export function registerFinancialManagementTools(
  server: McpServer,
  rpc: FinancialManagementRPC,
) {
  server.registerTool(
    "preview_transaction_change",
    {
      title: "Preview an Orba transaction correction or deletion",
      description:
        "Resolve the exact existing transaction using list_transactions. For edit, provide transactionId and only the fields to change. Account ID is the primary/source account, and transfers may have a new destination and actual CLP-per-USD bank rate. Retain the existing transaction type. For deletion of a linked payment, resolve whether to keep the plan or undo its latest payment, including the original due date if necessary. Show the full returned review, including balance and plan effects, and obtain separate explicit approval. Does not commit changes.",
      inputSchema: transactionInput,
      annotations: draftAnnotations,
    },
    (input) => prepare(rpc, "transaction", input),
  );
  server.registerTool(
    "preview_account_change",
    {
      title:
        "Preview creating, updating, archiving, restoring or deleting an account",
      description:
        "For create, supply name, type, currency and opening balance. For edit, resolve accountId with list_accounts and supply only the changed fields. targetCurrentBalance is for an explicitly requested balance correction; it adjusts the opening balance. Archive or restore with accountId. Delete is available for accounts without financial history. Show the exact review and request separate explicit approval.",
      inputSchema: accountInput,
      annotations: draftAnnotations,
    },
    (input) => prepare(rpc, "account", input),
  );
  server.registerTool(
    "preview_recurring_change",
    {
      title: "Preview a recurring commitment creation, edit or status change",
      description:
        "For create, supply kind, name, USD amount, frequency, startsOn and nextDueOn, plus count and any prior completed installments for installment plans. For edit, select the exact commitment using list_recurring and supply only changes. Status actions use active to resume, paused to pause, cancelled to cancel. Delete is available for plans without linked payments. Payment recording uses preview_recurring_payment. Show the exact review and obtain separate explicit approval.",
      inputSchema: recurringInput,
      annotations: draftAnnotations,
    },
    (input) => prepare(rpc, "recurring", input),
  );
  server.registerTool(
    "preview_budget_change",
    {
      title: "Preview setting or removing a monthly budget",
      description:
        "For set, provide category, month (YYYY-MM), currency and amount. It creates or updates the current monthly category limit and can prepare the expense category. For delete, resolve budgetId with get_budget. Show the exact review including any category creation or restoration, then obtain separate explicit approval.",
      inputSchema: budgetInput,
      annotations: draftAnnotations,
    },
    (input) => prepare(rpc, "budget", input),
  );
  server.registerTool(
    "preview_category_change",
    {
      title:
        "Preview a category creation, rename, archive, restore or deletion",
      description:
        "For create, supply name and kind (income/expense). For rename, resolve categoryId with list_categories and give the new name. Archive, restore or delete using the exact ID; only unused categories can be deleted. Show the exact review including historical reference counts and obtain separate explicit approval.",
      inputSchema: categoryInput,
      annotations: draftAnnotations,
    },
    (input) => prepare(rpc, "category", input),
  );
  server.registerTool(
    "cancel_management",
    {
      title: "Discard a financial management preview",
      description:
        "Discard the pending operation without changing any financial records.",
      inputSchema: draft,
      annotations: draftAnnotations,
    },
    (input) =>
      respond(async () =>
        z
          .strictObject({ cancelled: z.literal(true) })
          .parse(await rpc("cancel", input)),
      ),
  );
  server.registerTool(
    "confirm_management",
    {
      title: "Save a reviewed financial management operation",
      description:
        "Only after the user separately approves the exact latest preview, copy its draftId and review unchanged. This can edit or remove financial records. Retry an uncertain result using identical inputs only.",
      inputSchema: draft.extend({ review }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    (input) =>
      respond(async () => {
        const saved = receipt.parse(await rpc("confirm", input));
        return {
          ...saved,
          ...input,
          status: saved.replayed ? "previously_saved" : "saved",
        };
      }, true),
  );
}
