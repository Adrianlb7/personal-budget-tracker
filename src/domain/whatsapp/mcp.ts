import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";
import { join } from "node:path";

export const previewTools = {
  preview_expense: {
    title: "Expense",
    confirm: "confirm_expense",
    cancel: "cancel_expense",
  },
  preview_income: {
    title: "Income",
    confirm: "confirm_movement",
    cancel: "cancel_movement",
  },
  preview_transfer: {
    title: "Transfer",
    confirm: "confirm_movement",
    cancel: "cancel_movement",
  },
  preview_recurring_payment: {
    title: "Recurring payment",
    confirm: "confirm_recurring_payment",
    cancel: "cancel_recurring_payment",
  },
  preview_transaction_change: {
    title: "Transaction change",
    confirm: "confirm_management",
    cancel: "cancel_management",
  },
  preview_account_change: {
    title: "Account change",
    confirm: "confirm_management",
    cancel: "cancel_management",
  },
  preview_recurring_change: {
    title: "Commitment change",
    confirm: "confirm_management",
    cancel: "cancel_management",
  },
  preview_budget_change: {
    title: "Budget change",
    confirm: "confirm_management",
    cancel: "cancel_management",
  },
  preview_category_change: {
    title: "Category change",
    confirm: "confirm_management",
    cancel: "cancel_management",
  },
} as const;

export type PreviewTool = keyof typeof previewTools;
const readTools = [
  "expense_options",
  "movement_options",
  "recurring_payment_options",
  "list_accounts",
  "list_transactions",
  "list_categories",
  "list_recurring",
  "get_recurring_schedule",
  "get_budget",
  "get_financial_overview",
  "get_financial_report",
  "export_financial_data",
] as const;

const modelTools = new Set<string>([
  ...readTools,
  ...Object.keys(previewTools),
]);

export function isPreviewTool(name: string): name is PreviewTool {
  return Object.hasOwn(previewTools, name);
}

export function canModelCall(name: string) {
  return modelTools.has(name);
}

export interface OrbaTools {
  catalog: Tool[];
  call(name: string, args: Record<string, unknown>): Promise<CallToolResult>;
}

export async function connectOrbaTools(root: string) {
  const client = new Client({ name: "orba-whatsapp", version: "0.1.0" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--import", "tsx", join(root, "scripts/orba-mcp.ts")],
    cwd: root,
    stderr: "ignore",
  });
  try {
    await client.connect(transport);
    const catalog: Tool[] = [];
    let cursor: string | undefined;
    do {
      const page = await client.listTools(cursor ? { cursor } : {});
      catalog.push(...page.tools);
      cursor = page.nextCursor;
    } while (cursor);
    const expected = new Set([
      ...modelTools,
      ...Object.values(previewTools).flatMap(({ confirm, cancel }) => [
        confirm,
        cancel,
      ]),
    ]);
    for (const name of expected) {
      if (!catalog.some((tool) => tool.name === name)) {
        throw new Error(`Missing Orba MCP tool: ${name}`);
      }
    }
    return {
      catalog: catalog.filter((tool) => canModelCall(tool.name)),
      async call(name: string, args: Record<string, unknown>) {
        if (!expected.has(name)) throw new Error("Unsupported Orba tool");
        return (await client.callTool({
          name,
          arguments: args,
        })) as CallToolResult;
      },
      close: () => client.close(),
    } satisfies OrbaTools & { close(): Promise<void> };
  } catch (error) {
    await client.close().catch(() => undefined);
    throw error;
  }
}
