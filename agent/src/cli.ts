import fs from "node:fs";
import path from "node:path";
import { toAgentError } from "./errors";
import { runJob } from "./job";
import type { AjtJobRequest } from "./types";

async function main(): Promise<void> {
  const input = process.argv[2];
  if (!input) {
    console.error("Usage: node agent-cli.js <payload.json>");
    process.exitCode = 1;
    return;
  }

  const file = path.resolve(input);
  if (!fs.existsSync(file)) {
    console.error(`File tidak ditemukan: ${file}`);
    process.exitCode = 1;
    return;
  }

  const raw = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "");

  try {
    const payload = JSON.parse(raw) as AjtJobRequest;
    const result = await runJob(payload);
    console.log(JSON.stringify(result, null, 2));
  } catch (err) {
    const error = toAgentError(err);
    console.error(
      JSON.stringify({ ok: false, code: error.code, message: error.message }, null, 2),
    );
    process.exitCode = 1;
  }
}

void main();
