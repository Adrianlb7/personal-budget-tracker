// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { createHmac } from "node:crypto";
import { createWhatsAppWebhook, readWhatsAppConfig } from "./twilio";

const env = {
  TWILIO_ACCOUNT_SID: `AC${"a".repeat(32)}`,
  TWILIO_AUTH_TOKEN: "b".repeat(32),
  TWILIO_WHATSAPP_FROM: "+15005550006",
  ORBA_WHATSAPP_OWNER: "+15005550001",
  ORBA_WHATSAPP_WEBHOOK_URL: "https://orba.example.test/whatsapp",
};
const config = readWhatsAppConfig(env);
const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(
    servers
      .splice(0)
      .map(
        (server) =>
          new Promise<void>((resolve) => server.close(() => resolve())),
      ),
  );
});

const fields = {
  MessageSid: `SM${"c".repeat(32)}`,
  AccountSid: config.accountSid,
  From: config.owner,
  To: config.sender,
  Body: "How much did I spend this month?",
  NumMedia: "0",
};

// Independently generate the legacy Twilio signature for a form request.
function sign(form: Record<string, string>, url = config.webhookUrl) {
  const input = Object.keys(form)
    .sort()
    .reduce((data, key) => data + key + form[key], url);
  return createHmac("sha1", config.authToken).update(input).digest("base64");
}

async function start() {
  const enqueue = vi.fn();
  const server = createWhatsAppWebhook(config, enqueue);
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}/whatsapp`;
  const post = (form: Record<string, string>, signature = sign(form)) =>
    fetch(endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "x-twilio-signature": signature,
      },
      body: new URLSearchParams(form),
    });
  return { post, enqueue };
}

describe("Twilio WhatsApp webhook", () => {
  it("authenticates an owner message using the configured public URL", async () => {
    const { post, enqueue } = await start();
    const response = await post({
      ...fields,
      ExtraFutureParameter: "included in signature",
    });
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("<Response/>");
    expect(enqueue).toHaveBeenCalledOnce();
    expect(enqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        id: fields.MessageSid,
        text: fields.Body,
        hasMedia: false,
      }),
    );
  });

  it("rejects altered payloads, other accounts and other WhatsApp numbers", async () => {
    const { post, enqueue } = await start();
    expect(
      (await post({ ...fields, Body: "CONFIRM 123456" }, sign(fields))).status,
    ).toBe(403);
    expect(
      (await post({ ...fields, From: "whatsapp:+15005550002" })).status,
    ).toBe(403);
    expect(
      (await post({ ...fields, To: "whatsapp:+15005550003" })).status,
    ).toBe(403);
    expect(
      (await post({ ...fields, AccountSid: `AC${"d".repeat(32)}` })).status,
    ).toBe(403);
    expect(
      (
        await post(
          fields,
          sign(fields, "https://different.example.test/whatsapp"),
        )
      ).status,
    ).toBe(403);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("accepts only voice metadata bound to the signed owner message", async () => {
    const { post, enqueue } = await start();
    const audio = {
      ...fields,
      NumMedia: "1",
      Body: "",
      MediaContentType0: "audio/ogg",
      MediaUrl0: `https://api.twilio.com/2010-04-01/Accounts/${config.accountSid}/Messages/${fields.MessageSid}/Media/ME${"e".repeat(32)}`,
    };
    expect((await post(audio)).status).toBe(200);
    expect(enqueue).toHaveBeenCalledWith(
      expect.objectContaining({ hasMedia: true, text: "" }),
    );
    expect(enqueue.mock.calls.at(-1)?.[0].voiceMedia).toEqual({
      sid: `ME${"e".repeat(32)}`,
      contentType: "audio/ogg",
    });
    expect(
      (await post({ ...audio, MediaUrl0: "https://example.test/media" }))
        .status,
    ).toBe(200);
    expect(enqueue.mock.calls.at(-1)?.[0].voiceMedia).toBeUndefined();
    expect((await post({ ...fields, MessageSid: "not-an-id" })).status).toBe(
      400,
    );
    expect(enqueue).toHaveBeenCalledTimes(2);
  });

  it("requires a different owner and sender and the HTTPS callback path", () => {
    expect(() =>
      readWhatsAppConfig({
        ...env,
        ORBA_WHATSAPP_OWNER: env.TWILIO_WHATSAPP_FROM,
      }),
    ).toThrow(/OWNER/);
    expect(() =>
      readWhatsAppConfig({
        ...env,
        ORBA_WHATSAPP_WEBHOOK_URL: "http://orba.example.test/whatsapp",
      }),
    ).toThrow(/HTTPS/);
    expect(() =>
      readWhatsAppConfig({
        ...env,
        ORBA_WHATSAPP_WEBHOOK_URL: "https://orba.example.test/other",
      }),
    ).toThrow(/HTTPS/);
  });
});
