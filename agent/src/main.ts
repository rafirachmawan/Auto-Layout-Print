import fs from "node:fs";
import path from "node:path";
import { io, type Socket } from "socket.io-client";
import { config } from "./config";
import { AgentError, toAgentError } from "./errors";
import { runJob } from "./job";
import { log } from "./logger";
import { FifoQueue } from "./queue";

interface JobEnvelope {
  jobId?: string;
  idPermintaanPola?: string;
  payload?: unknown;
  [key: string]: unknown;
}

function acquireLock(): void {
  const lockPath = path.join(config.home, "agent.lock");
  try {
    const raw = fs.readFileSync(lockPath, "utf8").trim();
    const pid = Number(raw);
    if (Number.isInteger(pid) && pid > 0) {
      try {
        process.kill(pid, 0);
        log.error("Agent sudah berjalan", { pid });
        process.exit(1);
      } catch {
        // stale lock, lanjutkan
      }
    }
  } catch {
    // lock belum ada
  }
  fs.writeFileSync(lockPath, String(process.pid), "utf8");
  const release = () => {
    try {
      fs.rmSync(lockPath, { force: true });
    } catch {
      // ignore
    }
  };
  process.on("exit", release);
  process.on("SIGINT", () => process.exit(0));
  process.on("SIGTERM", () => process.exit(0));
}

function startSocket(): Socket | null {
  if (!config.agentToken) {
    log.error("AGENT_TOKEN belum diisi di .env. Agent tidak terhubung ke AJT.");
    return null;
  }

  const url = `${config.beUrl}${config.namespace}`;
  const socket = io(url, {
    transports: ["websocket"],
    auth: { token: config.agentToken },
    reconnection: true,
    reconnectionDelay: 2000,
    reconnectionDelayMax: 15000,
  });

  const queue = new FifoQueue();

  const emitStatus = (payload: Record<string, unknown>) => {
    log.info("Kirim job:status ke AJT", payload);
    socket.emit("job:status", payload);
  };

  socket.on("connect", () => {
    log.info("Terhubung ke AJT", { url, socketId: socket.id });
  });

  socket.on("disconnect", (reason) => {
    log.warn("Koneksi ke AJT terputus", { reason });
  });

  socket.on("connect_error", (err) => {
    log.error("Gagal terhubung ke AJT", { message: err.message });
  });

  socket.on("job:new", (incoming: JobEnvelope, ack?: (response: unknown) => void) => {
    const jobId = String(incoming?.jobId ?? incoming?.idPermintaanPola ?? "");
    const payload = (incoming?.payload ?? incoming) as Record<string, unknown>;

    if (typeof ack === "function") {
      ack({ accepted: true, idPermintaanPola: payload?.idPermintaanPola ?? jobId });
    }

    log.info("Job masuk antrian", { jobId, pending: queue.pending });

    void queue.add(async () => {
      const idPermintaanPola =
        typeof payload?.idPermintaanPola === "string" && payload.idPermintaanPola
          ? payload.idPermintaanPola
          : jobId;

      emitStatus({ idPermintaanPola, status: "processing" });
      try {
        const result = await runJob(payload as never);
        // Payload resmi ke BE AJT: idPermintaanPola + panjang (float, cm) + layout (+ rincian warna bila Mode Pola Potong).
        emitStatus({
          idPermintaanPola: result.idPermintaanPola,
          panjang: result.totalLengthCm,
          ...(result.totalLengthPelengkapCm !== undefined
            ? { panjangPelengkap: result.totalLengthPelengkapCm }
            : {}),
          ...(result.totalGelaran ? { totalGelaran: result.totalGelaran } : {}),
          ...(result.totalGelaranPelengkap
            ? { totalGelaranPelengkap: result.totalGelaranPelengkap }
            : {}),
          ...(result.cadanganStok ? { cadanganStok: result.cadanganStok } : {}),
          ...(result.targetStok ? { targetStok: result.targetStok } : {}),
          ...(result.efficiencySuggestion
            ? { efficiencySuggestion: result.efficiencySuggestion }
            : {}),
          ...(result.spreadingSteps
            ? { spreadingSteps: result.spreadingSteps }
            : {}),
          ...(result.spreadingStepsPelengkap
            ? { spreadingStepsPelengkap: result.spreadingStepsPelengkap }
            : {}),
          layout: result.layout,
          ...(result.layoutPelengkap
            ? { layoutPelengkap: result.layoutPelengkap }
            : {}),
        });
      } catch (err) {
        const error = toAgentError(err);
        log.error("Job gagal", {
          jobId,
          code: error.code,
          message: error.message,
        });
        emitStatus({
          idPermintaanPola,
          error: error.message,
        });
      }
    });
  });

  return socket;
}

async function runCli(payloadPath: string): Promise<void> {
  const raw = fs.readFileSync(payloadPath, "utf8").replace(/^\uFEFF/, "");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new AgentError(
      "INVALID_JSON",
      `File payload bukan JSON valid: ${err instanceof Error ? err.message : err}`,
    );
  }

  try {
    const result = await runJob(parsed as never);
    log.info("Payload ke BE AJT (job:status)", {
      idPermintaanPola: result.idPermintaanPola,
      panjang: result.totalLengthCm,
      layout: result.layout,
    });
    console.log(JSON.stringify(result, null, 2));
  } catch (err) {
    const error = toAgentError(err);
    const idPermintaanPola =
      typeof (parsed as { idPermintaanPola?: unknown })?.idPermintaanPola === "string"
        ? (parsed as { idPermintaanPola?: string }).idPermintaanPola
        : "";
    log.info("Payload ke BE AJT (job:status)", {
      idPermintaanPola,
      error: error.message,
    });
    console.error(
      JSON.stringify(
        {
          ok: false,
          idPermintaanPola,
          code: error.code,
          message: error.message,
        },
        null,
        2,
      ),
    );
    process.exitCode = 1;
  }
}

const payloadArgIndex = process.argv.indexOf("--payload");
if (payloadArgIndex > 0 && process.argv[payloadArgIndex + 1]) {
  void runCli(process.argv[payloadArgIndex + 1]);
} else {
  acquireLock();
  log.info("Auto Gang Sheet Agent start", {
    home: config.home,
    beUrl: config.beUrl,
    namespace: config.namespace,
    gapCm: config.gapCm,
    allowRotation: config.allowRotation,
    sparrowSeed: config.sparrowSeed,
    lengthSafetyCm: config.lengthSafetyCm,
  });
  startSocket();
}

process.on("unhandledRejection", (reason) => {
  log.error("Unhandled rejection", { reason: String(reason) });
});
