import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { platform } from "node:os";
import { parseEnv } from "node:util";

const projectOrigin = /^https:\/\/[a-z0-9]{1,63}\.supabase\.co$/;
const validKey = /^[a-f0-9]{64}$/;

function isPublicKey(value: string) {
  if (/^sb_publishable_[A-Za-z0-9_-]+$/.test(value)) return true;
  // Legacy public keys are JWTs. Filter out privileged keys and user sessions.
  if (!/^[\w-]+\.[\w-]+\.[\w-]+$/.test(value)) return false;
  const payload = Buffer.from(value.split(".")[1], "base64url").toString();
  return JSON.parse(payload)?.role === "anon";
}

export function readProject(): { origin: string; anonKey: string } {
  try {
    const file = new URL("../../../.env.local", import.meta.url);
    const env = parseEnv(readFileSync(file, "utf8"));
    const origin = env.NEXT_PUBLIC_SUPABASE_URL?.replace(/\/$/, "");
    const anonKey = env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    if (
      origin &&
      projectOrigin.test(origin) &&
      anonKey &&
      isPublicKey(anonKey)
    ) {
      return { origin, anonKey };
    }
  } catch {
    // Do not surface file contents or a JWT parsing error to the MCP client.
  }
  throw new Error(
    "Check the public Supabase URL and key in Orba’s .env.local.",
  );
}

async function keychainEntry(origin: string) {
  if (platform() !== "darwin" || !projectOrigin.test(origin)) {
    throw new Error("Use macOS and a valid Supabase project.");
  }
  const { AsyncEntry } = await import("@napi-rs/keyring");
  return new AsyncEntry("Orba Codex expenses", origin);
}

export async function readKey(origin: string): Promise<string> {
  try {
    const entry = await keychainEntry(origin);
    const key = await entry.getPassword();
    if (key && validKey.test(key)) return key;
  } catch {
    // Keep native Keychain errors private.
  }
  throw new Error("Check Keychain access and pair this Mac with Orba.");
}

export async function pairingFingerprint(origin: string, rotate = false) {
  try {
    const entry = await keychainEntry(origin);
    let key = await entry.getPassword();
    if (key == null || rotate) {
      key = randomBytes(32).toString("hex");
      await entry.setPassword(key);
    }
    if (validKey.test(key))
      return createHash("sha256").update(key).digest("hex");
  } catch {
    // A failed read must never trigger automatic replacement of an existing key.
  }
  throw new Error("Orba could not prepare the pairing key in macOS Keychain.");
}
