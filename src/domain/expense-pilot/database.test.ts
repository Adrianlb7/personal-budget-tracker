// @vitest-environment node
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createExpenseDatabase } from "@/test/expense-database";

let fixture: Awaited<ReturnType<typeof createExpenseDatabase>>;

beforeAll(async () => {
  fixture = await createExpenseDatabase();
}, 30_000);
beforeEach(async () => fixture.reset());
afterAll(async () => fixture?.db.close());

function expense() {
  return {
    accountId: fixture.accountId,
    amount: "12.500001",
    category: "Dining",
    currency: "USD",
    date: "2026-12-17",
    description: "Lunch",
  };
}

async function preview(input = expense()) {
  const { draftId, expiresAt, ...review } = await fixture.rpc<
    typeof input & { draftId: string; expiresAt: string; accountName: string }
  >("preview", input);
  expect(expiresAt).toEqual(expect.any(String));
  return { draftId, review };
}

function confirmDraft(draft: Awaited<ReturnType<typeof preview>>) {
  return fixture.rpc<{ transactionId: string }>("confirm", draft);
}

async function expectEmptyLedger() {
  expect(await fixture.asUser("select id from public.transactions")).toEqual(
    [],
  );
  expect(
    await fixture.asUser("select id from public.transaction_lines"),
  ).toEqual([]);
}

it("keeps the management RPC and private tables unavailable to the connector", async () => {
  const { db, asUser, manage, fingerprint, rpc } = fixture;
  expect((await manage("status")).expiresAt).toEqual(expect.any(String));
  await expect(
    db.transaction(async (tx) => {
      await tx.exec("set local role anon");
      await tx.query("select public.manage_expense_connector('pair', $1)", [
        fingerprint,
      ]);
    }),
  ).rejects.toMatchObject({ code: "42501" });
  for (const table of ["expense_grants", "expense_drafts"]) {
    await expect(
      asUser(`select * from orba_private.${table}`),
    ).rejects.toMatchObject({ code: "42501" });
    const { rows } = await db.query(
      `select relrowsecurity,
              has_table_privilege('anon', oid, 'SELECT, INSERT, UPDATE, DELETE') as exposed
         from pg_class where oid = $1::regclass`,
      [`orba_private.${table}`],
    );
    expect(rows).toEqual([{ relrowsecurity: true, exposed: false }]);
  }
  for (const key of ["", fingerprint, randomBytes(32).toString("hex")]) {
    await expect(rpc("options", {}, key)).rejects.toThrow(
      "Invalid expense connection",
    );
  }
});

it("rejects reuse of a revoked fingerprint and requires a fresh preview after pairing again", async () => {
  const { manage, fingerprint, rpc } = fixture;
  const draft = await preview();
  const freshKey = randomBytes(32).toString("hex");
  const freshCode = createHash("sha256").update(freshKey).digest("hex");
  await expect(manage("pair", freshCode)).rejects.toThrow(
    "Pairing already used",
  );
  await manage("revoke");
  await expect(manage("pair", fingerprint)).rejects.toThrow(
    "Pairing already used",
  );
  await manage("pair", freshCode);
  await expect(rpc("options")).rejects.toThrow("Invalid expense connection");
  await expect(rpc("confirm", draft, freshKey)).rejects.toThrow(
    "Preview unavailable",
  );
  await expectEmptyLedger();
});

it("limits lookups to active owned USD accounts and expense categories", async () => {
  const { db, rpc, userId, accountId } = fixture;
  const other = randomUUID();
  const otherAccount = randomUUID();
  const archived = randomUUID();
  const clp = randomUUID();
  const btc = randomUUID();
  await db.query("insert into auth.users (id) values ($1)", [other]);
  await db.query(
    `
    insert into public.accounts (id, user_id, name, type, currency, archived_at)
    values ($1, $2, 'Private', 'cash', 'USD', null),
           ($3, $4, 'Old', 'cash', 'USD', now()),
           ($5, $4, 'Pesos', 'cash', 'CLP', null),
           ($6, $4, 'Bitcoin', 'investment', 'BTC', null)
  `,
    [otherAccount, other, archived, userId, clp, btc],
  );
  await db.query(
    `
    insert into public.categories (user_id, name, kind, archived_at)
    values ($1, 'Private', 'expense', null), ($2, 'Unused', 'expense', now()),
           ($2, 'Salary', 'income', null)
  `,
    [other, userId],
  );

  expect(await rpc("options")).toEqual({
    accounts: [{ id: accountId, name: "Checking", type: "checking" }],
    categories: ["Dining"],
  });
  for (const id of [otherAccount, archived, clp, btc]) {
    await expect(preview({ ...expense(), accountId: id })).rejects.toThrow(
      "Expense account unavailable",
    );
  }
  await expectEmptyLedger();
});

it("binds each draft to its own grant, including across users", async () => {
  const { db, manage, rpc } = fixture;
  const other = randomUUID();
  const otherKey = randomBytes(32).toString("hex");
  await db.query("insert into auth.users (id) values ($1)", [other]);
  expect(await manage("status", null, other)).toEqual({ expiresAt: null });
  await manage(
    "pair",
    createHash("sha256").update(otherKey).digest("hex"),
    other,
  );
  const draft = await preview();
  await expect(
    rpc("cancel", { draftId: draft.draftId }, otherKey),
  ).rejects.toThrow("Preview unavailable");
  await expect(rpc("confirm", draft, otherKey)).rejects.toThrow(
    "Preview unavailable",
  );
  await manage("revoke", null, other);
  await expectEmptyLedger();
  await expect(confirmDraft(draft)).resolves.toHaveProperty("transactionId");
});

it("rejects invalid amounts, dates and attempts to broaden the scope at the database boundary", async () => {
  const { rpc } = fixture;
  await expect(rpc("transfer", expense())).rejects.toThrow();
  for (const invalid of [
    { amount: "0" },
    { amount: "-1" },
    { amount: "1.0000001" },
    { amount: 12 },
    { date: "2026-02-30" },
    { currency: "CLP" },
    { description: "" },
    { category: null },
    { type: "income" },
    { user_id: randomUUID() },
  ]) {
    await expect(
      rpc("preview", { ...expense(), ...invalid }),
    ).rejects.toThrow();
  }
  await expectEmptyLedger();
});

it("requires the exact reviewed fields on both confirmation and retry", async () => {
  const { rpc } = fixture;
  const draft = await preview();
  await expect(
    confirmDraft({ ...draft, draftId: randomUUID() }),
  ).rejects.toThrow("Preview unavailable");
  await expect(rpc("confirm", { draftId: draft.draftId })).rejects.toThrow(
    "Preview mismatch",
  );
  await expect(rpc("confirm", { ...draft, amount: "1" })).rejects.toThrow(
    "Invalid expense request",
  );
  for (const field of Object.keys(draft.review)) {
    const review = { ...draft.review, [field]: "changed" };
    await expect(confirmDraft({ ...draft, review })).rejects.toThrow(
      "Preview mismatch",
    );
  }
  await expectEmptyLedger();
  await confirmDraft(draft);
  await expect(
    confirmDraft({ ...draft, review: { ...draft.review, amount: "12.50" } }),
  ).rejects.toThrow("Preview mismatch");
});

it("invalidates a replaced preview, and cancellation creates neither a payment nor a category", async () => {
  const { rpc, asUser } = fixture;
  const first = await preview();
  const second = await preview({
    ...expense(),
    category: "New",
    amount: "9.99",
  });
  await expect(confirmDraft(first)).rejects.toThrow("Preview unavailable");
  expect(await rpc("cancel", { draftId: second.draftId })).toEqual({
    cancelled: true,
  });
  await expect(confirmDraft(second)).rejects.toThrow("Preview unavailable");
  expect(await asUser("select name from public.categories")).toEqual([
    { name: "Dining" },
  ]);
  await expectEmptyLedger();
});

it("only restores an archived category on confirmation and debits the exact approved amount once", async () => {
  const { accountId, asUser, db, userId } = fixture;
  await asUser("update public.categories set archived_at = now()");
  const draft = await preview({ ...expense(), category: "dining" });
  expect(draft.review).toEqual({ ...expense(), accountName: "Checking" });
  expect(
    await asUser(
      "select name from public.categories where archived_at is null",
    ),
  ).toEqual([]);
  await expectEmptyLedger();

  // PGlite serializes client requests on one session. This checks retries
  // against the committed receipt, not PostgreSQL inter-session scheduling.
  const [first, retry] = await Promise.all([
    confirmDraft(draft),
    confirmDraft(draft),
  ]);
  expect(first).toMatchObject({ verified: true, replayed: false });
  expect(retry).toMatchObject({
    transactionId: first.transactionId,
    verified: true,
    replayed: true,
  });
  await expect(
    fixture.rpc("cancel", { draftId: draft.draftId }),
  ).rejects.toThrow("Expense already saved");
  expect(
    await asUser(`
    select id, user_id, account_id, type, currency, amount, direction,
           description, date::text, category_name from public.transaction_details
  `),
  ).toEqual([
    {
      id: first.transactionId,
      user_id: userId,
      account_id: accountId,
      type: "expense",
      currency: "USD",
      amount: "12.500001",
      direction: "outflow",
      description: "Lunch",
      date: "2026-12-17",
      category_name: "Dining",
    },
  ]);
  expect(
    await asUser("select name, archived_at from public.categories"),
  ).toEqual([{ name: "Dining", archived_at: null }]);
  expect(
    await asUser("select current_balance from public.account_details"),
  ).toEqual([{ current_balance: "87.49999900" }]);

  await db.exec(
    "update orba_private.expense_drafts set expires_at = now() - interval '1 minute'",
  );
  expect((await confirmDraft(draft)).transactionId).toBe(first.transactionId);
  await asUser("select public.delete_financial_transaction($1)", [
    first.transactionId,
  ]);
  expect((await confirmDraft(draft)).transactionId).toBe(first.transactionId);
  await expectEmptyLedger();
});

it("rolls back the entire write and allows a retry if verification fails", async () => {
  const { db, asUser } = fixture;
  const draft = await preview({ ...expense(), category: "New" });
  // Simulate a ledger bug in disposable PostgreSQL after validation.
  await db.exec(`
    create function wrong_amount() returns trigger language plpgsql as $$
      begin new.amount := 1; return new; end;
    $$;
    create trigger wrong_amount before insert on public.transaction_lines
    for each row execute function wrong_amount();
  `);
  try {
    await expect(confirmDraft(draft)).rejects.toThrow(
      "Expense verification failed",
    );
    await expectEmptyLedger();
    expect(await asUser("select name from public.categories")).toEqual([
      { name: "Dining" },
    ]);
  } finally {
    await db.exec("drop function wrong_amount() cascade");
  }
  await expect(confirmDraft(draft)).resolves.toMatchObject({
    verified: true,
    replayed: false,
  });
});

it.each([
  ["archived_at = now()", "Expense account unavailable"],
  ["name = 'Replaced'", "Preview unavailable"],
  ["type = 'credit_debt'", "Preview unavailable"],
  ["opening_balance = 12.50", "Insufficient funds"],
])("rechecks the account before writing after %s", async (change, error) => {
  const draft = await preview();
  await fixture.asUser(`update public.accounts set ${change}`);
  await expect(confirmDraft(draft)).rejects.toThrow(error);
  await expectEmptyLedger();
});

it("rejects a pending draft after expiry", async () => {
  const draft = await preview();
  await fixture.db.exec(
    "update orba_private.expense_drafts set expires_at = now() - interval '1 minute'",
  );
  await expect(confirmDraft(draft)).rejects.toThrow("Preview unavailable");
  await expectEmptyLedger();
});

it("keeps the balance private during preview and prevents an overdraft on save", async () => {
  const draft = await preview({ ...expense(), amount: "100.000001" });
  expect(draft.review).toEqual({
    ...expense(),
    amount: "100.000001",
    accountName: "Checking",
  });
  await expect(confirmDraft(draft)).rejects.toThrow("Insufficient funds");
  await expectEmptyLedger();
});

it.each(["expired", "revoked"])(
  "denies every operation once access is %s",
  async (state) => {
    const { db, manage, rpc } = fixture;
    const draft = await preview();
    if (state === "expired") {
      await db.exec(
        "update orba_private.expense_grants set expires_at = now() - interval '1 minute'",
      );
    } else {
      await manage("revoke");
    }
    expect(await manage("status")).toEqual({ expiresAt: null });
    await expect(rpc("options")).rejects.toThrow("Invalid expense connection");
    await expect(preview()).rejects.toThrow("Invalid expense connection");
    await expect(rpc("cancel", { draftId: draft.draftId })).rejects.toThrow(
      "Invalid expense connection",
    );
    await expect(confirmDraft(draft)).rejects.toThrow(
      "Invalid expense connection",
    );
    await expectEmptyLedger();
  },
);
