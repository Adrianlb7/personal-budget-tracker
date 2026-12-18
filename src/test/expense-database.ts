import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";

const migrations = [
  "20260829113000_create_profiles.sql",
  "20260830170000_create_accounts.sql",
  "20260904173000_create_transactions.sql",
  "20260904190000_add_safe_deletion.sql",
  "20260904220000_add_same_currency_transfers.sql",
  "20260904224500_create_recurring_commitments.sql",
  "20260904231000_add_recurring_payments.sql",
  "20260904233000_add_installment_payment_methods.sql",
  "20260904234500_fix_recurring_payment_permissions.sql",
  "20260905020000_add_btc_and_clp_usd_transfers.sql",
  "20260905030000_prevent_negative_account_balances.sql",
  "20260905133000_choose_subscription_payment_account.sql",
  "20260905140000_choose_installment_payment_route.sql",
  "20260905143000_prevent_recurring_overdrafts.sql",
  "20261118000000_add_account_icons.sql",
  "20261118010000_fix_account_icon_upload_policy.sql",
  "20261118020000_add_recurring_icons.sql",
  "20261118030000_add_transaction_icons.sql",
  "20261217000000_expense_connector.sql",
];

// PostgreSQL in memory. Only the Supabase roles, claims and HTTP headers are
// simulated. The ledger, RLS policies and RPCs all come from Orba's migrations.
export async function createExpenseDatabase() {
  const db = new PGlite();
  const userId = randomUUID();
  const accountId = randomUUID();
  const key = randomBytes(32).toString("hex");
  const fingerprint = createHash("sha256").update(key).digest("hex");

  async function asUser<T = Record<string, unknown>>(
    sql: string,
    params: unknown[] = [],
    owner: string = userId,
  ) {
    return db.transaction(async (tx) => {
      await tx.exec("set local role authenticated");
      await tx.query("select set_config('request.jwt.claims', $1, true)", [
        JSON.stringify({ sub: owner, role: "authenticated" }),
      ]);
      return (await tx.query<T>(sql, params)).rows;
    });
  }

  async function manage(
    action: string,
    code: string | null = null,
    owner: string = userId,
  ) {
    const [row] = await asUser<{ result: { expiresAt: string | null } }>(
      "select public.manage_expense_connector($1, $2) as result",
      [action, code],
      owner,
    );
    return row.result;
  }

  async function manageRead(enabled: boolean | null, owner: string = userId) {
    const [row] = await asUser<{ result: { enabled: boolean } }>(
      "select public.manage_financial_read_access($1) as result",
      [enabled],
      owner,
    );
    return row.result;
  }

  async function manageMovements(
    enabled: boolean | null,
    owner: string = userId,
  ) {
    const [row] = await asUser<{ result: { enabled: boolean } }>(
      "select public.manage_income_transfer_access($1) as result",
      [enabled],
      owner,
    );
    return row.result;
  }

  async function manageRecurringPayments(
    enabled: boolean | null,
    owner: string = userId,
  ) {
    const [row] = await asUser<{ result: { enabled: boolean } }>(
      "select public.manage_recurring_payment_access($1) as result",
      [enabled],
      owner,
    );
    return row.result;
  }

  async function manageFinancialManagement(
    enabled: boolean | null,
    owner: string = userId,
  ) {
    const [row] = await asUser<{ result: { enabled: boolean } }>(
      "select public.manage_financial_management_access($1) as result",
      [enabled],
      owner,
    );
    return row.result;
  }

  async function callRPC<T>(
    endpoint:
      | "expense_connector"
      | "read_finances"
      | "income_transfer_connector"
      | "recurring_payment_connector"
      | "financial_management_connector"
      | "export_finances",
    action: string,
    input: unknown,
    rawKey: string,
  ) {
    return db.transaction(async (tx) => {
      if (endpoint === "read_finances" || endpoint === "export_finances") {
        await tx.exec("set transaction read only");
      }
      await tx.exec("set local role anon");
      await tx.query(
        `select set_config('request.headers', $1, true),
                set_config('request.jwt.claims', '{"role":"anon"}', true)`,
        [JSON.stringify({ "x-orba-key": rawKey })],
      );
      const { rows } = await tx.query<{ result: T }>(
        `select public.${endpoint}($1, $2::jsonb) as result`,
        [action, JSON.stringify(input)],
      );
      // Check in the same transaction, before PostgREST resets local settings.
      const claims = await tx.query<{ restored: boolean }>(`
        select auth.uid() is null and
          current_setting('request.jwt.claims')::jsonb = '{"role":"anon"}'::jsonb
          as restored
      `);
      if (!claims.rows[0].restored) throw new Error("Connector leaked claims");
      return rows[0].result;
    });
  }

  function rpc<T = unknown>(action: string, input: unknown = {}, rawKey = key) {
    return callRPC<T>("expense_connector", action, input, rawKey);
  }

  function readRpc<T = unknown>(
    action: string,
    input: unknown = {},
    rawKey = key,
  ) {
    return callRPC<T>("read_finances", action, input, rawKey);
  }

  function movementRpc<T = unknown>(
    action: string,
    input: unknown = {},
    rawKey = key,
  ) {
    return callRPC<T>("income_transfer_connector", action, input, rawKey);
  }

  function recurringPaymentRpc<T = unknown>(
    action: string,
    input: unknown = {},
    rawKey = key,
  ) {
    return callRPC<T>("recurring_payment_connector", action, input, rawKey);
  }

  function managementRpc<T = unknown>(
    action: string,
    input: unknown = {},
    rawKey = key,
  ) {
    return callRPC<T>("financial_management_connector", action, input, rawKey);
  }

  function exportRpc<T = unknown>(
    action: string,
    input: unknown = {},
    rawKey = key,
  ) {
    return callRPC<T>("export_finances", action, input, rawKey);
  }

  async function reset() {
    await db.exec("truncate auth.users cascade");
    await db.query("insert into auth.users (id) values ($1)", [userId]);
    await db.query(
      `insert into public.accounts (id, user_id, name, type, currency, opening_balance)
       values ($1, $2, 'Checking', 'checking', 'USD', 100)`,
      [accountId, userId],
    );
    await db.query(
      "insert into public.categories (user_id, name, kind) values ($1, 'Dining', 'expense')",
      [userId],
    );
    await manage("pair", fingerprint);
  }

  try {
    await db.exec(`
      create role anon;
      create role authenticated;
      create schema auth;
      grant usage on schema auth to anon, authenticated;
      create table auth.users (id uuid primary key);
      create function auth.uid() returns uuid language sql stable as $$
        select coalesce(
          nullif(current_setting('request.jwt.claim.sub', true), ''),
          nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub'
        )::uuid;
      $$;
      create schema storage;
      create table storage.buckets (id text primary key,name text,public boolean,file_size_limit bigint,allowed_mime_types text[]);
      create table storage.objects (id uuid primary key default gen_random_uuid(),bucket_id text,name text);
      alter table storage.objects enable row level security;
      create function storage.foldername(name text) returns text[] language sql immutable as $$
        select (string_to_array(name,'/'))[1:array_length(string_to_array(name,'/'),1)-1];
      $$;
      create function storage.extension(name text) returns text language sql immutable as $$
        select reverse(split_part(reverse(name),'.',1));
      $$;
    `);
    for (const migration of migrations) {
      await db.exec(await readFile(`supabase/migrations/${migration}`, "utf8"));
    }
    // The checked-in Phase 9 migration is a placeholder. Model the budget
    // table's existing application contract only inside this fixture.
    await db.exec(
      await readFile("src/test/fixtures/monthly-budgets.sql", "utf8"),
    );
    // Exercise the upgrade with an expense grant that already exists.
    await reset();
    await db.exec(
      await readFile(
        "supabase/migrations/20261218000000_financial_read_connector.sql",
        "utf8",
      ),
    );
    await db.exec(
      await readFile(
        "supabase/migrations/20261218010000_income_transfer_connector.sql",
        "utf8",
      ),
    );
    await db.exec(
      await readFile(
        "supabase/migrations/20261218020000_recurring_payment_connector.sql",
        "utf8",
      ),
    );
    await db.exec(
      await readFile(
        "supabase/migrations/20261218030000_financial_management_connector.sql",
        "utf8",
      ),
    );
    await db.exec(
      await readFile(
        "supabase/migrations/20261218040000_financial_export_connector.sql",
        "utf8",
      ),
    );
    return {
      db,
      key,
      fingerprint,
      userId,
      accountId,
      asUser,
      manage,
      manageRead,
      manageMovements,
      manageRecurringPayments,
      manageFinancialManagement,
      rpc,
      readRpc,
      movementRpc,
      recurringPaymentRpc,
      managementRpc,
      exportRpc,
      reset,
    };
  } catch (error) {
    await db.close();
    throw error;
  }
}
