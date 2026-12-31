import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import { config } from "./config";
import { AgentError } from "./errors";
import type { PackConfig, PackItem, PackOutcome, SavedLayoutItem } from "./types";

const execFileAsync = promisify(execFile);

interface SparrowOutputJson {
  solution: {
    strip_width: number;
    density: number;
    run_time_sec: number;
    layout: {
      container_id: number;
      placed_items: Array<{
        item_id: number;
        transformation: {
          reflected?: boolean;
          rotation: number;
          translation: [number, number];
        };
      }>;
    };
  };
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

/**
 * Port 1:1 dari jalur sparrow di aplikasi (`pack-sparrow/route.ts`).
 * Parameter, pemetaan rotasi, dan rumus panjang tidak diubah.
 */
export async function packWithSparrow(
  items: PackItem[],
  packConfig: PackConfig,
): Promise<PackOutcome> {
  const startTime = performance.now();

  const binPath = config.sparrowBin;
  if (!fs.existsSync(binPath)) {
    throw new AgentError(
      "SPARROW_FAILED",
      `sparrow.exe tidak ditemukan di ${binPath}.`,
    );
  }

  const printableW = packConfig.rollWidthCm - 2 * packConfig.sideMarginCm;
  if (printableW <= 0.1) {
    throw new AgentError(
      "INVALID_PAYLOAD",
      `Lebar cetak tidak valid: ${printableW.toFixed(2)} cm (lebar ${packConfig.rollWidthCm} cm - margin ${packConfig.sideMarginCm} cm x 2).`,
    );
  }

  const validItems: PackItem[] = [];
  const unplaced: string[] = [];

  for (const item of items) {
    if (item.wCm <= 0 || item.hCm <= 0) continue;
    const fits = item.wCm <= printableW + 1e-4 || item.hCm <= printableW + 1e-4;
    if (!fits) {
      unplaced.push(item.id);
      continue;
    }
    validItems.push(item);
  }

  if (unplaced.length > 0) {
    const detail = items
      .filter((i) => unplaced.includes(i.id))
      .map((i) => `${i.size} ${i.wCm}x${i.hCm} cm`)
      .join(", ");
    throw new AgentError(
      "PART_TOO_WIDE",
      `Bagian melebihi lebar cetak ${printableW.toFixed(2)} cm: ${detail}.`,
    );
  }

  if (validItems.length === 0) {
    throw new AgentError("EMPTY_PARTS", "Tidak ada bagian yang bisa di-layout.");
  }

  const totalPieces = validItems.reduce(
    (sum, it) => sum + Math.max(1, it.qty ?? 1),
    0,
  );
  const timeLimitSec = clamp(
    Math.round(
      packConfig.timeLimitSec && packConfig.timeLimitSec > 0
        ? packConfig.timeLimitSec
        : config.sparrowTimeSec > 0
          ? config.sparrowTimeSec
          : totalPieces <= 40
            ? 15
            : 20,
    ),
    3,
    60,
  );

  const jobName = `gs_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "gangsheet-agent-"));
  const inputPath = path.join(tmpDir, `${jobName}.json`);

  try {
    const sparrowInstance = {
      name: jobName,
      min_item_separation: Math.max(0, packConfig.gapCm),
      strip_height: printableW,
      items: validItems.map((item, idx) => ({
        id: idx,
        demand: Math.max(1, item.qty ?? 1),
        orientation: {
          rotation: packConfig.allowRotation
            ? { mode: "continuous" }
            : { mode: "discrete", angles: [270] },
        },
        shape: {
          type: "simple_polygon",
          data: item.polygon,
        },
      })),
    };

    await fsp.writeFile(inputPath, JSON.stringify(sparrowInstance), "utf8");

    const cpuCount = Math.max(2, Math.min(8, os.cpus().length - 1));
    await execFileAsync(
      binPath,
      [
        "-i",
        inputPath,
        "-t",
        String(timeLimitSec),
        "--workers",
        String(cpuCount),
        "-x",
        "-s",
        String(config.sparrowSeed),
      ],
      {
        cwd: tmpDir,
        timeout: (timeLimitSec + 30) * 1000,
        maxBuffer: 16 * 1024 * 1024,
      },
    );

    const outJsonPath = path.join(tmpDir, "output", `final_${jobName}.json`);
    const parsed = JSON.parse(await fsp.readFile(outJsonPath, "utf8")) as SparrowOutputJson;

    let maxContentCmY = 0;
    const placedItems: SavedLayoutItem[] = [];

    for (const sp of parsed.solution.layout.placed_items) {
      const srcItem = validItems[sp.item_id];
      if (!srcItem) continue;

      const [tx, ty] = sp.transformation.translation;
      let finalRot = (((sp.transformation.rotation + 90) % 360) + 360) % 360;

      for (const ortho of [0, 90, 180, 270, 360]) {
        if (Math.abs(finalRot - ortho) <= 0.15) {
          finalRot = ortho % 360;
          break;
        }
      }

      const centerX = packConfig.sideMarginCm + (printableW - ty);
      const centerY = packConfig.topBottomMarginCm + tx;

      const rad = (finalRot * Math.PI) / 180;
      const cos = Math.cos(rad);
      const sin = Math.sin(rad);
      let minX = Infinity;
      let maxX = -Infinity;
      let minY = Infinity;
      let maxY = -Infinity;

      for (const [vx, vy] of srcItem.polygon) {
        const rx = centerX + (vx * cos - vy * sin);
        const ry = centerY + (vx * sin + vy * cos);
        if (rx < minX) minX = rx;
        if (rx > maxX) maxX = rx;
        if (ry < minY) minY = ry;
        if (ry > maxY) maxY = ry;
      }

      const isDiag = finalRot % 90 !== 0;
      const boxW = isDiag
        ? Math.max(0.1, maxX - minX)
        : finalRot === 90 || finalRot === 270
          ? srcItem.hCm
          : srcItem.wCm;
      const boxH = isDiag
        ? Math.max(0.1, maxY - minY)
        : finalRot === 90 || finalRot === 270
          ? srcItem.wCm
          : srcItem.hCm;

      const rawX = isDiag ? minX : centerX - boxW * 0.5;
      const rawY = isDiag ? minY : centerY - boxH * 0.5;

      const xCm = Math.max(
        packConfig.sideMarginCm,
        Math.min(packConfig.sideMarginCm + printableW - boxW, rawX),
      );
      const yCm = Math.max(packConfig.topBottomMarginCm, rawY);

      const bottomRel = yCm - packConfig.topBottomMarginCm + boxH;
      if (bottomRel > maxContentCmY) maxContentCmY = bottomRel;

      placedItems.push({
        fileName: srcItem.fileName,
        ...(srcItem.idDesignPola ? { idDesignPola: srcItem.idDesignPola } : {}),
        ...(srcItem.partId !== undefined ? { partId: srcItem.partId } : {}),
        ...(srcItem.partLabel ? { partLabel: srcItem.partLabel } : {}),
        ...(srcItem.removeSubStaticId !== undefined
          ? { removeSubStaticId: srcItem.removeSubStaticId }
          : {}),
        sheetIndex: 0,
        xCm: Number(xCm.toFixed(3)),
        yCm: Number(yCm.toFixed(3)),
        wCm: Number(boxW.toFixed(3)),
        hCm: Number(boxH.toFixed(3)),
        rotated: finalRot === 90 || finalRot === 270,
        rotationDeg: Number(finalRot.toFixed(2)),
        ...(isDiag
          ? {
              origWCm: Number(srcItem.wCm.toFixed(3)),
              origHCm: Number(srcItem.hCm.toFixed(3)),
              centerOffsetXCm: Number((centerX - xCm).toFixed(3)),
              centerOffsetYCm: Number((centerY - yCm).toFixed(3)),
            }
          : {}),
      });
    }

    const totalLengthCm =
      parsed.solution.layout.placed_items.length > 0
        ? Number((packConfig.topBottomMarginCm * 2 + maxContentCmY).toFixed(2))
        : 0;

    return {
      totalLengthCm,
      totalLengthMeter: Number((totalLengthCm / 100).toFixed(2)),
      totalItemsPlaced: parsed.solution.layout.placed_items.length,
      unplaced,
      computeTimeMs: Math.round(performance.now() - startTime),
      layout: {
        design: [],
        rollWidthCm: packConfig.rollWidthCm,
        sideMarginCm: packConfig.sideMarginCm,
        topBottomMarginCm: packConfig.topBottomMarginCm,
        gapCm: packConfig.gapCm,
        allowRotation: packConfig.allowRotation,
        totalLengthCm,
        totalItemsPlaced: placedItems.length,
        placedItems,
      },
    };
  } catch (err) {
    if (err instanceof AgentError) throw err;
    throw new AgentError(
      "SPARROW_FAILED",
      `sparrow gagal menyusun layout: ${err instanceof Error ? err.message : err}`,
    );
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}
