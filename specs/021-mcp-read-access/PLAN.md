# 021 Implementation plan

1. Add an additive Supabase migration for the read permission and a separate
   read-only RPC. Keep the existing pairing key, expiry and expense RPC.
2. Register eight MCP tools on the current local server. Validate filters and
   response shapes, page history, and reuse Orba's budget, dashboard, recurring
   and report calculations. Use the same public BTC price source as the app.
3. Add the permission control to the authenticated Codex pairing page and
   update the trusted workspace's tool allowlist.
4. Verify the migration and tools against disposable PostgreSQL data for
   multiple owners, exercise disabled/revoked/expired access and exact decimal
   amounts, and test the permission control in a browser with an isolated
   Supabase stub.
