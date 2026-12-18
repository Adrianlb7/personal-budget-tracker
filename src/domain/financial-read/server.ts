import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  calculateMonthlyMetrics,
  previousCalendarMonth,
} from "@/domain/dashboard/calculations";
import {
  calculateReport,
  reportRanges,
  reportStart,
} from "@/domain/reports/calculations";
import { recurringPaymentSchedule } from "@/domain/recurring/payment-schedule";
import { getBtcUsdPrice } from "@/lib/market-data/bitcoin";
import { decimal } from "@/lib/money/decimal";
import {
  ConnectorError,
  type FinancialReadRPC,
} from "@/domain/expense-pilot/rpc";
import { respond } from "@/domain/expense-pilot/server";
import {
  describeCommitment,
  monthlyCommitmentEstimates,
  summarizeBalances,
  summarizeBudgets,
} from "./calculations";
import {
  accountStatus,
  accountsResponse,
  budgetResponse,
  categoriesResponse,
  categoryKind,
  currency,
  month,
  overviewResponse,
  recurringKind,
  recurringResponse,
  recurringStatus,
  reportResponse,
  scheduleResponse,
  transactionFilters,
  transactionsResponse,
  type ReadAccount,
} from "./schemas";

const readOnly = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

export function registerFinancialReadTools(
  server: McpServer,
  rpc: FinancialReadRPC,
  loadBtcPrice = getBtcUsdPrice,
  now = () => new Date(),
) {
  async function balanceSummary(accounts: readonly ReadAccount[]) {
    const hasBtc = accounts.some(
      (account) =>
        account.currency === "BTC" &&
        account.archived_at === null &&
        !decimal(account.current_balance).isZero(),
    );
    return summarizeBalances(accounts, hasBtc ? await loadBtcPrice() : null);
  }

  server.registerTool(
    "list_accounts",
    {
      title: "Read Orba accounts and balances",
      description:
        "List account names, types, original currencies, opening and current balances. Defaults to active accounts. Set status to all or archived for historical accounts; use accountId to select an exact account.",
      inputSchema: z.strictObject({
        status: accountStatus.optional(),
        currency: currency.optional(),
        accountId: z.uuid().optional(),
      }),
      annotations: readOnly,
    },
    (input) =>
      respond(async () => accountsResponse.parse(await rpc("accounts", input))),
  );

  server.registerTool(
    "list_transactions",
    {
      title: "Read and search Orba transactions",
      description:
        "Find income, expenses and transfers by inclusive dates, type, account, category, currency, recurring commitment or text. Newest first. Defaults to 50 rows, maximum 100 per page. Follow nextOffset for more. Totals cover all matches, grouped by original source currency, including records beyond the page. Transfers are excluded from income and expense totals. Transfer records include both original amounts and currencies.",
      inputSchema: transactionFilters,
      annotations: readOnly,
    },
    (input) =>
      respond(async () => {
        const limit = input.limit ?? 50;
        const offset = input.offset ?? 0;
        const result = transactionsResponse.parse(
          await rpc("transactions", { ...input, limit, offset }),
        );
        const next = offset + result.transactions.length;
        return {
          ...result,
          limit,
          offset,
          nextOffset: next < result.totalCount ? next : null,
        };
      }),
  );

  server.registerTool(
    "list_categories",
    {
      title: "Read Orba categories",
      description:
        "List saved income and expense categories with their IDs. Defaults to active categories; optionally filter by kind and status.",
      inputSchema: z.strictObject({
        kind: categoryKind.optional(),
        status: accountStatus.optional(),
      }),
      annotations: readOnly,
    },
    (input) =>
      respond(async () =>
        categoriesResponse.parse(await rpc("categories", input)),
      ),
  );

  server.registerTool(
    "list_recurring",
    {
      title: "Read Orba recurring commitments",
      description:
        "List subscriptions and installments, with due dates, status, paid and remaining installment counts, remaining planned amounts and normalized monthly payment estimates for the active results. Defaults to active commitments; use status all, paused, completed or cancelled to include others. Estimates include obligations that could be paid as savings reimbursements.",
      inputSchema: z.strictObject({
        status: recurringStatus.optional(),
        kind: recurringKind.optional(),
      }),
      annotations: readOnly,
    },
    (input) =>
      respond(async () => {
        const { commitments } = recurringResponse.parse(
          await rpc("recurring", input),
        );
        return {
          commitments: commitments.map(describeCommitment),
          monthlyEstimatesByCurrency: monthlyCommitmentEstimates(commitments),
        };
      }),
  );

  server.registerTool(
    "get_recurring_schedule",
    {
      title: "Read an Orba payment schedule",
      description:
        "Read an owned recurring commitment by ID from list_recurring. Return recorded payment history and actual total paid, completed installments without a linked transaction, remaining planned amount, and projected future payments. Older payment history is available through list_transactions with recurringId.",
      inputSchema: z.strictObject({ recurringId: z.uuid() }),
      annotations: readOnly,
    },
    (input) =>
      respond(async () => {
        const { commitment, payments } = scheduleResponse.parse(
          await rpc("schedule", input),
        );
        if (!commitment)
          throw new ConnectorError(
            "Commitment unavailable. Choose an ID from list_recurring.",
          );
        const schedule = recurringPaymentSchedule(commitment, payments, 120);
        return {
          commitment: describeCommitment(commitment),
          recordedPaid: schedule.recordedPaid,
          currency: commitment.currency,
          recordedPayments: schedule.recorded.slice(-50),
          recordedCount: schedule.recorded.length,
          recordedHistoryTruncated: schedule.recorded.length > 50,
          completedWithoutLinkedTransaction: schedule.earlierCompleted,
          completionCountMismatch:
            commitment.kind === "external_installment" &&
            schedule.recorded.length > schedule.completed,
          remainingPlannedAmount: schedule.remainingEstimate,
          upcoming: schedule.upcoming.map((date) => ({
            date,
            amount: commitment.amount,
            currency: commitment.currency,
          })),
          upcomingTruncated:
            (commitment.status === "active" ||
              commitment.status === "paused") &&
            (schedule.remaining ?? 0) > schedule.upcoming.length,
          note: "Recorded payments use actual dates and amounts. Upcoming payments are estimates from the current plan. Subscription schedules show up to four upcoming dates.",
        };
      }),
  );

  server.registerTool(
    "get_budget",
    {
      title: "Read Orba monthly budgets",
      description:
        "Read category limits, actual expenses, remaining amounts and percentages used, with totals per currency. Month YYYY-MM defaults to the current UTC calendar month. Transfers and reimbursements are excluded from spending.",
      inputSchema: z.strictObject({ month: month.optional() }),
      annotations: readOnly,
    },
    (input) =>
      respond(async () => {
        const monthKey = input.month ?? now().toISOString().slice(0, 7);
        const { budgets, activity } = budgetResponse.parse(
          await rpc("budget", { month: monthKey }),
        );
        return { month: monthKey, ...summarizeBudgets(budgets, activity) };
      }),
  );

  server.registerTool(
    "get_financial_overview",
    {
      title: "Read Orba financial overview",
      description:
        "Read current active account balances by currency, available USD, USD net worth, BTC quantity and public USD value, previous calendar month's USD income, this month's USD income, expenses, savings and savings rate, monthly budget progress and upcoming recurring commitments. Net worth follows Orba: USD accounts plus BTC's estimated USD value; CLP stays separate. If BTC price is unavailable, treat USD net worth as partial.",
      inputSchema: z.strictObject({}),
      annotations: readOnly,
    },
    () =>
      respond(async () => {
        const today = now();
        const monthKey = today.toISOString().slice(0, 7);
        const previousMonth = previousCalendarMonth(today);
        const { accounts, activity, budgets, commitments } =
          overviewResponse.parse(await rpc("overview", { month: monthKey }));
        return {
          asOf: today.toISOString(),
          ...(await balanceSummary(accounts)),
          month: monthKey,
          previousMonth,
          currency: "USD",
          currentMonth: calculateMonthlyMetrics(activity, "USD", monthKey),
          incomeLastMonth: calculateMonthlyMetrics(
            activity,
            "USD",
            previousMonth,
          ).income,
          budgets: summarizeBudgets(budgets, activity).totalsByCurrency,
          monthlyCommitmentEstimates: monthlyCommitmentEstimates(commitments),
          activeCommitmentCount: commitments.length,
          upcomingCommitments: commitments.slice(0, 10).map(describeCommitment),
          upcomingCommitmentsTruncated: commitments.length > 10,
        };
      }),
  );

  server.registerTool(
    "get_financial_report",
    {
      title: "Read Orba financial report",
      description:
        "Read the same USD report ranges as Orba (1M, 3M, 6M, YTD, 1Y, ALL; default 6M). Includes income, expenses, net cash flow, savings rate, spending by category, and cash-flow and estimated net-worth history. For arbitrary calendar dates use list_transactions with fromDate and toDate; its totals include all matches. Net worth history is estimated from current balances and recorded cash flow; transfers are excluded, CLP stays separate, and BTC uses the available public USD price.",
      inputSchema: z.strictObject({ range: z.enum(reportRanges).optional() }),
      annotations: readOnly,
    },
    (input) =>
      respond(async () => {
        const today = now();
        const range = input.range ?? "6M";
        const toDate = today.toISOString().slice(0, 10);
        const filters =
          range === "ALL"
            ? { toDate }
            : {
                fromDate: reportStart(range, today).toISOString().slice(0, 10),
                toDate,
              };
        const { accounts, activity } = reportResponse.parse(
          await rpc("report", filters),
        );
        const { netWorthUsd, btcHoldings } = await balanceSummary(accounts);
        return {
          range,
          fromDate: reportStart(range, today, activity)
            .toISOString()
            .slice(0, 10),
          toDate,
          currency: "USD",
          ...calculateReport(activity, range, netWorthUsd.amount, today),
          netWorthBasis: netWorthUsd,
          btcHoldings,
          netWorthIsEstimated: true,
        };
      }),
  );
}
