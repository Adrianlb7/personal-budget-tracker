// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WhatsAppState } from "./state";
import { WhatsAppWorker } from "./worker";
import { WhatsAppDeliveryError } from "./twilio";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

it("preserves a ready reply when Twilio rejects delivery and retries only that reply", async () => {
  const directory = mkdtempSync(join(tmpdir(), "orba-whatsapp-worker-"));
  directories.push(directory);
  const state = new WhatsAppState(join(directory, "queue.sqlite"));
  const reply = vi.fn(async () => "Verified receipt");
  const send = vi
    .fn<(_body: string) => Promise<void>>()
    .mockRejectedValueOnce(new WhatsAppDeliveryError(400, 63016))
    .mockResolvedValue(undefined);
  const report = vi.fn();
  const worker = new WhatsAppWorker(state, reply, send, report);
  try {
    state.enqueue({
      id: "message",
      text: "Confirmation",
      hasMedia: false,
      receivedAt: Date.now(),
    });
    worker.kick();
    await vi.waitFor(() => expect(report).toHaveBeenCalledOnce());
    expect(state.next()).toMatchObject({
      kind: "outgoing",
      text: "Verified receipt",
    });
    expect(send).toHaveBeenCalledTimes(1);
    worker.kick();
    await vi.waitFor(() => expect(state.next()).toBeNull());
    expect(reply).toHaveBeenCalledOnce();
    expect(send.mock.calls).toEqual([
      ["Verified receipt"],
      ["Verified receipt"],
    ]);
  } finally {
    await worker.stop();
    state.close();
  }
});

it("deduplicates incoming messages, delivers replies in order and removes their content", async () => {
  const directory = mkdtempSync(join(tmpdir(), "orba-whatsapp-worker-"));
  directories.push(directory);
  const state = new WhatsAppState(join(directory, "queue.sqlite"));
  const reply = vi.fn(
    async (message: { text: string }) => `Received ${message.text}`,
  );
  const send = vi.fn(async () => undefined);
  const worker = new WhatsAppWorker(state, reply, send, vi.fn());
  try {
    const first = {
      id: "first",
      text: "one",
      hasMedia: false,
      receivedAt: Date.now(),
    };
    const second = { ...first, id: "second", text: "two" };
    state.enqueue(first);
    expect(state.enqueue(first)).toBe(false);
    state.enqueue(second);
    worker.kick();
    await vi.waitFor(() => expect(state.next()).toBeNull());
    expect(reply).toHaveBeenCalledTimes(2);
    expect(send.mock.calls).toEqual([["Received one"], ["Received two"]]);
    expect(state.enqueue(first)).toBe(false);
  } finally {
    await worker.stop();
    state.close();
  }
});

it("stores a transcript before calling the conversation and reuses it after a restart", async () => {
  const directory = mkdtempSync(join(tmpdir(), "orba-whatsapp-worker-"));
  directories.push(directory);
  const path = join(directory, "queue.sqlite");
  const state = new WhatsAppState(path);
  const message = {
    id: "voice",
    text: "",
    hasMedia: true,
    receivedAt: Date.now(),
    voiceMedia: { sid: `ME${"c".repeat(32)}`, contentType: "audio/ogg" },
  };
  state.enqueue(message);
  state.saveTranscript(message.id, "How much did I spend?");
  state.close();
  const reopened = new WhatsAppState(path);
  const transcribe = vi.fn(async () => "Different transcription");
  const reply = vi.fn(async () => "Answer");
  const worker = new WhatsAppWorker(
    reopened,
    reply,
    vi.fn(async () => undefined),
    vi.fn(),
    transcribe,
  );
  try {
    worker.kick();
    await vi.waitFor(() => expect(reopened.next()).toBeNull());
    expect(reply).toHaveBeenCalledWith(
      expect.objectContaining({ voiceTranscript: "How much did I spend?" }),
    );
    expect(transcribe).not.toHaveBeenCalled();
  } finally {
    await worker.stop();
    reopened.close();
  }
});
