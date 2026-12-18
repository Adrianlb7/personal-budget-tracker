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

## Codex recurring payment access

Phase 23 adds a separate owner-managed permission to the existing grant,
disabled by default. Its private draft table uses RLS with no client table
grants. Revocation removes payment draft and receipt snapshots, and disabling
the permission discards pending payment previews. All three financial draft
tables share the same grant lock and replacement behavior.

The `recurring_payment_connector` RPC verifies the paired key and permission,
derives the owner, and resolves payable commitments and active USD accounts
using explicit owner filters. Confirmation checks the exact stored review and
the plan version. It locks the commitment before locking the affected accounts
in ID order, including when a payment is a savings reimbursement. Only an
external payment can create an expense; a reimbursement creates two equal
USD transfer lines without a category. The transaction carries the existing
recurring linkage and the commitment advances in the same database transaction.
Any balance or plan verification failure rolls back the entire payment.

The trusted workspace prompts for approval on `confirm_recurring_payment`.
The database validates the stored review and exact retry receipt. Chat approval
is performed in Codex, so possession of an enabled paired key is sensitive.
Keep the key in Keychain, and revoke the grant if the paired key is compromised.

## Codex financial management and export

Phases 24–27 add a separate authenticated-owner permission that defaults to
disabled. The same private grant lock coordinates management previews with the
three recording connectors. All private draft and helper access is revoked
from client roles, with fixed public RPC wrappers. Review snapshots are stored
privately. The connector accepts only the supported operations and fields,
derives ownership from the paired key and checks the exact reviewed data and
deadline again before any mutation.

Transaction corrections lock the existing journal and affected accounts,
calculate and verify exact balance effects in PostgreSQL, and preserve the
transaction type and recurring linkage. A reviewed latest-payment undo restores
the plan's due date and progress with the ledger correction. Account and
category deletion checks financial references and maintains foreign-key
constraints. Any verification failure rolls back all related changes. The
management receipt allows identical retries, including after deletion.

Phase 28 exports one consistent owner-filtered database snapshot using the
existing financial read permission. The export contains fixed financial
projections, actual balances and exact decimal strings. It excludes
authentication data, owner identifiers and private image storage paths. The
MCP server saves a uniquely named local file with mode 0600 and returns the
file path and counts. The file contains personal financial data.

## WhatsApp development bridge

The local webhook verifies Twilio's request signature against its configured
public HTTPS URL, then checks the exact account SID, Sandbox sender and owner's
number. Only authenticated owner messages enter the private SQLite queue.
Provider message IDs are unique; the queue serializes processing and preserves
pending reviews and outbound replies across a restart. The connection key is
still read only by the existing local MCP server. The WhatsApp provider
configuration is in a Git-ignored local file with mode 0600.

The bridge requires an ephemeral Codex App Server thread whose startup response
explicitly confirms `isolatedDynamicTools`. The model can call only the
allowlisted Orba read, export and preview tools. It has no confirmation or
cancellation tool. Those operations are performed by the bridge only after the
authenticated owner replies with the exact generated six-digit code. A replacement draft
invalidates the previous code. The existing RPC checks the immutable review and
returns idempotent receipts; the local queue retains the reviewed arguments
until verification and the queued receipt have been saved together. A failed
or uncertain confirmation is never automatically replaced by a new draft.

The sandbox is a development environment. It sends owner-requested financial
responses through Twilio and uses the Codex service for natural language
interpretation. The bridge requests outgoing content redaction and clears
finished message content from local state. The owner should use the private
chat and revoke the Orba grant if the trusted phone, Mac or credentials are
compromised.

For a signed incoming WhatsApp voice note, the bridge validates the media
reference against the accepted account and message IDs, then reconstructs the
Twilio API URL. It follows only the documented secure media CDN redirect and
does not forward account credentials to the CDN. Downloads and decoded audio
are bounded. Whisper transcribes locally in a private temporary directory that
is deleted after processing. Only the text is passed to the conversation, and
the transcript is stored before it is processed so an interrupted confirmation
retries using the same words. Spoken confirmations follow the identical code
and exact review checks as typed confirmations. Twilio retains its own media
copy according to the provider's storage policy.

