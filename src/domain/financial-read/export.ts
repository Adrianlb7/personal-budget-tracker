import { randomUUID } from "node:crypto";
import { lstat, mkdir, open, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { financialExportPayload } from "@/lib/export/financial-payload";
import {
  ConnectorError,
  type FinancialExportRPC,
} from "@/domain/expense-pilot/rpc";
import { respond } from "@/domain/expense-pilot/server";
import {
  accountsResponse,
  transactionsResponse,
  recurringResponse,
  budgetResponse,
  categoriesResponse,
} from "./schemas";

const timestamps = { created_at: z.string(), updated_at: z.string() };
const icons = {
  icon_emoji: z.string().nullable(),
  has_custom_image: z.boolean(),
};
const exportSnapshot = z.strictObject({
  exported_at: z.iso.datetime({ offset: true }),
  accounts: z.array(
    accountsResponse.shape.accounts.element.extend({ ...timestamps, ...icons }),
  ),
  transactions: z.array(
    transactionsResponse.shape.transactions.element.extend({
      updated_at: z.string(),
      ...icons,
    }),
  ),
  recurring_commitments: z.array(
    recurringResponse.shape.commitments.element.extend({
      ...timestamps,
      ...icons,
    }),
  ),
  monthly_budgets: z.array(
    budgetResponse.shape.budgets.element
      .omit({ category_name: true })
      .extend(timestamps),
  ),
  categories: z.array(
    categoriesResponse.shape.categories.element.extend(timestamps),
  ),
});

export async function writePrivateExport(data: unknown, directory: string) {
  const snapshot = exportSnapshot.parse(data);
  const exportedAt = new Date(snapshot.exported_at).toISOString();
  const payload = financialExportPayload(
    {
      accounts: snapshot.accounts,
      transactions: snapshot.transactions,
      recurring: snapshot.recurring_commitments,
      budgets: snapshot.monthly_budgets,
      categories: snapshot.categories,
    },
    exportedAt,
  );
  const file = join(
    directory,
    `orba-data-${exportedAt.slice(0, 10)}-${randomUUID()}.json`,
  );
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    if (!(await lstat(directory)).isDirectory())
      throw new Error("Export directory unavailable");
    const handle = await open(file, "wx", 0o600);
    try {
      await handle.writeFile(JSON.stringify(payload, null, 2) + "\n", "utf8");
      await handle.sync();
    } catch (error) {
      await handle.close();
      await unlink(file);
      throw error;
    }
    await handle.close();
  } catch {
    throw new ConnectorError(
      "Could not write the private Orba export file. Check the Downloads/Orba folder.",
    );
  }
  return {
    path: file,
    exportedAt,
    accounts: snapshot.accounts.length,
    transactions: snapshot.transactions.length,
    recurringCommitments: snapshot.recurring_commitments.length,
    monthlyBudgets: snapshot.monthly_budgets.length,
    categories: snapshot.categories.length,
  };
}

export function registerFinancialExportTool(
  server: McpServer,
  rpc: FinancialExportRPC,
  directory = join(homedir(), "Downloads", "Orba"),
) {
  server.registerTool(
    "export_financial_data",
    {
      title: "Export all Orba financial history privately",
      description:
        "Create a complete, owner-scoped JSON file in Downloads/Orba on the paired Mac. Includes active and archived accounts, all transactions, installments and subscriptions, budgets and categories. Returns the private local file path and record counts. Use this when explicitly asked for an export.",
      inputSchema: z.strictObject({}),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: false,
      },
    },
    () =>
      respond(async () =>
        writePrivateExport(await rpc("snapshot", {}), directory),
      ),
  );
}
