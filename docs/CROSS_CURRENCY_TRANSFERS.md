# Cross-Currency Transfer Design

The current app and Phase 22 Codex connector support internal USD-to-USD
transfers and CLP-to-USD transfers into an active USD checking account.

- Enter the original source amount and, for CLP, the actual bank exchange rate
  as CLP per USD. PostgreSQL calculates the credited USD amount to six decimal
  places.
- The underlying ledger saves the original values on separate outflow and
  inflow lines. For conversions it also records the manual bank rate and
  transaction date in the existing FX metadata.
- Both accounts must belong to the same authenticated owner and remain active.
  Normal source accounts require the available balance to cover the outflow.
- Transfers remain internal movement. A separate bank fee, if applicable,
  is recorded as its own expense.

BTC accounts are holding-only. The supported cross-currency route is CLP to
USD checking; other currency pairs require additional functionality.
