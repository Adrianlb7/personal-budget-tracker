// @vitest-environment node
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { createExpenseDatabase } from "@/test/expense-database";
import { expenseRPC, incomeTransferRPC } from "@/domain/expense-pilot/rpc";
import { createExpenseServer } from "@/domain/expense-pilot/server";
import {
  calculateTransactionTotals,
  type FinancialEntry,
} from "@/domain/transactions/calculations";
import { decimal } from "@/lib/money/decimal";
import { registerIncomeTransferTools } from "./server";

const origin = "https://fixture.supabase.co";
const publicKey = "sb_publishable_fixture";
const { mockReadKey } = vi.hoisted(() => ({ mockReadKey: vi.fn() }));
vi.mock("@/domain/expense-pilot/keychain", () => ({
  readProject: () => ({ origin, anonKey: publicKey }),
  readKey: mockReadKey,
}));

type Fixture = Awaited<ReturnType<typeof createExpenseDatabase>>;
type Preview = {
  draftId: string;
  review: Record<string, unknown>;
  expiresAt: string;
};
type Receipt = { transactionId: string; verified: boolean; replayed: boolean };
let f: Fixture;
let ids: Awaited<ReturnType<typeof seedAccounts>>;
let client: Client;
let loseReceipt = false;

beforeAll(async () => {
  f = await createExpenseDatabase();
  expect(await f.manageMovements(null)).toEqual({ enabled: false });
  const server = createExpenseServer(expenseRPC);
  registerIncomeTransferTools(server, incomeTransferRPC);
  const [front, back] = InMemoryTransport.createLinkedPair();
  await server.connect(back);
  client = new Client({ name: "orba-movement-test", version: "1.0.0" });
  await client.connect(front);
}, 30_000);

beforeEach(async () => {
  await f.reset();
  ids = await seedAccounts(f);
  await f.manageMovements(true);
  mockReadKey.mockResolvedValue(f.key);
  loseReceipt = false;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      const headers = new Headers(init.headers);
      const expense = url === origin + "/rest/v1/rpc/expense_connector";
      if (
        (!expense &&
          url !== origin + "/rest/v1/rpc/income_transfer_connector") ||
        init.method !== "POST" ||
        init.cache !== "no-store" ||
        init.redirect !== "error" ||
        headers.get("apikey") !== publicKey ||
        headers.get("x-orba-key") !== f.key ||
        String(init.body).includes(f.key)
      ) {
        throw new Error("Unexpected connector request");
      }
      const { p_action, p_input } = JSON.parse(String(init.body));
      let result: unknown;
      try {
        result = await (expense ? f.rpc : f.movementRpc)(p_action, p_input);
      } catch (error) {
        return Response.json(
          { message: (error as Error).message, detail: f.key },
          { status: 400 },
        );
      }
      if (loseReceipt && p_action === "confirm") {
        loseReceipt = false;
        throw new Error("Fixture response lost " + f.key);
      }
      return Response.json(result);
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});
afterAll(async () => {
  await client?.close();
  await f?.db.close();
});

const income = (overrides: Record<string, unknown> = {}) => ({
  accountId: f.accountId,
  amount: "850.410001",
  currency: "USD",
  category: "Salary",
  date: "2026-12-18",
  description: "December salary",
  notes: "Paid today",
  ...overrides,
});
const transfer = (overrides: Record<string, unknown> = {}) => ({
  sourceAccountId: f.accountId,
  sourceCurrency: "USD",
  sourceAmount: "12.500001",
  destinationAccountId: ids.savings,
  clpPerUsd: "",
  date: "2026-12-18",
  description: "Move to savings",
  notes: "Internal movement",
  ...overrides,
});
const previewIncome = (overrides?: Record<string, unknown>) =>
  f.movementRpc<Preview>("preview_income", income(overrides));
const previewTransfer = (overrides?: Record<string, unknown>) =>
  f.movementRpc<Preview>("preview_transfer", transfer(overrides));
const confirm = ({ draftId, review }: Preview, key = f.key) =>
  f.movementRpc<Receipt>("confirm", { draftId, review }, key);

async function expensePreview() {
  const { draftId, expiresAt, ...review } = await f.rpc<
    Record<string, unknown> & { draftId: string; expiresAt: string }
  >("preview", {
    accountId: f.accountId,
    amount: "1",
    currency: "USD",
    category: "Dining",
    date: "2026-12-18",
    description: "Pending expense",
  });
  expect(expiresAt).toEqual(expect.any(String));
  return { draftId, review };
}

async function balance(accountId: string) {
  const [row] = await f.asUser<{ current_balance: string }>(
    "select current_balance from public.account_details where id = $1",
    [accountId],
  );
  return decimal(row.current_balance).toFixed();
}
async function ledgerCount() {
  const [{ count }] = await f.asUser<{ count: number }>(
    "select count(*)::integer as count from public.transactions",
  );
  return count;
}
async function expectEmptyLedger() {
  expect(await ledgerCount()).toBe(0);
  expect(await f.asUser("select id from public.transaction_lines")).toEqual([]);
}
async function call(name: string, args: Record<string, unknown> = {}) {
  return CallToolResultSchema.parse(
    await client.callTool({ name, arguments: args }),
  );
}
async function successful(name: string, args: Record<string, unknown> = {}) {
  const result = await call(name, args);
  expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
  expect(result.structuredContent).toBeDefined();
  return result.structuredContent!;
}

describe("grant security and draft lifecycle", () => {
  it("requires an independent opt-in and protects private rows and functions", async () => {
    const expiry = await f.manage("status");
    await f.manageRead(true);
    await f.manageMovements(false);
    expect(await f.manageMovements(null)).toEqual({ enabled: false });
    for (const [action, input] of [
      ["options", {}],
      ["preview_income", income()],
      ["preview_transfer", transfer()],
      ["confirm", { draftId: randomUUID(), review: {} }],
      ["cancel", { draftId: randomUUID() }],
    ] as const) {
      await expect(f.movementRpc(action, input)).rejects.toThrow(
        "Income and transfer access disabled",
      );
    }
    expect(await f.rpc("options")).toHaveProperty("categories");
    expect(await f.readRpc("accounts")).toHaveProperty("accounts");
    await expect(
      f.db.transaction(async (tx) => {
        await tx.exec("set local role anon");
        await tx.query("select public.manage_income_transfer_access(true)");
      }),
    ).rejects.toMatchObject({ code: "42501" });
    await expect(
      f.asUser("select * from orba_private.movement_drafts"),
    ).rejects.toMatchObject({ code: "42501" });
    await expect(
      f.asUser("select public.income_transfer_connector('options','{}')"),
    ).rejects.toMatchObject({ code: "42501" });
    const { rows } = await f.db.query(`
      select relrowsecurity, has_table_privilege('anon', oid, 'SELECT, INSERT, UPDATE, DELETE') as exposed
      from pg_class where oid = 'orba_private.movement_drafts'::regclass
    `);
    expect(rows).toEqual([{ relrowsecurity: true, exposed: false }]);
    expect(await f.manageMovements(true)).toEqual({ enabled: true });
    expect(await f.manage("status")).toEqual(expiry);
    expect(await f.manageRead(null)).toEqual({ enabled: true });
    for (const key of ["", f.fingerprint, randomBytes(32).toString("hex")]) {
      await expect(f.movementRpc("options", {}, key)).rejects.toThrow(
        "Invalid Orba connection",
      );
    }
    await expectEmptyLedger();
  });

  it("lists only eligible owned accounts and active income categories", async () => {
    const data = await f.movementRpc<{
      accounts: { id: string }[];
      incomeCategories: string[];
    }>("options");
    expect(data.accounts.map((a) => a.id).sort()).toEqual(
      [f.accountId, ids.savings, ids.clp, ids.cash, ids.debt].sort(),
    );
    expect(data.incomeCategories).toEqual(["Salary"]);
    expect(JSON.stringify(data)).not.toContain("balance");
    expect(JSON.stringify(data)).not.toContain(ids.otherAccount);
    for (const accountId of [
      ids.btc,
      ids.clp,
      ids.archived,
      ids.otherAccount,
    ]) {
      await expect(previewIncome({ accountId })).rejects.toThrow(
        "Movement account unavailable",
      );
    }
  });

  it("binds drafts to the approving owner and grant", async () => {
    const otherKey = randomBytes(32).toString("hex");
    await f.manage(
      "pair",
      createHash("sha256").update(otherKey).digest("hex"),
      ids.otherOwner,
    );
    expect(await f.manageMovements(null, ids.otherOwner)).toEqual({
      enabled: false,
    });
    await f.manageMovements(true, ids.otherOwner);
    const draft = await previewIncome();
    await expect(confirm(draft, otherKey)).rejects.toThrow(
      "Preview unavailable",
    );
    await expect(
      f.movementRpc("cancel", { draftId: draft.draftId }, otherKey),
    ).rejects.toThrow("Preview unavailable");
    await expect(
      f.movementRpc("preview_income", income(), otherKey),
    ).rejects.toThrow("Movement account unavailable");
    await f.manageMovements(false, ids.otherOwner);
    expect(await f.manageMovements(null)).toEqual({ enabled: true });
    await expectEmptyLedger();
    expect(await confirm(draft)).toMatchObject({ verified: true });
    expect(
      await f.asUser("select id from public.transactions", [], ids.otherOwner),
    ).toEqual([]);
  });

  it("supersedes pending drafts across expense, income and transfer", async () => {
    const oldExpense = await expensePreview();
    const firstIncome = await previewIncome();
    await expect(f.rpc("confirm", oldExpense)).rejects.toThrow(
      "Preview unavailable",
    );
    const pendingTransfer = await previewTransfer();
    await expect(confirm(firstIncome)).rejects.toThrow("Preview unavailable");
    const nextExpense = await expensePreview();
    await expect(confirm(pendingTransfer)).rejects.toThrow(
      "Preview unavailable",
    );
    const nextIncome = await previewIncome();
    await expect(
      f.rpc("cancel", { draftId: nextExpense.draftId }),
    ).rejects.toThrow("Preview unavailable");
    expect(
      await f.movementRpc("cancel", { draftId: nextIncome.draftId }),
    ).toEqual({ cancelled: true });
    await expect(confirm(nextIncome)).rejects.toThrow("Preview unavailable");
    await expectEmptyLedger();
  });

  it("requires an identical review and rejects a stale or cancelled preview", async () => {
    const draft = await previewTransfer();
    for (const field of Object.keys(draft.review)) {
      await expect(
        confirm({ ...draft, review: { ...draft.review, [field]: "changed" } }),
      ).rejects.toThrow("Preview mismatch");
    }
    await expect(confirm({ ...draft, draftId: randomUUID() })).rejects.toThrow(
      "Preview unavailable",
    );
    await expect(
      f.movementRpc("confirm", {
        draftId: draft.draftId,
        review: draft.review,
        owner: ids.otherOwner,
      }),
    ).rejects.toThrow("Invalid movement request");
    await f.db.exec(
      "update orba_private.movement_drafts set expires_at=now()-interval '1 second'",
    );
    await expect(confirm(draft)).rejects.toThrow("Preview unavailable");
    await f.movementRpc("cancel", { draftId: draft.draftId });
    await expectEmptyLedger();
  });

  it("disabling a permission cancels pending drafts and revocation clears all movement receipts", async () => {
    const first = await previewIncome();
    const saved = await confirm(first);
    const pending = await previewTransfer();
    await f.manageMovements(false);
    await expect(confirm(pending)).rejects.toThrow(
      "Income and transfer access disabled",
    );
    await f.manageMovements(true);
    await expect(confirm(pending)).rejects.toThrow("Preview unavailable");
    expect(await confirm(first)).toMatchObject({
      transactionId: saved.transactionId,
      replayed: true,
    });
    await f.manage("revoke");
    await expect(confirm(first)).rejects.toThrow("Invalid Orba connection");
    expect(
      (await f.db.query("select id from orba_private.movement_drafts")).rows,
    ).toEqual([]);
    expect(await ledgerCount()).toBe(1);
    expect(await f.manageMovements(null)).toEqual({ enabled: false });
  });

  it("denies all actions after the grant expires", async () => {
    const draft = await previewIncome();
    await f.db.exec(
      "update orba_private.expense_grants set expires_at=now()-interval '1 second'",
    );
    await expect(f.movementRpc("options")).rejects.toThrow(
      "Invalid Orba connection",
    );
    await expect(previewIncome()).rejects.toThrow("Invalid Orba connection");
    await expect(previewTransfer()).rejects.toThrow("Invalid Orba connection");
    await expect(confirm(draft)).rejects.toThrow("Invalid Orba connection");
    await expect(
      f.movementRpc("cancel", { draftId: draft.draftId }),
    ).rejects.toThrow("Invalid Orba connection");
    await expect(f.manageMovements(true)).rejects.toThrow(
      "Active Orba connection required",
    );
    await expectEmptyLedger();
  });
});

describe("income and transfer ledger", () => {
  it("records income once with the precise amount, category and notes", async () => {
    const draft = await previewIncome({ category: "salary" });
    expect(draft.review).toEqual({
      ...income(),
      type: "income",
      accountName: "Checking",
    });
    expect(await balance(f.accountId)).toBe("100");
    await expectEmptyLedger();
    const [saved, retry] = await Promise.all([confirm(draft), confirm(draft)]);
    expect(saved).toMatchObject({ verified: true, replayed: false });
    expect(retry).toMatchObject({
      transactionId: saved.transactionId,
      verified: true,
      replayed: true,
    });
    expect(await ledgerCount()).toBe(1);
    expect(await balance(f.accountId)).toBe("950.410001");
    expect(
      await f.asUser(`
      select id,type,description,date::text,notes,amount,currency,category_name,direction
        from public.transaction_details
    `),
    ).toEqual([
      {
        id: saved.transactionId,
        type: "income",
        description: "December salary",
        date: "2026-12-18",
        notes: "Paid today",
        amount: "850.410001",
        currency: "USD",
        category_name: "Salary",
        direction: "inflow",
      },
    ]);
    expect(
      await f.asUser(
        "select count(*)::integer as count from public.transaction_lines",
      ),
    ).toEqual([{ count: 1 }]);
    expect(
      calculateTransactionTotals(
        await f.asUser<FinancialEntry>(
          "select amount,type from public.transaction_details",
        ),
      ),
    ).toEqual({ income: "850.410001", expense: "0" });
    await expect(
      f.movementRpc("cancel", { draftId: draft.draftId }),
    ).rejects.toThrow("Movement already saved");
    // An edited or deleted ledger entry still has its original confirmation receipt.
    await f.asUser("select public.delete_financial_transaction($1)", [
      saved.transactionId,
    ]);
    expect(await confirm(draft)).toMatchObject({
      transactionId: saved.transactionId,
      replayed: true,
    });
    await expectEmptyLedger();
  });

  it("only creates or restores a category on confirmed income", async () => {
    const draft = await previewIncome({ category: "  Gift Bonus " });
    expect(draft.review.category).toBe("Gift Bonus");
    const category = () =>
      f.asUser("select id from public.categories where name = 'Gift Bonus'");
    expect(await category()).toEqual([]);
    await f.movementRpc("cancel", { draftId: draft.draftId });
    expect(await category()).toEqual([]);
    await confirm(await previewIncome({ category: "Gift Bonus" }));
    expect(await category()).toHaveLength(1);
    const archived = await previewIncome({ category: "old paycheck" });
    expect(archived.review.category).toBe("Old Paycheck");
    expect(
      await f.asUser(
        "select name from public.categories where name='Old Paycheck' and archived_at is not null",
      ),
    ).toEqual([{ name: "Old Paycheck" }]);
    await confirm(archived);
    expect(
      await f.asUser(
        "select archived_at from public.categories where name='Old Paycheck'",
      ),
    ).toEqual([{ archived_at: null }]);
    expect(await ledgerCount()).toBe(2);
  });

  it("transfers USD with one header, two equal lines and no change to cash flow or net worth", async () => {
    const draft = await previewTransfer();
    expect(draft.review).toMatchObject({
      type: "transfer",
      sourceAccountName: "Checking",
      sourceCurrency: "USD",
      sourceAmount: "12.500001",
      destinationAccountName: "Savings",
      destinationCurrency: "USD",
      destinationAmount: "12.500001",
      clpPerUsd: null,
    });
    await expectEmptyLedger();
    expect(await balance(f.accountId)).toBe("100");
    expect(await balance(ids.savings)).toBe("40.1");
    const saved = await confirm(draft);
    expect(await confirm(draft)).toMatchObject({
      transactionId: saved.transactionId,
      replayed: true,
    });
    expect(await balance(f.accountId)).toBe("87.499999");
    expect(await balance(ids.savings)).toBe("52.600001");
    expect(await ledgerCount()).toBe(1);
    expect(
      await f.asUser(`
      select account_id,direction,amount::text,currency,category_id from public.transaction_lines order by direction desc
    `),
    ).toEqual([
      {
        account_id: f.accountId,
        direction: "outflow",
        amount: "12.500001",
        currency: "USD",
        category_id: null,
      },
      {
        account_id: ids.savings,
        direction: "inflow",
        amount: "12.500001",
        currency: "USD",
        category_id: null,
      },
    ]);
    expect(
      calculateTransactionTotals(
        await f.asUser<FinancialEntry>(
          "select amount,type from public.transaction_details",
        ),
      ),
    ).toEqual({ income: "0", expense: "0" });
    await f.manageRead(true);
    expect(await f.readRpc("transactions", { limit: 1 })).toMatchObject({
      totalCount: 1,
      totalsByCurrency: [
        { currency: "USD", count: 1, income: "0", expense: "0" },
      ],
      transactions: [
        expect.objectContaining({
          type: "transfer",
          destination_amount: "12.500001",
          category_id: null,
        }),
      ],
    });
  });

  it("preserves both legs of a CLP to USD transfer and its exact bank-rate metadata", async () => {
    const draft = await previewTransfer({
      sourceAccountId: ids.clp,
      sourceCurrency: "CLP",
      sourceAmount: "90000",
      destinationAccountId: f.accountId,
      clpPerUsd: "900",
      description: "Convert pesos",
    });
    expect(draft.review).toMatchObject({
      sourceCurrency: "CLP",
      sourceAmount: "90000",
      destinationCurrency: "USD",
      destinationAmount: "100",
      clpPerUsd: "900",
    });
    await confirm(draft);
    expect(await balance(ids.clp)).toBe("10000");
    expect(await balance(f.accountId)).toBe("200");
    expect(
      await f.asUser(`
      select direction,amount::text,currency,fx_rate_to_base::text,fx_rate_source,fx_rate_date::text
      from public.transaction_lines order by direction desc
    `),
    ).toEqual([
      {
        direction: "outflow",
        amount: "90000.000000",
        currency: "CLP",
        fx_rate_to_base: "900.000000000000",
        fx_rate_source: "manual_bank_rate",
        fx_rate_date: "2026-12-18",
      },
      {
        direction: "inflow",
        amount: "100.000000",
        currency: "USD",
        fx_rate_to_base: "1.000000000000",
        fx_rate_source: "manual_bank_rate",
        fx_rate_date: "2026-12-18",
      },
    ]);
    expect(await f.asUser("select metadata from public.transactions")).toEqual([
      {
        metadata: {
          fx_pair: "CLP/USD",
          clp_per_usd: 900,
          fx_source: "manual_bank_rate",
        },
      },
    ]);
    // The database's numeric round (the same as the web transfer RPC) owns
    // even the half-micro-dollar conversion case.
    const tie = await previewTransfer({
      sourceAccountId: ids.clp,
      sourceCurrency: "CLP",
      sourceAmount: "1.000001",
      destinationAccountId: f.accountId,
      clpPerUsd: "2",
    });
    expect(tie.review.destinationAmount).toBe("0.500001");
    await confirm(tie);
    expect(await balance(f.accountId)).toBe("200.500001");
    expect(await balance(ids.clp)).toBe("9998.999999");
    await f.manageRead(true);
    expect(await f.readRpc("transactions", { type: "transfer" })).toMatchObject(
      {
        totalCount: 2,
        totalsByCurrency: [
          { currency: "CLP", count: 2, income: "0", expense: "0" },
        ],
      },
    );
  });

  it("checks the source balance at confirmation and allows the exact remaining balance", async () => {
    const draft = await previewTransfer({ sourceAmount: "100" });
    await f.asUser(
      "update public.accounts set opening_balance=99.99 where id=$1",
      [f.accountId],
    );
    await expect(confirm(draft)).rejects.toThrow("Insufficient transfer funds");
    expect(await balance(ids.savings)).toBe("40.1");
    await expectEmptyLedger();
    await confirm(await previewTransfer({ sourceAmount: "99.99" }));
    expect(await balance(f.accountId)).toBe("0");
    expect(await balance(ids.savings)).toBe("140.09");
  });

  it("blocks an unaffordable CLP conversion and preserves existing credit/debt behavior", async () => {
    const conversion = await previewTransfer({
      sourceAccountId: ids.clp,
      sourceCurrency: "CLP",
      sourceAmount: "100001",
      destinationAccountId: f.accountId,
      clpPerUsd: "900",
    });
    await expect(confirm(conversion)).rejects.toThrow(
      "Insufficient transfer funds",
    );
    expect(await balance(ids.clp)).toBe("100000");
    expect(await balance(f.accountId)).toBe("100");
    await expectEmptyLedger();
    await confirm(
      await previewTransfer({
        sourceAccountId: ids.debt,
        destinationAccountId: ids.cash,
        sourceAmount: "1.01",
      }),
    );
    expect(await balance(ids.debt)).toBe("-26.01");
    expect(await balance(ids.cash)).toBe("1.01");
  });

  it.each([
    [
      "source name",
      "update public.accounts set name='Changed' where id=$1",
      "source",
      "Preview unavailable",
    ],
    [
      "destination type",
      "update public.accounts set type='cash' where id=$1",
      "destination",
      "Preview unavailable",
    ],
    [
      "destination currency",
      "update public.accounts set currency='CLP' where id=$1",
      "destination",
      "Movement account unavailable",
    ],
    [
      "source archived",
      "update public.accounts set archived_at=now() where id=$1",
      "source",
      "Movement account unavailable",
    ],
  ])(
    "rejects a transfer after changing the %s",
    async (_case, sql, account, error) => {
      const draft = await previewTransfer();
      await f.asUser(sql, [account === "source" ? f.accountId : ids.savings]);
      await expect(confirm(draft)).rejects.toThrow(error);
      await expectEmptyLedger();
    },
  );

  it("rejects an income preview if its existing category changes", async () => {
    const draft = await previewIncome();
    await f.asUser(
      "update public.categories set name='Other salary' where name='Salary'",
    );
    await expect(confirm(draft)).rejects.toThrow("Preview unavailable");
    await expectEmptyLedger();
  });

  it("rejects unsupported currencies, routes, amounts, missing rates and expanded requests", async () => {
    for (const values of [
      { sourceAccountId: ids.btc, sourceCurrency: "BTC" },
      { destinationAccountId: ids.clp },
      { destinationAccountId: ids.btc },
      { destinationAccountId: ids.archived },
      { destinationAccountId: ids.otherAccount },
      { destinationAccountId: f.accountId },
      { sourceAccountId: ids.clp, sourceCurrency: "CLP", clpPerUsd: "900" },
      { clpPerUsd: "900" },
      { sourceAmount: "0" },
      { sourceAmount: "-1" },
      { sourceAmount: "1.0000001" },
      { sourceAmount: 10 },
      {
        sourceCurrency: "CLP",
        sourceAccountId: ids.clp,
        destinationAccountId: f.accountId,
        clpPerUsd: "",
      },
      {
        sourceCurrency: "CLP",
        sourceAccountId: ids.clp,
        destinationAccountId: f.accountId,
        clpPerUsd: "0",
      },
      {
        sourceCurrency: "CLP",
        sourceAccountId: ids.clp,
        destinationAccountId: f.accountId,
        clpPerUsd: "100000000",
      },
      {
        sourceCurrency: "CLP",
        sourceAccountId: ids.clp,
        destinationAccountId: f.accountId,
        clpPerUsd: "99999999",
        sourceAmount: "0.000001",
      },
      {
        sourceCurrency: "CLP",
        sourceAccountId: ids.clp,
        destinationAccountId: f.accountId,
        clpPerUsd: "0.000001",
        sourceAmount: "99999999999999",
      },
      { type: "expense" },
      { user_id: ids.otherOwner },
    ]) {
      await expect(previewTransfer(values)).rejects.toThrow();
    }
    for (const values of [
      { amount: "0" },
      { amount: -100 },
      { date: "2026-02-30" },
      { currency: "CLP" },
      { category: " " },
      { description: "" },
      { user_id: ids.otherOwner },
    ]) {
      await expect(previewIncome(values)).rejects.toThrow();
    }
    await expect(f.movementRpc("delete", {})).rejects.toThrow(
      "Invalid movement request",
    );
    await expectEmptyLedger();
  });

  it("rolls back the entire transfer and allows retry when a ledger verification fails", async () => {
    const draft = await previewTransfer();
    await f.db.exec(`
      create function public.bad_destination() returns trigger language plpgsql as $$
      begin if new.direction = 'inflow' then new.amount := new.amount + 0.01; end if;
        return new;
      end; $$;
      create trigger bad_destination before insert on public.transaction_lines
        for each row execute function public.bad_destination();
    `);
    try {
      await expect(confirm(draft)).rejects.toThrow(
        "Movement verification failed",
      );
      await expectEmptyLedger();
      expect(await balance(f.accountId)).toBe("100");
      expect(await balance(ids.savings)).toBe("40.1");
    } finally {
      await f.db.exec("drop function public.bad_destination() cascade");
    }
    expect(await confirm(draft)).toMatchObject({
      verified: true,
      replayed: false,
    });
    expect(await ledgerCount()).toBe(1);
  });

  it("rolls back the new income category if an income verification fails", async () => {
    const draft = await previewIncome({ category: "One-time bonus" });
    await f.db.exec(`
      create function public.bad_income_amount() returns trigger language plpgsql as $$
      begin if new.direction = 'inflow' then new.amount := new.amount + 1; end if;
        return new;
      end; $$;
      create trigger bad_income_amount before insert on public.transaction_lines
        for each row execute function public.bad_income_amount();
    `);
    try {
      await expect(confirm(draft)).rejects.toThrow(
        "Movement verification failed",
      );
      await expectEmptyLedger();
      expect(
        await f.asUser(
          "select id from public.categories where name='One-time bonus'",
        ),
      ).toEqual([]);
      expect(await balance(f.accountId)).toBe("100");
    } finally {
      await f.db.exec("drop function public.bad_income_amount() cascade");
    }
    expect(await confirm(draft)).toMatchObject({
      verified: true,
      replayed: false,
    });
    expect(
      await f.asUser(
        "select id from public.categories where name='One-time bonus'",
      ),
    ).toHaveLength(1);
  });
});

describe("MCP income and transfer tools", () => {
  it("normalizes income, presents the actual review and retries an uncertain save exactly once", async () => {
    expect(await successful("movement_options")).toMatchObject({
      incomeCategories: expect.arrayContaining(["Salary", "Freelance"]),
      accounts: expect.arrayContaining([
        expect.objectContaining({
          id: f.accountId,
          currency: "USD",
          name: "Checking",
        }),
        expect.objectContaining({ id: ids.clp, currency: "CLP" }),
      ]),
    });
    const result = await successful(
      "preview_income",
      income({
        amount: "850,41",
        description: " December salary ",
        category: " salary ",
        notes: " Note ",
      }),
    );
    expect(result).toMatchObject({
      status: "awaiting_confirmation",
      review: {
        type: "income",
        amount: "850.41",
        currency: "USD",
        accountId: f.accountId,
        category: "Salary",
        description: "December salary",
        notes: "Note",
      },
    });
    await expectEmptyLedger();
    const { draftId, review } = result;
    loseReceipt = true;
    const lost = await call("confirm_movement", { draftId, review });
    expect(lost.isError).toBe(true);
    expect(JSON.stringify(lost)).toContain("Retry only the same confirmation");
    expect(JSON.stringify(lost)).not.toContain(f.key);
    expect(
      await successful("confirm_movement", { draftId, review }),
    ).toMatchObject({
      review,
      verified: true,
      replayed: true,
      status: "previously_saved",
    });
    expect(await ledgerCount()).toBe(1);
    expect(await balance(f.accountId)).toBe("950.41");
  });

  it("previews an exact bank conversion and supports replacement and cancellation", async () => {
    const first = await successful(
      "preview_transfer",
      transfer({
        sourceAccountId: ids.clp,
        sourceCurrency: "CLP",
        destinationAccountId: f.accountId,
        sourceAmount: "90000",
        clpPerUsd: "900,0",
      }),
    );
    expect(first).toMatchObject({
      status: "awaiting_confirmation",
      review: {
        type: "transfer",
        sourceCurrency: "CLP",
        sourceAmount: "90000",
        clpPerUsd: "900",
        destinationCurrency: "USD",
        destinationAmount: "100",
      },
    });
    const replacement = await successful(
      "preview_transfer",
      transfer({ sourceAmount: "5,25" }),
    );
    expect(
      (
        await call("confirm_movement", {
          draftId: first.draftId,
          review: first.review,
        })
      ).isError,
    ).toBe(true);
    expect(
      await successful("cancel_movement", { draftId: replacement.draftId }),
    ).toEqual({ cancelled: true });
    expect(
      (
        await call("confirm_movement", {
          draftId: replacement.draftId,
          review: replacement.review,
        })
      ).isError,
    ).toBe(true);
    await expectEmptyLedger();
  });

  it("saves an approved CLP transfer through the typed MCP confirmation", async () => {
    const result = await successful(
      "preview_transfer",
      transfer({
        sourceAccountId: ids.clp,
        sourceCurrency: "CLP",
        sourceAmount: "90000",
        destinationAccountId: f.accountId,
        clpPerUsd: "900",
      }),
    );
    const { draftId, review } = result;
    const tampered = await call("confirm_movement", {
      draftId,
      review: { ...(review as object), destinationAmount: "101" },
    });
    expect(tampered.isError).toBe(true);
    await expectEmptyLedger();
    const saved = await successful("confirm_movement", { draftId, review });
    expect(saved).toMatchObject({ review, status: "saved", verified: true });
    expect(
      await successful("confirm_movement", { draftId, review }),
    ).toMatchObject({
      transactionId: saved.transactionId,
      status: "previously_saved",
    });
    expect(await balance(ids.clp)).toBe("10000");
    expect(await balance(f.accountId)).toBe("200");
    expect(await ledgerCount()).toBe(1);
  });

  it("rejects malformed requests before sending the connector key", async () => {
    for (const invalid of [
      { amount: 10 },
      { amount: "0" },
      { amount: "-5" },
      { amount: "1.0000001" },
      { currency: "CLP" },
      { category: " " },
      { date: "2026-02-29" },
      { owner: ids.otherOwner },
    ]) {
      expect((await call("preview_income", income(invalid))).isError).toBe(
        true,
      );
    }
    for (const invalid of [
      { sourceAmount: "0" },
      { sourceAmount: "10e3" },
      { destinationAccountId: f.accountId },
      { sourceCurrency: "CLP" },
      { sourceCurrency: "CLP", clpPerUsd: "0" },
      { sourceCurrency: "CLP", clpPerUsd: "100000000" },
      { clpPerUsd: "900" },
      { sourceCurrency: "BTC" },
      { description: "" },
    ]) {
      expect((await call("preview_transfer", transfer(invalid))).isError).toBe(
        true,
      );
    }
    expect(
      (await call("confirm_movement", { draftId: randomUUID() })).isError,
    ).toBe(true);
    expect(mockReadKey).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    await expectEmptyLedger();
  });

  it("surfaces disabled access and insufficient funds without disclosing balances or the key", async () => {
    await f.manageMovements(false);
    const disabled = await call("movement_options");
    expect(disabled.isError).toBe(true);
    expect(JSON.stringify(disabled)).toContain(
      "Enable income and transfer access",
    );
    expect(JSON.stringify(disabled)).not.toContain(f.key);
    await f.manageMovements(true);
    const draft = await successful(
      "preview_transfer",
      transfer({ sourceAmount: "101" }),
    );
    const denied = await call("confirm_movement", {
      draftId: draft.draftId,
      review: draft.review,
    });
    expect(denied.isError).toBe(true);
    expect(JSON.stringify(denied)).toContain("exceeds the source account");
    expect(JSON.stringify(denied)).not.toContain(f.key);
    await expectEmptyLedger();
  });
});

async function seedAccounts(fixture: Fixture) {
  const { db, userId } = fixture;
  const savings = randomUUID(),
    clp = randomUUID(),
    cash = randomUUID(),
    debt = randomUUID();
  const btc = randomUUID(),
    archived = randomUUID(),
    otherOwner = randomUUID(),
    otherAccount = randomUUID();
  await db.query("insert into auth.users(id) values ($1)", [otherOwner]);
  await db.query(
    `
    insert into public.accounts(id,user_id,name,type,currency,opening_balance,archived_at)
    values ($1,$7,'Savings','savings','USD',40.1,null),
           ($2,$7,'Pesos','checking','CLP',100000,null),
           ($3,$7,'Wallet','cash','USD',0,null),
           ($4,$7,'Credit','credit_debt','USD',-25,null),
           ($5,$7,'Bitcoin','investment','BTC',0.01,null),
           ($6,$7,'Archived wallet','cash','USD',200,now()),
           ($8,$9,'Other owner account','checking','USD',1000,null)
  `,
    [savings, clp, cash, debt, btc, archived, userId, otherAccount, otherOwner],
  );
  await db.query(
    `
    insert into public.categories(user_id,name,kind,archived_at)
    values ($1,'Salary','income',null), ($1,'Old Paycheck','income',now()),
           ($2,'Private Salary','income',null)
  `,
    [userId, otherOwner],
  );
  return { savings, clp, cash, debt, btc, archived, otherOwner, otherAccount };
}
