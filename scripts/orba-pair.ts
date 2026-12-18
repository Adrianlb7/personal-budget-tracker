import {
  pairingFingerprint,
  readProject,
} from "../src/domain/expense-pilot/keychain";

const args = process.argv.slice(2);
if (args.length > 1 || (args.length === 1 && args[0] !== "--rotate")) {
  console.error("Run npm run orba:pair or npm run orba:pair -- --rotate.");
  process.exitCode = 1;
} else {
  try {
    const { origin } = readProject();
    console.log(await pairingFingerprint(origin, args[0] === "--rotate"));
  } catch {
    console.error("Check Orba’s .env.local and access to macOS Keychain.");
    process.exitCode = 1;
  }
}
