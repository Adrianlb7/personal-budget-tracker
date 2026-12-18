import { ArrowLeft, Laptop } from "lucide-react";
import Link from "next/link";
import { z } from "zod";
import { requireUser } from "@/lib/auth/require-user";
import { createClient } from "@/lib/supabase/server";
import { PairingForm } from "./pairing-form";

const statusSchema = z.object({
  expiresAt: z.iso.datetime({ offset: true }).nullable(),
});
const permissionSchema = z.object({ enabled: z.boolean() });

export default async function CodexPage() {
  await requireUser();
  const supabase = await createClient();
  const [
    connection,
    financialRead,
    incomeTransfers,
    recurringPayments,
    financialManagement,
  ] = await Promise.all([
    supabase.rpc("manage_expense_connector", {
      p_action: "status",
      p_fingerprint: null,
    }),
    supabase.rpc("manage_financial_read_access", { p_enabled: null }),
    supabase.rpc("manage_income_transfer_access", { p_enabled: null }),
    supabase.rpc("manage_recurring_payment_access", { p_enabled: null }),
    supabase.rpc("manage_financial_management_access", { p_enabled: null }),
  ]);
  const status = statusSchema.safeParse(connection.data);
  const readStatus = permissionSchema.safeParse(financialRead.data);
  const movementStatus = permissionSchema.safeParse(incomeTransfers.data);
  const recurringStatus = permissionSchema.safeParse(recurringPayments.data);
  const managementStatus = permissionSchema.safeParse(financialManagement.data);
  const readEnabled =
    !financialRead.error && readStatus.success ? readStatus.data.enabled : null;
  const movementsEnabled =
    !incomeTransfers.error && movementStatus.success
      ? movementStatus.data.enabled
      : null;
  const recurringEnabled =
    !recurringPayments.error && recurringStatus.success
      ? recurringStatus.data.enabled
      : null;
  const managementEnabled =
    !financialManagement.error && managementStatus.success
      ? managementStatus.data.enabled
      : null;
  const expiryLabel =
    status.success && status.data.expiresAt
      ? new Intl.DateTimeFormat("en-US", {
          dateStyle: "medium",
          timeStyle: "short",
          timeZone: "UTC",
        }).format(new Date(status.data.expiresAt))
      : "";

  return (
    <section className="mx-auto max-w-lg">
      <Link
        className="inline-flex items-center gap-2 text-sm font-medium text-(--muted) hover:text-(--foreground)"
        href="/app/transactions"
      >
        <ArrowLeft aria-hidden="true" className="size-4" />
        Transactions
      </Link>
      <article className="mt-5 rounded-3xl border bg-(--surface) p-6 shadow-(--shadow-soft) sm:p-8">
        <div className="flex size-11 items-center justify-center rounded-2xl bg-(--surface-soft) text-(--accent)">
          <Laptop aria-hidden="true" className="size-6" />
        </div>
        <h1 className="mt-4 text-2xl font-semibold tracking-tight">
          Codex access
        </h1>
        <p className="mt-2 text-sm leading-6 text-(--muted)">
          Manage financial reads and reviewed financial operations for your
          paired Mac.
        </p>
        {connection.error || !status.success ? (
          <p className="mt-6 text-sm text-red-700" role="alert">
            {connection.error?.code === "PGRST202"
              ? "Pairing needs the Orba expense connector migration in Supabase."
              : "Couldn’t check access. Reload the page to try again."}
          </p>
        ) : (
          <PairingForm
            key={`${status.data.expiresAt ?? "disconnected"}:${readEnabled}:${movementsEnabled}:${recurringEnabled}:${managementEnabled}`}
            expiresAt={status.data.expiresAt}
            expiryLabel={expiryLabel}
            readEnabled={readEnabled}
            movementsEnabled={movementsEnabled}
            recurringEnabled={recurringEnabled}
            managementEnabled={managementEnabled}
          />
        )}
      </article>
    </section>
  );
}
