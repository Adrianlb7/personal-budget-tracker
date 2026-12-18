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

// Only fixed messages may cross the stdio boundary. A PostgREST error can
// contain SQL, request context or other private data.
export class ConnectorError extends Error {}

const messages = new Map([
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
  endpoint: "expense_connector" | "read_finances" | "income_transfer_connector",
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
      endpoint === "read_finances"
        ? "Apply Orba’s Phase 21 financial read migration in Supabase."
        : endpoint === "income_transfer_connector"
          ? "Apply Orba’s Phase 22 income and transfer migration in Supabase."
          : "Apply Orba’s expense connector migration before pairing.",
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
