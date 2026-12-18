import { chmodSync, mkdirSync, openSync, closeSync } from "node:fs";
import { randomInt } from "node:crypto";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  ChatReply,
  IncomingMessage,
  PendingReview,
  ReviewStore,
} from "./conversation";
import { isPreviewTool } from "./mcp";

type QueueRow = {
  id: string;
  body: string;
  has_media: number;
  received_at: number;
  voice_media: string | null;
  voice_transcript: string | null;
  replies: string | null;
  next_part: number;
};

export type WorkItem =
  | { kind: "incoming"; message: IncomingMessage }
  | { kind: "outgoing"; id: string; text: string; part: number; total: number };

export function splitReply(text: string): string[] {
  const parts: string[] = [];
  // Count UTF-16 units conservatively and keep surrogate pairs intact.
  let remaining = text.trim();
  while (remaining.length > 1400) {
    const lineEnd = remaining.lastIndexOf("\n", 1400);
    const atLineEnd = lineEnd > 700;
    let end = atLineEnd ? lineEnd : 1400;
    if (/[\uD800-\uDBFF]/.test(remaining.charAt(end - 1))) end--;
    parts.push(remaining.slice(0, end));
    remaining = remaining.slice(atLineEnd ? end + 1 : end);
  }
  if (remaining) parts.push(remaining);
  return parts.length > 1
    ? parts.map((part, index) => `(${index + 1}/${parts.length})\n${part}`)
    : parts;
}

// Only this local queue holds the owner's pending confirmations and undelivered
// messages. Finished entries retain provider IDs for duplicate detection.
export class WhatsAppState implements ReviewStore {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    const directory = dirname(path);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    chmodSync(directory, 0o700);
    closeSync(openSync(path, "a", 0o600));
    chmodSync(path, 0o600);
    this.db = new DatabaseSync(path);
    this.db.exec(`
      pragma busy_timeout = 5000;
      pragma secure_delete = on;
      create table if not exists messages (
        id text primary key,
        body text not null,
        has_media integer not null,
        received_at integer not null,
        voice_media text,
        voice_transcript text,
        replies text,
        next_part integer not null default 0,
        finished integer not null default 0
      );
      create table if not exists pending_review (
        singleton integer primary key check (singleton = 1),
        value text not null
      );
      create table if not exists review_codes (code text primary key);
    `);
    const columns = this.db.prepare("pragma table_info(messages)").all();
    if (!columns.some((column) => column.name === "voice_media")) {
      this.db.exec("alter table messages add column voice_media text");
    }
    if (!columns.some((column) => column.name === "voice_transcript")) {
      this.db.exec("alter table messages add column voice_transcript text");
    }
  }

  enqueue(message: IncomingMessage) {
    return (
      this.db
        .prepare(
          `
      insert or ignore into messages (id, body, has_media, received_at, voice_media)
      values (?, ?, ?, ?, ?)
    `,
        )
        .run(
          message.id,
          message.text,
          Number(message.hasMedia),
          message.receivedAt,
          message.voiceMedia ? JSON.stringify(message.voiceMedia) : null,
        ).changes === 1
    );
  }

  next(): WorkItem | null {
    const row = this.db
      .prepare(
        `
      select id, body, has_media, received_at, voice_media, voice_transcript, replies, next_part
      from messages where finished = 0 order by rowid limit 1
    `,
      )
      .get() as QueueRow | undefined;
    if (!row) return null;
    if (row.replies !== null) {
      const parts = JSON.parse(row.replies) as string[];
      return {
        kind: "outgoing",
        id: row.id,
        text: parts[row.next_part],
        part: row.next_part,
        total: parts.length,
      };
    }
    return {
      kind: "incoming",
      message: {
        id: row.id,
        text: row.body,
        hasMedia: row.has_media === 1,
        receivedAt: row.received_at,
        ...(row.voice_media ? { voiceMedia: JSON.parse(row.voice_media) } : {}),
        ...(row.voice_transcript
          ? { voiceTranscript: row.voice_transcript }
          : {}),
      },
    };
  }

  pending(): PendingReview | null {
    const row = this.db
      .prepare("select value from pending_review where singleton = 1")
      .get() as { value: string } | undefined;
    if (!row) return null;
    const review = JSON.parse(row.value) as PendingReview;
    if (
      !review ||
      !isPreviewTool(review.tool) ||
      !/^\d{6}$/.test(review.code)
    ) {
      throw new Error("Invalid pending WhatsApp review");
    }
    return review;
  }

  savePending(review: PendingReview | null) {
    if (review) {
      this.db
        .prepare("insert or replace into pending_review values (1, ?)")
        .run(JSON.stringify(review));
    } else {
      this.db.prepare("delete from pending_review where singleton = 1").run();
    }
  }

  allocateCode() {
    for (let attempt = 0; attempt < 20; attempt++) {
      const code = String(randomInt(100_000, 1_000_000));
      if (
        this.db
          .prepare("insert or ignore into review_codes values (?)")
          .run(code).changes === 1
      )
        return code;
    }
    throw new Error("Could not allocate a new confirmation code");
  }

  saveTranscript(id: string, text: string) {
    const result = this.db
      .prepare(
        `
      update messages set voice_transcript = ?, voice_media = null
      where id = ? and finished = 0 and replies is null
    `,
      )
      .run(text, id);
    if (result.changes !== 1)
      throw new Error("Voice message already processed");
  }

  complete(id: string, reply: ChatReply) {
    const text = typeof reply === "string" ? reply : reply.text;
    const parts = splitReply(text || "Please try your request again.");
    this.db.exec("begin immediate");
    try {
      const result = this.db
        .prepare(
          `
        update messages set body = '', has_media = 0, voice_media = null, voice_transcript = null, replies = ?
        where id = ? and replies is null and finished = 0
      `,
        )
        .run(JSON.stringify(parts), id);
      if (result.changes !== 1) throw new Error("Message already processed");
      if (typeof reply !== "string" && reply.clearPending)
        this.savePending(null);
      this.db.exec("commit");
    } catch (error) {
      this.db.exec("rollback");
      throw error;
    }
  }

  sent(item: Extract<WorkItem, { kind: "outgoing" }>) {
    if (item.part + 1 === item.total) {
      this.db
        .prepare(
          `update messages set finished = 1, replies = null where id = ? and next_part = ?`,
        )
        .run(item.id, item.part);
    } else {
      this.db
        .prepare(
          `update messages set next_part = next_part + 1 where id = ? and next_part = ?`,
        )
        .run(item.id, item.part);
    }
  }

  close() {
    this.db.close();
  }
}
