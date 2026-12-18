type Named = { id: string; name: string };
type LinkedAccounts = {
  account_id: string | null;
  destination_account_id: string | null;
};

export function financialExportPayload<
  Account extends Named,
  Transaction extends { type: string },
  Commitment extends LinkedAccounts,
  Budget extends { category_id: string },
  Category extends Named,
>(
  data: {
    accounts: Account[];
    transactions: Transaction[];
    recurring: Commitment[];
    budgets: Budget[];
    categories: Category[];
  },
  exportedAt: string,
) {
  const { accounts, transactions, recurring, budgets, categories } = data;
  const accountNames = new Map(accounts.map((item) => [item.id, item.name]));
  const categoryNames = new Map(categories.map((item) => [item.id, item.name]));
  return {
    format: "orba-financial-export-v1",
    exported_at: exportedAt,
    notes: [
      "Amounts and currencies are preserved as recorded; no currency conversion is applied in this file.",
      "Transfers are internal movements, not income or expenses.",
      "Account current_balance values are authoritative at export time; recurring commitments are plans, not automatic payments.",
    ],
    accounts,
    recurring_commitments: recurring.map((item) => ({
      ...item,
      account_name: item.account_id
        ? (accountNames.get(item.account_id) ?? null)
        : null,
      destination_account_name: item.destination_account_id
        ? (accountNames.get(item.destination_account_id) ?? null)
        : null,
    })),
    recent_expenses: transactions
      .filter((item) => item.type === "expense")
      .slice(0, 25),
    transactions,
    monthly_budgets: budgets.map((item) => ({
      ...item,
      category_name: categoryNames.get(item.category_id) ?? null,
    })),
    categories,
  };
}
