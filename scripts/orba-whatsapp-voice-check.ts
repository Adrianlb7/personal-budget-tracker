import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { transcribeVoice } from "../src/domain/whatsapp/voice";

const directory = mkdtempSync(join(tmpdir(), "orba-whatsapp-voice-check-"));
async function syntheticVoice(name: string, speech: string, voice: string) {
  const aiff = join(directory, `${name}.aiff`);
  const wav = join(directory, `${name}.wav`);
  const ogg = join(directory, `${name}.ogg`);
  execFileSync("/usr/bin/say", ["-v", voice, "-o", aiff, speech], {
    stdio: "ignore",
  });
  execFileSync(
    "/usr/bin/afconvert",
    ["-f", "WAVE", "-d", "LEI16@16000", aiff, wav],
    { stdio: "ignore" },
  );
  execFileSync("opusenc", ["--quiet", wav, ogg], { stdio: "ignore" });
  return transcribeVoice(readFileSync(ogg));
}

try {
  const english = await syntheticVoice(
    "expense",
    "Record twelve dollars and fifty cents for lunch today.",
    "Samantha",
  );
  if (
    !/lunch/i.test(english) ||
    !/12[., ]50|twelve dollars and fifty cents/i.test(english)
  )
    throw new Error("English transcription failed");
  const spanish = await syntheticVoice(
    "question",
    "¿Cuánto gasté este mes?",
    "Paulina",
  );
  if (!/gast[ée]|gasto/i.test(spanish) || !/mes/i.test(spanish))
    throw new Error("Spanish transcription failed");
  const confirmation = await syntheticVoice(
    "confirmation",
    "Confirm one two three four five six.",
    "Samantha",
  );
  if (
    !/confirm/i.test(confirmation) ||
    confirmation.replace(/\D/g, "") !== "123456"
  )
    throw new Error("Spoken code transcription failed");
  console.log(
    "Local Ogg Opus transcription checks passed for English, Spanish and a spoken confirmation code.",
  );
} catch {
  console.error(
    "Voice check failed. Verify whisper.cpp, opus-tools and the multilingual model.",
  );
  process.exitCode = 1;
} finally {
  rmSync(directory, { recursive: true, force: true });
}
