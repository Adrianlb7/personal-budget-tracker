# Orba

A personal-use financial dashboard for understanding current money, account locations, cash flow, recurring commitments, savings, investments, goals, and net worth over time.

This repository follows a spec-driven development workflow. Do not implement broad product areas until their corresponding specification is reviewed and broken into small, verifiable tasks.

## Product Shape

- Next.js, TypeScript, React, Tailwind CSS, shadcn/ui
- Supabase PostgreSQL, Supabase Auth, Row Level Security
- React Hook Form, Zod, Recharts, date-fns
- Vitest for domain/unit coverage
- Playwright for end-to-end financial workflows
- Vercel hosting

## Documentation Map

- [Product](docs/PRODUCT.md)
- [Architecture](docs/ARCHITECTURE.md)
- [Domain Model](docs/DOMAIN_MODEL.md)
- [Database](docs/DATABASE.md)
- [Security](docs/SECURITY.md)
- [UI/UX](docs/UI_UX.md)
- [Testing](docs/TESTING.md)
- [Roadmap](docs/ROADMAP.md)
- [Open Questions](docs/OPEN_QUESTIONS.md)
- [Development Process](docs/DEVELOPMENT_PROCESS.md)

## Development Rule

Each feature should start from a spec under `specs/`, then move through plan, tasks, implementation, and verification. Financial behavior must be covered by deterministic tests before it is treated as complete.

## Local Setup

### Requirements

- Node.js 24 or newer
- npm 11 or newer
- A Supabase project (required beginning with the authentication phase)

### Install and run

```bash
npm install
cp .env.example .env.local
npm run dev
```

Open [http://localhost:3000](http://localhost:3000). The Phase 001 placeholder does not connect to Supabase yet, so its environment values may remain empty until Phase 002.

### Environment variables

```text
NEXT_PUBLIC_SUPABASE_URL=
NEXT_PUBLIC_SUPABASE_ANON_KEY=
```

Find these values in your Supabase project's API settings. Never expose a service-role or secret key to client code, and never commit a populated environment file.

### Supabase authentication setup

1. Create or open your Supabase project.
2. Copy `.env.example` to `.env.local` and enter the project URL and anon key.
3. Apply `supabase/migrations/20260829113000_create_profiles.sql` through the Supabase SQL editor or your configured Supabase CLI workflow.
4. Create your personal user under Authentication → Users in the Supabase dashboard.
5. Start the app and sign in at [http://localhost:3000/sign-in](http://localhost:3000/sign-in).

The profile migration creates a private profile automatically for every new Auth user. Its RLS policies permit authenticated users to read and update only their own profile.

### Account icon migration

Before using emoji or image icons on an existing project, apply [`supabase/migrations/20261118000000_add_account_icons.sql`](supabase/migrations/20261118000000_add_account_icons.sql) in the Supabase SQL editor or through your configured migration workflow. It adds the icon fields and a private PNG Storage bucket. Apply it before deploying the matching app code, because the account and dashboard queries read the new fields.

For recurring commitment and transaction icons, apply [recurring migration](supabase/migrations/20261118020000_add_recurring_icons.sql) and [transaction migration](supabase/migrations/20261118030000_add_transaction_icons.sql) in that order before deploying the matching app code. These add optional icon fields and private image storage; existing items keep their default icons.

### Record an expense from Codex on this Mac

1. On the configured Orba Supabase project, apply only the [expense connector migration](supabase/migrations/20261217000000_expense_connector.sql) once, after the ledger migrations. Keep `orba_private` outside the Data API's exposed schemas.
2. Run `npm ci` with Node 24 and start Orba with `npm run dev`. Use the same public Supabase configuration in the app and in `.env.local`.
3. Sign in and open [Transactions → Codex](http://localhost:3000/app/codex). Run `npm run --silent orba:pair` in your Orba checkout and paste the public fingerprint from this Mac into the form. Choose **Pair for 30 days**. The key stays in macOS Keychain.
4. Open the trusted Orba project in Codex. If the tools are missing, reopen Codex and check `codex mcp get orba` from the repository root. The stdio server connects to Supabase directly after pairing, so Next.js can stop.

Try “Log $12.50 for lunch today from Checking under Dining.” Check the preview and reply with a confirmation, a correction or a cancellation. The save tool also requests approval in Codex. Each new preview replaces the pending one and expires within ten minutes. A lost response can be retried with the same draft ID and review. Check **Transactions** and **Accounts** after refreshing Orba.

To disconnect, choose **Revoke access** on the same page. After revocation or expiry, run `npm run --silent orba:pair -- --rotate` and pair the new fingerprint. See [security and scope](docs/SECURITY.md#codex-expense-connector).

### Read financial data from Codex (Phase 21)

1. Apply [the financial read connector migration](supabase/migrations/20261218000000_financial_read_connector.sql) in the same Supabase project after the expense connector migration. It uses the existing accounts, transactions, recurring commitments, categories and monthly budgets.
2. With Orba running locally, sign in and open [Transactions → Codex](http://localhost:3000/app/codex). On your connected Mac's grant, choose **Enable read access**. The existing key stays in Keychain and retains its expiry. If the grant expired, use the pairing steps above.
3. Exit and relaunch Codex CLI from this trusted project so it loads the updated tool allowlist. From then on, reads work even when the Next.js server is stopped.

| MCP tool | Example request |
| --- | --- |
| `list_accounts` | Show my account balances, including archived accounts. |
| `list_transactions` | How much did I spend on groceries last month? |
| `list_categories` | Which income and expense categories have I used? |
| `list_recurring` | Which installments and subscriptions are active? |
| `get_recurring_schedule` | Show the paid and remaining installments for my laptop. |
| `get_budget` | How much is left in this month's budget? |
| `get_financial_overview` | What are my current net worth, available cash and monthly finances? |
| `get_financial_report` | Summarize my income, expenses and savings over the last three months. |

Read-only queries need no confirmation. Expense recording still requires the
exact reviewed preview. Use **Disable read access** to turn off the new tools
while retaining expense access, or **Revoke access** to disconnect the Mac.
See [read access security](docs/SECURITY.md#codex-financial-read-access).

### Record income and internal transfers from Codex (Phase 22)

1. Apply [the income and transfer connector migration](supabase/migrations/20261218010000_income_transfer_connector.sql) in the same Supabase project after Phase 21.
2. Sign in to local Orba and open [Transactions → Codex](http://localhost:3000/app/codex). On the paired Mac's grant, choose **Enable income and transfers**.
3. Start a fresh Codex CLI session from this trusted project so it loads the additional tools. If a resumed CLI conversation is unavailable, start `codex --no-daemon` from the project and choose an available CLI model.

| Example request | Preview tool |
| --- | --- |
| Record $850.41 from work in Checking under Salary today. | `preview_income` |
| Move $25 from Checking to Savings today. | `preview_transfer` |
| Convert 90,000 CLP from my pesos account to USD checking at 900 CLP per USD. | `preview_transfer` |

Check the exact preview and reply with explicit approval to save. For currency
conversions, verify the original amount, rate and received USD amount. A
correction replaces the pending preview, and cancellation discards it. The
`confirm_movement` tool requires an approval prompt in the trusted workspace
configuration. If its outcome is uncertain, retry the same draft and review.

Disable income and transfers from the same page to remove that permission.
Regular expense recording and financial reads have their own permissions.
All three workflows continue to work with their enabled permissions when the
Next.js server is stopped.

### Record recurring payments from Codex (Phase 23)

1. Apply [the recurring payment migration](supabase/migrations/20261218020000_recurring_payment_connector.sql) after Phase 22 in the same Supabase project.
2. Sign in and open [Transactions → Codex](http://localhost:3000/app/codex). On your existing grant, choose **Enable recurring payments**.
3. Open a fresh Codex CLI session from the trusted Orba checkout.

| Example request | Operation |
| --- | --- |
| Record today's gym membership payment from Checking. | Subscription expense |
| Pay my next laptop installment externally from Checking today. | Installment expense |
| Record the next laptop installment as a refund from Checking to Savings. | Savings reimbursement |

Codex uses the configured plan amount and presents the recorded transaction,
payment account or savings destination, due date and resulting installment
progress for review. Approve the exact preview before saving. Cancellation
discards the draft and repeated confirmation returns the original receipt.
The final installment returns a completion message. Use **Disable recurring
payments** in Orba to revoke that permission independently.

### Manage all financial records from Codex (Phases 24–28)

1. Apply the [financial management migration](supabase/migrations/20261218030000_financial_management_connector.sql) and [financial export migration](supabase/migrations/20261218040000_financial_export_connector.sql) after Phase 23.
2. Open [Transactions → Codex](http://localhost:3000/app/codex) and enable **Financial management** on the paired Mac. Keep the existing recording and financial read permissions enabled for the complete workflow.
3. Start a fresh Codex CLI session from the trusted Orba project.

| Example request | Tool |
| --- | --- |
| Correct the last lunch transaction to $12.50. | `preview_transaction_change` |
| Undo my latest laptop payment and restore the installment. | `preview_transaction_change` |
| Create a USD savings account named Travel with $100. | `preview_account_change` |
| Archive my old checking account. | `preview_account_change` |
| Create a $30 monthly gym subscription due on the first. | `preview_recurring_change` |
| Pause the gym membership. | `preview_recurring_change` |
| Set this month's USD grocery budget to $400. | `preview_budget_change` |
| Rename the Shopping expense category to Personal. | `preview_category_change` |
| Export all my Orba financial data as JSON. | `export_financial_data` |

Review every proposed write, including the original and proposed details and
any balance effects. `confirm_management` requires a separate confirmation and
returns an idempotent receipt. A linked payment deletion can undo the latest
payment with the original due date or remove its transaction while retaining
the reviewed plan. Archive preserves history, and deletion checks dependencies.
The export uses financial read access and saves a private JSON file in
`~/Downloads/Orba`. It returns the filename and record counts. The CLI can also
set or clear emoji icons; the image crop and upload interface remains in the
web application. Financial edits preserve existing image choices by default.

### Verification

```bash
npm run format:check
npm run lint
npm run typecheck
npm test
npm run build
npm run test:e2e
```

Playwright starts the development server automatically for end-to-end tests.
