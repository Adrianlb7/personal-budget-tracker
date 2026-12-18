# 020 Codex expense pilot

Adrian can record one expense at a time from the trusted Orba workspace on his Mac.
For example, “Log $12.50 for lunch today from checking” should produce a draft he
can review, correct, cancel or explicitly confirm.

- Pair from a signed-in Orba session. Access expires after 30 days and can be
  revoked. Keep the credential in Keychain and out of chat and project files.
- Allow only minimal account and expense category discovery and the expense
  workflow. Ask about ambiguous details. Preserve the web form’s USD account,
  decimal amount, category and date rules.
- Show the account, description, amount, currency, category and calendar date.
  A replacement preview invalidates the old one. Expire previews in 10 minutes.
  Preview and cancellation have no ledger or category effects.
- Save exactly the approved draft. Reject changes, expired access, stale
  previews and cross-owner attempts. Return the same receipt for retries.
  Verify the entry and the exact balance change without exposing other finances.
- Other Orba operations and WhatsApp are out of scope.
