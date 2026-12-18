// @vitest-environment node
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createExpenseDatabase } from "@/test/expense-database";
import { createExpenseServer } from "@/domain/expense-pilot/server";
import { expenseRPC, financialManagementRPC } from "@/domain/expense-pilot/rpc";
import { decimal } from "@/lib/money/decimal";
import { registerFinancialManagementTools } from "./server";

const origin = "https://fixture.supabase.co";
const publicKey = "sb_publishable_fixture";
const { mockReadKey } = vi.hoisted(() => ({ mockReadKey: vi.fn() }));
vi.mock("@/domain/expense-pilot/keychain", () => ({
  readProject: () => ({ origin, anonKey: publicKey }),
  readKey: mockReadKey,
}));

type Fixture = Awaited<ReturnType<typeof createExpenseDatabase>>;
type Draft = {
  draftId: string;
  review: Record<string, unknown>;
  expiresAt: string;
};
type Receipt = {
  recordId: string;
  operation: string;
  verified: boolean;
  replayed: boolean;
};
let f: Fixture;
let client: Client;
let loseReceipt: boolean;

beforeAll(async () => {
  f = await createExpenseDatabase();
  expect(await f.manageFinancialManagement(null)).toEqual({ enabled: false });
  const server = createExpenseServer(expenseRPC);
  registerFinancialManagementTools(server, financialManagementRPC);
  const [front, back] = InMemoryTransport.createLinkedPair();
  await server.connect(back);
  client = new Client({ name: "orba-management-tests", version: "1.0.0" });
  await client.connect(front);
}, 30000);

beforeEach(async () => {
  await f.reset();
  await f.manageRead(true);
  await f.manageMovements(true);
  await f.manageRecurringPayments(true);
  await f.manageFinancialManagement(true);
  mockReadKey.mockResolvedValue(f.key);
  loseReceipt = false;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      const headers = new Headers(init.headers);
      if (
        url !== `${origin}/rest/v1/rpc/financial_management_connector` ||
        init.method !== "POST" ||
        init.redirect !== "error" ||
        headers.get("apikey") !== publicKey ||
        headers.get("x-orba-key") !== f.key ||
        String(init.body).includes(f.key)
      )
        throw new Error("Unexpected connector request");
      const { p_action, p_input } = JSON.parse(String(init.body));
      let result: unknown;
      try {
        result = await f.managementRpc(p_action, p_input);
      } catch (error) {
        return Response.json(
          { message: (error as Error).message, details: f.key },
          { status: 400 },
        );
      }
      if (loseReceipt && p_action === "confirm") {
        loseReceipt = false;
        throw new Error("Lost receipt " + f.key);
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

const preview = (operation: string, input: Record<string, unknown>) =>
  f.managementRpc<Draft>("preview", { operation, input });
const confirm = ({ draftId, review }: Draft, key = f.key) =>
  f.managementRpc<Receipt>("confirm", { draftId, review }, key);
const cancel = ({ draftId }: Draft) => f.managementRpc("cancel", { draftId });
async function execute(operation: string, input: Record<string, unknown>) {
  return (await confirm(await preview(operation, input))).recordId;
}
const makeAccount = (overrides: Record<string, unknown> = {}) =>
  execute("account_create", {
    name: "Savings",
    type: "savings",
    currency: "USD",
    openingBalance: "10",
    ...overrides,
  });
const makePlan = (overrides: Record<string, unknown> = {}) =>
  execute("recurring_create", {
    name: "Gym",
    kind: "subscription",
    amount: "10",
    frequency: "monthly",
    startsOn: "2027-01-01",
    nextDueOn: "2027-01-31",
    ...overrides,
  });

async function expenseDraft(overrides: Record<string, unknown> = {}) {
  const { draftId, expiresAt, ...review } = await f.rpc<
    Record<string, unknown> & { draftId: string; expiresAt: string }
  >("preview", {
    accountId: f.accountId,
    amount: "10",
    currency: "USD",
    category: "Dining",
    date: "2027-01-15",
    description: "Lunch",
    ...overrides,
  });
  return { draftId, expiresAt, review };
}
async function expense(overrides?: Record<string, unknown>) {
  const { draftId, review } = await expenseDraft(overrides);
  return (
    await f.rpc<{ transactionId: string }>("confirm", { draftId, review })
  ).transactionId;
}
async function incomeDraft(overrides: Record<string, unknown> = {}) {
  return f.movementRpc<Draft>("preview_income", {
    accountId: f.accountId,
    amount: "20",
    currency: "USD",
    category: "Salary",
    date: "2027-01-15",
    description: "Salary",
    notes: "",
    ...overrides,
  });
}
async function income(overrides?: Record<string, unknown>) {
  const { draftId, review } = await incomeDraft(overrides);
  return (
    await f.movementRpc<{ transactionId: string }>("confirm", {
      draftId,
      review,
    })
  ).transactionId;
}
async function transfer(input: Record<string, unknown>) {
  const { draftId, review } = await f.movementRpc<Draft>("preview_transfer", {
    sourceAccountId: f.accountId,
    sourceAmount: "10",
    sourceCurrency: "USD",
    clpPerUsd: "",
    date: "2027-01-15",
    description: "Savings transfer",
    notes: "",
    ...input,
  });
  return (
    await f.movementRpc<{ transactionId: string }>("confirm", {
      draftId,
      review,
    })
  ).transactionId;
}
async function balance(accountId: string = f.accountId) {
  const [row] = await f.asUser<{ current_balance: string }>(
    "select current_balance from public.account_details where id=$1",
    [accountId],
  );
  return decimal(row.current_balance).toFixed();
}
async function transaction(id: string) {
  return (
    await f.asUser("select * from public.transaction_details where id=$1", [id])
  )[0];
}
async function planState(id: string) {
  return (
    await f.asUser(
      "select status,kind,amount::text,next_due_on::text as due,installment_count,installments_completed from public.recurring_commitments where id=$1",
      [id],
    )
  )[0];
}

describe("grant and reviews", () => {
  it("defaults disabled, preserves all other scopes, and rejects client access to private records", async () => {
    const expiry = await f.manage("status");
    await f.manageFinancialManagement(false);
    expect(await f.manageMovements(null)).toEqual({ enabled: true });
    expect(await f.manageRecurringPayments(null)).toEqual({ enabled: true });
    expect(await f.manageRead(null)).toEqual({ enabled: true });
    await expect(preview("account_create", { name: "X" })).rejects.toThrow(
      "Financial management access disabled",
    );
    const denied = await client.callTool({
      name: "preview_account_change",
      arguments: {
        action: "create",
        name: "X",
        type: "cash",
        currency: "USD",
        openingBalance: "0",
      },
    });
    expect(denied.isError).toBe(true);
    expect(JSON.stringify(denied.content)).not.toContain(f.key);
    await expect(
      f.db.transaction(async (tx) => {
        await tx.exec("set local role anon");
        await tx.query(
          "select public.manage_financial_management_access(true)",
        );
      }),
    ).rejects.toMatchObject({ code: "42501" });
    await expect(
      f.asUser("select * from orba_private.management_drafts"),
    ).rejects.toMatchObject({ code: "42501" });
    await expect(
      f.asUser(
        "select orba_private.management_dispatch($1,'account_delete','{}',null,now())",
        [f.userId],
      ),
    ).rejects.toMatchObject({ code: "42501" });
    await f.manageFinancialManagement(true);
    expect(await f.manage("status")).toEqual(expiry);
    await expect(
      f.managementRpc(
        "preview",
        { operation: "account_delete", input: { accountId: f.accountId } },
        "0".repeat(64),
      ),
    ).rejects.toThrow("Invalid Orba connection");
  });

  it("rejects cross-owner IDs, owner injection, and exact review changes", async () => {
    const other = randomUUID();
    const otherAccount = randomUUID();
    await f.db.query("insert into auth.users(id) values ($1)", [other]);
    await f.db.query(
      "insert into public.accounts(id,user_id,name,type,currency,opening_balance) values ($1,$2,'Other','checking','USD',1000)",
      [otherAccount, other],
    );
    const otherKey = randomBytes(32).toString("hex");
    await f.manage(
      "pair",
      createHash("sha256").update(otherKey).digest("hex"),
      other,
    );
    await f.manageFinancialManagement(true, other);
    await expect(
      preview("account_edit", { accountId: otherAccount, name: "Wrong" }),
    ).rejects.toThrow("Management record unavailable");
    await expect(
      preview("account_create", {
        name: "Wrong",
        type: "cash",
        currency: "USD",
        openingBalance: "0",
        userId: other,
      }),
    ).rejects.toThrow("Invalid management request");
    const draft = await preview("account_edit", {
      accountId: f.accountId,
      name: "New name",
    });
    expect(JSON.stringify(draft)).not.toContain(f.userId);
    expect(JSON.stringify(draft)).not.toContain(f.key);
    await expect(confirm(draft, otherKey)).rejects.toThrow(
      "Preview unavailable",
    );
    await expect(
      confirm({
        ...draft,
        review: { ...draft.review, after: { name: "Wrong" } },
      }),
    ).rejects.toThrow("Preview mismatch");
    await f.asUser(
      "update public.accounts set name='Changed on web' where id=$1",
      [f.accountId],
    );
    await expect(confirm(draft)).rejects.toThrow("Preview unavailable");
    expect(await balance()).toBe("100");
  });

  it("supersedes pending previews across all four workflows; retries remain idempotent", async () => {
    const plan = await makePlan();
    const exp = await expenseDraft();
    const first = await preview("account_edit", {
      accountId: f.accountId,
      name: "Renamed",
    });
    await expect(
      f.rpc("confirm", { draftId: exp.draftId, review: exp.review }),
    ).rejects.toThrow("Preview unavailable");
    const inc = await incomeDraft();
    await expect(confirm(first)).rejects.toThrow("Preview unavailable");
    const second = await preview("recurring_edit", {
      commitmentId: plan,
      name: "Gym two",
    });
    await expect(
      f.movementRpc("confirm", { draftId: inc.draftId, review: inc.review }),
    ).rejects.toThrow("Preview unavailable");
    const pay = await f.recurringPaymentRpc<Draft>("preview", {
      commitmentId: plan,
      accountId: f.accountId,
      paidOn: "2027-01-15",
      paymentMethod: "external_expense",
      destinationAccountId: null,
    });
    await expect(confirm(second)).rejects.toThrow("Preview unavailable");
    const third = await preview("account_create", {
      name: "Cash",
      type: "cash",
      currency: "USD",
      openingBalance: "5",
    });
    await expect(
      f.recurringPaymentRpc("confirm", {
        draftId: pay.draftId,
        review: pay.review,
      }),
    ).rejects.toThrow("Preview unavailable");
    await expect(
      preview("account_edit", { accountId: randomUUID(), name: "X" }),
    ).rejects.toThrow("Management record unavailable");
    const [saved, replay] = await Promise.all([confirm(third), confirm(third)]);
    expect(saved).toMatchObject({ verified: true, replayed: false });
    expect(replay).toEqual({ ...saved, replayed: true });
    await expect(cancel(third)).rejects.toThrow(
      "Management operation already saved",
    );
    const doomed = await preview("account_delete", {
      accountId: saved.recordId,
    });
    await confirm(doomed);
    expect(await confirm(doomed)).toMatchObject({
      recordId: saved.recordId,
      replayed: true,
    });
    expect(await f.asUser("select id from public.accounts")).toHaveLength(1);
  });

  it("cancels, expires and revokes pending management drafts without altering the ledger", async () => {
    const d = await preview("account_edit", {
      accountId: f.accountId,
      name: "New",
    });
    expect(await cancel(d)).toEqual({ cancelled: true });
    await expect(confirm(d)).rejects.toThrow("Preview unavailable");
    const expired = await preview("account_edit", {
      accountId: f.accountId,
      name: "New",
    });
    await f.db.query(
      "update orba_private.management_drafts set expires_at=now()-interval '1 second' where id=$1",
      [expired.draftId],
    );
    await expect(confirm(expired)).rejects.toThrow("Preview unavailable");
    const disabled = await preview("account_edit", {
      accountId: f.accountId,
      name: "New",
    });
    await f.manageFinancialManagement(false);
    await f.manageFinancialManagement(true);
    await expect(confirm(disabled)).rejects.toThrow("Preview unavailable");
    const revoked = await preview("account_edit", {
      accountId: f.accountId,
      name: "New",
    });
    await f.manage("revoke");
    await expect(confirm(revoked)).rejects.toThrow("Invalid Orba connection");
    expect(
      (await f.db.query("select id from orba_private.management_drafts")).rows,
    ).toEqual([]);
    expect(await balance()).toBe("100");
  });
});

describe("transaction corrections", () => {
  it("edits expense amount, category and source with exact old/new balance effects; deletes once", async () => {
    const savings = await makeAccount({ openingBalance: "50" });
    const id = await expense({ amount: "12.340001" });
    const draft = await preview("transaction_edit", {
      transactionId: id,
      amount: "7.000001",
      accountId: savings,
      category: " Health ",
      date: "2027-01-16",
      notes: "corrected",
    });
    expect(draft.review).toMatchObject({
      before: { amount: "12.340001", category: "Dining" },
      after: { amount: "7.000001", category: "Health", accountId: savings },
      categoryEffect: "create",
      balanceEffects: expect.arrayContaining([
        expect.objectContaining({
          accountId: f.accountId,
          before: "87.659999",
          after: "100",
          delta: "12.340001",
        }),
        expect.objectContaining({
          accountId: savings,
          before: "50",
          after: "42.999999",
        }),
      ]),
    });
    expect(await balance()).toBe("87.659999");
    expect(
      await f.asUser("select id from public.categories where name='Health'"),
    ).toEqual([]);
    await confirm(draft);
    expect(await transaction(id)).toMatchObject({
      type: "expense",
      amount: "7.000001",
      category_name: "Health",
      account_id: savings,
      notes: "corrected",
    });
    expect(await balance()).toBe("100");
    expect(await balance(savings)).toBe("42.999999");
    const deletion = await preview("transaction_delete", { transactionId: id });
    await confirm(deletion);
    expect(await confirm(deletion)).toMatchObject({
      recordId: id,
      replayed: true,
    });
    expect(await transaction(id)).toBeUndefined();
    expect(await balance(savings)).toBe("50");
  });

  it("edits income and prevents deleting a spent inflow when the balance would become negative", async () => {
    const id = await income({ amount: "20" });
    await execute("transaction_edit", { transactionId: id, amount: "30.5" });
    expect(await balance()).toBe("130.5");
    await expense({ amount: "125" });
    const deletion = await preview("transaction_delete", { transactionId: id });
    expect(deletion.review).toMatchObject({ insufficientFunds: true });
    await expect(confirm(deletion)).rejects.toThrow(
      "Insufficient correction funds",
    );
    expect(await transaction(id)).toBeDefined();
    expect(await balance()).toBe("5.5");
  });

  it("corrects both transfer legs and the bank rate, then restores the original balances on deletion", async () => {
    const clp = await makeAccount({
      name: "Pesos",
      type: "checking",
      currency: "CLP",
      openingBalance: "90000",
    });
    const id = await transfer({
      sourceAccountId: clp,
      sourceCurrency: "CLP",
      sourceAmount: "9000",
      destinationAccountId: f.accountId,
      clpPerUsd: "900",
    });
    const draft = await preview("transaction_edit", {
      transactionId: id,
      amount: "18000",
      clpPerUsd: "1000",
    });
    expect(draft.review).toMatchObject({
      after: {
        currency: "CLP",
        amount: "18000",
        destinationCurrency: "USD",
        destinationAmount: "18",
        clpPerUsd: "1000",
      },
    });
    await confirm(draft);
    expect(await balance(clp)).toBe("72000");
    expect(await balance()).toBe("118");
    expect(await transaction(id)).toMatchObject({
      type: "transfer",
      category_id: null,
      metadata: {
        fx_pair: "CLP/USD",
        fx_source: "manual_bank_rate",
        clp_per_usd: 1000,
      },
    });
    await execute("transaction_delete", { transactionId: id });
    expect(await balance(clp)).toBe("90000");
    expect(await balance()).toBe("100");
    const savings = await makeAccount();
    const usd = await transfer({ destinationAccountId: savings });
    await execute("transaction_edit", {
      transactionId: usd,
      amount: "15.555555",
    });
    expect(await balance()).toBe("84.444445");
    expect(await balance(savings)).toBe("25.555555");
  });

  it("rolls back a failed correction including a newly prepared category", async () => {
    const id = await expense();
    const draft = await preview("transaction_edit", {
      transactionId: id,
      amount: "15",
      category: "New category",
    });
    await f.db
      .exec(`create function public.corrupt_fixture_line() returns trigger language plpgsql as $$
      begin new.amount := new.amount+1; return new; end; $$;
      create trigger corrupt_fixture_line before insert on public.transaction_lines for each row execute function public.corrupt_fixture_line();`);
    try {
      await expect(confirm(draft)).rejects.toThrow(
        "Management verification failed",
      );
      expect(await transaction(id)).toMatchObject({
        amount: "10.000000",
        category_name: "Dining",
      });
      expect(await balance()).toBe("90");
      expect(
        await f.asUser(
          "select id from public.categories where name='New category'",
        ),
      ).toEqual([]);
    } finally {
      await f.db.exec("drop function public.corrupt_fixture_line() cascade");
    }
    await confirm(draft);
    expect(await balance()).toBe("85");
  });

  it("undoes a confirmed installment and its linked reimbursement exactly once", async () => {
    const savings = await makeAccount();
    const commitmentId = await makePlan({
      kind: "external_installment",
      installmentCount: 2,
      installmentsCompleted: 1,
    });
    const pay = await f.recurringPaymentRpc<Draft>("preview", {
      commitmentId,
      accountId: f.accountId,
      paidOn: "2027-01-15",
      paymentMethod: "savings_reimbursement",
      destinationAccountId: savings,
    });
    const { transactionId } = await f.recurringPaymentRpc<{
      transactionId: string;
    }>("confirm", { draftId: pay.draftId, review: pay.review });
    expect(await planState(commitmentId)).toMatchObject({
      status: "completed",
      installments_completed: 2,
      due: "2027-02-28",
    });
    await expect(
      preview("transaction_delete", { transactionId }),
    ).rejects.toThrow("Linked payment requires a choice");
    const undo = await preview("transaction_delete", {
      transactionId,
      linkedPaymentAction: "undo_payment",
    });
    expect(undo.review).toMatchObject({
      relatedPlan: {
        action: "undo_payment",
        before: { status: "completed", installmentsCompleted: 2 },
        after: {
          status: "active",
          nextDueOn: "2027-01-31",
          installmentsCompleted: 1,
        },
      },
    });
    await confirm(undo);
    await confirm(undo);
    expect(await planState(commitmentId)).toMatchObject({
      status: "active",
      installments_completed: 1,
      due: "2027-01-31",
    });
    expect(await balance()).toBe("100");
    expect(await balance(savings)).toBe("10");
  });

  it("requires the original due date for a web-recorded payment and preserves linkage on edits", async () => {
    const commitmentId = await makePlan({
      kind: "external_installment",
      installmentCount: 3,
    });
    const [row] = await f.asUser<{ id: string }>(
      "select public.pay_recurring_commitment($1,$2,$3,'external_expense',null) as id",
      [commitmentId, "2027-01-15", f.accountId],
    );
    await execute("transaction_edit", {
      transactionId: row.id,
      amount: "12",
      notes: "Corrected",
    });
    expect(await transaction(row.id)).toMatchObject({
      metadata: {
        recurring_commitment_id: commitmentId,
        recurring_kind: "installment",
        payment_method: "external_expense",
      },
    });
    await expect(
      preview("transaction_delete", {
        transactionId: row.id,
        linkedPaymentAction: "undo_payment",
      }),
    ).rejects.toThrow("Original recurring due date required");
    await expect(
      preview("transaction_delete", {
        transactionId: row.id,
        linkedPaymentAction: "undo_payment",
        restoreDueOn: "2027-01-15",
      }),
    ).rejects.toThrow("Invalid restored due date");
    await execute("transaction_delete", {
      transactionId: row.id,
      linkedPaymentAction: "undo_payment",
      restoreDueOn: "2027-01-31",
    });
    expect(await planState(commitmentId)).toMatchObject({
      installments_completed: 0,
      due: "2027-01-31",
    });
    expect(await balance()).toBe("100");
  });
});

describe("account and plan lifecycle", () => {
  it("supports exact BTC holdings, emoji, opening and target balance changes, archival and empty deletion", async () => {
    const btc = await makeAccount({
      name: "BTC",
      type: "investment",
      currency: "BTC",
      openingBalance: "0.00493617",
      iconEmoji: "🪙",
    });
    expect(await balance(btc)).toBe("0.00493617");
    await execute("account_edit", {
      accountId: btc,
      openingBalance: "0.00500001",
      name: "Bitcoin",
    });
    expect(await balance(btc)).toBe("0.00500001");
    await execute("account_archive", { accountId: btc });
    expect(
      await f.asUser(
        "select id from public.accounts where archived_at is not null",
      ),
    ).toEqual([{ id: btc }]);
    await execute("account_restore", { accountId: btc });
    await execute("account_delete", { accountId: btc });
    const id = await expense({ amount: "12.5" });
    await execute("account_edit", {
      accountId: f.accountId,
      targetCurrentBalance: "80.12345678",
    });
    expect(await balance()).toBe("80.12345678");
    expect(await transaction(id)).toBeDefined();
    await expect(
      preview("account_edit", { accountId: f.accountId, currency: "CLP" }),
    ).rejects.toThrow("Account currency has history");
    await expect(
      preview("account_delete", { accountId: f.accountId }),
    ).rejects.toThrow("Account has financial history");
  });

  it("preserves an existing custom image and rejects a stale account review after an icon changes", async () => {
    const path = `${f.userId}/${f.accountId}/${randomUUID()}.png`;
    await f.asUser(
      "update public.accounts set icon_image_path=$2 where id=$1",
      [f.accountId, path],
    );
    const draft = await preview("account_edit", {
      accountId: f.accountId,
      name: "New",
    });
    expect(draft.review).toMatchObject({
      before: { hasCustomImage: true },
      after: { hasCustomImage: true },
    });
    expect(JSON.stringify(draft)).not.toContain(path);
    await confirm(draft);
    expect(
      await f.asUser(
        "select icon_image_path from public.accounts where id=$1",
        [f.accountId],
      ),
    ).toEqual([{ icon_image_path: path }]);
    const stale = await preview("account_edit", {
      accountId: f.accountId,
      name: "Again",
    });
    await f.asUser(
      "update public.accounts set icon_image_path=null,icon_emoji='🌱' where id=$1",
      [f.accountId],
    );
    await expect(confirm(stale)).rejects.toThrow("Preview unavailable");
  });

  it("creates and edits flexible recurring commitments and manages their statuses without posting transactions", async () => {
    const sub = await makePlan({ endsOn: "2027-06-30" });
    const installment = await makePlan({
      name: "Laptop",
      kind: "external_installment",
      installmentCount: 4,
      installmentsCompleted: 2,
    });
    await execute("recurring_edit", {
      commitmentId: installment,
      nextDueOn: "2027-02-15",
      amount: "90.12",
      installmentsCompleted: 3,
    });
    expect(await planState(installment)).toMatchObject({
      installment_count: 4,
      installments_completed: 3,
      due: "2027-02-15",
    });
    await execute("recurring_status", { commitmentId: sub, status: "paused" });
    expect(await planState(sub)).toMatchObject({ status: "paused" });
    await execute("recurring_status", { commitmentId: sub, status: "active" });
    await execute("recurring_status", {
      commitmentId: sub,
      status: "cancelled",
    });
    expect(await planState(sub)).toMatchObject({ status: "cancelled" });
    await expect(
      preview("recurring_edit", {
        commitmentId: installment,
        installmentsCompleted: 5,
      }),
    ).rejects.toThrow("Invalid installment progress");
    await execute("recurring_delete", { commitmentId: sub });
    expect(await f.asUser("select id from public.transactions")).toEqual([]);
    expect(await planState(sub)).toBeUndefined();
  });
});

describe("budgets and categories", () => {
  it("creates, updates, restores and removes budgets, while category rename preserves existing references", async () => {
    const cat = await execute("category_create", {
      name: "Travel",
      kind: "expense",
    });
    await expect(
      preview("category_create", { name: " travel ", kind: "expense" }),
    ).rejects.toThrow("Category name already exists");
    await execute("category_archive", { categoryId: cat });
    const p = await preview("budget_set", {
      category: "travel",
      month: "2027-01",
      currency: "USD",
      amount: "100.25",
    });
    expect(p.review).toMatchObject({
      categoryEffect: "restore",
      after: {
        category: "Travel",
        categoryId: cat,
        amount: "100.25",
        month: "2027-01",
      },
    });
    const { recordId: budget } = await confirm(p);
    expect(
      await execute("budget_set", {
        category: "Travel",
        month: "2027-01",
        currency: "USD",
        amount: "200",
      }),
    ).toBe(budget);
    const transactionId = await expense({ category: "Travel", amount: "15" });
    await execute("category_rename", { categoryId: cat, name: "Trips" });
    expect(await transaction(transactionId)).toMatchObject({
      category_id: cat,
      category_name: "Trips",
    });
    expect(await f.readRpc("budget", { month: "2027-01" })).toMatchObject({
      budgets: [
        expect.objectContaining({
          id: budget,
          category_name: "Trips",
          category_id: cat,
        }),
      ],
    });
    await expect(
      preview("category_delete", { categoryId: cat }),
    ).rejects.toThrow("Category has financial history");
    await execute("budget_delete", { budgetId: budget });
    await execute("category_archive", { categoryId: cat });
    await execute("category_restore", { categoryId: cat });
    await execute("transaction_delete", { transactionId });
    await execute("category_delete", { categoryId: cat });
    expect(await f.asUser("select id from public.monthly_budgets")).toEqual([]);
    expect(
      await f.asUser("select id from public.categories where id=$1", [cat]),
    ).toEqual([]);
  });
});

describe("management MCP transport", () => {
  it("previews and confirms all resource types through the actual MCP client and recovers an uncertain save", async () => {
    const calls: [string, Record<string, unknown>][] = [
      [
        "preview_account_change",
        {
          action: "create",
          name: "Cash",
          type: "cash",
          currency: "USD",
          openingBalance: "12,5",
          iconEmoji: "💵",
        },
      ],
      [
        "preview_recurring_change",
        {
          action: "create",
          kind: "subscription",
          name: "Gym",
          amount: "30",
          frequency: "monthly",
          startsOn: "2027-01-01",
          nextDueOn: "2027-01-31",
        },
      ],
      [
        "preview_category_change",
        { action: "create", name: "Food", kind: "expense" },
      ],
      [
        "preview_budget_change",
        {
          action: "set",
          category: "Food",
          month: "2027-01",
          currency: "USD",
          amount: "50.01",
        },
      ],
      [
        "preview_transaction_change",
        {
          action: "edit",
          transactionId: await expense(),
          notes: "Updated through MCP",
        },
      ],
    ];
    for (const [name, args] of calls) {
      const response = await client.callTool({ name, arguments: args });
      expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
      expect(response.structuredContent).toMatchObject({
        status: "awaiting_confirmation",
      });
      const { draftId, review } =
        response.structuredContent as unknown as Draft;
      loseReceipt = true;
      const failed = await client.callTool({
        name: "confirm_management",
        arguments: { draftId, review },
      });
      expect(failed.isError).toBe(true);
      expect(JSON.stringify(failed.content)).not.toContain(f.key);
      const result = await client.callTool({
        name: "confirm_management",
        arguments: { draftId, review },
      });
      expect(result.structuredContent).toMatchObject({
        verified: true,
        replayed: true,
        status: "previously_saved",
      });
    }
    expect(await f.asUser("select id from public.accounts")).toHaveLength(2);
    expect(
      await f.asUser("select id from public.recurring_commitments"),
    ).toHaveLength(1);
    expect(
      await f.asUser("select id from public.monthly_budgets"),
    ).toHaveLength(1);
    expect(await f.asUser("select notes from public.transactions")).toEqual([
      { notes: "Updated through MCP" },
    ]);
    const pending = await client.callTool({
      name: "preview_account_change",
      arguments: { action: "edit", accountId: f.accountId, name: "Cancelled" },
    });
    const { draftId } = pending.structuredContent as unknown as Draft;
    expect(
      (
        await client.callTool({
          name: "cancel_management",
          arguments: { draftId },
        })
      ).structuredContent,
    ).toEqual({ cancelled: true });
  });
});
