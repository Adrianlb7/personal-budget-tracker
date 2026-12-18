// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { downloadVoice, signedVoiceMedia } from "./voice";
import type { WhatsAppConfig } from "./twilio";
import type { IncomingMessage } from "./conversation";

const config: WhatsAppConfig = {
  accountSid: `AC${"a".repeat(32)}`,
  authToken: "b".repeat(32),
  owner: "whatsapp:+15005550001",
  sender: "whatsapp:+15005550006",
  webhookUrl: "https://orba.example.test/whatsapp",
};
const messageId = `MM${"c".repeat(32)}`;
const mediaSid = `ME${"d".repeat(32)}`;
const mediaUrl = `https://api.twilio.com/2010-04-01/Accounts/${config.accountSid}/Messages/${messageId}/Media/${mediaSid}`;
const fields = {
  MessageSid: messageId,
  NumMedia: "1",
  MediaContentType0: "audio/ogg; codecs=opus",
  MediaUrl0: mediaUrl,
};
const message: IncomingMessage = {
  id: messageId,
  text: "",
  hasMedia: true,
  receivedAt: Date.now(),
  voiceMedia: { sid: mediaSid, contentType: "audio/ogg" },
};

describe("WhatsApp voice media", () => {
  it("extracts only a supported media SID bound to the accepted account and message", () => {
    expect(signedVoiceMedia(fields, config.accountSid)).toEqual({
      sid: mediaSid,
      contentType: "audio/ogg",
    });
    expect(
      signedVoiceMedia(
        { ...fields, MediaUrl0: `https://evil.test/${mediaUrl}` },
        config.accountSid,
      ),
    ).toBeUndefined();
    expect(
      signedVoiceMedia(
        { ...fields, MessageSid: `MM${"e".repeat(32)}` },
        config.accountSid,
      ),
    ).toBeUndefined();
    expect(
      signedVoiceMedia(
        { ...fields, MediaContentType0: "image/png" },
        config.accountSid,
      ),
    ).toBeUndefined();
    expect(
      signedVoiceMedia({ ...fields, NumMedia: "2" }, config.accountSid),
    ).toBeUndefined();
  });

  it("downloads authenticated media while withholding credentials from the CDN", async () => {
    const fetchMedia = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: {
            Location: "https://mms.twiliocdn.com/example?signature=test",
          },
        }),
      )
      .mockResolvedValueOnce(
        new Response("OggSfictional", {
          headers: { "content-type": "audio/ogg" },
        }),
      );
    expect(await downloadVoice(config, message, fetchMedia)).toEqual(
      Buffer.from("OggSfictional"),
    );
    expect(fetchMedia).toHaveBeenNthCalledWith(
      1,
      mediaUrl,
      expect.objectContaining({
        headers: { Authorization: expect.stringMatching(/^Basic /) },
        redirect: "manual",
      }),
    );
    expect(fetchMedia).toHaveBeenNthCalledWith(
      2,
      expect.any(URL),
      expect.objectContaining({ redirect: "error" }),
    );
    expect(fetchMedia.mock.calls[1][1]?.headers).toBeUndefined();
  });

  it("blocks unrelated redirects, oversized files, and invalid media", async () => {
    const fetchMedia = vi.fn<typeof fetch>().mockResolvedValueOnce(
      new Response(null, {
        status: 302,
        headers: { Location: "https://example.test/attacker" },
      }),
    );
    await expect(downloadVoice(config, message, fetchMedia)).rejects.toThrow(
      /redirect/,
    );
    expect(fetchMedia).toHaveBeenCalledTimes(1);
    fetchMedia.mockResolvedValueOnce(
      new Response("OggSfictional", {
        headers: {
          "Content-Length": String(17 * 1024 * 1024),
          "Content-Type": "audio/ogg",
        },
      }),
    );
    await expect(downloadVoice(config, message, fetchMedia)).rejects.toThrow(
      /Unsupported/,
    );
    fetchMedia.mockResolvedValueOnce(
      new Response("Not audio", { headers: { "Content-Type": "audio/ogg" } }),
    );
    await expect(downloadVoice(config, message, fetchMedia)).rejects.toThrow(
      /Unsupported/,
    );
  });
});
