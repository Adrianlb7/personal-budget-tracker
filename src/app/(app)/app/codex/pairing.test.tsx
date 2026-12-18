import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { revalidatePath } from "next/cache";
import { requireUser } from "@/lib/auth/require-user";
import { createClient } from "@/lib/supabase/server";
import { updateAccess } from "./actions";
import CodexPage from "./page";

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/auth/require-user", () => ({ requireUser: vi.fn() }));
vi.mock("@/lib/supabase/server", () => ({ createClient: vi.fn() }));

const rpc = vi.fn();
const fingerprint = "a1".repeat(32);

function form(intent: string, value = fingerprint) {
  const data = new FormData();
  data.set("intent", intent);
  data.set("fingerprint", value);
  return data;
}

describe("Codex access", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(createClient).mockResolvedValue({ rpc } as never);
    rpc.mockImplementation(async (name) => ({
      data:
        name === "manage_financial_read_access" ||
        name === "manage_income_transfer_access" ||
        name === "manage_recurring_payment_access" ||
        name === "manage_financial_management_access"
          ? { enabled: false }
          : { expiresAt: null },
      error: null,
    }));
  });

  it("checks sign-in on the page and again before any mutation", async () => {
    vi.mocked(requireUser).mockRejectedValueOnce(new Error("sign in"));
    await expect(CodexPage()).rejects.toThrow("sign in");
    vi.mocked(requireUser).mockRejectedValueOnce(new Error("sign in"));
    await expect(updateAccess(null, form("pair"))).rejects.toThrow("sign in");
    expect(rpc).not.toHaveBeenCalled();
  });

  it("blocks unsupported actions and malformed fingerprints before calling Supabase", async () => {
    expect(await updateAccess(null, form("status"))).toBeTruthy();
    for (const value of ["", "a".repeat(63), "z".repeat(64), "0".repeat(65)]) {
      expect(await updateAccess(null, form("pair", value))).toMatch(
        /fingerprint/,
      );
    }
    expect(rpc).not.toHaveBeenCalled();
  });

  it("registers only a public fingerprint and ignores extra fields", async () => {
    const data = form("pair", ` ${fingerprint} `);
    data.set("user_id", "other");
    data.set("scope", "all");
    expect(await updateAccess(null, data)).toBeNull();
    expect(rpc).toHaveBeenCalledWith("manage_expense_connector", {
      p_action: "pair",
      p_fingerprint: fingerprint,
    });
    expect(revalidatePath).toHaveBeenCalledWith("/app/codex");
  });

  it("fails closed if the migration is missing", async () => {
    rpc.mockResolvedValueOnce({
      error: { code: "PGRST202", message: "internal details" },
    });
    render(await CodexPage());
    expect(screen.getByRole("alert")).toHaveTextContent(/migration/);
    expect(screen.queryByText(/internal details/)).toBeNull();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("explains how to replace a previously registered fingerprint", async () => {
    rpc.mockResolvedValueOnce({ error: { message: "Pairing already used" } });
    expect(await updateAccess(null, form("pair"))).toContain(
      "npm run orba:pair -- --rotate",
    );
    expect(revalidatePath).not.toHaveBeenCalled();
  });

  it("keeps expense access revocable when the read migration is missing", async () => {
    const user = userEvent.setup();
    rpc.mockResolvedValueOnce({
      data: { expiresAt: "2099-01-03T00:00:00+00:00" },
    });
    rpc.mockResolvedValueOnce({
      error: { code: "PGRST202", message: "internal details" },
    });
    render(await CodexPage());
    expect(screen.getByText(/Jan 3, 2099/)).toBeVisible();
    expect(screen.getByText(/Phase 21 Supabase migration/)).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "Enable read access" }),
    ).toBeNull();
    expect(screen.queryByLabelText("Public fingerprint")).toBeNull();
    rpc.mockResolvedValueOnce({ error: { message: "internal details" } });
    await user.click(screen.getByRole("button", { name: "Revoke access" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/revocation/);
    expect(screen.queryByText(/internal details/)).toBeNull();
    expect(rpc).toHaveBeenLastCalledWith("manage_expense_connector", {
      p_action: "revoke",
      p_fingerprint: null,
    });
    expect(revalidatePath).not.toHaveBeenCalled();
  });

  it("enables financial reads only through the explicit owner action", async () => {
    rpc.mockResolvedValueOnce({
      data: { expiresAt: "2099-01-03T00:00:00+00:00" },
    });
    render(await CodexPage());
    expect(
      screen.getByText("Disabled. Enable it to ask Codex about your finances."),
    ).toBeVisible();
    expect(rpc).toHaveBeenCalledWith("manage_financial_read_access", {
      p_enabled: null,
    });
    await userEvent
      .setup()
      .click(screen.getByRole("button", { name: "Enable read access" }));
    expect(rpc).toHaveBeenLastCalledWith("manage_financial_read_access", {
      p_enabled: true,
    });
    expect(revalidatePath).toHaveBeenCalledWith("/app/codex");
    expect(await updateAccess(null, form("disable-read"))).toBeNull();
    expect(rpc).toHaveBeenLastCalledWith("manage_financial_read_access", {
      p_enabled: false,
    });
  });

  it("enables income and transfers independently of financial reads", async () => {
    rpc.mockResolvedValueOnce({
      data: { expiresAt: "2099-01-03T00:00:00+00:00" },
    });
    render(await CodexPage());
    expect(
      screen.getByText(
        "Disabled. Enable it to record income and transfers in chat.",
      ),
    ).toBeVisible();
    expect(rpc).toHaveBeenCalledWith("manage_income_transfer_access", {
      p_enabled: null,
    });
    await userEvent
      .setup()
      .click(
        screen.getByRole("button", { name: "Enable income and transfers" }),
      );
    expect(rpc).toHaveBeenLastCalledWith("manage_income_transfer_access", {
      p_enabled: true,
    });
    expect(rpc).not.toHaveBeenCalledWith("manage_financial_read_access", {
      p_enabled: true,
    });
    expect(revalidatePath).toHaveBeenCalledWith("/app/codex");
    expect(await updateAccess(null, form("disable-movements"))).toBeNull();
    expect(rpc).toHaveBeenLastCalledWith("manage_income_transfer_access", {
      p_enabled: false,
    });
  });

  it("manages recurring access independently and keeps it disabled by default", async () => {
    rpc.mockResolvedValueOnce({
      data: { expiresAt: "2099-01-03T00:00:00+00:00" },
    });
    render(await CodexPage());
    expect(
      screen.getByText(
        "Disabled. Enable it to record recurring payments in chat.",
      ),
    ).toBeVisible();
    expect(rpc).toHaveBeenCalledWith("manage_recurring_payment_access", {
      p_enabled: null,
    });
    await userEvent
      .setup()
      .click(screen.getByRole("button", { name: "Enable recurring payments" }));
    expect(rpc).toHaveBeenLastCalledWith("manage_recurring_payment_access", {
      p_enabled: true,
    });
    expect(rpc).not.toHaveBeenCalledWith("manage_income_transfer_access", {
      p_enabled: true,
    });
    expect(rpc).not.toHaveBeenCalledWith("manage_financial_read_access", {
      p_enabled: true,
    });
    expect(await updateAccess(null, form("disable-recurring"))).toBeNull();
    expect(rpc).toHaveBeenLastCalledWith("manage_recurring_payment_access", {
      p_enabled: false,
    });
  });

  it("preserves earlier permissions when the recurring migration is unavailable", async () => {
    rpc.mockResolvedValueOnce({
      data: { expiresAt: "2099-01-03T00:00:00+00:00" },
    });
    rpc.mockResolvedValueOnce({ data: { enabled: true } });
    rpc.mockResolvedValueOnce({ data: { enabled: true } });
    rpc.mockResolvedValueOnce({
      error: { code: "PGRST202", message: "internal details" },
    });
    render(await CodexPage());
    expect(screen.getByText(/Phase 23 Supabase migration/)).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Disable read access" }),
    ).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Disable income and transfers" }),
    ).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "Enable recurring payments" }),
    ).toBeNull();
  });

  it("manages financial management independently of the recording scopes", async () => {
    rpc.mockResolvedValueOnce({
      data: { expiresAt: "2099-01-03T00:00:00+00:00" },
    });
    render(await CodexPage());
    expect(
      screen.getByRole("button", { name: "Enable financial management" }),
    ).toBeVisible();
    expect(rpc).toHaveBeenCalledWith("manage_financial_management_access", {
      p_enabled: null,
    });
    await userEvent
      .setup()
      .click(
        screen.getByRole("button", { name: "Enable financial management" }),
      );
    expect(rpc).toHaveBeenLastCalledWith("manage_financial_management_access", {
      p_enabled: true,
    });
    expect(rpc).not.toHaveBeenCalledWith("manage_recurring_payment_access", {
      p_enabled: true,
    });
    expect(await updateAccess(null, form("disable-management"))).toBeNull();
    expect(rpc).toHaveBeenLastCalledWith("manage_financial_management_access", {
      p_enabled: false,
    });
  });
});
