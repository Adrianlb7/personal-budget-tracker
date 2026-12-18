# Roadmap

## Phase 1: Project Foundation

Initialize Next.js, TypeScript, Tailwind, shadcn/ui, linting, formatting, Vitest, Playwright, and Supabase client scaffolding.

## Phase 2: Authentication

Implement Supabase Auth, protected app shell, profile creation, and environment setup.

## Phase 3: Accounts

Create account schema, RLS, CRUD screens, and derived balance utilities.

## Phase 4: Transactions

Implement income and expense capture, categories, transaction list, and domain tests.

## Phase 5: Transfers

Implement transfer transactions with source/destination lines and analytics exclusion.

## Phase 6: Dashboard

Build the financial cockpit with net worth, account breakdown, previous-month income guidance, current-month spending metrics, trend summary, and upcoming commitments.

## Phase 7: Recurring Payments

Support subscriptions, external installment tracking, and savings reimbursement installments linked to internal transfers.

## Phase 9: Budgeting

Support monthly category budgets and savings-rate calculations.

## Phase 10: Multi-Currency

Support USD and CLP display, FX context, and base currency settings.

## Phase 11: Investments

Track simple investment holdings, contributions, current value, gains, and returns.

## Phase 12: Goals

Track financial goals optionally associated with existing savings accounts.

## Phase 13: Reports

Add net worth over time, income vs expenses, savings rate, spending by category, and cash-flow reports.

## Phase 14: Progressive Web App

Publish Orba as an installable, secure PWA with standalone presentation, a safe offline fallback, responsive mobile navigation, and platform-ready icons.

## Phase 15: Data Export and Dashboard Polish

Offer a private financial JSON download, show last month's income on the dashboard, and keep long labels within mobile screens.

## Phase 16: Visual System and Appearance

Refine Orba's shared visual language and navigation, and offer locally persisted Light, Dark, and Auto appearance modes across desktop, mobile, and public screens.

## Phase 17: Password Recovery

Allow an existing user to request a Supabase recovery email and set a new password from a verified link.

## Phase 20: Codex Expense Pilot

Record a single reviewed expense through an owner-paired local MCP connector.

## Phase 21: Codex Financial Reads

Use the paired Mac to read account balances, transaction history, categories, recurring payments, budgets, dashboard metrics and reports.

## Phase 22: Codex Income and Transfers

Record reviewed income, same-currency USD transfers, and CLP-to-USD checking conversions using the paired Mac.

## Phase 23: Codex Recurring Payments

Record reviewed subscription payments, installment expenses and savings reimbursements through the paired Mac, advancing the existing commitment and recording its linked transaction atomically.

## Phase 24: Codex Transaction Corrections

Preview and confirm edits and deletions of income, expenses and transfers, with exact ledger balance effects and safe handling of linked recurring payments.

## Phase 25: Codex Accounts

Create and edit accounts, change opening balances, archive, restore and delete eligible empty accounts.

## Phase 26: Codex Recurring Commitments

Create and edit subscriptions and installment plans, pause, resume and cancel commitments.

## Phase 27: Codex Budgets and Categories

Set and remove monthly budgets, and create, rename, archive, restore or delete unused categories.

## Phase 28: Codex Financial Export

Save an owner-scoped, private JSON snapshot of the full financial history on the paired Mac.

## Phase 29: WhatsApp Connection

Use the official WhatsApp Sandbox with a local, authenticated webhook and a
conversational connection to the paired Mac's isolated Codex App Server.

## Phase 30: WhatsApp Orba Control

Connect the reviewed financial tools to WhatsApp with explicit confirmations
and retry-safe receipts. Extend incoming text requests to transcribed voice notes.
