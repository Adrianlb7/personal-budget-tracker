# 023 Recurring payments through Orba MCP

The paired Mac can record one payment against an existing recurring commitment.

- An authenticated Orba owner enables recurring payment access independently on
  the existing grant. It defaults to disabled and shares the grant's expiration
  and revocation.
- Discover active payable USD subscriptions and installments and active USD
  accounts. Resolve the commitment, payment account and actual local payment
  date. Installments require an explicit choice of external expense or savings
  reimbursement; reimbursement requires a different active USD savings account.
- The amount comes from the current recurring plan. Preview the exact plan,
  amount and currency, due date, payment date, method, transaction type, account,
  category or savings destination, and resulting due date, installment progress
  and status. Ask for separate explicit confirmation.
- Previews expire in ten minutes and may be cancelled. An accepted new preview
  replaces any other pending financial preview for the paired grant. Preview
  and cancellation leave balances, categories, transactions and plans intact.
- Confirmation validates the exact stored review, current plan version and
  account identities. Lock the grant, plan and affected accounts, and reject
  insufficient funds or a changed, paused, cancelled or completed commitment.
- Save the same ledger shape and recurring metadata as the web payment action.
  External payments count as expenses in the Subscription or Installment
  category. Savings reimbursements are internal transfers. Advance the next
  due date from the previous due date, increment installment progress once,
  and complete the plan on its final payment (or a subscription's end date).
- Verify the ledger, balances and plan progression before recording a receipt.
  Repeating the exact confirmation returns its original receipt without another
  payment. Failed writes roll back together.

Plan creation, editing, cancellation and historical transaction correction are
separate operations. This phase records payments in the ledger.
