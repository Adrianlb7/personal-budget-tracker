import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  expenseRPC,
  financialReadRPC,
  incomeTransferRPC,
  recurringPaymentRPC,
  financialManagementRPC,
  financialExportRPC,
} from "../src/domain/expense-pilot/rpc";
import { createExpenseServer } from "../src/domain/expense-pilot/server";
import { registerFinancialReadTools } from "../src/domain/financial-read/server";
import { registerIncomeTransferTools } from "../src/domain/income-transfers/server";
import { registerRecurringPaymentTools } from "../src/domain/recurring/connector";
import { registerFinancialManagementTools } from "../src/domain/financial-management/server";
import { registerFinancialExportTool } from "../src/domain/financial-read/export";

const server = createExpenseServer(expenseRPC);
registerFinancialReadTools(server, financialReadRPC);
registerIncomeTransferTools(server, incomeTransferRPC);
registerRecurringPaymentTools(server, recurringPaymentRPC);
registerFinancialManagementTools(server, financialManagementRPC);
registerFinancialExportTool(server, financialExportRPC);
await server.connect(new StdioServerTransport());
