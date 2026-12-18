import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { format } from "date-fns";
import { z } from "zod";
import { accountTypes } from "@/domain/accounts/types";
import type { RecurringPaymentRPC } from "@/domain/expense-pilot/rpc";
import { respond } from "@/domain/expense-pilot/server";

const kind = z.enum(["subscription", "external_installment"]);
const method = z.enum(["external_expense", "savings_reimbursement"]);
const frequency = z.enum(["weekly", "monthly", "yearly"]);
const amount = z.string().regex(/^\d{1,14}(?:\.\d{1,6})?$/);
const installments = z.number().int().nonnegative().nullable();
const account = z.strictObject({
  id: z.uuid(),
  name: z.string(),
  type: z.enum(accountTypes),
  currency: z.literal("USD"),
});
const options = z.strictObject({
  accounts: z.array(account),
  commitments: z.array(
    z.strictObject({
      id: z.uuid(),
      name: z.string(),
      kind,
      amount,
      currency: z.literal("USD"),
      frequency,
      dueOn: z.iso.date(),
      installmentCount: installments,
      installmentsCompleted: installments,
      endsOn: z.iso.date().nullable(),
    }),
  ),
});

const payment = z
  .strictObject({
    commitmentId: z
      .uuid()
      .describe("Active plan ID from recurring_payment_options"),
    accountId: z.uuid().describe("Active USD payment account ID"),
    paidOn: z.iso.date().describe("Actual payment date on the local calendar"),
    paymentMethod: method.describe(
      "Subscriptions use external_expense; ask which route for installments",
    ),
    destinationAccountId: z
      .uuid()
      .optional()
      .describe(
        "Required USD savings destination for a reimbursement; omit for external payments",
      ),
  })
  .refine(
    (input) =>
      input.paymentMethod === "savings_reimbursement"
        ? input.destinationAccountId !== undefined &&
          input.accountId !== input.destinationAccountId
        : input.destinationAccountId === undefined,
    "Choose a different savings destination for a reimbursement only.",
  );

const review = z.strictObject({
  commitmentId: z.uuid(),
  commitmentName: z.string(),
  kind,
  description: z.string(),
  amount,
  currency: z.literal("USD"),
  dueOn: z.iso.date(),
  paidOn: z.iso.date(),
  frequency,
  paymentMethod: method,
  sourceAccountId: z.uuid(),
  sourceAccountName: z.string(),
  sourceAccountType: z.enum(accountTypes),
  destinationAccountId: z.uuid().nullable(),
  destinationAccountName: z.string().nullable(),
  destinationAccountType: z.literal("savings").nullable(),
  destinationAmount: amount.nullable(),
  destinationCurrency: z.literal("USD").nullable(),
  transactionType: z.enum(["expense", "transfer"]),
  category: z.enum(["Subscription", "Installment"]).nullable(),
  installmentsCompletedBefore: installments,
  installmentsCompletedAfter: installments,
  installmentCount: installments,
  endsOn: z.iso.date().nullable(),
  nextDueOnAfter: z.iso.date(),
  statusAfter: z.enum(["active", "completed"]),
});
const draft = z.strictObject({ draftId: z.uuid() });
const preview = draft.extend({
  review,
  expiresAt: z.iso.datetime({ offset: true }),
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

export function registerRecurringPaymentTools(
  server: McpServer,
  rpc: RecurringPaymentRPC,
) {
  server.registerTool(
    "recurring_payment_options",
    {
      title: "Find payable Orba recurring commitments and accounts",
      description:
        "List active payable USD subscriptions and installment plans, active USD accounts and today's local date. Resolve names, actual payment date and payment route. The amount comes from the plan; ask if the user's expected amount differs.",
      inputSchema: z.strictObject({}),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    () =>
      respond(async () => ({
        ...options.parse(await rpc("options", {})),
        today: format(new Date(), "yyyy-MM-dd"),
      })),
  );
  server.registerTool(
    "preview_recurring_payment",
    {
      title: "Preview an Orba recurring payment",
      description:
        "Prepare a payment against one existing subscription or installment using its configured amount. Ask which payment route for installments; savings reimbursements transfer to a different USD savings account. Show the exact review including date, plan, amount, payment method, both accounts when applicable, category and resulting due date/progress/status. Wait for separate explicit approval. Replaces any previous pending financial draft.",
      inputSchema: payment,
      annotations: draftAnnotations,
    },
    (input) =>
      respond(async () => ({
        ...preview.parse(
          await rpc("preview", {
            ...input,
            destinationAccountId: input.destinationAccountId ?? null,
          }),
        ),
        status: "awaiting_confirmation",
      })),
  );
  server.registerTool(
    "cancel_recurring_payment",
    {
      title: "Discard an Orba recurring payment preview",
      description:
        "Cancel a pending recurring payment preview without changing transactions or the commitment.",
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
    "confirm_recurring_payment",
    {
      title: "Save a reviewed Orba recurring payment",
      description:
        "Only after separate explicit user approval, copy the exact recurring payment draftId and review unchanged. Records the linked transaction and advances the commitment together. Retry only the identical confirmation if the result is uncertain.",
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
          ...(input.review.kind === "external_installment" &&
          input.review.statusAfter === "completed"
            ? {
                message:
                  "Congratulations, your installment plan is fully paid!",
              }
            : {}),
        };
      }, true),
  );
}
