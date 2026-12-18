# 022 Implementation plan

1. Add a separate permission to the existing project-scoped Mac grant and an
   owner-only control in Transactions → Codex.
2. Add typed private draft storage and a dedicated RPC for lookup, preview,
   cancellation and confirmation. Coordinate pending drafts with the expense
   pilot and enforce the ledger's USD and CLP transfer rules.
3. Reuse the web app's amount, description, date and category validation in
   MCP tools. Keep approval prompts on both expense and movement confirmation.
4. Test precision and reporting, grant ownership, balance validation, exact
   review, cancellation and retries, replacement across operation types, and
   the permission controls using disposable data. Apply the additive migration
   only to the configured project after verification and authorization.
