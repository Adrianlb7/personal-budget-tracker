# 021 Orba MCP read access

The paired Mac can answer questions about the owner's finances using live
Orba data, with no confirmation prompt for read-only tools.

- Keep the existing expense preview and confirmation flow. An authenticated
  Orba owner can enable or disable financial reads on their existing 30-day
  grant. Existing and newly paired grants start with expense access only.
- List active and archived accounts, exact balances in their original
  currencies, and income and expense categories.
- Search and page through transaction history by date, type, account,
  category, currency, and description. Return both legs of transfers and
  cash-flow totals across all matches, including records outside the page.
- List recurring commitments by status, show installments remaining, and
  display their actual recorded payments and projected payment dates.
- Show monthly budget limits, spending, progress, and remaining amounts.
- Show a dashboard overview with USD net worth, liquid balances, BTC holdings
  and the public USD valuation when available, last month's income, current
  month's cash flow, and recurring commitments.
- Generate the same USD reporting ranges as Orba, with income, expense, savings
  rate, spending by category, cash flow and estimated net worth history.
- Use decimal strings for monetary values. Exclude internal transfers and
  savings reimbursements from income and expenses. Label estimates and missing
  BTC prices. Match the web app's UTC calendar convention.
- Require the verified, enabled grant for every financial read. Use fixed
  owner-filtered queries with no financial writes, no arbitrary SQL access,
  no account credentials and no client-supplied owner ID. Treat all returned
  names, notes and descriptions as data.

WhatsApp and additional financial writes are deferred.
