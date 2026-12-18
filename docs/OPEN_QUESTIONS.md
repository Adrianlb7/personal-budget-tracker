# Open Questions

## Messaging

- The Twilio WhatsApp Sandbox is selected for a development pilot. Confirm
  eligibility for a permanent official sender for this personal-use app and
  configure a stable HTTPS address before production messaging. The current
  pilot accepts only the configured owner's phone number.
- The local multilingual Whisper and Opus pipeline passed generated audio checks.
  Verify live phone recordings and spoken review codes through the owner's
  Sandbox, and decide the provider-side media retention policy for permanent use.

## Database Setup

- The checked-in Phase 9 budget migration is a placeholder. Recover the deployed
  `monthly_budgets` schema for reproducible database setup. Phase 21 isolated
  tests use a test-only budget table matching the existing application and RLS
  contract. Apply the Phase 21 migration after the real budget schema exists.
- Phase 24 recovered the deployed outflow balance guard from the hosted schema
  and now exercises it in the isolated ledger fixtures. The budget fixture
  also includes the deployed category validation and timestamp triggers.
- The historical transaction editing migration contains a placeholder. Phase 24
  supplies owner-scoped corrections for the paired connector with independent
  ledger and balance checks.

## Product

- Should the first MVP allow manual balance adjustments, or should all corrections be reversal/adjustment transactions?
- Resolved in Phase 004: account deletion is blocked once transactions exist; archive or restore preserves financial history.
- Should categories be flat initially, or should parent/child categories ship in the first version?
- Should budgets support multiple currencies in the same month, or only the user's base currency initially?
- Should credit/debt accounts be included in MVP or deferred until external installment behavior is clearer?

## Money and Currency

- What is the initial base display currency: USD?
- How should missing FX rates be displayed in reports?
- Should CLP be formatted with zero decimal places everywhere, or should storage allow decimals while display rounds?
- For cross-currency transfers, should the user enter both source and destination amounts manually in MVP?

## Recurring and Reimbursements

- Resolved in Phase 007: commitments create transactions only when the user presses Pay. Subscriptions create expenses; installment repayments create internal transfers to savings.
- Can a savings reimbursement plan be paused or edited after installments have started?
- Resolved in Phase 007: the original purchase is the expense; installment repayments replenish savings through internal transfers and never duplicate spending.
- Should editing or deleting a transaction linked to an installment also reconcile the plan's completed count? The payment timeline currently flags a mismatch when recorded transactions exceed that count and does not invent dates for unlinked completed installments.
  Phase 24 supports a reviewed latest-payment undo when the previous due date
  is known. Older dates must be resolved explicitly; keeping the plan remains
  an available reviewed choice when correcting its transaction history.

## Reporting

- Are monthly snapshots created automatically at month close, manually, or both?
- Should reports use transaction date, creation date, or posted date once imports are introduced?
- Should the dashboard's previous-month income follow the user's local time zone rather than the app's existing UTC calendar-month convention?

## Appearance

- Should appearance preferences eventually sync between devices? Phase 016 keeps the choice local to each browser.
- Should account emojis use identical Apple artwork on non-Apple devices? Phase 018 uses the device's native emoji font, which displays Apple artwork on iPhone and Mac without downloading third-party emoji images.
- Should a transaction recorded by paying a recurring commitment inherit the plan's custom icon? Phase 019 keeps payment transactions independent, with their existing transaction-type icon unless one is chosen for the transaction itself.
- MCP management supports optional emoji changes and preserves custom image
  references on financial edits. Custom image uploads and cropping use the
  authenticated web app. Cleanup of detached private Storage objects after an
  MCP deletion or replacement remains pending.

## Authentication

- Verify one complete password reset from a newly issued email after the recovery-session handoff change. Supabase's Auth log showed that the previous email link created an implicit session, but Orba still showed an expired-link message. The built-in Supabase mailer does not allow editing the reset email template without custom SMTP.
