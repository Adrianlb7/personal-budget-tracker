"use server";

import { revalidatePath } from "next/cache";
import { requireUser } from "@/lib/auth/require-user";
import { createClient } from "@/lib/supabase/server";

export async function updateAccess(
  _previous: string | null,
  formData: FormData,
): Promise<string | null> {
  await requireUser();
  const intent = formData.get("intent");
  if (
    intent !== "pair" &&
    intent !== "revoke" &&
    intent !== "enable-read" &&
    intent !== "disable-read" &&
    intent !== "enable-movements" &&
    intent !== "disable-movements" &&
    intent !== "enable-recurring" &&
    intent !== "disable-recurring" &&
    intent !== "enable-management" &&
    intent !== "disable-management"
  )
    return "Invalid action.";
  const value = formData.get("fingerprint");
  const fingerprint = typeof value === "string" ? value.trim() : "";
  if (intent === "pair" && !/^[0-9a-f]{64}$/.test(fingerprint)) {
    return "Paste the 64-character fingerprint from your Mac.";
  }
  const supabase = await createClient();
  if (intent === "enable-management" || intent === "disable-management") {
    const { error } = await supabase.rpc("manage_financial_management_access", {
      p_enabled: intent === "enable-management",
    });
    if (error)
      return "Couldn’t update financial management access. Reload to verify the current permission.";
    revalidatePath("/app/codex");
    return null;
  }
  if (intent === "enable-recurring" || intent === "disable-recurring") {
    const { error } = await supabase.rpc("manage_recurring_payment_access", {
      p_enabled: intent === "enable-recurring",
    });
    if (error)
      return "Couldn’t update recurring payment access. Reload to verify the current permission.";
    revalidatePath("/app/codex");
    return null;
  }
  if (intent === "enable-movements" || intent === "disable-movements") {
    const { error } = await supabase.rpc("manage_income_transfer_access", {
      p_enabled: intent === "enable-movements",
    });
    if (error)
      return "Couldn’t update income and transfer access. Reload to verify the current permission.";
    revalidatePath("/app/codex");
    return null;
  }
  if (intent === "enable-read" || intent === "disable-read") {
    const { error } = await supabase.rpc("manage_financial_read_access", {
      p_enabled: intent === "enable-read",
    });
    if (error)
      return "Couldn’t update financial read access. Reload to verify the current permission.";
    revalidatePath("/app/codex");
    return null;
  }
  const { error } = await supabase.rpc("manage_expense_connector", {
    p_action: intent,
    p_fingerprint: intent === "pair" ? fingerprint : null,
  });
  if (error) {
    if (intent === "pair" && error.message === "Pairing already used") {
      return "This fingerprint is already registered. Reload to check access. If it expired or you revoked it, run npm run orba:pair -- --rotate on your Mac for a new fingerprint.";
    }
    return intent === "pair"
      ? "Couldn’t pair your Mac. Check the fingerprint and reload to verify access."
      : "Couldn’t confirm revocation. Reload to verify access.";
  }
  revalidatePath("/app/codex");
  return null;
}
