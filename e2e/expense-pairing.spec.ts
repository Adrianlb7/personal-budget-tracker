import { once } from "node:events";
import { createServer } from "node:http";
import { expect, test } from "@playwright/test";

test("pairing requires a signed-in Orba session", async ({ page }) => {
  await page.goto("/app/codex");
  await expect(page).toHaveURL(/\/sign-in\?next=%2Fapp%2Fcodex$/);
  await expect(page.getByLabel("Public fingerprint")).toHaveCount(0);
});

test("pairing, financial reads, income and transfer access can be managed independently", async ({
  page,
  context,
  baseURL,
}) => {
  // Match Playwright's isolated Supabase configuration. Next calls these
  // endpoints server-side, so browser route interception cannot stub them.
  test.skip(
    !!process.env.NEXT_PUBLIC_SUPABASE_URL ||
      !!process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY,
    "Requires the default Playwright Supabase stub configuration",
  );
  const owner = { id: "10000000-0000-4000-8000-000000000001" };
  const exp = Math.floor(Date.now() / 1000) + 3600;
  const token = [{ alg: "HS256" }, { sub: owner.id, exp }, "fixture"]
    .map((part) => Buffer.from(JSON.stringify(part)).toString("base64url"))
    .join(".");
  const fingerprint = "a1".repeat(32);
  const requests: string[] = [];
  const readRequests: (boolean | null)[] = [];
  const movementRequests: (boolean | null)[] = [];
  let expiresAt: string | null = null;
  let readEnabled = false;
  let movementsEnabled = false;
  const mock = createServer(async (req, res) => {
    res.setHeader("Content-Type", "application/json");
    if (
      req.headers.authorization !== `Bearer ${token}` ||
      req.headers.apikey !== "playwright-anon-key"
    ) {
      res.writeHead(401).end();
      return;
    }
    if (req.url === "/auth/v1/user") {
      res.end(JSON.stringify(owner));
      return;
    }
    if (req.method !== "POST") {
      res.writeHead(404).end();
      return;
    }
    let body = "";
    for await (const chunk of req) body += chunk;
    if (req.url === "/rest/v1/rpc/manage_financial_read_access") {
      const { p_enabled } = JSON.parse(body);
      readRequests.push(p_enabled);
      if (p_enabled !== null && expiresAt) readEnabled = p_enabled;
      res.end(JSON.stringify({ enabled: Boolean(expiresAt) && readEnabled }));
      return;
    }
    if (req.url === "/rest/v1/rpc/manage_income_transfer_access") {
      const { p_enabled } = JSON.parse(body);
      movementRequests.push(p_enabled);
      if (p_enabled !== null && expiresAt) movementsEnabled = p_enabled;
      res.end(
        JSON.stringify({ enabled: Boolean(expiresAt) && movementsEnabled }),
      );
      return;
    }
    if (req.url !== "/rest/v1/rpc/manage_expense_connector") {
      res.writeHead(404).end();
      return;
    }
    const { p_action, p_fingerprint } = JSON.parse(body);
    requests.push(p_action);
    if (p_action === "pair" && p_fingerprint === fingerprint)
      expiresAt = "2099-01-03T00:00:00Z";
    if (p_action === "revoke" && p_fingerprint === null) {
      expiresAt = null;
      readEnabled = false;
      movementsEnabled = false;
    }
    res.end(JSON.stringify({ expiresAt }));
  });

  mock.listen(54321, "127.0.0.1");
  try {
    await once(mock, "listening");
  } catch (error) {
    test.skip(
      (error as NodeJS.ErrnoException).code === "EADDRINUSE",
      "Local Supabase port already in use",
    );
    throw error;
  }
  try {
    const session = {
      access_token: token,
      refresh_token: "fixture",
      expires_at: exp,
      user: owner,
    };
    await context.addCookies([
      {
        name: "sb-127-auth-token",
        value:
          "base64-" +
          Buffer.from(JSON.stringify(session)).toString("base64url"),
        url: baseURL!,
      },
    ]);
    await page.setViewportSize({ width: 375, height: 812 });
    await page.goto(`/app/codex?fingerprint=${fingerprint}`);
    // Never submit to a reused dev server that points to another project.
    expect(requests).toEqual(["status"]);
    expect(readRequests).toEqual([null]);
    expect(movementRequests).toEqual([null]);
    const input = page.getByLabel("Public fingerprint");
    await expect(input).toHaveValue("");
    await input.fill(fingerprint);
    await page.getByRole("button", { name: "Pair for 30 days" }).click();
    await expect(page.getByText("Mac connected")).toBeVisible();
    await page.reload();
    await expect(input).toHaveCount(0);
    const enableRead = page.getByRole("button", { name: "Enable read access" });
    const disableRead = page.getByRole("button", {
      name: "Disable read access",
    });
    await expect(enableRead).toBeVisible();
    expect(readRequests.filter((enabled) => enabled !== null)).toEqual([]);
    await enableRead.click();
    await expect(disableRead).toBeVisible();
    await page.reload();
    await expect(disableRead).toBeVisible();
    await disableRead.click();
    await expect(enableRead).toBeVisible();
    await expect(page.getByText("Mac connected")).toBeVisible();
    await enableRead.click();
    await expect(disableRead).toBeVisible();
    const enableMovements = page.getByRole("button", {
      name: "Enable income and transfers",
    });
    const disableMovements = page.getByRole("button", {
      name: "Disable income and transfers",
    });
    await expect(enableMovements).toBeVisible();
    expect(movementRequests.filter((enabled) => enabled !== null)).toEqual([]);
    await enableMovements.click();
    await expect(disableMovements).toBeVisible();
    await expect(disableRead).toBeVisible();
    await page.reload();
    await expect(disableMovements).toBeVisible();
    await disableMovements.click();
    await expect(enableMovements).toBeVisible();
    await expect(disableRead).toBeVisible();
    await enableMovements.click();
    await expect(disableMovements).toBeVisible();
    await page.getByRole("button", { name: "Revoke access" }).click();
    await expect(input).toHaveValue("");
    await expect(disableRead).toHaveCount(0);
    await expect(disableMovements).toHaveCount(0);
    expect(movementRequests.filter((enabled) => enabled !== null)).toEqual([
      true,
      false,
      true,
    ]);
    expect(readRequests.filter((enabled) => enabled !== null)).toEqual([
      true,
      false,
      true,
    ]);
    expect(requests.filter((action) => action !== "status")).toEqual([
      "pair",
      "revoke",
    ]);
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(375);
  } finally {
    mock.close();
  }
});
