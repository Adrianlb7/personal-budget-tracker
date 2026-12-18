# 020 Implementation plan

1. Pair a locally generated key by registering its SHA-256 fingerprint in a
   signed-in Orba page. Let the owner check expiry and revoke the grant there.
2. Use narrow Orba RPCs on Supabase over HTTPS. Resolve the grant internally,
   limit the scope to expenses, and protect private state with RLS and grants.
   Serialize drafts and confirmations, lock the account and write the expense
   ledger rows for the verified owner in the same transaction as the receipt.
   Keep JWT request settings unchanged to support restricted Supabase roles.
3. Register a local stdio MCP server in the trusted project. Reuse the shared
   validation schema and category catalog. Ask for explicit confirmation of
   the final preview and require Codex approval on the save tool.
4. Exercise the real migration and tool calls against disposable PostgreSQL
   data, test the pairing UI and verify the app build. Pair the owner only
   after verification. Wait for a user-supplied, approved expense to test live.
