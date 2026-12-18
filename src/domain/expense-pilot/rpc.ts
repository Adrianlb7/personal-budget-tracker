import { readKey, readProject } from "./keychain";

export type ExpenseRPC = (
  action: "options" | "preview" | "cancel" | "confirm",
  input: Record<string, unknown>,
) => Promise<unknown>;

export type FinancialReadRPC = (
  action:
    | "accounts"
    | "transactions"
    | "recurring"
    | "schedule"
    | "categories"
    | "budget"
    | "overview"
    | "report",
  input: Record<string, unknown>,
) => Promise<unknown>;

export type IncomeTransferRPC = (
  action:
    "options" | "preview_income" | "preview_transfer" | "cancel" | "confirm",
  input: Record<string, unknown>,
) => Promise<unknown>;

export type RecurringPaymentRPC = (
  action: "options" | "preview" | "cancel" | "confirm",
  input: Record<string, unknown>,
) => Promise<unknown>;

export type FinancialManagementRPC = (
  action: "preview" | "cancel" | "confirm",
  input: Record<string, unknown>,
) => Promise<unknown>;

export type FinancialExportRPC = (
  action: "snapshot",
  input: Record<string, unknown>,
) => Promise<unknown>;

// Only fixed messages may cross the stdio boundary. A PostgREST error can
// contain SQL, request context or other private data.
export class ConnectorError extends Error {}

const messages = new Map([
  [
    "Financial management access disabled",
    "Enable financial management access in Orba under Transactions → Codex.",
  ],
  [
    "Invalid management request",
    "Check the details for this financial operation and prepare a new preview.",
  ],
  [
    "Invalid management amount",
    "Enter an amount within Orba's supported decimal range.",
  ],
  [
    "Management record unavailable",
    "The requested record is unavailable. Look up the owned record using Orba's read tools.",
  ],
  [
    "Management account unavailable",
    "Choose an active account from list_accounts.",
  ],
  [
    "Account currency has history",
    "An account with financial history must retain its original currency.",
  ],
  [
    "Account has financial history",
    "Only accounts without transaction or commitment references can be deleted. Archive the account to retain its history.",
  ],
  ["Account is already archived", "The account is already archived."],
  ["Account is already active", "The account is already active."],
  [
    "Invalid installment progress",
    "Enter a valid total and completed installment count.",
  ],
  [
    "Invalid commitment status change",
    "Choose an action available for the commitment's current status.",
  ],
  [
    "Commitment has payment history",
    "This commitment has recorded payments. Cancel it to retain its history.",
  ],
  [
    "Category name already exists",
    "This category name already exists for the same transaction type.",
  ],
  [
    "Category has financial history",
    "The category is referenced by transactions, budgets or other categories. Archive it to retain its history.",
  ],
  ["Category is already archived", "This category is already archived."],
  ["Category is already active", "This category is already active."],
  [
    "Transaction ledger is inconsistent",
    "The transaction's existing ledger is inconsistent. Review the affected account and transaction details before making a correction.",
  ],
  [
    "Invalid transaction correction",
    "Choose a valid transaction correction using the existing transaction type and supported accounts.",
  ],
  [
    "Linked payment requires a choice",
    "This transaction is linked to a recurring payment. Ask whether to undo the latest payment and restore plan progress or delete only the transaction.",
  ],
  [
    "Only the latest recurring payment can be undone",
    "Automatic schedule restoration is available for the latest recorded payment. Review the plan before correcting an older payment.",
  ],
  [
    "Original recurring due date required",
    "For this older payment, specify the original due date to restore. Use the payment schedule and ask the user when uncertain.",
  ],
  [
    "Recurring plan changed after payment",
    "The recurring plan changed after the recorded payment. Review the current plan before correcting it.",
  ],
  [
    "Invalid restored due date",
    "The restored due date must advance to the current plan due date using its frequency.",
  ],
  [
    "Insufficient correction funds",
    "This correction would make an affected account's available balance insufficient.",
  ],
  [
    "Management operation already saved",
    "This operation was already saved. Cancellation cannot undo it.",
  ],
  [
    "Management verification failed",
    "Verification failed and the entire financial operation was rolled back.",
  ],
  [
    "Invalid expense connection",
    "Pair this Mac in Orba. Access may have expired or been revoked.",
  ],
  [
    "Invalid Orba connection",
    "Pair this Mac in Orba. Access may have expired or been revoked.",
  ],
  [
    "Financial read access disabled",
    "Enable financial read access in Orba under Transactions → Codex.",
  ],
  [
    "Income and transfer access disabled",
    "Enable income and transfer access in Orba under Transactions → Codex.",
  ],
  [
    "Recurring payment access disabled",
    "Enable recurring payment access in Orba under Transactions → Codex.",
  ],
  [
    "Invalid recurring payment request",
    "Check the recurring payment fields and prepare a new preview.",
  ],
  [
    "Recurring commitment unavailable",
    "Choose an active commitment with a payment remaining using recurring_payment_options.",
  ],
  [
    "Recurring payment account unavailable",
    "Choose an active USD payment account from recurring_payment_options.",
  ],
  [
    "Invalid recurring payment route",
    "Subscriptions use external payments. For an installment reimbursement, choose a different active USD savings account.",
  ],
  [
    "Insufficient recurring payment funds",
    "The recurring payment exceeds the selected account's available balance.",
  ],
  [
    "Recurring payment already saved",
    "This payment was already recorded. Cancellation cannot undo it.",
  ],
  [
    "Recurring payment verification failed",
    "The payment and balance verification failed. The recurring payment was rolled back.",
  ],
  [
    "Invalid movement request",
    "Check the income or transfer fields and prepare a new preview.",
  ],
  [
    "Movement account unavailable",
    "Choose an eligible active account from movement_options.",
  ],
  [
    "Unsupported transfer route",
    "Choose two different active USD accounts, or an active CLP account and a USD checking account with the bank rate.",
  ],
  [
    "Invalid bank rate",
    "Enter the actual positive CLP-per-USD bank rate, with up to six decimals.",
  ],
  [
    "Invalid converted amount",
    "The converted USD amount is outside Orba’s supported range.",
  ],
  [
    "Insufficient transfer funds",
    "The transfer exceeds the source account’s available balance.",
  ],
  [
    "Movement already saved",
    "This movement was already saved. Cancellation cannot undo it.",
  ],
  [
    "Movement verification failed",
    "The ledger verification failed. The income or transfer was rolled back.",
  ],
  [
    "Invalid financial read request",
    "Check the financial read filters and try again.",
  ],
  [
    "Expense account unavailable",
    "Choose an active USD account from expense_options.",
  ],
  ["Insufficient funds", "The expense exceeds the available balance."],
  [
    "Invalid expense request",
    "Check the expense fields and prepare a new preview.",
  ],
  [
    "Preview unavailable",
    "That preview is no longer available. Preview again and ask for confirmation.",
  ],
  [
    "Preview mismatch",
    "The details differ from the preview. Preview again and ask for confirmation.",
  ],
  [
    "Expense already saved",
    "This expense was already saved. Cancellation cannot undo it.",
  ],
  [
    "Expense verification failed",
    "The balance check failed. The expense was rolled back.",
  ],
]);

async function connectorRPC(
  endpoint:
    | "expense_connector"
    | "read_finances"
    | "income_transfer_connector"
    | "recurring_payment_connector"
    | "financial_management_connector"
    | "export_finances",
  action: string,
  input: Record<string, unknown>,
) {
  let project, key;
  try {
    project = readProject();
    key = await readKey(project.origin);
  } catch {
    throw new ConnectorError(
      "Check Orba’s .env.local and pair this Mac via Transactions → Codex.",
    );
  }
  const { origin, anonKey } = project;
  const response = await fetch(`${origin}/rest/v1/rpc/${endpoint}`, {
    method: "POST",
    redirect: "error",
    cache: "no-store",
    signal: AbortSignal.timeout(15000),
    headers: {
      "Content-Type": "application/json",
      apikey: anonKey,
      ...(anonKey.startsWith("eyJ")
        ? { Authorization: `Bearer ${anonKey}` }
        : {}),
      "x-orba-key": key,
    },
    body: JSON.stringify({ p_action: action, p_input: input }),
  });
  const result = await response.json();
  if (response.ok) return result;
  if (result?.code === "PGRST202")
    throw new ConnectorError(
      {
        read_finances:
          "Apply Orba’s Phase 21 financial read migration in Supabase.",
        income_transfer_connector:
          "Apply Orba’s Phase 22 income and transfer migration in Supabase.",
        recurring_payment_connector:
          "Apply Orba’s Phase 23 recurring payment migration in Supabase.",
        financial_management_connector:
          "Apply Orba’s Phase 24–27 financial management migration in Supabase.",
        export_finances:
          "Apply Orba’s Phase 28 financial export migration in Supabase.",
        expense_connector:
          "Apply Orba’s expense connector migration before pairing.",
      }[endpoint],
    );
  if (
    endpoint === "income_transfer_connector" &&
    typeof result?.message === "string" &&
    result.message.startsWith("Insufficient funds")
  ) {
    throw new ConnectorError(
      "The transfer exceeds the source account’s available balance.",
    );
  }
  const message = messages.get(result?.message);
  if (message) throw new ConnectorError(message);
  throw new Error("Orba request failed");
}

export const expenseRPC: ExpenseRPC = (action, input) =>
  connectorRPC("expense_connector", action, input);

export const financialReadRPC: FinancialReadRPC = (action, input) =>
  connectorRPC("read_finances", action, input);

export const incomeTransferRPC: IncomeTransferRPC = (action, input) =>
  connectorRPC("income_transfer_connector", action, input);

export const recurringPaymentRPC: RecurringPaymentRPC = (action, input) =>
  connectorRPC("recurring_payment_connector", action, input);

export const financialManagementRPC: FinancialManagementRPC = (action, input) =>
  connectorRPC("financial_management_connector", action, input);

export const financialExportRPC: FinancialExportRPC = (action, input) =>
  connectorRPC("export_finances", action, input);
