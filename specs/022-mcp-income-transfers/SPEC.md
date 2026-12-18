# 022 Income and transfers through Orba MCP

The paired Mac can record confirmed income and internal transfers into Orba's
existing financial ledger.

- Enable income and transfers independently on an authenticated owner's existing
  Mac grant. The permission defaults to disabled and shares its expiration and
  revocation. Existing expense and read permissions remain independent.
- Resolve eligible active account IDs, income categories and today's local date.
  Income uses an active USD account. Transfers support USD to USD between
  distinct active accounts and CLP to USD checking with the user's bank rate.
  BTC accounts remain holding-only.
- Preview the exact description, original amount and currency, date, account,
  income category or transfer destination, notes, and the quoted bank rate and
  received amount for a conversion. Wait for a separate explicit approval.
- Previews never change the ledger, account balances, categories, or recurring
  commitments. A valid replacement preview supersedes any pending expense,
  income or transfer for the grant. Previews expire in ten minutes and may be
  cancelled.
- Confirmation uses only the stored reviewed values. Require the same grant
  and exact review; recheck account eligibility, identity, currency, category,
  expiration and available source balance before writing. Serialize account
  balance changes and grant revocation, and make confirmation retry-safe.
- Income creates one inflow and counts as income. A transfer creates a single
  transfer transaction with one outflow and one inflow, without a category.
  Preserve the actual source and destination values and manual FX context.
  Savings transfers remain internal movement. Ordinary transfers do not mark
  recurring installments as paid.
- Verify the transaction, its lines and affected balances atomically. Decline
  insufficient funds and roll back any failed or inconsistent save.

Editing, deleting, paying recurring commitments, and WhatsApp are deferred.
