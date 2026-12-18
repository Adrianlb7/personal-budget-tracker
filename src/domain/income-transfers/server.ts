import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { format } from "date-fns";
import { z } from "zod";
import { accountTypes } from "@/domain/accounts/types";
import {
  categoryOptions,
  normalizeCategoryName,
} from "@/domain/categories/catalog";
import { transactionSchema } from "@/domain/transactions/validation";
import { transferSchema } from "@/domain/transactions/transfer-validation";
import { decimal } from "@/lib/money/decimal";
import {
  ConnectorError,
  type IncomeTransferRPC,
} from "@/domain/expense-pilot/rpc";
import { respond } from "@/domain/expense-pilot/server";

const fiatCurrency = z.enum(["USD", "CLP"]);
const amountInput = z
  .string()
  .max(40)
  .describe("Positive decimal string, up to six decimal places");
const commonInput = {
  date: z.iso.date().describe("Local calendar date, YYYY-MM-DD"),
  description: z.string().trim().min(1).max(160),
  notes: z.string().max(2000).optional(),
};
const incomeInput = z.strictObject({
  ...commonInput,
  accountId: z.uuid().describe("Active USD account ID from movement_options"),
  amount: amountInput,
  currency: z.literal("USD"),
  category: z.string().max(80),
});
const transferInput = z.strictObject({
  ...commonInput,
  sourceAccountId: z
    .uuid()
    .describe("Active USD or CLP account ID from movement_options"),
  sourceAmount: amountInput,
  sourceCurrency: fiatCurrency,
  destinationAccountId: z
    .uuid()
    .describe(
      "Different active USD account; CLP transfers require USD checking",
    ),
  clpPerUsd: z
    .string()
    .max(40)
    .optional()
    .describe(
      "Required for CLP to USD: actual bank exchange rate in CLP per USD, up to 6 decimals. Omit for USD transfers.",
    ),
});

const choices = z.strictObject({
  accounts: z.array(
    z.strictObject({
      id: z.uuid(),
      name: z.string(),
      type: z.enum(accountTypes),
      currency: fiatCurrency,
    }),
  ),
  incomeCategories: z.array(z.string()),
});
const reviewedAmount = z.string().regex(/^\d{1,14}(?:\.\d{1,6})?$/);
const commonReview = {
  date: z.iso.date(),
  description: z.string(),
  notes: z.string(),
};
const incomeReview = z.strictObject({
  ...commonReview,
  type: z.literal("income"),
  accountId: z.uuid(),
  accountName: z.string(),
  amount: reviewedAmount,
  currency: z.literal("USD"),
  category: z.string(),
});
const transferReview = z.strictObject({
  ...commonReview,
  type: z.literal("transfer"),
  sourceAccountId: z.uuid(),
  sourceAccountName: z.string(),
  sourceCurrency: fiatCurrency,
  sourceAmount: reviewedAmount,
  destinationAccountId: z.uuid(),
  destinationAccountName: z.string(),
  destinationCurrency: z.literal("USD"),
  destinationAmount: reviewedAmount,
  clpPerUsd: reviewedAmount.nullable(),
});
const draftId = z.strictObject({ draftId: z.uuid() });
const review = z.discriminatedUnion("type", [incomeReview, transferReview]);
const previewFields = {
  draftId: z.uuid(),
  expiresAt: z.iso.datetime({ offset: true }),
};
const incomePreview = z.strictObject({
  ...previewFields,
  review: incomeReview,
});
const transferPreview = z.strictObject({
  ...previewFields,
  review: transferReview,
});
const receipt = z.strictObject({
  transactionId: z.uuid(),
  verified: z.literal(true),
  replayed: z.boolean(),
});
const draftAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  openWorldHint: false,
};

export function registerIncomeTransferTools(
  server: McpServer,
  rpc: IncomeTransferRPC,
) {
  server.registerTool(
    "movement_options",
    {
      title: "Find Orba income and transfer accounts",
      description:
        "List eligible active USD and CLP accounts, income categories and today's date on this Mac. Income uses USD. Transfers are USD to USD or CLP to USD checking with an actual bank rate. Resolve ambiguous or missing details with the user.",
      inputSchema: z.strictObject({}),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    () =>
      respond(async () => {
        const data = choices.parse(await rpc("options", {}));
        return {
          today: format(new Date(), "yyyy-MM-dd"),
          accounts: data.accounts,
          incomeCategories: categoryOptions("income", data.incomeCategories),
        };
      }),
  );

  server.registerTool(
    "preview_income",
    {
      title: "Preview Orba income",
      description:
        "Prepare one income without posting. Resolve the receiving USD account and income category using movement_options. Replaces any pending financial draft. Show the exact returned review and wait for a separate explicit user approval.",
      inputSchema: incomeInput,
      annotations: draftAnnotations,
    },
    (input) =>
      respond(async () => {
        const parsed = transactionSchema.safeParse({
          ...input,
          type: "income",
          notes: input.notes ?? "",
        });
        if (!parsed.success)
          throw new ConnectorError(parsed.error.issues[0].message);
        const { accountId, amount, category, date, description, notes } =
          parsed.data;
        const preview = incomePreview.parse(
          await rpc("preview_income", {
            accountId,
            amount: decimal(amount).toFixed(),
            currency: "USD",
            category: normalizeCategoryName(category),
            date,
            description,
            notes,
          }),
        );
        return { ...preview, status: "awaiting_confirmation" };
      }),
  );

  server.registerTool(
    "preview_transfer",
    {
      title: "Preview an Orba account transfer",
      description:
        "Prepare a transfer between two active owned accounts without posting. Supports USD to USD and CLP to USD checking at the user-supplied bank rate. Ask for an actual bank rate if needed. Show both source and destination amounts and currencies, rate when applicable, accounts, date, description and notes. Wait for explicit approval. Transfers are internal ledger movements and do not pay recurring installments.",
      inputSchema: transferInput,
      annotations: draftAnnotations,
    },
    (input) =>
      respond(async () => {
        const parsed = transferSchema.safeParse({
          amount: input.sourceAmount,
          date: input.date,
          description: input.description,
          sourceAccountId: input.sourceAccountId,
          destinationAccountId: input.destinationAccountId,
          exchangeRate: input.clpPerUsd ?? "",
          notes: input.notes ?? "",
        });
        if (!parsed.success)
          throw new ConnectorError(parsed.error.issues[0].message);
        const {
          amount,
          date,
          description,
          sourceAccountId,
          destinationAccountId,
          notes,
          exchangeRate,
        } = parsed.data;
        if (input.sourceCurrency === "CLP") {
          if (
            !exchangeRate ||
            !decimal(exchangeRate).greaterThan(0) ||
            decimal(exchangeRate).greaterThanOrEqualTo("100000000")
          )
            throw new ConnectorError(
              "Enter the actual positive CLP-per-USD bank rate.",
            );
        } else if (exchangeRate) {
          throw new ConnectorError(
            "For a USD-to-USD transfer, omit the bank rate.",
          );
        }
        const preview = transferPreview.parse(
          await rpc("preview_transfer", {
            sourceAccountId,
            destinationAccountId,
            sourceAmount: decimal(amount).toFixed(),
            sourceCurrency: input.sourceCurrency,
            clpPerUsd: exchangeRate ? decimal(exchangeRate).toFixed() : "",
            date,
            description,
            notes,
          }),
        );
        return { ...preview, status: "awaiting_confirmation" };
      }),
  );

  server.registerTool(
    "cancel_movement",
    {
      title: "Discard an Orba income or transfer preview",
      description:
        "Cancel the pending income or transfer draft. Saved ledger records cannot be cancelled through this tool.",
      inputSchema: draftId,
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
    "confirm_movement",
    {
      title: "Save reviewed Orba income or transfer",
      description:
        "Only after the user separately confirms the exact latest income or transfer preview, copy its draftId and review unchanged. Saves just that approved movement. For an uncertain outcome retry the identical confirmation only.",
      inputSchema: draftId.extend({ review }),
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
