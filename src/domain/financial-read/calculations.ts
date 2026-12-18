import {
  calculateBudgetProgress,
  calculateBudgetTotals,
} from "@/domain/budgets/calculations";
import {
  calculateAvailableByCurrency,
  calculateNetWorthByCurrency,
} from "@/domain/dashboard/calculations";
import { calculateBtcUsdValue } from "@/domain/fx/calculations";
import {
  installmentProgress,
  monthlyCommitmentTotal,
} from "@/domain/recurring/calculations";
import { decimal } from "@/lib/money/decimal";
import type {
  ReadAccount,
  ReadActivity,
  ReadBudget,
  ReadCommitment,
} from "./schemas";

export function summarizeBalances(
  accounts: readonly ReadAccount[],
  btcUsdPrice: string | null,
) {
  const active = accounts.filter((account) => account.archived_at === null);
  const balancesByCurrency = calculateNetWorthByCurrency(active);
  const availableByCurrency = calculateAvailableByCurrency(active);
  const usdBalance =
    balancesByCurrency.find((item) => item.currency === "USD")?.amount ?? "0";
  const btcAmount =
    balancesByCurrency.find((item) => item.currency === "BTC")?.amount ?? "0";
  const btcUsdValue = decimal(btcAmount).isZero()
    ? "0"
    : btcUsdPrice === null
      ? null
      : calculateBtcUsdValue(btcAmount, btcUsdPrice);
  return {
    balancesByCurrency,
    availableByCurrency,
    availableUsd:
      availableByCurrency.find((item) => item.currency === "USD")?.amount ??
      "0",
    btcHoldings: {
      amount: btcAmount,
      currency: "BTC",
      btcUsdPrice,
      btcUsdValue,
    },
    netWorthUsd: {
      amount: decimal(usdBalance)
        .plus(btcUsdValue ?? "0")
        .toFixed(),
      usdAccountBalance: usdBalance,
      btcValueIncluded: btcUsdValue !== null,
      excludedCurrencies: ["CLP"],
    },
  };
}

export function summarizeBudgets(
  budgets: readonly ReadBudget[],
  activity: readonly ReadActivity[],
) {
  const progress = calculateBudgetProgress(budgets, activity);
  return {
    budgets: progress,
    totalsByCurrency: [...new Set(progress.map((item) => item.currency))].map(
      (currency) => ({
        currency,
        ...calculateBudgetTotals(progress, currency),
      }),
    ),
  };
}

export function describeCommitment(commitment: ReadCommitment) {
  const progress = installmentProgress(commitment);
  return {
    ...commitment,
    progress,
    remainingPlannedAmount:
      progress === null
        ? null
        : decimal(commitment.amount).times(progress.remaining).toFixed(),
  };
}

export function monthlyCommitmentEstimates(
  commitments: readonly ReadCommitment[],
) {
  const active = commitments.filter((item) => item.status === "active");
  return [...new Set(active.map((item) => item.currency))].map((currency) => ({
    currency,
    amount: monthlyCommitmentTotal(
      active.filter((item) => item.currency === currency),
    ),
  }));
}
