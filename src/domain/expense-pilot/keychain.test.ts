// @vitest-environment node
import { createHash } from "node:crypto";
import { pairingFingerprint, readKey, readProject } from "./keychain";

const fake = vi.hoisted(() => ({
  get: vi.fn(),
  set: vi.fn(),
  entry: vi.fn(),
  env: vi.fn(),
}));
vi.mock("node:fs", () => ({ readFileSync: fake.env }));
vi.mock("node:os", () => ({ platform: () => "darwin" }));
vi.mock("@napi-rs/keyring", () => ({
  AsyncEntry: class {
    constructor(service: string, account: string) {
      fake.entry(service, account);
    }
    getPassword = fake.get;
    setPassword = fake.set;
  },
}));

const origin = "https://sample.supabase.co";
const key = "ab".repeat(32);
const hash = (value: string) =>
  createHash("sha256").update(value).digest("hex");

beforeEach(() => vi.resetAllMocks());

describe("Mac expense key", () => {
  it("stores a 32-byte key under the project and returns the hash of its hex text", async () => {
    const fingerprint = await pairingFingerprint(origin);
    const [generated] = fake.set.mock.calls[0];
    expect(generated).toMatch(/^[0-9a-f]{64}$/);
    expect(fingerprint).toBe(hash(generated));
    expect(fake.entry).toHaveBeenCalledWith("Orba Codex expenses", origin);
  });

  it("reuses a key until explicit rotation", async () => {
    fake.get.mockResolvedValue(key);
    expect(await readKey(origin)).toBe(key);
    expect(await pairingFingerprint(origin)).toBe(hash(key));
    expect(fake.set).not.toHaveBeenCalled();
    expect(await pairingFingerprint(origin, true)).not.toBe(hash(key));
    expect(fake.set).toHaveBeenCalledTimes(1);
  });

  it("fails closed on unavailable, missing or malformed keys", async () => {
    await expect(readKey(origin)).rejects.toThrow("Keychain");
    fake.get.mockResolvedValue("invalid");
    await expect(readKey(origin)).rejects.toThrow("Keychain");
    await expect(pairingFingerprint(origin)).rejects.toThrow("Keychain");
    fake.get.mockRejectedValue(new Error(key));
    await expect(pairingFingerprint(origin)).rejects.not.toThrow(key);
    await expect(readKey(origin)).rejects.not.toThrow(key);
    expect(fake.set).not.toHaveBeenCalled();
  });

  it("never returns a fingerprint if storage fails", async () => {
    fake.set.mockRejectedValue(new Error(key));
    await expect(pairingFingerprint(origin)).rejects.toThrow("Keychain");
  });
});

describe("Supabase project configuration", () => {
  function project(url: string, anonKey: string) {
    fake.env.mockReturnValue(
      `NEXT_PUBLIC_SUPABASE_URL=${url}\nNEXT_PUBLIC_SUPABASE_ANON_KEY=${anonKey}\nUNRELATED=value`,
    );
    return readProject();
  }
  const jwt = (role: string) =>
    `header.${Buffer.from(JSON.stringify({ role })).toString("base64url")}.signature`;

  it.each(["sb_publishable_sample", jwt("anon")])(
    "accepts public configuration",
    (anonKey) => {
      expect(project(origin + "/", anonKey)).toEqual({ origin, anonKey });
    },
  );

  it.each([
    "sb_secret_sample",
    jwt("service_role"),
    jwt("authenticated"),
    "broken.jwt.value",
  ])("rejects privileged and invalid keys", (value) =>
    expect(() => project(origin, value)).toThrow(".env.local"),
  );

  it.each([
    "http://sample.supabase.co",
    origin + ".example",
    origin + "/path",
    origin + "@example.com",
  ])("rejects untrusted origins before reading Keychain", async (url) => {
    expect(() => project(url, "sb_publishable_sample")).toThrow(".env.local");
    await expect(readKey(url)).rejects.toThrow("Keychain");
    expect(fake.entry).not.toHaveBeenCalled();
  });
});
