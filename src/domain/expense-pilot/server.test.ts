// @vitest-environment node
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { createExpenseDatabase } from "@/test/expense-database";
import { expenseRPC } from "./rpc";
import { createExpenseServer } from "./server";

const host = "https://fixture.supabase.co";
const publicKey = "sb_publishable_fixture";
const { mockReadKey } = vi.hoisted(() => ({ mockReadKey: vi.fn() }));
vi.mock("./keychain", () => ({
  readProject: () => ({ origin: host, anonKey: publicKey }),
  readKey: mockReadKey,
}));

function client() {
  return new Client({ name: "orba-pilot-test", version: "1.0.0" });
}

it("starts over stdio and advertises all Orba finance tools", async () => {
  const session = client();
  try {
    await session.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: ["--import", "tsx", "scripts/orba-mcp.ts"],
      }),
    );
    const { tools } = await session.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      "cancel_expense",
      "cancel_management",
      "cancel_movement",
      "cancel_recurring_payment",
      "confirm_expense",
      "confirm_management",
      "confirm_movement",
      "confirm_recurring_payment",
      "expense_options",
      "export_financial_data",
      "get_budget",
      "get_financial_overview",
      "get_financial_report",
      "get_recurring_schedule",
      "list_accounts",
      "list_categories",
      "list_recurring",
      "list_transactions",
      "movement_options",
      "preview_account_change",
      "preview_budget_change",
      "preview_category_change",
      "preview_expense",
      "preview_income",
      "preview_recurring_change",
      "preview_recurring_payment",
      "preview_transaction_change",
      "preview_transfer",
      "recurring_payment_options",
    ]);
    const readTools = tools.filter(
      (t) => t.name.startsWith("list_") || t.name.startsWith("get_"),
    );
    expect(readTools).toHaveLength(8);
    for (const tool of readTools) {
      expect(tool.annotations).toMatchObject({
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      });
    }
    expect(
      tools.find((t) => t.name === "confirm_expense")?.annotations,
    ).toMatchObject({
      idempotentHint: true,
      readOnlyHint: false,
      destructiveHint: true,
    });
    expect(
      tools.find((t) => t.name === "confirm_movement")?.annotations,
    ).toMatchObject({
      idempotentHint: true,
      readOnlyHint: false,
      destructiveHint: true,
    });
    expect(
      tools.find((t) => t.name === "confirm_recurring_payment")?.annotations,
    ).toMatchObject({
      idempotentHint: true,
      readOnlyHint: false,
      destructiveHint: true,
    });
    expect(
      tools.find((t) => t.name === "confirm_management")?.annotations,
    ).toMatchObject({
      idempotentHint: true,
      readOnlyHint: false,
      destructiveHint: true,
    });
    expect(
      tools.every((t) => t.inputSchema.additionalProperties === false),
    ).toBe(true);
  } finally {
    await session.close();
  }
}, 20000);

describe("expense tools through the Orba RPC", () => {
  let fixture: Awaited<ReturnType<typeof createExpenseDatabase>>;
  let session: Client;
  let loseReceipt = false;

  beforeAll(async () => {
    fixture = await createExpenseDatabase();
    const server = createExpenseServer(expenseRPC);
    const [front, back] = InMemoryTransport.createLinkedPair();
    await server.connect(back);
    session = client();
    await session.connect(front);
  }, 30000);

  beforeEach(async () => {
    await fixture.reset();
    mockReadKey.mockResolvedValue(fixture.key);
    loseReceipt = false;
    // Bridge the actual HTTP request to the migrated PostgreSQL test database.
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit) => {
        const headers = new Headers(init.headers);
        if (
          url !== host + "/rest/v1/rpc/expense_connector" ||
          init.method !== "POST" ||
          init.redirect !== "error" ||
          headers.get("apikey") !== publicKey ||
          headers.get("x-orba-key") !== fixture.key ||
          init.body?.toString().includes(fixture.key)
        )
          throw new Error("Unexpected connector request");
        const { p_action, p_input } = JSON.parse(String(init.body));
        let output;
        try {
          output = await fixture.rpc(p_action, p_input);
        } catch (error) {
          return Response.json(
            { message: (error as Error).message, details: fixture.key },
            { status: 400 },
          );
        }
        if (loseReceipt && p_action === "confirm") {
          loseReceipt = false;
          throw new Error("Test response dropped " + fixture.key);
        }
        return Response.json(output);
      }),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });
  afterAll(async () => {
    await session?.close();
    await fixture?.db.close();
  });

  async function call(name: string, args: Record<string, unknown> = {}) {
    return CallToolResultSchema.parse(
      await session.callTool({ name, arguments: args }),
    );
  }

  function lunch() {
    return {
      accountId: fixture.accountId,
      category: " dining ",
      description: " Lunch ",
      amount: "12,50",
      currency: "USD",
      date: "2026-12-17",
    };
  }

  it("reviews an exact expense, then recovers a lost receipt without posting twice", async () => {
    const { structuredContent: choices } = await call("expense_options");
    expect(choices).toMatchObject({
      accounts: [{ id: fixture.accountId, name: "Checking", type: "checking" }],
      categories: expect.arrayContaining(["Dining", "Groceries"]),
    });
    const { structuredContent: draft } = await call("preview_expense", lunch());
    expect(draft).toMatchObject({
      status: "awaiting_confirmation",
      review: {
        ...lunch(),
        amount: "12.5",
        accountName: "Checking",
        category: "Dining",
        description: "Lunch",
      },
    });
    expect(await fixture.asUser("select id from public.transactions")).toEqual(
      [],
    );
    const { draftId, review } = draft!;
    const mismatch = await call("confirm_expense", {
      draftId,
      review: { ...(review as object), amount: "15" },
    });
    expect(mismatch.isError).toBe(true);
    expect(JSON.stringify(mismatch)).not.toContain(fixture.key);
    expect(await fixture.asUser("select id from public.transactions")).toEqual(
      [],
    );
    loseReceipt = true;
    const lost = await call("confirm_expense", { draftId, review });
    expect(lost.isError).toBe(true);
    expect(JSON.stringify(lost)).toContain("Retry only the same confirmation");
    expect(JSON.stringify(lost)).not.toContain(fixture.key);
    const retry = await call("confirm_expense", { draftId, review });
    expect(retry.structuredContent).toMatchObject({
      status: "previously_saved",
      verified: true,
      review,
    });
    expect(
      await fixture.asUser("select id,amount from public.transaction_details"),
    ).toEqual([
      { id: retry.structuredContent?.transactionId, amount: "12.500000" },
    ]);
    expect(
      await fixture.asUser(
        "select current_balance from public.account_details",
      ),
    ).toEqual([{ current_balance: "87.50000000" }]);
  });

  it("rejects malformed or expanded requests before reading credentials", async () => {
    for (const invalid of [
      { amount: 1 },
      { amount: "0" },
      { amount: "0.0000001" },
      { amount: "1e5" },
      { category: " " },
      { description: "" },
      { type: "income" },
      { date: "2026-02-29" },
      { currency: "BTC" },
    ]) {
      expect(
        (await call("preview_expense", { ...lunch(), ...invalid })).isError,
      ).toBe(true);
    }
    expect(
      (await call("confirm_expense", { draftId: fixture.accountId })).isError,
    ).toBe(true);
    expect(mockReadKey).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("can cancel without saving, and surfaces revoked access safely", async () => {
    const { structuredContent: draft } = await call("preview_expense", lunch());
    const { draftId, review } = draft!;
    expect(
      (await call("cancel_expense", { draftId })).structuredContent,
    ).toEqual({ cancelled: true });
    expect((await call("confirm_expense", { draftId, review })).isError).toBe(
      true,
    );
    await fixture.manage("revoke");
    const denied = await call("expense_options");
    expect(denied.isError).toBe(true);
    expect(JSON.stringify(denied)).toContain("revoked");
    expect(JSON.stringify(denied)).not.toContain(fixture.key);
    expect(await fixture.asUser("select id from public.transactions")).toEqual(
      [],
    );
  });
});
