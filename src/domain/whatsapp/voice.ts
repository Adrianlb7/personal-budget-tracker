import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { IncomingMessage } from "./conversation";
import type { WhatsAppConfig } from "./twilio";

const execute = promisify(execFile);
const maxAudioBytes = 16 * 1024 * 1024;
const maxDecodedBytes = 6 * 1024 * 1024;
const audioTypes = new Set(["audio/ogg", "audio/opus", "application/ogg"]);

export type VoiceMedia = { sid: string; contentType: string };

export function signedVoiceMedia(
  form: Record<string, string>,
  accountSid: string,
): VoiceMedia | undefined {
  if (form.NumMedia !== "1" || !form.MediaUrl0 || !form.MediaContentType0)
    return;
  const contentType = form.MediaContentType0.split(";")[0].trim().toLowerCase();
  if (!audioTypes.has(contentType)) return;
  try {
    const url = new URL(form.MediaUrl0);
    const prefix = `/2010-04-01/Accounts/${accountSid}/Messages/${form.MessageSid}/Media/`;
    if (
      url.origin !== "https://api.twilio.com" ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      !url.pathname.startsWith(prefix)
    )
      return;
    const sid = url.pathname.slice(prefix.length);
    if (/^ME[a-f\d]{32}$/i.test(sid)) return { sid, contentType };
  } catch {
    // A signed webhook may contain an unsupported media reference.
  }
}

export function defaultVoiceModel() {
  return join(
    homedir(),
    "Library",
    "Application Support",
    "Orba",
    "WhatsApp",
    "models",
    "ggml-base.bin",
  );
}

// Reconstruct the media URL from the authenticated account, message and media
// IDs. Only a documented Twilio CDN redirect is followed, without credentials.
export async function downloadVoice(
  config: WhatsAppConfig,
  message: IncomingMessage,
  fetchMedia: typeof fetch = fetch,
) {
  const media = message.voiceMedia;
  if (
    !media ||
    !audioTypes.has(media.contentType) ||
    !/^ME[a-f\d]{32}$/i.test(media.sid) ||
    !/^(SM|MM)[a-f\d]{32}$/i.test(message.id)
  )
    throw new Error("Unsupported voice note");
  const url = `https://api.twilio.com/2010-04-01/Accounts/${config.accountSid}/Messages/${message.id}/Media/${media.sid}`;
  const authorization = `Basic ${Buffer.from(`${config.accountSid}:${config.authToken}`).toString("base64")}`;
  let response = await fetchMedia(url, {
    headers: { Authorization: authorization },
    redirect: "manual",
    signal: AbortSignal.timeout(30_000),
  });
  if (response.status >= 300 && response.status < 400) {
    const location = new URL(response.headers.get("location") ?? "");
    await response.body?.cancel();
    if (
      location.origin !== "https://mms.twiliocdn.com" ||
      location.username ||
      location.password ||
      location.hash
    )
      throw new Error("Unrecognized Twilio media redirect");
    response = await fetchMedia(location, {
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    });
  }
  if (!response.ok || !response.body)
    throw new Error("Unable to retrieve voice note");
  const type = response.headers
    .get("content-type")
    ?.split(";")[0]
    .trim()
    .toLowerCase();
  if (
    (type && type !== "application/octet-stream" && !audioTypes.has(type)) ||
    Number(response.headers.get("content-length")) > maxAudioBytes
  ) {
    await response.body.cancel();
    throw new Error("Unsupported voice note");
  }
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > maxAudioBytes) throw new Error("Voice note too large");
      chunks.push(Buffer.from(value));
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  const bytes = Buffer.concat(chunks, size);
  if (bytes.subarray(0, 4).toString("ascii") !== "OggS")
    throw new Error("Unsupported voice audio");
  return bytes;
}

export async function transcribeVoice(
  audio: Buffer,
  model = defaultVoiceModel(),
) {
  if (
    audio.length > maxAudioBytes ||
    audio.subarray(0, 4).toString("ascii") !== "OggS"
  )
    throw new Error("Unsupported voice audio");
  const directory = await mkdtemp(join(tmpdir(), "orba-voice-"));
  const encoded = join(directory, "voice.ogg");
  const decoded = join(directory, "voice.wav");
  const output = join(directory, "transcript");
  try {
    await writeFile(encoded, audio, { flag: "wx", mode: 0o600 });
    // Bound the decoded PCM, even if a highly compressed attachment is long.
    const wav = await execute(
      "opusdec",
      ["--quiet", "--rate", "16000", "--force-wav", encoded, "-"],
      { encoding: "buffer", maxBuffer: maxDecodedBytes, timeout: 30_000 },
    );
    await writeFile(decoded, wav.stdout, { flag: "wx", mode: 0o600 });
    await execute(
      "whisper-cli",
      [
        "-m",
        model,
        "-f",
        decoded,
        "-l",
        "auto",
        "-nt",
        "-np",
        "-otxt",
        "-of",
        output,
      ],
      { maxBuffer: 1024 * 1024, timeout: 120_000 },
    );
    const text = (await readFile(`${output}.txt`, "utf8"))
      .replace(/\s+/g, " ")
      .trim();
    if (
      !text ||
      text.length > 8192 ||
      /^\[(blank_audio|silence)\]$/i.test(text)
    )
      throw new Error("No speech detected");
    return text;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export function createVoiceTranscriber(config: WhatsAppConfig) {
  return async (message: IncomingMessage) =>
    transcribeVoice(await downloadVoice(config, message));
}
