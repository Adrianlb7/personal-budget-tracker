// @vitest-environment node
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createExpenseDatabase } from "@/test/expense-database";
import { expenseRPC, recurringPaymentRPC } from "@/domain/expense-pilot/rpc";
import { createExpenseServer } from "@/domain/expense-pilot/server";
import { decimal } from "@/lib/money/decimal";
import {
  calculateTransactionTotals,
  type FinancialEntry,
} from "@/domain/transactions/calculations";
import { registerRecurringPaymentTools } from "./connector";
import { nextRecurringDate } from "./payment-schedule";
import type { RecurringFrequency } from "./types";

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
  expiresAt: string;
  review: Record<string, unknown>;
};
type Receipt = { transactionId: string; verified: boolean; replayed: boolean };

let f: Fixture;
let client: Client;
let ids: {
  subscription: string;
  installment: string;
  savings: string;
  clp: string;
  archived: string;
};
let loseReceipt: boolean;

async function account(
  name: string,
  type: string,
  currency = "USD",
  owner = f.userId,
  archived = false,
) {
  const id = randomUUID();
  await f.db.query(
    `insert into public.accounts(id,user_id,name,type,currency,opening_balance,archived_at)
    values ($1,$2,$3,$4,$5,10,case when $6 then now() else null end)`,
    [id, owner, name, type, currency, archived],
  );
  return id;
}

async function plan({
  name = "Subscription",
  kind = "subscription",
  amount = "12.340001",
  frequency = "monthly",
  dueOn = "2027-01-31",
  endsOn = null as string | null,
  status = "active",
  owner = f.userId,
} = {}) {
  const id = randomUUID();
  await f.db.query(
    `insert into public.recurring_commitments(id,user_id,name,kind,amount,currency,frequency,starts_on,next_due_on,ends_on,installment_count,installments_completed,status)
    values ($1,$2,$3,$4,$5,'USD',$6,'2026-01-01',$7,$8,case when $4='external_installment' then 2 end,
      case when $4='external_installment' then 1 end,$9)`,
    [id, owner, name, kind, amount, frequency, dueOn, endsOn, status],
  );
  return id;
}

beforeAll(async () => {
  f = await createExpenseDatabase();
  expect(await f.manageRecurringPayments(null)).toEqual({ enabled: false });
  const server = createExpenseServer(expenseRPC);
  registerRecurringPaymentTools(server, recurringPaymentRPC);
  const [front, back] = InMemoryTransport.createLinkedPair();
  await server.connect(back);
  client = new Client({
    name: "orba-recurring-payment-test",
    version: "1.0.0",
  });
  await client.connect(front);
}, 30_000);

beforeEach(async () => {
  await f.reset();
  ids = {
    savings: await account("Savings", "savings"),
    clp: await account("Pesos", "checking", "CLP"),
    archived: await account("Archived", "savings", "USD", f.userId, true),
    subscription: await plan({ name: "Gym" }),
    installment: await plan({
      name: "Laptop",
      kind: "external_installment",
      amount: "25.500001",
    }),
  };
  await f.manageRecurringPayments(true);
  mockReadKey.mockResolvedValue(f.key);
  loseReceipt = false;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      const headers = new Headers(init.headers);
      if (
        url !== origin + "/rest/v1/rpc/recurring_payment_connector" ||
        init.method !== "POST" ||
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
        result = await f.recurringPaymentRpc(p_action, p_input);
      } catch (error) {
        return Response.json(
          { message: (error as Error).message, details: f.key },
          { status: 400 },
        );
      }
      if (loseReceipt && p_action === "confirm") {
        loseReceipt = false;
        throw new Error("Lost fixture response " + f.key);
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

const payment = (overrides: Record<string, unknown> = {}) => ({
  commitmentId: ids.subscription,
  accountId: f.accountId,
  paidOn: "2027-01-15",
  paymentMethod: "external_expense",
  destinationAccountId: null,
  ...overrides,
});
const preview = (overrides?: Record<string, unknown>) =>
  f.recurringPaymentRpc<Draft>("preview", payment(overrides));
const confirm = ({ draftId, review }: Draft, key = f.key) =>
  f.recurringPaymentRpc<Receipt>("confirm", { draftId, review }, key);
const cancel = ({ draftId }: Draft) =>
  f.recurringPaymentRpc("cancel", { draftId });

async function balance(id: string) {
  const [row] = await f.asUser<{ current_balance: string }>(
    "select current_balance from public.account_details where id=$1",
    [id],
  );
  return decimal(row.current_balance).toFixed();
}

async function planState(id: string) {
  const [row] = await f.asUser(
    "select next_due_on::text as due, installments_completed as completed, status from public.recurring_commitments where id=$1",
    [id],
  );
  return row;
}

async function ledger() {
  return f.asUser(
    "select id,type,date::text,description,metadata,category_name,account_id,amount,currency,destination_account_id,destination_amount from public.transaction_details order by created_at,id",
  );
}

async function expenseDraft() {
  const { draftId, expiresAt, ...review } = await f.rpc<
    Draft & Record<string, unknown>
  >("preview", {
    accountId: f.accountId,
    amount: "1",
    currency: "USD",
    category: "Dining",
    date: "2027-01-15",
    description: "Lunch",
  });
  return { draftId, expiresAt, review };
}

async function incomeDraft() {
  return f.movementRpc<Draft>("preview_income", {
    accountId: f.accountId,
    amount: "1",
    currency: "USD",
    category: "Salary",
    date: "2027-01-15",
    description: "Income",
    notes: "",
  });
}

describe("permissions and owned choices", () => {
  it("requires the new scope and restricts private tables and permission management", async () => {
    const expires = await f.manage("status");
    await f.manageRead(true);
    await f.manageMovements(true);
    await f.manageRecurringPayments(false);
    await expect(f.recurringPaymentRpc("options")).rejects.toThrow(
      "Recurring payment access disabled",
    );
    await expect(preview()).rejects.toThrow(
      "Recurring payment access disabled",
    );
    expect(await f.manageRead(null)).toEqual({ enabled: true });
    expect(await f.manageMovements(null)).toEqual({ enabled: true });
    const denied = await client.callTool({ name: "recurring_payment_options" });
    expect(denied.isError).toBe(true);
    expect(JSON.stringify(denied.content)).toContain(
      "Enable recurring payment access",
    );
    expect(JSON.stringify(denied.content)).not.toContain(f.key);
    await expect(
      f.db.transaction(async (tx) => {
        await tx.exec("set local role anon");
        await tx.query("select public.manage_recurring_payment_access(true)");
      }),
    ).rejects.toMatchObject({ code: "42501" });
    await expect(
      f.asUser("select * from orba_private.recurring_payment_drafts"),
    ).rejects.toMatchObject({ code: "42501" });
    await expect(
      f.asUser("select public.recurring_payment_connector('options','{}')"),
    ).rejects.toMatchObject({ code: "42501" });
    expect(await f.manageRecurringPayments(true)).toEqual({ enabled: true });
    expect(await f.manage("status")).toEqual(expires);
    await expect(
      f.recurringPaymentRpc("options", {}, "0".repeat(64)),
    ).rejects.toThrow("Invalid Orba connection");
  });

  it("lists only active USD accounts and payable owned plans and rejects other owners' records", async () => {
    await plan({ name: "Paused", status: "paused" });
    await plan({ name: "Completed", status: "completed" });
    await plan({ name: "Cancelled", status: "cancelled" });
    await plan({ name: "Ended", endsOn: "2027-01-01" });
    const exhausted = await plan({
      name: "Exhausted",
      kind: "external_installment",
    });
    await f.asUser(
      "update public.recurring_commitments set installments_completed=installment_count where id=$1",
      [exhausted],
    );
    const otherOwner = randomUUID();
    await f.db.query("insert into auth.users(id) values ($1)", [otherOwner]);
    const otherAccount = await account(
      "Other account",
      "savings",
      "USD",
      otherOwner,
    );
    const otherPlan = await plan({
      name: "Other commitment",
      owner: otherOwner,
    });
    const otherKey = randomBytes(32).toString("hex");
    await f.manage(
      "pair",
      createHash("sha256").update(otherKey).digest("hex"),
      otherOwner,
    );
    expect(await f.manageRecurringPayments(null, otherOwner)).toEqual({
      enabled: false,
    });
    await f.manageRecurringPayments(true, otherOwner);

    const choices = await f.recurringPaymentRpc<{
      accounts: { id: string }[];
      commitments: { id: string }[];
    }>("options");
    expect(choices.accounts.map((item) => item.id).sort()).toEqual(
      [f.accountId, ids.savings].sort(),
    );
    expect(choices.commitments.map((item) => item.id).sort()).toEqual(
      [ids.subscription, ids.installment].sort(),
    );
    await expect(preview({ commitmentId: otherPlan })).rejects.toThrow(
      "Recurring commitment unavailable",
    );
    await expect(preview({ accountId: otherAccount })).rejects.toThrow(
      "Recurring payment account unavailable",
    );
    const draft = await preview();
    await expect(confirm(draft, otherKey)).rejects.toThrow(
      "Preview unavailable",
    );
    expect(await ledger()).toEqual([]);
  });
});

describe("recurring ledger and schedule", () => {
  it("previews exact subscription details and posts once with the existing ledger metadata", async () => {
    const draft = await preview();
    expect(draft.review).toMatchObject({
      commitmentId: ids.subscription,
      commitmentName: "Gym",
      kind: "subscription",
      amount: "12.340001",
      currency: "USD",
      transactionType: "expense",
      category: "Subscription",
      paidOn: "2027-01-15",
      dueOn: "2027-01-31",
      nextDueOnAfter: "2027-02-28",
      statusAfter: "active",
      sourceAccountId: f.accountId,
      destinationAccountId: null,
      installmentsCompletedBefore: null,
      installmentsCompletedAfter: null,
    });
    expect(await ledger()).toEqual([]);
    expect(await balance(f.accountId)).toBe("100");
    expect(await planState(ids.subscription)).toEqual({
      due: "2027-01-31",
      completed: null,
      status: "active",
    });
    expect(
      await f.asUser(
        "select id from public.categories where name='Subscription'",
      ),
    ).toEqual([]);
    const [first, second] = await Promise.all([confirm(draft), confirm(draft)]);
    expect(first).toMatchObject({ verified: true, replayed: false });
    expect(second).toEqual({ ...first, replayed: true });
    expect(await balance(f.accountId)).toBe("87.659999");
    expect(await planState(ids.subscription)).toEqual({
      due: "2027-02-28",
      completed: null,
      status: "active",
    });
    expect(await ledger()).toEqual([
      expect.objectContaining({
        id: first.transactionId,
        type: "expense",
        amount: "12.340001",
        currency: "USD",
        description: "Gym",
        date: "2027-01-15",
        category_name: "Subscription",
        metadata: {
          recurring_commitment_id: ids.subscription,
          recurring_kind: "subscription",
          payment_method: "external_expense",
        },
      }),
    ]);
    await expect(cancel(draft)).rejects.toThrow(
      "Recurring payment already saved",
    );
  });

  it("records an external installment as an expense and completes its final payment", async () => {
    const draft = await preview({ commitmentId: ids.installment });
    expect(draft.review).toMatchObject({
      category: "Installment",
      installmentCount: 2,
      installmentsCompletedBefore: 1,
      installmentsCompletedAfter: 2,
      statusAfter: "completed",
    });
    const receipt = await confirm(draft);
    expect(await balance(f.accountId)).toBe("74.499999");
    expect(await planState(ids.installment)).toEqual({
      due: "2027-02-28",
      completed: 2,
      status: "completed",
    });
    expect(await ledger()).toEqual([
      expect.objectContaining({
        id: receipt.transactionId,
        type: "expense",
        category_name: "Installment",
        metadata: {
          recurring_commitment_id: ids.installment,
          recurring_kind: "installment",
          payment_method: "external_expense",
        },
      }),
    ]);
    await expect(preview({ commitmentId: ids.installment })).rejects.toThrow(
      "Recurring commitment unavailable",
    );
  });

  it("refunds savings as a linked transfer with two equal USD legs", async () => {
    const draft = await preview({
      commitmentId: ids.installment,
      paymentMethod: "savings_reimbursement",
      destinationAccountId: ids.savings,
    });
    expect(draft.review).toMatchObject({
      transactionType: "transfer",
      category: null,
      destinationAccountId: ids.savings,
      destinationAccountName: "Savings",
      destinationAmount: "25.500001",
      destinationCurrency: "USD",
    });
    const receipt = await confirm(draft);
    expect(await balance(f.accountId)).toBe("74.499999");
    expect(await balance(ids.savings)).toBe("35.500001");
    expect(await planState(ids.installment)).toMatchObject({
      completed: 2,
      status: "completed",
    });
    expect(await ledger()).toEqual([
      expect.objectContaining({
        id: receipt.transactionId,
        type: "transfer",
        category_name: null,
        amount: "25.500001",
        destination_amount: "25.500001",
        destination_account_id: ids.savings,
        metadata: {
          recurring_commitment_id: ids.installment,
          recurring_kind: "installment",
          payment_method: "savings_reimbursement",
        },
      }),
    ]);
    expect(
      await f.asUser(
        "select id from public.categories where name='Installment'",
      ),
    ).toEqual([]);
    await f.manageRead(true);
    expect(
      await f.readRpc("schedule", { recurringId: ids.installment }),
    ).toMatchObject({
      commitment: { status: "completed", installments_completed: 2 },
      payments: [
        expect.objectContaining({
          id: receipt.transactionId,
          type: "transfer",
          date: "2027-01-15",
        }),
      ],
    });
    const entries = await f.asUser<FinancialEntry>(
      "select amount,type from public.transaction_details",
    );
    expect(calculateTransactionTotals(entries)).toEqual({
      income: "0",
      expense: "0",
    });
  });

  it.each([
    ["weekly", "2027-01-29"],
    ["monthly", "2027-01-31"],
    ["yearly", "2028-02-29"],
  ] as const)(
    "follows %s calendar progression and ends a finite subscription",
    async (frequency: RecurringFrequency, dueOn) => {
      const commitmentId = await plan({
        name: "Finite",
        frequency,
        dueOn,
        endsOn: dueOn,
      });
      const draft = await preview({ commitmentId });
      const expected = nextRecurringDate(dueOn, frequency);
      expect(draft.review).toMatchObject({
        nextDueOnAfter: expected,
        statusAfter: "completed",
      });
      await confirm(draft);
      expect(await planState(commitmentId)).toEqual({
        due: expected,
        status: "completed",
        completed: null,
      });
    },
  );

  it("rejects insufficient funds atomically and permits a later identical confirmation after funds arrive", async () => {
    const commitmentId = await plan({ amount: "101" });
    const draft = await preview({ commitmentId });
    await expect(confirm(draft)).rejects.toThrow(
      "Insufficient recurring payment funds",
    );
    expect(await ledger()).toEqual([]);
    expect(await balance(f.accountId)).toBe("100");
    expect(await planState(commitmentId)).toMatchObject({
      due: "2027-01-31",
      status: "active",
    });
    expect(
      await f.asUser(
        "select id from public.categories where name='Subscription'",
      ),
    ).toEqual([]);
    await f.asUser(
      "update public.accounts set opening_balance=102 where id=$1",
      [f.accountId],
    );
    expect(await confirm(draft)).toMatchObject({
      verified: true,
      replayed: false,
    });
    expect(await balance(f.accountId)).toBe("1");
  });

  it("rolls back the payment and category when plan progression cannot be verified", async () => {
    const draft = await preview();
    await f.db
      .exec(`create function public.keep_fixture_due() returns trigger language plpgsql as $$
      begin new.next_due_on := old.next_due_on; return new; end; $$;
      create trigger keep_fixture_due before update on public.recurring_commitments
      for each row execute function public.keep_fixture_due();`);
    try {
      await expect(confirm(draft)).rejects.toThrow(
        "Recurring payment verification failed",
      );
      expect(await ledger()).toEqual([]);
      expect(await balance(f.accountId)).toBe("100");
      expect(await planState(ids.subscription)).toMatchObject({
        due: "2027-01-31",
        status: "active",
      });
      expect(
        await f.asUser(
          "select id from public.categories where name='Subscription'",
        ),
      ).toEqual([]);
    } finally {
      await f.db.exec("drop function public.keep_fixture_due() cascade");
    }
    expect(await confirm(draft)).toMatchObject({ verified: true });
  });
});

describe("exact reviews and draft lifecycle", () => {
  it("rejects edited or already paid plans and tampered reviews while preserving all real entries", async () => {
    const original = await preview();
    await expect(
      confirm({ ...original, review: { ...original.review, amount: "0.01" } }),
    ).rejects.toThrow("Preview mismatch");
    await f.asUser(
      "update public.recurring_commitments set amount=20 where id=$1",
      [ids.subscription],
    );
    await expect(confirm(original)).rejects.toThrow("Preview unavailable");
    const revised = await preview();
    // Exercise the ordinary web RPC against disposable records, after preview.
    await f.asUser(
      "select public.pay_recurring_commitment($1,$2,$3,'external_expense',null)",
      [ids.subscription, "2027-01-15", f.accountId],
    );
    await expect(confirm(revised)).rejects.toThrow("Preview unavailable");
    expect(await ledger()).toHaveLength(1);
    expect(await balance(f.accountId)).toBe("80");
    expect(await planState(ids.subscription)).toMatchObject({
      due: "2027-02-28",
      status: "active",
    });
  });

  it("blocks invalid payment routes and changed or archived accounts", async () => {
    await expect(
      preview({
        paymentMethod: "savings_reimbursement",
        destinationAccountId: ids.savings,
      }),
    ).rejects.toThrow("Invalid recurring payment route");
    for (const destinationAccountId of [
      ids.clp,
      f.accountId,
      ids.archived,
      null,
    ]) {
      await expect(
        preview({
          commitmentId: ids.installment,
          paymentMethod: "savings_reimbursement",
          destinationAccountId,
        }),
      ).rejects.toThrow(/Invalid recurring payment (route|request)/);
    }
    await expect(preview({ amount: "1" })).rejects.toThrow(
      "Invalid recurring payment request",
    );
    await expect(preview({ accountId: ids.clp })).rejects.toThrow(
      "Recurring payment account unavailable",
    );
    const original = await preview();
    await f.asUser("update public.accounts set name='Renamed' where id=$1", [
      f.accountId,
    ]);
    await expect(confirm(original)).rejects.toThrow("Preview unavailable");
    const reimbursement = await preview({
      commitmentId: ids.installment,
      paymentMethod: "savings_reimbursement",
      destinationAccountId: ids.savings,
    });
    await f.asUser("update public.accounts set archived_at=now() where id=$1", [
      ids.savings,
    ]);
    await expect(confirm(reimbursement)).rejects.toThrow(
      "Invalid recurring payment route",
    );
    expect(await ledger()).toEqual([]);
  });

  it("replaces pending previews across all connector types without invalidating drafts on a failed preview", async () => {
    await f.manageMovements(true);
    const expense = await expenseDraft();
    const first = await preview();
    await expect(
      f.rpc("confirm", { draftId: expense.draftId, review: expense.review }),
    ).rejects.toThrow("Preview unavailable");
    const income = await incomeDraft();
    await expect(confirm(first)).rejects.toThrow("Preview unavailable");
    const second = await preview();
    await expect(
      f.movementRpc("confirm", {
        draftId: income.draftId,
        review: income.review,
      }),
    ).rejects.toThrow("Preview unavailable");
    await expect(preview({ accountId: ids.archived })).rejects.toThrow(
      "Recurring payment account unavailable",
    );
    const third = await preview();
    await expect(confirm(second)).rejects.toThrow("Preview unavailable");
    await expenseDraft();
    await expect(confirm(third)).rejects.toThrow("Preview unavailable");
    const final = await preview();
    await expect(preview({ accountId: ids.clp })).rejects.toThrow(
      "Recurring payment account unavailable",
    );
    expect(await cancel(final)).toEqual({ cancelled: true });
    await expect(confirm(final)).rejects.toThrow("Preview unavailable");
    expect(await ledger()).toEqual([]);
  });

  it("expires, disables and revokes pending drafts while retaining saved ledger history", async () => {
    const expired = await preview();
    await f.db.query(
      "update orba_private.recurring_payment_drafts set expires_at=now()-interval '1 second' where id=$1",
      [expired.draftId],
    );
    await expect(confirm(expired)).rejects.toThrow("Preview unavailable");
    const disabled = await preview();
    await f.manageRecurringPayments(false);
    await f.manageRecurringPayments(true);
    await expect(confirm(disabled)).rejects.toThrow("Preview unavailable");
    const saved = await preview();
    await confirm(saved);
    const pending = await preview();
    await f.manage("revoke");
    await expect(confirm(pending)).rejects.toThrow("Invalid Orba connection");
    expect(
      (await f.db.query("select id from orba_private.recurring_payment_drafts"))
        .rows,
    ).toEqual([]);
    expect(await ledger()).toHaveLength(1);
  });
});

describe("recurring payment MCP tools", () => {
  it("returns a review and resends an identical confirmation after a lost receipt", async () => {
    const options = await client.callTool({
      name: "recurring_payment_options",
    });
    expect(options.isError).not.toBe(true);
    expect(options.structuredContent).toMatchObject({
      today: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
      commitments: expect.arrayContaining([
        expect.objectContaining({ id: ids.installment, amount: "25.500001" }),
      ]),
    });
    const { destinationAccountId: _destination, ...args } = payment({
      commitmentId: ids.installment,
    });
    void _destination;
    const result = await client.callTool({
      name: "preview_recurring_payment",
      arguments: args,
    });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      status: "awaiting_confirmation",
      review: { statusAfter: "completed", amount: "25.500001" },
    });
    const { draftId, review } = result.structuredContent as unknown as Draft;
    loseReceipt = true;
    const failed = await client.callTool({
      name: "confirm_recurring_payment",
      arguments: { draftId, review },
    });
    expect(failed.isError).toBe(true);
    expect(JSON.stringify(failed.content)).toContain(
      "Retry only the same confirmation",
    );
    expect(JSON.stringify(failed.content)).not.toContain(f.key);
    const recovered = await client.callTool({
      name: "confirm_recurring_payment",
      arguments: { draftId, review },
    });
    expect(recovered.structuredContent).toMatchObject({
      status: "previously_saved",
      replayed: true,
      message: "Congratulations, your installment plan is fully paid!",
    });
    expect(await ledger()).toHaveLength(1);
    expect(await planState(ids.installment)).toMatchObject({
      completed: 2,
      status: "completed",
    });
  });

  it("rejects an ambiguous reimbursement route and cancels a valid preview", async () => {
    const { destinationAccountId: _destination, ...args } = payment({
      commitmentId: ids.installment,
      paymentMethod: "savings_reimbursement",
    });
    void _destination;
    const invalid = await client.callTool({
      name: "preview_recurring_payment",
      arguments: args,
    });
    expect(invalid.isError).toBe(true);
    const result = await client.callTool({
      name: "preview_recurring_payment",
      arguments: { ...args, destinationAccountId: ids.savings },
    });
    expect(result.isError).not.toBe(true);
    const { draftId } = result.structuredContent as unknown as Draft;
    expect(
      (
        await client.callTool({
          name: "cancel_recurring_payment",
          arguments: { draftId },
        })
      ).structuredContent,
    ).toEqual({ cancelled: true });
    expect(await ledger()).toEqual([]);
    expect(await planState(ids.installment)).toMatchObject({
      completed: 1,
      status: "active",
    });
  });
});
