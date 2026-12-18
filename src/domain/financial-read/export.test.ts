// @vitest-environment node
import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createExpenseDatabase } from "@/test/expense-database";
import { createExpenseServer } from "@/domain/expense-pilot/server";
import { financialExportRPC } from "@/domain/expense-pilot/rpc";
import { registerFinancialExportTool, writePrivateExport } from "./export";

const origin = "https://fixture.supabase.co";
const publicKey = "sb_publishable_fixture";
const { mockReadKey } = vi.hoisted(() => ({ mockReadKey: vi.fn() }));
vi.mock("@/domain/expense-pilot/keychain", () => ({
  readProject: () => ({ origin, anonKey: publicKey }),
  readKey: mockReadKey,
}));

let f: Awaited<ReturnType<typeof createExpenseDatabase>>;
let directory: string;
beforeAll(async () => {
  f = await createExpenseDatabase();
}, 30000);
beforeEach(async () => {
  await f.reset();
  directory = await mkdtemp(join(tmpdir(), "orba-export-fixture-"));
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await rm(directory, { recursive: true, force: true });
});
afterAll(async () => {
  await f?.db.close();
});

it("exports one complete owner snapshot and writes a private, exact JSON file through MCP", async () => {
  await f.manageRead(true);
  const other = randomUUID();
  const archived = randomUUID();
  const iconPath = `${f.userId}/${f.accountId}/${randomUUID()}.png`;
  await f.db.query("insert into auth.users(id) values ($1)", [other]);
  await f.db.query(
    "insert into public.accounts(user_id,name,type,currency,opening_balance) values ($1,'Other owner','checking','USD',1000)",
    [other],
  );
  await f.db.query(
    "insert into public.accounts(id,user_id,name,type,currency,opening_balance,archived_at) values ($1,$2,'Archived coins','investment','BTC',0.00493617,now())",
    [archived, f.userId],
  );
  await f.db.query(
    "update public.accounts set icon_image_path=$2 where id=$1",
    [f.accountId, iconPath],
  );
  await f.db.query(
    `with created as (
      insert into public.transactions(user_id,type,date,description,metadata)
      select $1,'expense','2026-01-01'::date + n, 'Expense ' || n, jsonb_build_object('privateSecret','omit-me')
      from generate_series(0,129) n returning id
    ) insert into public.transaction_lines(transaction_id,user_id,account_id,category_id,direction,amount,currency)
      select created.id,$1,$2,c.id,'outflow',0.000001,'USD' from created
      cross join public.categories c where c.user_id=$1 and c.name='Dining'`,
    [f.userId, f.accountId],
  );
  const category = (
    await f.asUser<{ id: string }>(
      "select id from public.categories where name='Dining'",
    )
  )[0].id;
  await f.db.query(
    "insert into public.monthly_budgets(user_id,category_id,amount,currency,month) values($1,$2,25.123456,'USD','2026-01-01')",
    [f.userId, category],
  );
  await f.db.query(
    `insert into public.recurring_commitments(user_id,kind,name,amount,currency,frequency,starts_on,next_due_on)
    values($1,'subscription','Gym',10,'USD','monthly','2026-01-01','2026-02-01')`,
    [f.userId],
  );
  mockReadKey.mockResolvedValue(f.key);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      const headers = new Headers(init.headers);
      expect(url).toBe(`${origin}/rest/v1/rpc/export_finances`);
      expect(headers.get("x-orba-key")).toBe(f.key);
      expect(headers.get("apikey")).toBe(publicKey);
      const { p_action, p_input } = JSON.parse(String(init.body));
      return Response.json(await f.exportRpc(p_action, p_input));
    }),
  );
  const server = createExpenseServer(async () => ({}));
  registerFinancialExportTool(server, financialExportRPC, directory);
  const [front, back] = InMemoryTransport.createLinkedPair();
  await server.connect(back);
  const client = new Client({ name: "orba-export-test", version: "1.0.0" });
  await client.connect(front);
  try {
    const result = await client.callTool({ name: "export_financial_data" });
    expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      accounts: 2,
      transactions: 130,
      monthlyBudgets: 1,
      recurringCommitments: 1,
      categories: 1,
    });
    const file = (result.structuredContent as { path: string }).path;
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    const contents = await readFile(file, "utf8");
    const payload = JSON.parse(contents);
    expect(payload.format).toBe("orba-financial-export-v1");
    expect(payload.transactions).toHaveLength(130);
    expect(payload.transactions.at(-1)).toMatchObject({
      date: "2026-01-01",
      amount: "0.000001",
      currency: "USD",
    });
    expect(payload.recent_expenses).toHaveLength(25);
    expect(payload.accounts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: archived,
          current_balance: "0.00493617",
          currency: "BTC",
        }),
        expect.objectContaining({ id: f.accountId, has_custom_image: true }),
      ]),
    );
    expect(payload.monthly_budgets).toMatchObject([
      { amount: "25.123456", category_name: "Dining" },
    ]);
    for (const restricted of [
      f.userId,
      other,
      f.key,
      iconPath,
      "omit-me",
      "Other owner",
      "privateSecret",
    ])
      expect(contents).not.toContain(restricted);
    expect(JSON.stringify(result.structuredContent)).not.toContain("Expense 1");
  } finally {
    await client.close();
  }
});

it("requires read permission and prevents cross-owner exports or an invalid local destination", async () => {
  await expect(f.exportRpc("snapshot")).rejects.toThrow(
    "Financial read access disabled",
  );
  await f.manageRead(true);
  const other = randomUUID();
  const key = randomBytes(32).toString("hex");
  await f.db.query("insert into auth.users(id) values ($1)", [other]);
  await f.manage("pair", createHash("sha256").update(key).digest("hex"), other);
  await f.manageRead(true, other);
  expect(await f.exportRpc("snapshot", {}, key)).toMatchObject({
    accounts: [],
    transactions: [],
    categories: [],
  });
  await expect(f.exportRpc("snapshot", { userId: other })).rejects.toThrow(
    "Invalid financial read request",
  );
  await expect(f.exportRpc("snapshot", {}, "0".repeat(64))).rejects.toThrow(
    "Invalid Orba connection",
  );
  const snapshot = await f.exportRpc("snapshot");
  const link = join(directory, "link");
  const target = join(directory, "target");
  await symlink(target, link);
  await expect(writePrivateExport(snapshot, link)).rejects.toThrow(
    "Could not write",
  );
  expect(await readdir(directory)).toEqual(["link"]);
});
