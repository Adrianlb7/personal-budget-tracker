import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CodexConversation } from "../src/domain/whatsapp/codex";

// Check the installed local Codex protocol with synthetic data only.
const directory = mkdtempSync(join(tmpdir(), "orba-whatsapp-check-"));
const conversation = new CodexConversation(
  [
    {
      name: "check_test_balance",
      description: "Return a fictional account balance for a connection test.",
      inputSchema: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
    },
  ],
  directory,
);
let read = false;
try {
  await conversation.connect();
  const answer = await conversation.answer(
    "Use check_test_balance to tell me the fictional test account balance.",
    async (name) => {
      if (name !== "check_test_balance") throw new Error("Unexpected tool");
      read = true;
      return JSON.stringify({
        name: "Test account",
        balance: "47.19",
        currency: "USD",
      });
    },
  );
  if (!read || !answer.includes("47.19"))
    throw new Error("Synthetic tool check failed");
  const followUp = await conversation.answer(
    "Which fictional account did we just check?",
    async () => {
      throw new Error("The answer is already in the conversation");
    },
  );
  if (!/test account/i.test(followUp))
    throw new Error("Conversation context check failed");
  console.log(
    "Isolated Codex conversation, dynamic tool and follow-up context checks passed.",
  );
} catch {
  console.error(
    "Codex connection check failed. Check the installed CLI version and login.",
  );
  process.exitCode = 1;
} finally {
  conversation.close();
  rmSync(directory, { recursive: true, force: true });
}
