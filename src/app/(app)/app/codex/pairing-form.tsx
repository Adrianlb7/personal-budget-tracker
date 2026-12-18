"use client";

import { useActionState } from "react";
import { updateAccess } from "./actions";

export function PairingForm({
  expiresAt,
  expiryLabel,
  readEnabled,
  movementsEnabled,
  recurringEnabled,
  managementEnabled,
}: {
  expiresAt: string | null;
  expiryLabel: string;
  readEnabled: boolean | null;
  movementsEnabled: boolean | null;
  recurringEnabled: boolean | null;
  managementEnabled: boolean | null;
}) {
  const [error, action, pending] = useActionState(updateAccess, null);

  return (
    <form action={action} className="mt-6 space-y-5 border-t pt-6">
      {expiresAt ? (
        <>
          <div role="status">
            <h2 className="font-semibold text-(--accent)">Mac connected</h2>
            <p className="mt-1 text-sm text-(--muted)">
              Access expires <time dateTime={expiresAt}>{expiryLabel} UTC</time>
            </p>
          </div>
          <div className="space-y-3 rounded-2xl border bg-(--surface-soft) p-4">
            <div>
              <h3 className="text-sm font-semibold">Financial read access</h3>
              <p
                className="mt-1 text-sm leading-5 text-(--muted)"
                role="status"
              >
                {readEnabled === null
                  ? "Read access is unavailable. Check the Phase 21 Supabase migration."
                  : readEnabled
                    ? "Enabled. Codex can read your financial data."
                    : "Disabled. Enable it to ask Codex about your finances."}
              </p>
            </div>
            {readEnabled !== null && (
              <button
                className="w-full rounded-xl border bg-(--surface) px-3 py-2.5 text-sm font-medium disabled:opacity-50"
                disabled={pending}
                name="intent"
                value={readEnabled ? "disable-read" : "enable-read"}
                type="submit"
              >
                {readEnabled ? "Disable read access" : "Enable read access"}
              </button>
            )}
          </div>
          <div className="space-y-3 rounded-2xl border bg-(--surface-soft) p-4">
            <div>
              <h3 className="text-sm font-semibold">Income and transfers</h3>
              <p
                className="mt-1 text-sm leading-5 text-(--muted)"
                role="status"
              >
                {movementsEnabled === null
                  ? "Income and transfer access is unavailable. Check the Phase 22 Supabase migration."
                  : movementsEnabled
                    ? "Enabled. Codex can preview and record income and transfers you confirm."
                    : "Disabled. Enable it to record income and transfers in chat."}
              </p>
            </div>
            {movementsEnabled !== null && (
              <button
                className="w-full rounded-xl border bg-(--surface) px-3 py-2.5 text-sm font-medium disabled:opacity-50"
                disabled={pending}
                name="intent"
                value={
                  movementsEnabled ? "disable-movements" : "enable-movements"
                }
                type="submit"
              >
                {movementsEnabled
                  ? "Disable income and transfers"
                  : "Enable income and transfers"}
              </button>
            )}
          </div>
          <div className="space-y-3 rounded-2xl border bg-(--surface-soft) p-4">
            <div>
              <h3 className="text-sm font-semibold">Recurring payments</h3>
              <p
                className="mt-1 text-sm leading-5 text-(--muted)"
                role="status"
              >
                {recurringEnabled === null
                  ? "Recurring payment access is unavailable. Check the Phase 23 Supabase migration."
                  : recurringEnabled
                    ? "Enabled. Codex can record recurring payments you confirm."
                    : "Disabled. Enable it to record recurring payments in chat."}
              </p>
            </div>
            {recurringEnabled !== null && (
              <button
                className="w-full rounded-xl border bg-(--surface) px-3 py-2.5 text-sm font-medium disabled:opacity-50"
                disabled={pending}
                name="intent"
                value={
                  recurringEnabled ? "disable-recurring" : "enable-recurring"
                }
                type="submit"
              >
                {recurringEnabled
                  ? "Disable recurring payments"
                  : "Enable recurring payments"}
              </button>
            )}
          </div>
          <div className="space-y-3 rounded-2xl border bg-(--surface-soft) p-4">
            <div>
              <h3 className="text-sm font-semibold">Financial management</h3>
              <p
                className="mt-1 text-sm leading-5 text-(--muted)"
                role="status"
              >
                {managementEnabled === null
                  ? "Financial management is unavailable. Check the Phase 24–27 Supabase migration."
                  : managementEnabled
                    ? "Enabled. Codex can edit and delete financial records you confirm."
                    : "Disabled. Enable reviewed account, transaction, commitment, budget and category changes."}
              </p>
            </div>
            {managementEnabled !== null && (
              <button
                className="w-full rounded-xl border bg-(--surface) px-3 py-2.5 text-sm font-medium disabled:opacity-50"
                disabled={pending}
                name="intent"
                value={
                  managementEnabled ? "disable-management" : "enable-management"
                }
                type="submit"
              >
                {managementEnabled
                  ? "Disable financial management"
                  : "Enable financial management"}
              </button>
            )}
          </div>
        </>
      ) : (
        <>
          <div>
            <h2 className="font-semibold">Pair your Mac</h2>
            <p className="mt-1 text-sm leading-6 text-(--muted)">
              Run <code className="text-(--foreground)">npm run orba:pair</code>{" "}
              in the Orba project on your Mac.
            </p>
          </div>
          <div>
            <label className="text-sm font-medium" htmlFor="fingerprint">
              Public fingerprint
            </label>
            <input
              aria-describedby="fingerprint-help"
              autoCapitalize="none"
              autoComplete="off"
              autoCorrect="off"
              className="mt-2 w-full rounded-xl border bg-(--surface-soft) px-3 py-3 font-mono"
              id="fingerprint"
              name="fingerprint"
              pattern="[0-9a-f]{64}"
              placeholder="Paste fingerprint"
              required
              spellCheck={false}
              title="64 lowercase hexadecimal characters"
            />
            <p className="mt-2 text-sm text-(--muted)" id="fingerprint-help">
              Never use a fingerprint someone sent you.
            </p>
          </div>
        </>
      )}
      {error && (
        <p className="text-sm text-red-700" role="alert">
          {error}
        </p>
      )}
      <button
        className={`w-full rounded-xl px-4 py-3 font-medium disabled:opacity-60 ${expiresAt ? "bg-red-50 text-red-700" : "bg-(--accent) text-(--accent-foreground)"}`}
        disabled={pending}
        name="intent"
        value={expiresAt ? "revoke" : "pair"}
        type="submit"
      >
        {pending
          ? "Updating…"
          : expiresAt
            ? "Revoke access"
            : "Pair for 30 days"}
      </button>
    </form>
  );
}
