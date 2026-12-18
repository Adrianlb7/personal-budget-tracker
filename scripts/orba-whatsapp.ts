import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import { CodexConversation } from "../src/domain/whatsapp/codex";
import { OrbaChat } from "../src/domain/whatsapp/conversation";
import { connectOrbaTools } from "../src/domain/whatsapp/mcp";
import { WhatsAppState } from "../src/domain/whatsapp/state";
import {
  createWhatsAppSender,
  createWhatsAppWebhook,
  readWhatsAppConfig,
  WhatsAppDeliveryError,
} from "../src/domain/whatsapp/twilio";
import { WhatsAppWorker } from "../src/domain/whatsapp/worker";
import { createVoiceTranscriber } from "../src/domain/whatsapp/voice";

const root = fileURLToPath(new URL("..", import.meta.url));
const port = 3400;
const configFile = join(root, ".env.whatsapp.local");

function loadConfig() {
  try {
    if (statSync(configFile).mode & 0o077) {
      throw new Error("Private configuration must have mode 600.");
    }
    return readWhatsAppConfig(parseEnv(readFileSync(configFile, "utf8")));
  } catch (error) {
    const cause =
      error instanceof Error && !Object.hasOwn(error, "code")
        ? error.message
        : "Create .env.whatsapp.local as described in docs/WHATSAPP.md.";
    console.error(cause);
    return null;
  }
}

async function run() {
  const config = loadConfig();
  if (!config) {
    process.exitCode = 1;
    return;
  }
  const profile = createHash("sha256")
    .update(`${config.accountSid}:${config.owner}:${config.sender}`)
    .digest("hex")
    .slice(0, 24);
  const directory = join(
    homedir(),
    "Library",
    "Application Support",
    "Orba",
    "WhatsApp",
    profile,
  );
  const conversationDirectory = join(directory, "conversation");
  mkdirSync(conversationDirectory, { recursive: true, mode: 0o700 });
  chmodSync(directory, 0o700);
  chmodSync(conversationDirectory, 0o700);
  const state = new WhatsAppState(join(directory, "queue.sqlite"));
  const orba = await connectOrbaTools(root).catch(() => null);
  if (!orba) {
    state.close();
    console.error("Could not connect to the local Orba MCP server.");
    process.exitCode = 1;
    return;
  }
  const conversation = new CodexConversation(
    orba.catalog,
    conversationDirectory,
  );
  const chat = new OrbaChat(orba, conversation, state);
  const worker = new WhatsAppWorker(
    state,
    (message) => chat.reply(message),
    createWhatsAppSender(config),
    (error) => {
      if (error instanceof WhatsAppDeliveryError) {
        console.error(
          error.message,
          error.retryable
            ? "Will retry delivery."
            : "Reply preserved. Check the Sandbox and restart or send a new message.",
        );
        return;
      }
      console.error(
        "WhatsApp queue interrupted. Retrying the outstanding request.",
      );
    },
    createVoiceTranscriber(config),
  );
  const server = createWhatsAppWebhook(config, (message) => {
    state.enqueue(message);
    worker.kick();
  });
  let closing = false;
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    if (server.listening)
      await new Promise<void>((resolve) => server.close(() => resolve()));
    const draining = worker.stop();
    conversation.close();
    await draining;
    conversation.close();
    await orba.close();
    state.close();
  };
  try {
    await conversation.connect();
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, "127.0.0.1", () => {
        server.removeListener("error", reject);
        resolve();
      });
    });
    process.once("SIGINT", () => void shutdown());
    process.once("SIGTERM", () => void shutdown());
    server.on("error", () => void shutdown());
    console.log(`Orba WhatsApp is listening on http://127.0.0.1:${port}.`);
    console.log(`Twilio incoming webhook: ${config.webhookUrl}`);
    console.log(
      "Ready for messages from the configured owner. Press Ctrl-C to stop.",
    );
    worker.kick();
  } catch {
    await shutdown();
    console.error(
      "Could not start the isolated Codex conversation or bind the webhook. Check Codex login and port 3400.",
    );
    process.exitCode = 1;
  }
}

await run().catch(() => {
  console.error(
    "Orba WhatsApp could not start. Check local configuration and directory permissions.",
  );
  process.exitCode = 1;
});
