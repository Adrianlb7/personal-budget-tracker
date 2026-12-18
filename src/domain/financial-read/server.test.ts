// @vitest-environment node
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { createExpenseDatabase } from "@/test/expense-database";
import { expenseRPC, financialReadRPC } from "@/domain/expense-pilot/rpc";
import { createExpenseServer } from "@/domain/expense-pilot/server";
import { registerFinancialReadTools } from "./server";

const origin = "https://fixture.supabase.co";
const publicKey = "sb_publishable_fixture";
const { mockReadKey } = vi.hoisted(() => ({ mockReadKey: vi.fn() }));
vi.mock("@/domain/expense-pilot/keychain", () => ({
  readProject: () => ({ origin, anonKey: publicKey }),
  readKey: mockReadKey,
}));

let fixture: Awaited<ReturnType<typeof createExpenseDatabase>>;
let session: Client;
const loadPrice = vi.fn<() => Promise<string | null>>();
let ids: Awaited<ReturnType<typeof seedFinances>>;

beforeAll(async () => {
  fixture = await createExpenseDatabase();
  // The fixture applies the new migration to an existing expense grant.
  expect(await fixture.manageRead(null)).toEqual({ enabled: false });
  const server = createExpenseServer(expenseRPC);
  registerFinancialReadTools(
    server,
    financialReadRPC,
    loadPrice,
    () => new Date("2027-01-15T12:00:00Z"),
  );
  const [front, back] = InMemoryTransport.createLinkedPair();
  await server.connect(back);
  session = new Client({ name: "orba-read-test", version: "1.0.0" });
  await session.connect(front);
}, 30_000);

beforeEach(async () => {
  await fixture.reset();
  ids = await seedFinances(fixture);
  await fixture.manageRead(true);
  mockReadKey.mockResolvedValue(fixture.key);
  loadPrice.mockResolvedValue("80000");
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      const headers = new Headers(init.headers);
      if (
        ![
          origin + "/rest/v1/rpc/read_finances",
          origin + "/rest/v1/rpc/expense_connector",
        ].includes(url) ||
        init.method !== "POST" ||
        init.redirect !== "error" ||
        init.cache !== "no-store" ||
        headers.get("apikey") !== publicKey ||
        headers.get("x-orba-key") !== fixture.key ||
        String(init.body).includes(fixture.key)
      )
        throw new Error("Unexpected connector request");
      const { p_action, p_input } = JSON.parse(String(init.body));
      try {
        const rpc = url.endsWith("/read_finances")
          ? fixture.readRpc
          : fixture.rpc;
        return Response.json(await rpc(p_action, p_input));
      } catch (error) {
        return Response.json(
          { message: (error as Error).message, details: fixture.key },
          { status: 400 },
        );
      }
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

async function read(name: string, args: Record<string, unknown> = {}) {
  const response = await call(name, args);
  expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
  expect(response.structuredContent).toBeDefined();
  return response.structuredContent!;
}

const requests = [
  ["accounts", {}],
  ["transactions", {}],
  ["categories", {}],
  ["recurring", {}],
  ["budget", { month: "2027-01" }],
  ["overview", { month: "2027-01" }],
  ["report", { toDate: "2027-01-15" }],
] as const;

describe("authentication and read scope", () => {
  it("requires a separate financial-read grant without changing expense access or expiry", async () => {
    const expiry = (await fixture.manage("status")).expiresAt;
    await fixture.manageRead(false);
    for (const [action, input] of requests) {
      await expect(fixture.readRpc(action, input)).rejects.toThrow(
        "Financial read access disabled",
      );
    }
    await expect(
      fixture.readRpc("schedule", { recurringId: ids.installment }),
    ).rejects.toThrow("Financial read access disabled");
    const denied = await call("list_accounts");
    expect(denied.isError).toBe(true);
    expect(JSON.stringify(denied)).toContain("Enable financial read access");
    expect(JSON.stringify(denied)).not.toContain(fixture.key);
    expect((await call("expense_options")).isError).not.toBe(true);
    expect(await fixture.manageRead(true)).toEqual({ enabled: true });
    expect(await fixture.manage("status")).toEqual({ expiresAt: expiry });
    await read("list_accounts");
  });

  it("exposes only owner rows and denies management to an anonymous connector", async () => {
    const { db, userId, manage, manageRead, readRpc } = fixture;
    await expect(
      db.transaction(async (tx) => {
        await tx.exec("set local role anon");
        await tx.query("select public.manage_financial_read_access(true)");
      }),
    ).rejects.toMatchObject({ code: "42501" });
    await expect(
      fixture.asUser("select * from orba_private.financial_accounts"),
    ).rejects.toMatchObject({ code: "42501" });
    await expect(
      fixture.asUser(
        "select orba_private.financial_account_rows($1,'all',null,null)",
        [ids.otherOwner],
      ),
    ).rejects.toMatchObject({ code: "42501" });
    await expect(
      fixture.asUser("select public.read_finances('accounts','{}')"),
    ).rejects.toMatchObject({ code: "42501" });

    const otherKey = randomBytes(32).toString("hex");
    await manage(
      "pair",
      createHash("sha256").update(otherKey).digest("hex"),
      ids.otherOwner,
    );
    expect(await manageRead(null, ids.otherOwner)).toEqual({ enabled: false });
    await manageRead(true, ids.otherOwner);
    for (const [action, input] of requests) {
      const payload = JSON.stringify(await readRpc(action, input));
      expect(payload).not.toContain("Other owner's");
      expect(payload).not.toContain(ids.otherOwner);
      expect(payload).not.toContain(ids.otherAccount);
      expect(payload).not.toContain(userId);
      expect(payload).not.toContain("unrelated_metadata");
    }
    expect(
      await readRpc("accounts", { status: "all", accountId: ids.otherAccount }),
    ).toEqual({ accounts: [] });
    expect(
      await readRpc("transactions", { accountId: ids.otherAccount }),
    ).toMatchObject({ totalCount: 0, transactions: [] });
    expect(
      await readRpc("schedule", { recurringId: ids.otherCommitment }),
    ).toEqual({ commitment: null, payments: [] });
    expect(await readRpc("accounts", {}, otherKey)).toMatchObject({
      accounts: [{ id: ids.otherAccount, name: "Other owner's account" }],
    });
    await manageRead(false, ids.otherOwner);
    expect(await manageRead(null)).toEqual({ enabled: true });
  });

  it.each(["expired", "revoked"])(
    "rejects every read after access is %s",
    async (state) => {
      for (const key of [
        "",
        fixture.fingerprint,
        randomBytes(32).toString("hex"),
      ]) {
        await expect(fixture.readRpc("accounts", {}, key)).rejects.toThrow(
          "Invalid Orba connection",
        );
      }
      if (state === "expired") {
        await fixture.db.exec(
          "update orba_private.expense_grants set expires_at = now() - interval '1 second'",
        );
      } else {
        await fixture.manage("revoke");
      }
      for (const [action, input] of [
        ...requests,
        ["schedule", { recurringId: ids.installment }] as const,
      ]) {
        await expect(fixture.readRpc(action, input)).rejects.toThrow(
          "Invalid Orba connection",
        );
      }
      expect(await fixture.manageRead(null)).toEqual({ enabled: false });
      await expect(fixture.manageRead(true)).rejects.toThrow(
        "Active Orba connection required",
      );
      const denied = await call("get_financial_overview");
      expect(denied.isError).toBe(true);
      expect(loadPrice).not.toHaveBeenCalled();
    },
  );

  it("rejects expanded scopes, invalid filters and SQL-like input at the API boundary", async () => {
    for (const [action, input] of [
      ["delete", {}],
      ["accounts", { userId: ids.otherOwner }],
      ["accounts", { status: "anything" }],
      ["accounts", []],
      ["transactions", { limit: 101 }],
      ["transactions", { offset: -1 }],
      ["transactions", { type: "all" }],
      ["transactions", { currency: "EUR" }],
      ["transactions", { accountId: "'; select * from auth.users" }],
      ["transactions", { fromDate: "2027-02-01", toDate: "2027-01-01" }],
      ["categories", { kind: "transfer" }],
      ["recurring", { status: "archived" }],
      ["schedule", {}],
      ["budget", { month: "2027-13" }],
      ["report", { toDate: "2027-02-30" }],
    ] as const) {
      await expect(fixture.readRpc(action, input)).rejects.toThrow();
    }
    expect(
      (await call("list_transactions", { search: "x", accountId: "invalid" }))
        .isError,
    ).toBe(true);
    expect((await call("list_transactions", { limit: 101 })).isError).toBe(
      true,
    );
    expect(
      (
        await call("list_transactions", {
          fromDate: "2027-02-01",
          toDate: "2027-01-01",
        })
      ).isError,
    ).toBe(true);
    expect(
      (await call("get_financial_overview", { owner: ids.otherOwner })).isError,
    ).toBe(true);
    expect(mockReadKey).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(
      await fixture.readRpc("transactions", { search: "%_'; --" }),
    ).toMatchObject({ totalCount: 0 });
  });
});

describe("financial data through MCP", () => {
  it("handles an empty financial history without inventing activity or a savings rate", async () => {
    await fixture.reset();
    await fixture.manageRead(true);
    expect(await read("get_budget")).toMatchObject({
      budgets: [],
      totalsByCurrency: [],
    });
    expect(await read("get_financial_overview")).toMatchObject({
      currentMonth: {
        income: "0",
        expense: "0",
        saved: "0",
        savingsRate: null,
      },
      incomeLastMonth: "0",
      availableUsd: "100",
      netWorthUsd: { amount: "100", btcValueIncluded: true },
      activeCommitmentCount: 0,
      upcomingCommitments: [],
    });
    expect(await read("get_financial_report", { range: "ALL" })).toMatchObject({
      income: "0",
      expense: "0",
      savingsRate: null,
      categories: [],
    });
    expect(loadPrice).not.toHaveBeenCalled();
  });

  it("reads exact balances, archived accounts and category catalog entries", async () => {
    expect(await read("list_accounts")).toMatchObject({
      accounts: expect.arrayContaining(
        [
          {
            id: fixture.accountId,
            name: "Checking",
            current_balance: "951.80999900",
          },
          { id: ids.savings, currency: "USD", current_balance: "350.45000000" },
          { id: ids.btc, currency: "BTC", current_balance: "0.00493617" },
          { id: ids.clp, currency: "CLP", current_balance: "81000.00000000" },
        ].map((fields) => expect.objectContaining(fields)),
      ),
    });
    expect(await read("list_accounts", { status: "archived" })).toMatchObject({
      accounts: [
        expect.objectContaining({
          id: ids.archived,
          current_balance: "7.12345678",
        }),
      ],
    });
    expect(await read("list_accounts", { accountId: ids.btc })).toMatchObject({
      accounts: [expect.objectContaining({ id: ids.btc, currency: "BTC" })],
    });
    expect(await read("list_categories", { kind: "income" })).toMatchObject({
      categories: [expect.objectContaining({ name: "Salary", kind: "income" })],
    });
    expect(
      JSON.stringify(await read("list_accounts", { status: "all" })),
    ).not.toContain(ids.otherAccount);
  });

  it("searches real transaction history and preserves both legs of internal transfers", async () => {
    const transfers = await read("list_transactions", {
      type: "transfer",
      currency: "USD",
    });
    expect(transfers).toMatchObject({
      totalCount: 3,
      transactions: expect.arrayContaining([
        expect.objectContaining({
          type: "transfer",
          account_id: ids.clp,
          currency: "CLP",
          amount: "9000.000000",
          destination_currency: "USD",
          destination_amount: "10.000000",
          metadata: expect.objectContaining({ clp_per_usd: "900" }),
        }),
        expect.objectContaining({
          destination_account_id: ids.savings,
          metadata: expect.objectContaining({
            payment_method: "savings_reimbursement",
          }),
        }),
      ]),
    });
    expect(
      await read("list_transactions", { accountId: ids.savings }),
    ).toMatchObject({ totalCount: 2 });
    const filtered = await read("list_transactions", {
      type: "expense",
      fromDate: "2027-01-05",
      toDate: "2027-01-06",
      category: "dining",
      search: "LUNCH",
      limit: 1,
    });
    expect(filtered).toMatchObject({
      totalCount: 2,
      nextOffset: 1,
      totalsByCurrency: [
        { currency: "USD", count: 2, income: "0", expense: "28.250001" },
      ],
    });
    const second = await read("list_transactions", {
      type: "expense",
      fromDate: "2027-01-05",
      toDate: "2027-01-06",
      categoryId: ids.dining,
      search: "lunch",
      limit: 1,
      offset: 1,
    });
    expect(second).toMatchObject({
      totalCount: 2,
      nextOffset: null,
      transactions: [
        expect.objectContaining({ description: "Lunch", amount: "12.500001" }),
      ],
    });
    expect(JSON.stringify(filtered)).not.toContain("unrelated_metadata");
  });

  it("matches recurring receipts using recorded amounts and the current plan", async () => {
    expect(await read("list_recurring")).toMatchObject({
      monthlyEstimatesByCurrency: [{ currency: "USD", amount: "51.25" }],
      commitments: expect.arrayContaining([
        expect.objectContaining({
          id: ids.installment,
          progress: { total: 4, completed: 2, remaining: 2 },
          remainingPlannedAmount: "42.5",
          next_due_on: "2027-02-07",
        }),
      ]),
    });
    expect(await read("list_recurring", { status: "paused" })).toMatchObject({
      monthlyEstimatesByCurrency: [],
      commitments: [expect.objectContaining({ name: "Paused plan" })],
    });
    const schedule = await read("get_recurring_schedule", {
      recurringId: ids.installment,
    });
    expect(schedule).toMatchObject({
      recordedPaid: "20.2",
      recordedCount: 1,
      completedWithoutLinkedTransaction: 1,
      completionCountMismatch: false,
      remainingPlannedAmount: "42.5",
      recordedPayments: [
        expect.objectContaining({
          type: "transfer",
          currency: "USD",
          amount: "20.200000",
        }),
      ],
      upcoming: [
        { date: "2027-02-07", amount: "21.250000", currency: "USD" },
        { date: "2027-03-07", amount: "21.250000", currency: "USD" },
      ],
    });
    expect(
      await read("get_recurring_schedule", { recurringId: ids.subscription }),
    ).toMatchObject({
      recordedPaid: "30",
      recordedCount: 1,
      remainingPlannedAmount: null,
      upcoming: expect.arrayContaining([
        { date: "2027-02-10", currency: "USD", amount: "30.000000" },
      ]),
    });
    expect(
      (
        await call("get_recurring_schedule", {
          recurringId: ids.otherCommitment,
        })
      ).isError,
    ).toBe(true);
  });

  it("matches dashboard and report calculations using previous-month income and BTC valuation", async () => {
    expect(await read("get_budget")).toMatchObject({
      month: "2027-01",
      budgets: expect.arrayContaining([
        expect.objectContaining({
          category_name: "Dining",
          currency: "USD",
          spent: "28.250001",
          remaining: "71.749999",
          percentUsed: "28.3",
        }),
        expect.objectContaining({
          category_name: "Dining",
          currency: "CLP",
          spent: "0",
          remaining: "250000",
        }),
      ]),
    });
    const overview = await read("get_financial_overview");
    expect(overview).toMatchObject({
      month: "2027-01",
      previousMonth: "2026-12",
      incomeLastMonth: "850.41",
      currentMonth: {
        income: "100.1",
        expense: "58.250001",
        saved: "41.849999",
        savingsRate: "41.8",
      },
      availableUsd: "951.809999",
      netWorthUsd: {
        amount: "1697.153599",
        btcValueIncluded: true,
        excludedCurrencies: ["CLP"],
      },
      btcHoldings: { amount: "0.00493617", btcUsdValue: "394.8936" },
      activeCommitmentCount: 2,
      monthlyCommitmentEstimates: [{ currency: "USD", amount: "51.25" }],
    });
    expect(await read("get_financial_report", { range: "ALL" })).toMatchObject({
      range: "ALL",
      fromDate: "2026-12-31",
      toDate: "2027-01-15",
      income: "950.51",
      expense: "58.250001",
      netCashFlow: "892.259999",
      savingsRate: "93.9",
      netWorthBasis: { amount: "1697.153599" },
      netWorthIsEstimated: true,
      categories: [
        { name: "Subscription", amount: "30" },
        { name: "Dining", amount: "28.250001" },
      ],
    });
    expect(await read("get_financial_report", { range: "YTD" })).toMatchObject({
      income: "100.1",
      expense: "58.250001",
      fromDate: "2027-01-01",
    });
    loadPrice.mockResolvedValue(null);
    expect(await read("get_financial_overview")).toMatchObject({
      netWorthUsd: { amount: "1302.259999", btcValueIncluded: false },
      btcHoldings: { btcUsdValue: null, btcUsdPrice: null },
    });
  });

  it("totals every matching transaction beyond a page or the usual Supabase row limit", async () => {
    const { db, userId, accountId } = fixture;
    await db.query(
      `
      insert into public.transactions(user_id,type,date,description)
      select $1,'expense','2027-01-08','Bulk ' || i from generate_series(1,1100) i
    `,
      [userId],
    );
    await db.query(
      `
      insert into public.transaction_lines(transaction_id,user_id,account_id,category_id,direction,amount,currency)
      select t.id,$1,$2,$3,'outflow',0.01,'USD' from public.transactions t
      where t.user_id = $1 and t.description like 'Bulk %'
    `,
      [userId, accountId, ids.dining],
    );
    const first = await read("list_transactions", {
      search: "Bulk",
      limit: 100,
    });
    const next = await read("list_transactions", {
      search: "Bulk",
      limit: 100,
      offset: 100,
    });
    const last = await read("list_transactions", {
      search: "Bulk",
      limit: 100,
      offset: 1000,
    });
    for (const page of [first, next, last]) {
      expect(page).toMatchObject({
        totalCount: 1100,
        totalsByCurrency: [
          { currency: "USD", count: 1100, expense: "11.000000", income: "0" },
        ],
      });
      expect(page.transactions).toHaveLength(100);
    }
    expect(first.nextOffset).toBe(100);
    expect(last.nextOffset).toBeNull();
    const transactions = [first, next, last].flatMap(
      (page) => page.transactions as { id: string }[],
    );
    expect(new Set(transactions.map((t) => t.id)).size).toBe(300);
    expect(await read("get_financial_report", { range: "ALL" })).toMatchObject({
      expense: "69.250001",
    });
    expect(await read("get_budget")).toMatchObject({
      budgets: expect.arrayContaining([
        expect.objectContaining({ currency: "USD", spent: "39.250001" }),
      ]),
    });
  });

  it("does not change ledger records, budgets, commitments or a pending expense", async () => {
    const draft = await fixture.rpc("preview", {
      accountId: fixture.accountId,
      amount: "1",
      currency: "USD",
      category: "Dining",
      description: "Pending",
      date: "2027-01-15",
    });
    const snapshot = () =>
      fixture.db.query(`
      select jsonb_build_object(
        'accounts', (select jsonb_agg(a order by id) from public.accounts a),
        'transactions', (select jsonb_agg(t order by id) from public.transactions t),
        'lines', (select jsonb_agg(l order by id) from public.transaction_lines l),
        'categories', (select jsonb_agg(c order by id) from public.categories c),
        'budgets', (select jsonb_agg(b order by id) from public.monthly_budgets b),
        'commitments', (select jsonb_agg(c order by id) from public.recurring_commitments c),
        'grants', (select jsonb_agg(g order by id) from orba_private.expense_grants g),
        'drafts', (select jsonb_agg(d order by id) from orba_private.expense_drafts d)
      ) as state
    `);
    const before = (await snapshot()).rows;
    for (const name of [
      "list_accounts",
      "list_transactions",
      "list_recurring",
      "list_categories",
      "get_budget",
      "get_financial_overview",
      "get_financial_report",
    ]) {
      await read(name);
    }
    await read("get_recurring_schedule", { recurringId: ids.installment });
    expect((await snapshot()).rows).toEqual(before);
    expect(
      await fixture.rpc("cancel", {
        draftId: (draft as { draftId: string }).draftId,
      }),
    ).toEqual({ cancelled: true });
  });
});

async function seedFinances(
  f: Awaited<ReturnType<typeof createExpenseDatabase>>,
) {
  const { db, userId, accountId, asUser } = f;
  const savings = randomUUID();
  const btc = randomUUID();
  const clp = randomUUID();
  const archived = randomUUID();
  const otherOwner = randomUUID();
  const otherAccount = randomUUID();
  const installment = randomUUID();
  const subscription = randomUUID();
  const otherCommitment = randomUUID();
  await db.query("insert into auth.users(id) values ($1)", [otherOwner]);
  await db.query(
    `
    insert into public.accounts(id,user_id,name,type,currency,opening_balance,archived_at)
    values ($1,$5,'Savings','savings','USD',300,null),
           ($2,$5,'Bitcoin','investment','BTC',0.00493617,null),
           ($3,$5,'Pesos','cash','CLP',90000,null),
           ($4,$5,'Old wallet','cash','USD',7.12345678,now()),
           ($6,$7,'Other owner''s account','checking','USD',9999,null)
  `,
    [savings, btc, clp, archived, userId, otherAccount, otherOwner],
  );
  const [{ id: dining }] = await asUser<{ id: string }>(
    "select id from public.categories where name = 'Dining'",
  );
  async function post(
    type: string,
    date: string,
    description: string,
    category: string,
    amount: string,
    owner = userId,
    source = accountId,
  ) {
    return asUser(
      "select public.create_financial_transaction($1,$2,$3,'',$4,$5,$6)",
      [type, date, description, source, category, amount],
      owner,
    );
  }
  await post("income", "2026-12-31", "December salary", "Salary", "850.41");
  await post("income", "2027-01-03", "January salary", "Salary", "100.10");
  await post("expense", "2027-01-05", "Lunch", "Dining", "12.500001");
  await post("expense", "2027-01-06", "Lunch again", "Dining", "15.75");
  await post(
    "expense",
    "2027-01-06",
    "Other owner's purchase",
    "Other private",
    "99",
    otherOwner,
    otherAccount,
  );
  await db.query(
    `
    update public.transactions set metadata = '{"unrelated_metadata":"private fixture field"}'
    where user_id = $1 and description = 'Lunch again'
  `,
    [userId],
  );
  await asUser(
    "select public.create_account_transfer('2027-01-06','Internal','',$1,$2,30.25)",
    [accountId, savings],
  );
  await asUser(
    "select public.create_clp_usd_transfer('2027-01-06','Conversion','',$1,$2,9000,900)",
    [clp, accountId],
  );
  await db.query(
    `
    insert into public.recurring_commitments(
      id,user_id,kind,name,amount,currency,frequency,starts_on,next_due_on,
      installment_count,installments_completed,status)
    values ($1,$3,'external_installment','Laptop',20.20,'USD','monthly','2026-12-07','2027-01-07',4,1,'active'),
           ($2,$3,'subscription','Gym',30,'USD','monthly','2027-01-01','2027-01-10',null,null,'active'),
           (gen_random_uuid(),$3,'subscription','Paused plan',15,'USD','monthly','2027-01-01','2027-01-20',null,null,'paused'),
           ($4,$5,'subscription','Other owner''s plan',70,'USD','monthly','2027-01-01','2027-01-10',null,null,'active')
  `,
    [installment, subscription, userId, otherCommitment, otherOwner],
  );
  await asUser(
    "select public.pay_recurring_commitment($1,'2027-01-07',$2,'savings_reimbursement',$3)",
    [installment, accountId, savings],
  );
  await asUser(
    "select public.pay_recurring_commitment($1,'2027-01-10',$2,'external_expense',null)",
    [subscription, accountId],
  );
  await asUser(
    "update public.recurring_commitments set amount = 21.25 where id = $1",
    [installment],
  );
  await db.query(
    `
    insert into public.monthly_budgets(user_id,category_id,month,currency,amount)
    values ($1,$2,'2027-01-01','USD',100), ($1,$2,'2027-01-01','CLP',250000)
  `,
    [userId, dining],
  );
  await db.query(
    `
    insert into public.monthly_budgets(user_id,category_id,month,currency,amount)
    select user_id,id,'2027-01-01','USD',999 from public.categories where user_id = $1 and kind = 'expense'
  `,
    [otherOwner],
  );
  return {
    savings,
    btc,
    clp,
    archived,
    otherOwner,
    otherAccount,
    otherCommitment,
    installment,
    subscription,
    dining,
  };
}
