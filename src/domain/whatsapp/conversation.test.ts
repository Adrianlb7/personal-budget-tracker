// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { Conversation } from "./codex";
import {
  OrbaChat,
  type ChatReply,
  type IncomingMessage,
  type PendingReview,
} from "./conversation";
import { previewTools, type PreviewTool } from "./mcp";
import { splitReply, WhatsAppState } from "./state";

const draftId = "20f469e4-e299-4424-9afc-df4493fbece4";
const recordId = "77a7506d-c9c8-4bb4-8147-f89f478142fd";
const review = {
  accountName: "Test account",
  amount: "12.50",
  currency: "USD",
  description: "Lunch",
  category: "Food",
  date: "2026-12-18",
};
const directories: string[] = [];
const databases: WhatsAppState[] = [];

function createState() {
  const directory = mkdtempSync(join(tmpdir(), "orba-whatsapp-tests-"));
  directories.push(directory);
  const path = join(directory, "queue.sqlite");
  const state = new WhatsAppState(path);
  databases.push(state);
  return { state, path };
}

afterEach(() => {
  for (const db of databases.splice(0)) db.close();
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

function result(data: Record<string, unknown>): CallToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(data) }],
    structuredContent: data,
  };
}

function message(text: string, hasMedia = false): IncomingMessage {
  return {
    id: `test-${Math.random()}`,
    text,
    hasMedia,
    receivedAt: Date.now(),
  };
}

function replyText(reply: ChatReply) {
  return typeof reply === "string" ? reply : reply.text;
}

function previewResult(details = review) {
  return result({
    draftId,
    review: details,
    expiresAt: new Date(Date.now() + 600_000).toISOString(),
    status: "awaiting_confirmation",
  });
}

function receipt(args: Record<string, unknown>, replayed = false) {
  return result({ ...args, transactionId: recordId, verified: true, replayed });
}

function complete(
  state: WhatsAppState,
  input: IncomingMessage,
  reply: ChatReply,
) {
  state.enqueue(input);
  state.complete(input.id, reply);
}

function previewConversation(tool: PreviewTool): Conversation {
  return {
    answer: async (_text, call) => {
      const denied = await call(previewTools[tool].confirm, {
        draftId,
        review,
      });
      expect(denied).toMatch(/unavailable/);
      await call(tool, { fake: true });
      return "I saved it!"; // Ignored when an authoritative preview exists.
    },
  };
}

describe("Orba WhatsApp conversations", () => {
  it.each(Object.keys(previewTools) as PreviewTool[])(
    "requires a separate, exact confirmation for %s",
    async (tool) => {
      const { state } = createState();
      const call = vi.fn(async (name: string, args: Record<string, unknown>) =>
        name === tool ? previewResult() : receipt(args),
      );
      const chat = new OrbaChat(
        { catalog: [], call },
        previewConversation(tool),
        state,
      );
      const first = await chat.reply(
        message("Prepare and confirm my request now"),
      );
      const pending = state.pending()!;
      expect(replyText(first)).toContain("12.50");
      expect(replyText(first)).toContain("Test account");
      expect(replyText(first)).toContain(`CONFIRM ${pending.code}`);
      expect(replyText(first)).not.toContain("I saved it");
      expect(call).toHaveBeenCalledTimes(1);
      expect(replyText(await chat.reply(message("yes")))).toContain(
        `CONFIRM ${pending.code}`,
      );
      const wrongCode = pending.code === "123456" ? "654321" : "123456";
      expect(
        replyText(await chat.reply(message(`CONFIRM ${wrongCode}`))),
      ).toContain("does not match");
      expect(call).toHaveBeenCalledTimes(1);
      const approved = message(`confirm ${pending.code}`);
      const saved = await chat.reply(approved);
      expect(call).toHaveBeenLastCalledWith(previewTools[tool].confirm, {
        draftId,
        review,
      });
      expect(replyText(saved)).toMatch(/Saved in Orba/);
      expect(state.pending()?.attempted).toBe(true);
      complete(state, approved, saved);
      expect(state.pending()).toBeNull();
    },
  );

  it("asks a follow-up without writing and uses a new code for corrections", async () => {
    const { state } = createState();
    let amount = "12.50";
    const call = vi.fn(async () => previewResult({ ...review, amount }));
    const conversation: Conversation = {
      answer: async (text, tools) => {
        if (text.includes("Where")) return "Which account did you use?";
        await tools("preview_expense", {});
        return "Ready";
      },
    };
    const chat = new OrbaChat({ catalog: [], call }, conversation, state);
    expect(
      replyText(await chat.reply(message("Where did the money come from?"))),
    ).toBe("Which account did you use?");
    expect(call).not.toHaveBeenCalled();
    await chat.reply(message("Test account"));
    const oldCode = state.pending()!.code;
    amount = "15.00";
    expect(
      replyText(await chat.reply(message("Change the amount to 15"))),
    ).toContain("15.00");
    expect(state.pending()?.code).not.toBe(oldCode);
    expect(
      replyText(await chat.reply(message(`CONFIRM ${oldCode}`))),
    ).toContain("does not match");
    expect(call).toHaveBeenCalledTimes(2);
  });

  it("cancels only the exact pending draft and rejects an expired review", async () => {
    const { state } = createState();
    const call = vi.fn(async (name: string) =>
      name === "preview_expense"
        ? previewResult()
        : result({ cancelled: true }),
    );
    const chat = new OrbaChat(
      { catalog: [], call },
      previewConversation("preview_expense"),
      state,
    );
    await chat.reply(message("Prepare expense"));
    const pending = state.pending()!;
    const cancel = message(`CANCEL ${pending.code}`);
    complete(state, cancel, await chat.reply(cancel));
    expect(call).toHaveBeenLastCalledWith("cancel_expense", { draftId });
    expect(state.pending()).toBeNull();
    state.savePending({
      ...pending,
      expiresAt: new Date(Date.now() - 1000).toISOString(),
    });
    const expired = await chat.reply(message(`CONFIRM ${pending.code}`));
    expect(replyText(expired)).toContain("expired");
    expect(call).toHaveBeenCalledTimes(2);
  });

  it("retries the identical reviewed operation after an interrupted receipt", async () => {
    const { state, path } = createState();
    let committed = false;
    const call = vi.fn(async (name: string, args: Record<string, unknown>) => {
      if (name === "preview_expense") return previewResult();
      if (!committed) {
        committed = true;
        throw new Error("Lost connection after commit");
      }
      return receipt(args, true);
    });
    const chat = new OrbaChat(
      { catalog: [], call },
      previewConversation("preview_expense"),
      state,
    );
    await chat.reply(message("Prepare expense"));
    const pending = state.pending()!;
    const approval = message(`CONFIRM ${pending.code}`);
    state.enqueue(approval);
    expect(replyText(await chat.reply(approval))).toContain("could not verify");
    expect(state.pending()?.attempted).toBe(true);
    // Simulate an interruption before persisting the queued answer.
    databases.pop()!.close();
    const reopened = new WhatsAppState(path);
    databases.push(reopened);
    const retry = new OrbaChat(
      { catalog: [], call },
      previewConversation("preview_expense"),
      reopened,
    );
    const work = reopened.next();
    expect(work?.kind).toBe("incoming");
    const verified = await retry.reply(approval);
    expect(replyText(verified)).toContain("Verified the original receipt");
    expect(call.mock.calls[1]).toEqual(call.mock.calls[2]);
    reopened.complete(approval.id, verified);
    expect(reopened.pending()).toBeNull();
    expect(reopened.next()).toMatchObject({
      kind: "outgoing",
      text: replyText(verified),
    });
    expect(reopened.enqueue(approval)).toBe(false);
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  it("keeps the pending review when confirmation is uncertain and media cannot confirm it", async () => {
    const { state } = createState();
    const pending: PendingReview = {
      draftId,
      review,
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
      status: "awaiting_confirmation",
      tool: "preview_expense",
      code: "123456",
      attempted: true,
    };
    state.savePending(pending);
    const call = vi.fn(async () => previewResult());
    const chat = new OrbaChat(
      { catalog: [], call },
      previewConversation("preview_expense"),
      state,
    );
    expect(
      replyText(await chat.reply(message("Confirm 123456", true))),
    ).toContain("couldn't transcribe");
    expect(
      replyText(await chat.reply(message("Record another expense"))),
    ).toContain("earlier save needs verification");
    expect(call).not.toHaveBeenCalled();
    expect(state.pending()).toEqual(pending);
  });

  it("reviews a transcribed voice request and accepts only a separate exact spoken code", async () => {
    const { state } = createState();
    const call = vi.fn(async (name: string, args: Record<string, unknown>) =>
      name === "preview_expense" ? previewResult() : receipt(args),
    );
    const chat = new OrbaChat(
      { catalog: [], call },
      previewConversation("preview_expense"),
      state,
    );
    const spokenRequest = {
      ...message("", true),
      voiceTranscript: "Record $12.50 for lunch.",
    };
    expect(replyText(await chat.reply(spokenRequest))).toContain(
      "Record $12.50 for lunch.",
    );
    const pending = state.pending()!;
    const ambiguous = { ...message("", true), voiceTranscript: "Yes." };
    expect(replyText(await chat.reply(ambiguous))).toContain(
      `CONFIRM ${pending.code}`,
    );
    expect(call).toHaveBeenCalledTimes(1);
    const approval = {
      ...message("", true),
      voiceTranscript: `Confirm ${pending.code.split("").join(", ")}.`,
    };
    const confirmed = await chat.reply(approval);
    expect(replyText(confirmed)).toContain("Saved in Orba");
    expect(call).toHaveBeenLastCalledWith("confirm_expense", {
      draftId,
      review,
    });
    complete(state, approval, confirmed);
    expect(state.pending()).toBeNull();
  });

  it("chunks long reviews for WhatsApp without dropping information", () => {
    const text = `Beginning\n${"note 🎧 ".repeat(600)}\nCONFIRM 123456`;
    const parts = splitReply(text);
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.every((part) => part.length < 1600)).toBe(true);
    expect(parts.at(-1)).toContain("CONFIRM 123456");
    expect(parts.join("").match(/🎧/gu)?.length).toBe(600);
  });
});
