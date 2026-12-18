# 023 Implementation plan

1. Add a dedicated permission and private recurring payment draft storage to the
   paired grant. Coordinate preview replacement and cleanup with the existing
   expense and income/transfer connectors.
2. Implement a narrowly scoped payment RPC using the existing ledger, recurring
   metadata, amount and calendar rules. The authenticated website continues to
   use its existing payment action.
3. Register MCP options, preview, cancellation and confirmation tools with the
   workspace confirmation prompt. Add a permission control to Transactions → Codex.
4. Verify ownership, exact payment details, date progression, accounting,
   insufficient funds, stale plans, cancellation, retries and access changes
   against disposable PostgreSQL fixtures and an isolated browser session.
5. Apply the additive migration and enable the new scope on the owner's Mac after
   authorization. Verify live options and cancellation using previews.
