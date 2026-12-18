import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  expenseRPC,
  financialReadRPC,
  incomeTransferRPC,
} from "../src/domain/expense-pilot/rpc";
import { createExpenseServer } from "../src/domain/expense-pilot/server";
import { registerFinancialReadTools } from "../src/domain/financial-read/server";
import { registerIncomeTransferTools } from "../src/domain/income-transfers/server";

const server = createExpenseServer(expenseRPC);
registerFinancialReadTools(server, financialReadRPC);
registerIncomeTransferTools(server, incomeTransferRPC);
await server.connect(new StdioServerTransport());
