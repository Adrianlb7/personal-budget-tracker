# Security

## Requirements

- Supabase Auth is required.
- Every user-owned financial table must include `user_id`.
- Row Level Security must be enabled on every user-owned table.
- Policies must restrict read/write access to `auth.uid() = user_id`.
- Foreign-key relationships must not allow cross-user references.
- Secrets must never be committed.

## Environment

Commit `.env.example` only. Local `.env.local` and production secrets belong outside Git.

Password recovery uses Supabase Auth and a same-origin callback. Configure the app's callback URL under Supabase Authentication → URL Configuration → Redirect URLs for each deployed origin (for example, `http://127.0.0.1:3000/auth/callback` for local use). Recovery requests use an implicit link so they can be opened in another browser. The callback reads the session tokens from the URL fragment, removes the fragment immediately, and posts them to the same-origin recovery-session route, which validates the session and sets SSR cookies before opening the password form. Supabase email delivery must be configured for recovery messages.

The password form posts the new password to a same-origin route that uses the recovered SSR session to call Supabase Auth. That route checks the Origin and Host headers, validates the password, and signs out only after a successful update. Never log the password or recovery tokens.

If custom SMTP is configured, the Reset password email template can link to the callback without calling Supabase's verification endpoint directly: `<a href="{{ .RedirectTo }}#token_hash={{ .TokenHash }}&amp;type=recovery">Reset password</a>`. The callback keeps the hash in browser memory and calls `verifyOtp` only after the user presses Continue. Supabase's built-in mailer does not allow template edits. Do not put the token hash in a query string or log it.

Supabase's built-in mailer sends only to Supabase organization team members and has a low project-wide rate limit. If the app account uses a different email address, configure custom SMTP before relying on email recovery.

## RLS Pattern

Each table should have policies equivalent to:

```sql
create policy "Users can read own rows"
on table_name for select
using (auth.uid() = user_id);

create policy "Users can insert own rows"
on table_name for insert
with check (auth.uid() = user_id);

create policy "Users can update own rows"
on table_name for update
using (auth.uid() = user_id)
with check (auth.uid() = user_id);

create policy "Users can delete own rows"
on table_name for delete
using (auth.uid() = user_id);
```

Actual migrations should tailor delete behavior by table. Financial records may need soft-delete or reversal entries instead of destructive deletion.

## Sensitive Data

This app stores financial information. Logs, screenshots, seed data, and test fixtures must avoid real account numbers, access tokens, or private financial data.

## Codex expense connector

The owner signs in to Orba to register a SHA-256 fingerprint for one Mac. Only pair a fingerprint generated locally. The connector stores the random 256-bit key under the Supabase project origin in macOS Keychain. It sends the key only in the `x-orba-key` header over HTTPS to that project's expense RPC. Never log that header or enter a password, user session or service key in Codex configuration.

The API's anonymous role can call the expense RPC with a public project key. Access to any data also requires the matching unrevoked connector key. The private tables have RLS enabled with no client policies or table grants. Private functions run with a fixed search path and explicit ownership checks. The ledger receives only an expense for the verified grant owner, without changing JWT request settings. The connector sees eligible USD account IDs, names and types and expense category names. Verification checks the transaction and balance in PostgreSQL without returning balances.

The user approves the exact preview in chat. The trusted workspace config requests a prompt on `confirm_expense`. The database checks the draft ID and all reviewed fields and serializes confirmation with revocation and cancellation. It cannot establish who pressed an approval button. Treat possession of the key as permission to record expenses. Revoke access immediately if the Mac or key is compromised. Signing out of the website leaves the grant active until revocation or expiry.

Revocation invalidates the key and removes its draft snapshots, leaving ledger entries intact. A replacement pairing clears expired drafts. Reusing an old fingerprint is blocked. Retrying a saved confirmation within an active grant returns its original transaction ID even if the owner later edits or deletes the expense.

## Codex financial read access

Phase 21 adds a separate permission to the existing Mac grant. The signed-in
owner enables or disables it in Transactions → Codex. It defaults to disabled
for existing and new grants, shares their expiration, and is invalidated along
with expense access when the owner revokes the grant. Disabling read access
leaves the expense workflow available.

The public `read_finances` RPC calls a stable, private, security-definer
function. It verifies the existing key, expiration and read permission on
every request, derives the owner inside PostgreSQL and executes fixed
owner-filtered selects. The private helpers and projections have no anonymous
or authenticated client grants. The public management RPC requires an
authenticated owner. No user ID, arbitrary SQL, service role key or JWT
claim adjustment is accepted from the connector. Keep `orba_private` outside
the Data API's exposed schemas. See the [Supabase database function guidance](https://supabase.com/docs/guides/database/functions).

Results use explicit financial projections. Account and transaction IDs
support exact selection, and notes and descriptions are untrusted data. Image
storage paths, arbitrary metadata, authentication information, grant IDs,
fingerprints and keys are excluded. Transaction paging has a maximum of 100
records per page, with exact totals over all matching records. BTC valuation
uses the app's public price source, which receives no financial or pairing
data. Reports and future payments identify their estimates.

## Codex income and transfer access

Phase 22 adds a separate permission on the same owner-paired grant. It defaults
to disabled and may be changed only by the authenticated Orba owner. It shares
the original expiration and revocation. Disabling it discards pending income
and transfer previews. Revoking the grant also removes their private receipt
snapshots while preserving recorded financial history.

The public invoker RPC `income_transfer_connector` forwards to a private,
fixed-search-path security-definer function using the existing project-scoped
key. The anonymous API role has execute permission on this narrow RPC alone;
the key, active grant, enabled permission and explicit owner checks are
required on every call. Draft tables use RLS without client table grants.
Neither a user ID nor an arbitrary transaction type or SQL query can be
supplied by the caller.

An approved income or transfer is written only from the exact stored draft.
The grant row lock serializes replacement, cancellation, confirmation and
revocation. Account locks are acquired in ID order before the balance check
and ledger writes. The database rechecks owned account identities, eligible
currencies, available funds, category, amount and conversion values. It verifies
both affected balances and all transaction lines before committing a receipt.
Repeating the exact saved confirmation returns the existing receipt. A failed
verification rolls back the transaction and its category changes.

The user approves the exact latest review. The trusted workspace requests a
prompt on `confirm_movement`. As with expense confirmation, the database
cannot authenticate the chat approval itself, so possession of an enabled
paired key is sensitive. Revoke access if the key is compromised. The connector
stores just one pending financial preview across expense, income, and transfer
operations for each grant. The new tools can resolve account names and
currencies without granting general financial reads.

