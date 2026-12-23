import { NextRequest, NextResponse } from "next/server";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import type {
  GangSheetConfig,
  PackingResult,
  PlacedItem,
} from "@/types/gangsheet";

const execFileAsync = promisify(execFile);

export const runtime = "nodejs";
export const maxDuration = 120;

interface SparrowRequestItem {
  id: string;
  fileName: string;
  wCm: number;
  hCm: number;
  qty: number;
  lockOrientation: boolean;
  manualRotationDeg?: number;
  /** Centered CCW closed simple polygon in cm (origin = artwork center (0,0)) */
  polygon: Array<[number, number]>;
}

interface SparrowRequestBody {
  items: SparrowRequestItem[];
  config: GangSheetConfig;
  timeLimitSec?: number;
}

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

function getSparrowBinaryPath(): string {
  const exe = process.platform === "win32" ? "sparrow.exe" : "sparrow";
  return path.join(
    process.cwd(),
    "tools",
    "sparrow",
    "target",
    "release",
    exe,
  );
}

export async function GET() {
  const binPath = getSparrowBinaryPath();
  try {
    await fs.access(binPath);
    return NextResponse.json({ available: true, binPath });
  } catch {
    return NextResponse.json({ available: false });
  }
}

export async function POST(req: NextRequest) {
  const startTime = performance.now();
  const binPath = getSparrowBinaryPath();

  try {
    await fs.access(binPath);
  } catch {
    return NextResponse.json(
      { error: "SPARROW_BINARY_NOT_FOUND" },
      { status: 503 },
    );
  }

  let body: SparrowRequestBody;
  try {
    body = (await req.json()) as SparrowRequestBody;
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const { items, config } = body;
  if (!items || items.length === 0 || !config) {
    return NextResponse.json(
      { error: "Missing items or config" },
      { status: 400 },
    );
  }

  const printableW = config.rollWidthCm - 2 * config.sideMarginCm;
  if (printableW <= 0.1) {
    return NextResponse.json(
      { error: "Printable width must be > 0" },
      { status: 400 },
    );
  }

  const totalPieces = items.reduce((s, it) => s + Math.max(0, it.qty), 0);
  const timeLimitSec = Math.max(
    5,
    Math.min(60, Math.round(body.timeLimitSec ?? (totalPieces <= 40 ? 15 : 20))),
  );

  // Build sparrow ExtSPInstance JSON
  const validItems: SparrowRequestItem[] = [];
  const unplacedItemIds: string[] = [];

  for (const item of items) {
    if (item.wCm <= 0 || item.hCm <= 0 || item.qty <= 0) continue;
    const minDim = Math.min(item.wCm, item.hCm);
    const rotMode = config.sparrowRotationMode ?? "free";
    const noSideways =
      item.lockOrientation ||
      (item.manualRotationDeg ?? 0) !== 0 ||
      !config.allowRotation ||
      rotMode === "upright" ||
      rotMode === "locked";
    const fits = noSideways
      ? item.wCm <= printableW + 1e-4
      : minDim <= printableW + 1e-4;
    if (!fits) {
      unplacedItemIds.push(item.id);
      continue;
    }
    validItems.push(item);
  }

  if (validItems.length === 0) {
    const emptyRes: PackingResult = {
      placedItems: [],
      sheets: [],
      unplacedItemIds,
      totalItemsPlaced: 0,
      totalLengthCm: 0,
      totalLengthMeter: 0,
      efficiencyPercent: 0,
      estimatedPrice: 0,
      computeTimeMs: Math.round(performance.now() - startTime),
    };
    return NextResponse.json({ result: emptyRes });
  }

  const jobName = `gs_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "sparrow-"));
  const inputPath = path.join(tmpDir, `${jobName}.json`);

  try {
    const sparrowInstance = {
      name: jobName,
      min_item_separation: Math.max(0, config.gapCm),
      strip_height: printableW,
      items: validItems.map((it, idx) => {
        const manualRot = it.manualRotationDeg ?? 0;
        let rotation:
          | { mode: "continuous" }
          | { mode: "stepped"; step: number }
          | { mode: "discrete"; angles: number[] };

        const rotMode = config.sparrowRotationMode ?? "free";
        if (manualRot !== 0) {
          // Account for +90° strip-to-gangsheet rotation map
          const spAngle = (((manualRot - 90) % 360) + 360) % 360;
          rotation = { mode: "discrete", angles: [spAngle] };
        } else if (
          it.lockOrientation ||
          !config.allowRotation ||
          rotMode === "locked"
        ) {
          // 270° in sparrow + 90° map = 0° upright
          rotation = { mode: "discrete", angles: [270] };
        } else if (rotMode === "upright") {
          // 270° = 0° upright, 90° = 180° inverted upright (searah serat kain, tidak tidur/miring)
          rotation = { mode: "discrete", angles: [270, 90] };
        } else {
          // Continuous rotation lets sparrow find exact optimal angles (0°, 180°, 23.4°, 45°, 90°, etc.)
          rotation = { mode: "continuous" };
        }

        return {
          id: idx,
          demand: it.qty,
          orientation: { rotation },
          shape: {
            type: "simple_polygon",
            data: it.polygon,
          },
        };
      }),
    };

    await fs.writeFile(inputPath, JSON.stringify(sparrowInstance), "utf8");

    const cpuCount = Math.max(2, Math.min(8, os.cpus().length - 1));
    // Seed tetap: hasil packing konsisten untuk input yang sama (samakan dengan agent).
    const sparrowSeed = Math.max(
      0,
      Math.round(Number(process.env.SPARROW_SEED ?? 42) || 42),
    );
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
        String(sparrowSeed),
      ],
      {
        cwd: tmpDir,
        timeout: (timeLimitSec + 30) * 1000,
        maxBuffer: 16 * 1024 * 1024,
      },
    );

    const outJsonPath = path.join(tmpDir, "output", `final_${jobName}.json`);
    const rawOut = await fs.readFile(outJsonPath, "utf8");
    const parsed = JSON.parse(rawOut) as SparrowOutputJson;

    const placedItems: PlacedItem[] = [];
    const instanceCounters = new Map<string, number>();
    let maxContentCmY = 0;
    let totalArtworkArea = 0;

    for (const sp of parsed.solution.layout.placed_items) {
      const srcItem = validItems[sp.item_id];
      if (!srcItem) continue;

      const count = (instanceCounters.get(srcItem.id) ?? 0) + 1;
      instanceCounters.set(srcItem.id, count);

      const [tx, ty] = sp.transformation.translation;
      // Pure +90° CW map from horizontal sparrow strip [0..L]x[0..W] to vertical gangsheet [0..W]x[0..L]:
      // x_gang = printableW - y_sparrow, y_gang = x_sparrow
      let finalRot = (((sp.transformation.rotation + 90) % 360) + 360) % 360;

      // Snap nearly-orthogonal angles (within 0.15°) to exact 0/90/180/270 for crisp rendering
      for (const ortho of [0, 90, 180, 270, 360]) {
        if (Math.abs(finalRot - ortho) <= 0.15) {
          finalRot = ortho % 360;
          break;
        }
      }

      const centerX = config.sideMarginCm + (printableW - ty);
      const centerY = config.topBottomMarginCm + tx;

      // Compute tight axis-aligned bounding box of rotated polygon around (centerX, centerY)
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

      // Clamp gently into printable bounds in case of tiny floating-point overshoot
      const xCm = Math.max(
        config.sideMarginCm,
        Math.min(config.sideMarginCm + printableW - boxW, rawX),
      );
      const yCm = Math.max(config.topBottomMarginCm, rawY);

      placedItems.push({
        instanceId: `${srcItem.id}_${count}`,
        itemId: srcItem.id,
        fileName: srcItem.fileName,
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

      const bottomRel = yCm - config.topBottomMarginCm + boxH;
      if (bottomRel > maxContentCmY) maxContentCmY = bottomRel;
      totalArtworkArea += srcItem.wCm * srcItem.hCm;
    }

    const totalLengthCm =
      placedItems.length > 0
        ? Number((config.topBottomMarginCm * 2 + maxContentCmY).toFixed(2))
        : 0;
    const totalLengthMeter = Number((totalLengthCm / 100).toFixed(2));
    const totalFilmArea = config.rollWidthCm * totalLengthCm;
    const efficiencyPercent =
      totalFilmArea > 0
        ? Number(
            Math.min(100, (totalArtworkArea / totalFilmArea) * 100).toFixed(1),
          )
        : 0;
    const estimatedPrice = Math.round(
      totalLengthMeter * (config.pricePerMeter || 0),
    );

    const result: PackingResult = {
      placedItems,
      sheets:
        placedItems.length > 0 && totalLengthCm > 0
          ? [
              {
                sheetIndex: 0,
                lengthCm: totalLengthCm,
                itemsCount: placedItems.length,
              },
            ]
          : [],
      unplacedItemIds,
      totalItemsPlaced: placedItems.length,
      totalLengthCm,
      totalLengthMeter,
      efficiencyPercent,
      estimatedPrice,
      computeTimeMs: Math.round(performance.now() - startTime),
    };

    return NextResponse.json({ result });
  } catch (err) {
    console.error("[pack-sparrow] error:", err);
    return NextResponse.json(
      {
        error: err instanceof Error ? err.message : "Sparrow execution failed",
      },
      { status: 500 },
    );
  } finally {
    fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}
