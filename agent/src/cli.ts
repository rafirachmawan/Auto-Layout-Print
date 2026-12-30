import fs from "node:fs";
import path from "node:path";
import { toAgentError } from "./errors";
import { runJob } from "./job";
import { log } from "./logger";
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

  let parsedPayload: AjtJobRequest | undefined;
  try {
    const payload = JSON.parse(raw) as AjtJobRequest;
    parsedPayload = payload;
    const result = await runJob(payload);
    const bePayload: Record<string, unknown> = {
      idPermintaanPola: result.idPermintaanPola,
      panjang: result.totalLengthCm,
    };
    if (result.totalGelaran) bePayload.totalGelaran = result.totalGelaran;
    if (result.cadanganStok) bePayload.cadanganStok = result.cadanganStok;
    if (result.targetStok) bePayload.targetStok = result.targetStok;
    if (result.efficiencySuggestion) {
      bePayload.efficiencySuggestion = result.efficiencySuggestion;
    }
    if (result.spreadingSteps) {
      bePayload.spreadingSteps = result.spreadingSteps;
    }
    bePayload.layout = result.layout;

    log.info("Payload ke BE AJT (job:status)", bePayload);
    console.log(JSON.stringify(result, null, 2));
  } catch (err) {
    const error = toAgentError(err);
    log.info("Payload ke BE AJT (job:status)", {
      idPermintaanPola: parsedPayload?.idPermintaanPola ?? "",
      error: error.message,
    });
    console.error(
      JSON.stringify({ ok: false, code: error.code, message: error.message }, null, 2),
    );
    process.exitCode = 1;
  }
}

void main();
