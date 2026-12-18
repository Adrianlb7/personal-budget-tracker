import {
  createServer,
  type IncomingMessage as HttpRequest,
  type ServerResponse,
} from "node:http";
import twilio from "twilio";
import type { IncomingMessage } from "./conversation";
import { signedVoiceMedia } from "./voice";

export type WhatsAppConfig = {
  accountSid: string;
  authToken: string;
  sender: string;
  owner: string;
  webhookUrl: string;
};

const numberPattern = /^\+[1-9]\d{6,14}$/;

export function readWhatsAppConfig(
  env: Record<string, string | undefined>,
): WhatsAppConfig {
  const accountSid = env.TWILIO_ACCOUNT_SID?.trim();
  const authToken = env.TWILIO_AUTH_TOKEN?.trim();
  const sender = env.TWILIO_WHATSAPP_FROM?.trim();
  const owner = env.ORBA_WHATSAPP_OWNER?.trim();
  const webhookUrl = env.ORBA_WHATSAPP_WEBHOOK_URL?.trim();
  if (!accountSid || !/^AC[a-f\d]{32}$/i.test(accountSid))
    throw new Error("Set TWILIO_ACCOUNT_SID.");
  if (!authToken || !/^[a-f\d]{32}$/i.test(authToken))
    throw new Error("Set TWILIO_AUTH_TOKEN.");
  if (!sender || !numberPattern.test(sender))
    throw new Error(
      "Set TWILIO_WHATSAPP_FROM to the Sandbox number in E.164 format.",
    );
  if (!owner || !numberPattern.test(owner) || owner === sender)
    throw new Error(
      "Set ORBA_WHATSAPP_OWNER to your own WhatsApp number in E.164 format.",
    );
  let url: URL;
  try {
    url = new URL(webhookUrl ?? "");
  } catch {
    throw new Error(
      "Set ORBA_WHATSAPP_WEBHOOK_URL to the public HTTPS /whatsapp URL.",
    );
  }
  if (
    url.protocol !== "https:" ||
    url.pathname !== "/whatsapp" ||
    url.search ||
    url.hash ||
    url.username ||
    url.password
  ) {
    throw new Error(
      "Set ORBA_WHATSAPP_WEBHOOK_URL to the public HTTPS /whatsapp URL.",
    );
  }
  return {
    accountSid,
    authToken,
    sender: `whatsapp:${sender}`,
    owner: `whatsapp:${owner}`,
    webhookUrl: url.toString(),
  };
}

async function readForm(request: HttpRequest) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const value of request) {
    const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
    size += chunk.length;
    if (size > 64 * 1024) throw new Error("Request too large");
    chunks.push(chunk);
  }
  const params: Record<string, string> = Object.create(null);
  for (const [key, value] of new URLSearchParams(
    Buffer.concat(chunks).toString("utf8"),
  )) {
    if (Object.hasOwn(params, key)) throw new Error("Duplicate form field");
    params[key] = value;
  }
  return params;
}

function emptyResponse(response: ServerResponse, status: number) {
  response.writeHead(status, {
    "Content-Type": "application/xml",
    "Cache-Control": "no-store",
  });
  response.end('<?xml version="1.0" encoding="UTF-8"?><Response/>');
}

export function createWhatsAppWebhook(
  config: WhatsAppConfig,
  enqueue: (message: IncomingMessage) => void,
) {
  return createServer(
    { requestTimeout: 10_000, headersTimeout: 10_000 },
    async (request, response) => {
      if (request.method === "GET" && request.url === "/health") {
        response.writeHead(200, {
          "Content-Type": "text/plain",
          "Cache-Control": "no-store",
        });
        response.end("ok");
        return;
      }
      if (request.method !== "POST" || request.url !== "/whatsapp")
        return emptyResponse(response, 404);
      const signature = request.headers["x-twilio-signature"];
      if (
        typeof signature !== "string" ||
        !request.headers["content-type"]
          ?.toLowerCase()
          .startsWith("application/x-www-form-urlencoded")
      ) {
        return emptyResponse(response, 403);
      }
      let form: Record<string, string>;
      try {
        form = await readForm(request);
      } catch {
        return emptyResponse(response, 400);
      }
      // Validate with the exact configured public URL, not proxy headers.
      let signatureValid = false;
      try {
        signatureValid = twilio.validateRequest(
          config.authToken,
          signature,
          config.webhookUrl,
          form,
        );
      } catch {
        return emptyResponse(response, 403);
      }
      if (
        !signatureValid ||
        form.AccountSid !== config.accountSid ||
        form.From !== config.owner ||
        form.To !== config.sender
      ) {
        return emptyResponse(response, 403);
      }
      if (
        !/^(SM|MM)[a-f\d]{32}$/i.test(form.MessageSid ?? "") ||
        !/^\d+$/.test(form.NumMedia ?? "") ||
        (form.Body ?? "").length > 8192
      ) {
        return emptyResponse(response, 400);
      }
      try {
        enqueue({
          id: form.MessageSid,
          text: form.Body ?? "",
          hasMedia: Number(form.NumMedia) > 0,
          receivedAt: Date.now(),
          voiceMedia: signedVoiceMedia(form, config.accountSid),
        });
        // Twilio needs a quick acknowledgement; model responses are sent later.
        emptyResponse(response, 200);
      } catch {
        emptyResponse(response, 503);
      }
    },
  );
}

export function createWhatsAppSender(config: WhatsAppConfig) {
  const client = twilio(config.accountSid, config.authToken, {
    timeout: 30_000,
  });
  return async (body: string) => {
    try {
      await client.messages.create({
        from: config.sender,
        to: config.owner,
        body,
        contentRetention: "discard",
        validityPeriod: 300,
      });
    } catch (error) {
      const failure = error as { status?: unknown; code?: unknown } | undefined;
      throw new WhatsAppDeliveryError(
        typeof failure?.status === "number" ? failure.status : undefined,
        typeof failure?.code === "number" ? failure.code : undefined,
      );
    }
  };
}

export class WhatsAppDeliveryError extends Error {
  readonly retryable: boolean;

  constructor(
    public readonly status?: number,
    public readonly providerCode?: number,
  ) {
    super(
      `Twilio delivery failed${status ? ` (HTTP ${status}${providerCode ? `, code ${providerCode}` : ""})` : ""}.`,
    );
    this.retryable =
      !status || status === 408 || status === 429 || status >= 500;
  }
}
