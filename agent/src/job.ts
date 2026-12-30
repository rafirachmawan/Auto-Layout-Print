import path from "node:path";
import { config } from "./config";
import { ensureCdr, linkHash, readTree, renderParts, resolveContainers } from "./cdr";
import { AgentError } from "./errors";
import { buildPackItem } from "./items";
import { log } from "./logger";
import { packAgentMarker } from "./marker";
import { packWithSparrow } from "./sparrow";
import type { EfficiencySuggestion } from "../../src/types/gangsheet";
import type {
  AjtJobRequest,
  AjtPolaEntry,
  CadanganStokEntry,
  NormalizedJob,
  NormalizedPermintaanItem,
  NormalizedPolaEntry,
  PackItem,
  SavedDesignRef,
  SavedLayout,
  TargetStokEntry,
  TotalGelaranByColor,
} from "./types";

export interface JobSuccess {
  ok: true;
  idPermintaanPola: string;
  /** Angka untuk perencanaan kain: dibulatkan ke atas (+ LENGTH_SAFETY_CM) */
  totalLengthCm: number;
  /** Nilai presisi hasil layout, tanpa pembulatan */
  totalLengthExactCm: number;
  rollWidthCm: number;
  totalPieces: number;
  computeTimeMs: number;
  /** Rincian tumpukan per warna (khusus Mode Pola Potong dengan field warna) */
  totalGelaran?: TotalGelaranByColor[];
  /** Kelebihan stok yang ikut terpotong per pola/warna */
  cadanganStok?: CadanganStokEntry[];
  /** Target permintaan asli dari payload BE AJT */
  targetStok?: TargetStokEntry[];
  /** Saran penambahan ukuran otomatis jika efisiensi < 100% */
  efficiencySuggestion?: EfficiencySuggestion;
  /** Panduan urutan gelar (duplikat dari layout.spreadingSteps di level atas) */
  spreadingSteps?: string[];
  /** Panjang Kanvas Pelengkap Sisa (cm), hanya muncul jika Kanvas Utama ada sisa bagian lepas */
  totalLengthPelengkapCm?: number;
  /** Rincian tumpukan per warna khusus Kanvas Pelengkap Sisa */
  totalGelaranPelengkap?: TotalGelaranByColor[];
  /** Panduan urutan gelar khusus Kanvas Pelengkap Sisa */
  spreadingStepsPelengkap?: string[];
  /** Koordinat penempatan Kanvas Utama untuk disimpan di BE AJT agar PC .print 100% identik */
  layout: SavedLayout;
  /** Koordinat penempatan Kanvas Pelengkap Sisa (terpisah dari Kanvas Utama) */
  layoutPelengkap?: SavedLayout;
}

function normalizeSize(value: string): string {
  return value.trim().toUpperCase();
}

function toNumber(value: unknown): number | null {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}

export function normalizeJob(raw: AjtJobRequest): NormalizedJob {
  if (!raw || typeof raw !== "object") {
    throw new AgentError("INVALID_JSON", "Payload bukan objek JSON.");
  }

  const lebar = toNumber(raw.lebar ?? raw.rollWidthCm);
  if (lebar === null || lebar <= 0) {
    throw new AgentError("INVALID_PAYLOAD", "Field 'lebar' wajib diisi dan lebih dari 0 cm.");
  }

  const marginX =
    raw.marginX === undefined || raw.marginX === null ? null : toNumber(raw.marginX);
  const marginY =
    raw.marginY === undefined || raw.marginY === null ? null : toNumber(raw.marginY);
  const gapRaw =
    raw.gapCm === undefined || raw.gapCm === null ? null : toNumber(raw.gapCm);
  if (
    (raw.marginX !== undefined && raw.marginX !== null && (marginX === null || marginX < 0)) ||
    (raw.marginY !== undefined && raw.marginY !== null && (marginY === null || marginY < 0))
  ) {
    throw new AgentError("INVALID_PAYLOAD", "Field 'marginX' dan 'marginY' tidak boleh negatif.");
  }
  const gapCm = gapRaw;
  if (raw.gapCm !== undefined && raw.gapCm !== null && (gapCm === null || gapCm < 0)) {
    throw new AgentError("INVALID_PAYLOAD", "Field 'gapCm' tidak boleh negatif.");
  }

  let pola: AjtPolaEntry[] = [];
  if (Array.isArray(raw.pola)) {
    pola = raw.pola;
  } else if (Array.isArray(raw.designs)) {
    pola = raw.designs;
  } else if (Array.isArray(raw.orders)) {
    pola = raw.orders
      .filter((order) => Array.isArray(order.ukuran))
      .map((order) => ({
        linkDesign: String(order.linkDesign ?? ""),
        ukuran: (order.ukuran ?? []).map(String),
      }));
  }

  if (pola.length === 0) {
    throw new AgentError("INVALID_PAYLOAD", "Field 'pola' kosong atau tidak ada linkDesign.");
  }

  const hasTurbularFlag =
    raw.isTurbular !== undefined || raw.isTubular !== undefined;
  let hasPermintaan = false;

  const normalizedPola: NormalizedPolaEntry[] = [];
  for (const entry of pola) {
    const linkDesign = typeof entry.linkDesign === "string" ? entry.linkDesign.trim() : "";
    if (!linkDesign) {
      throw new AgentError("INVALID_PAYLOAD", "Setiap entry 'pola' wajib memiliki 'linkDesign'.");
    }

    const qtyBySize: Record<string, number> = {};
    const sizes: string[] = [];

    if (Array.isArray(entry.permintaan) && entry.permintaan.length > 0) {
      hasPermintaan = true;
      for (const perm of entry.permintaan) {
        const sz = normalizeSize(String(perm?.ukuran ?? ""));
        const qty = toNumber(perm?.jumlah);
        if (!sz || qty === null || qty <= 0) continue;
        if (!sizes.includes(sz)) sizes.push(sz);
        qtyBySize[sz] = (qtyBySize[sz] ?? 0) + Math.round(qty);
      }
    }

    if (sizes.length === 0 && Array.isArray(entry.ukuran)) {
      for (const rawSz of entry.ukuran) {
        const sz = normalizeSize(String(rawSz));
        if (!sz) continue;
        if (!sizes.includes(sz)) sizes.push(sz);
        qtyBySize[sz] = (qtyBySize[sz] ?? 0) + 1;
      }
    }

    if (sizes.length === 0) {
      throw new AgentError(
        "INVALID_PAYLOAD",
        `Entry 'pola' ${linkDesign} tidak memiliki 'ukuran' maupun 'permintaan'.`,
      );
    }
    const idDesignPola =
      typeof entry.idDesignPola === "string" && entry.idDesignPola.trim()
        ? entry.idDesignPola.trim()
        : undefined;
    const kodePola =
      typeof entry.kodePola === "string" && entry.kodePola.trim()
        ? entry.kodePola.trim()
        : undefined;
    const cleanedPermintaan = Array.isArray(entry.permintaan)
      ? entry.permintaan
          .filter((p) => p && typeof p === "object")
          .map((p) => {
            const idPermintaan =
              typeof p.idPermintaan === "string" && p.idPermintaan.trim()
                ? p.idPermintaan.trim()
                : undefined;
            return {
              ...(idPermintaan ? { idPermintaan } : {}),
              kodeProduk: typeof p.kodeProduk === "string" ? p.kodeProduk.trim() : "",
              kategoriSlug:
                typeof p.kategoriSlug === "string" ? p.kategoriSlug.trim() : "",
              warna:
                typeof p.warna === "string" ? p.warna.trim().toUpperCase() : "",
              ukuran: normalizeSize(String(p.ukuran ?? "")),
              jumlah: Math.round(toNumber(p.jumlah) ?? 0),
            };
          })
          .filter((p) => p.ukuran.length > 0 && p.jumlah > 0)
      : [];
    normalizedPola.push({
      ...(idDesignPola ? { idDesignPola } : {}),
      ...(kodePola ? { kodePola } : {}),
      linkDesign,
      ukuran: sizes,
      qtyBySize,
      permintaan: cleanedPermintaan,
    });
  }

  const isMarkerMode = hasPermintaan || hasTurbularFlag;
  const isTurbular = Boolean(raw.isTurbular ?? raw.isTubular ?? true);
  const minPanjangCm = Math.max(100, toNumber(raw.minPanjangCm) ?? 500);
  const maxPanjangCm = Math.max(minPanjangCm + 10, toNumber(raw.maxPanjangCm) ?? 600);

  const idPermintaanPola =
    typeof raw.idPermintaanPola === "string" && raw.idPermintaanPola.trim()
      ? raw.idPermintaanPola.trim()
      : `local_${Date.now()}`;

  return {
    idPermintaanPola,
    lebar,
    marginX,
    marginY,
    gapCm,
    isMarkerMode,
    isTurbular,
    minPanjangCm,
    maxPanjangCm,
    pola: normalizedPola,
  };
}

export async function runJob(raw: AjtJobRequest): Promise<JobSuccess> {
  const job = normalizeJob(raw);
  const started = performance.now();

  const sideMarginCm = job.marginX ?? config.sideMarginCm;
  const topBottomMarginCm = job.marginY ?? config.topBottomMarginCm;
  const gapCm = job.gapCm ?? config.gapCm;

  log.info("Job diterima", {
    idPermintaanPola: job.idPermintaanPola,
    lebar: job.lebar,
    marginX: sideMarginCm,
    marginY: topBottomMarginCm,
    gapCm,
    pola: job.pola,
  });

  const items: PackItem[] = [];
  const designs: SavedDesignRef[] = [];
  const seenDesignIds = new Set<string>();
  const allPermintaan: NormalizedPermintaanItem[] = [];

  for (const entry of job.pola) {
    const hash = linkHash(entry.linkDesign);
    const idDesignPola = entry.idDesignPola?.trim() || hash;
    const kodePola = entry.kodePola?.trim() || idDesignPola;
    if (!seenDesignIds.has(idDesignPola)) {
      seenDesignIds.add(idDesignPola);
      designs.push({
        idDesignPola,
        ...(entry.kodePola ? { kodePola: entry.kodePola } : {}),
        linkDesign: entry.linkDesign,
      });
    }
    const kategoriBySize = new Map<string, string>();
    for (const perm of entry.permintaan) {
      allPermintaan.push({
        ...(perm.idPermintaan ? { idPermintaan: perm.idPermintaan } : {}),
        idDesignPola,
        kodePola,
        kodeProduk: perm.kodeProduk ?? "",
        kategoriSlug: perm.kategoriSlug ?? "",
        warna: perm.warna ?? "",
        ukuran: perm.ukuran,
        jumlah: perm.jumlah,
      });
      if (perm.kategoriSlug && !kategoriBySize.has(perm.ukuran)) {
        kategoriBySize.set(perm.ukuran, perm.kategoriSlug);
      }
    }
    const workDir = path.join(config.cacheDir, hash);

    const cdrPath = await ensureCdr(entry.linkDesign, config.cacheDir);
    const nodes = await readTree(cdrPath, workDir);
    const containers = await resolveContainers(cdrPath, nodes, workDir, entry.ukuran);

    const selected = entry.ukuran.map((size) => {
      const container = containers.get(size);
      if (!container) {
        throw new AgentError("SIZE_NOT_FOUND", `Ukuran ${size} tidak ditemukan.`);
      }
      return container;
    });

    const parts = await renderParts(cdrPath, workDir, selected);
    const counterBySize = new Map<string, number>();
    for (const part of parts) {
      const next = (counterBySize.get(part.size) ?? 0) + 1;
      counterBySize.set(part.size, next);
      const packItem = buildPackItem(part, next, idDesignPola);
      packItem.kodePola = kodePola;
      const kat = kategoriBySize.get(part.size);
      if (kat) packItem.kategoriSlug = kat;
      if (job.isMarkerMode) {
        packItem.qty = Math.max(1, entry.qtyBySize[part.size] ?? 1);
      }
      items.push(packItem);
    }

    log.info("Bagian siap di-layout", {
      linkDesign: entry.linkDesign,
      ukuran: entry.ukuran,
      parts: parts.length,
    });
  }

  if (items.length === 0) {
    throw new AgentError("EMPTY_PARTS", "Tidak ada bagian yang bisa di-layout.");
  }

  const outcome = job.isMarkerMode
    ? await packAgentMarker(
        items,
        {
          rollWidthCm: job.lebar,
          sideMarginCm,
          topBottomMarginCm,
          gapCm: 0,
          allowRotation: !job.isTurbular,
        },
        {
          isTurbular: job.isTurbular,
          minLengthCm: job.minPanjangCm,
          maxLengthCm: job.maxPanjangCm,
          permintaanList: allPermintaan,
        },
      )
    : await packWithSparrow(items, {
        rollWidthCm: job.lebar,
        sideMarginCm,
        topBottomMarginCm,
        gapCm,
        allowRotation: config.allowRotation,
      });

  const exactLengthCm = outcome.totalLengthCm;
  // Samakan dengan tampilan print: 1 desimal (print menampilkan `toFixed(1)`).
  const plannedLengthCm =
    exactLengthCm > 0
      ? Number((exactLengthCm + config.lengthSafetyCm).toFixed(1))
      : 0;

  const plannedPelengkapCm =
    outcome.totalLengthPelengkapCm && outcome.totalLengthPelengkapCm > 0
      ? Number(
          (outcome.totalLengthPelengkapCm + config.lengthSafetyCm).toFixed(1),
        )
      : undefined;

  const result: JobSuccess = {
    ok: true,
    idPermintaanPola: job.idPermintaanPola,
    totalLengthCm: plannedLengthCm,
    totalLengthExactCm: exactLengthCm,
    rollWidthCm: job.lebar,
    totalPieces: outcome.totalItemsPlaced,
    computeTimeMs: Math.round(performance.now() - started),
    ...(plannedPelengkapCm !== undefined
      ? { totalLengthPelengkapCm: plannedPelengkapCm }
      : {}),
    ...(outcome.totalGelaranByColor
      ? { totalGelaran: outcome.totalGelaranByColor }
      : {}),
    ...(outcome.totalGelaranPelengkapByColor
      ? { totalGelaranPelengkap: outcome.totalGelaranPelengkapByColor }
      : {}),
    ...(outcome.cadanganStok ? { cadanganStok: outcome.cadanganStok } : {}),
    ...(outcome.targetStok ? { targetStok: outcome.targetStok } : {}),
    ...(outcome.efficiencySuggestion
      ? { efficiencySuggestion: outcome.efficiencySuggestion }
      : {}),
    ...(outcome.layout.spreadingSteps
      ? { spreadingSteps: outcome.layout.spreadingSteps }
      : {}),
    ...(outcome.layoutPelengkap?.spreadingSteps
      ? { spreadingStepsPelengkap: outcome.layoutPelengkap.spreadingSteps }
      : {}),
    layout: {
      ...outcome.layout,
      design: designs,
    },
    ...(outcome.layoutPelengkap
      ? {
          layoutPelengkap: {
            ...outcome.layoutPelengkap,
            design: designs,
          },
        }
      : {}),
  };

  log.info("Job selesai", {
    ok: result.ok,
    idPermintaanPola: result.idPermintaanPola,
    totalLengthCm: result.totalLengthCm,
    totalLengthExactCm: result.totalLengthExactCm,
    rollWidthCm: result.rollWidthCm,
    totalPieces: result.totalPieces,
    computeTimeMs: result.computeTimeMs,
  });
  return result;
}
