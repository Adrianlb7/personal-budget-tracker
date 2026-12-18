import type { ChatReply, IncomingMessage } from "./conversation";
import type { WhatsAppState } from "./state";
import { WhatsAppDeliveryError } from "./twilio";

export class WhatsAppWorker {
  private running?: Promise<void>;
  private retry?: ReturnType<typeof setTimeout>;
  private stopped = false;
  private paused = false;
  private delay = 5_000;

  constructor(
    private readonly state: WhatsAppState,
    private readonly reply: (message: IncomingMessage) => Promise<ChatReply>,
    private readonly send: (body: string) => Promise<void>,
    private readonly reportError: (error: unknown) => void,
    private readonly transcribe?: (message: IncomingMessage) => Promise<string>,
  ) {}

  kick() {
    if (this.stopped || this.running || this.retry) return;
    this.paused = false;
    this.running = this.drain()
      .catch((error) => {
        this.reportError(error);
        if (error instanceof WhatsAppDeliveryError && !error.retryable) {
          this.paused = true;
          return;
        }
        if (!this.stopped) {
          this.retry = setTimeout(() => {
            this.retry = undefined;
            this.kick();
          }, this.delay);
          this.delay = Math.min(this.delay * 2, 60_000);
        }
      })
      .finally(() => {
        this.running = undefined;
        if (!this.stopped && !this.paused && !this.retry && this.state.next())
          this.kick();
      });
  }

  async stop() {
    this.stopped = true;
    clearTimeout(this.retry);
    await this.running;
  }

  private async drain() {
    while (!this.stopped) {
      const item = this.state.next();
      if (!item) return;
      if (item.kind === "incoming") {
        if (item.message.voiceMedia && this.transcribe) {
          let transcript: string | undefined;
          try {
            transcript = await this.transcribe(item.message);
          } catch {
            /* Chat will ask the owner to try a new voice note or text. */
          }
          if (transcript) {
            this.state.saveTranscript(item.message.id, transcript);
            item.message.voiceTranscript = transcript;
          }
        }
        if (this.stopped) return;
        const reply = await this.reply(item.message);
        this.state.complete(item.message.id, reply);
      } else {
        await this.send(item.text);
        this.state.sent(item);
      }
      this.delay = 5_000;
    }
  }
}
