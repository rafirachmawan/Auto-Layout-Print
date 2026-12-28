import { NextRequest, NextResponse } from "next/server";
import { execFile } from "child_process";
import { existsSync, promises as fs } from "fs";
import os from "os";
import path from "path";
import { promisify } from "util";

const execFileAsync = promisify(execFile);

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

interface NormalizedGroup {
  label: string;
  xNorm: number;
  yNorm: number;
  wNorm: number;
  hNorm: number;
}

interface ScriptResult {
  ok: boolean;
  engine?: string;
  files?: Array<{
    fileName: string;
    path: string;
    svgPath?: string | null;
    widthCm?: number;
    heightCm?: number;
    exportDpi?: number;
    pageIndex?: number;
    shapeStaticId?: number;
    groups?: NormalizedGroup[];
  }>;
  error?: string;
}

function getEnvConfig() {
  const engineRaw = (process.env.CDR_CONVERTER_ENGINE || "auto")
    .trim()
    .toLowerCase();
  const engine: "auto" | "coreldraw" | "inkscape" | "disabled" =
    engineRaw === "coreldraw" ||
    engineRaw === "inkscape" ||
    engineRaw === "disabled"
      ? engineRaw
      : "auto";

  const maxMb = Math.max(
    1,
    parseInt(process.env.CDR_MAX_FILE_SIZE_MB || "100", 10) || 100,
  );
  const timeoutMs = Math.max(
    10_000,
    parseInt(process.env.CDR_CONVERT_TIMEOUT_MS || "240000", 10) || 240_000,
  );
  const dpi = Math.max(
    72,
    Math.min(600, parseInt(process.env.CDR_DEFAULT_DPI || "300", 10) || 300),
  );
  let inkscapePath = (process.env.INKSCAPE_PATH || "inkscape").trim();
  if (process.platform === "win32" && inkscapePath === "inkscape") {
    const winCandidates = [
      "C:\\Program Files\\Inkscape\\bin\\inkscape.exe",
      "C:\\Program Files (x86)\\Inkscape\\bin\\inkscape.exe",
    ];
    for (const p of winCandidates) {
      if (existsSync(/*turbopackIgnore: true*/ p)) {
        inkscapePath = p;
        break;
      }
    }
  }

  return {
    engine,
    maxBytes: maxMb * 1024 * 1024,
    maxMb,
    timeoutMs,
    dpi,
    inkscapePath,
  };
}

async function readSvgFileSmart(filePath: string): Promise<string> {
  const buf = await fs.readFile(filePath);
  let text: string;
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    // CorelDRAW exports SVG as UTF-16LE with BOM
    text = buf.toString("utf16le").replace(/^\uFEFF/, "");
  } else if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    const swapped = Buffer.allocUnsafe(buf.length - 2);
    for (let i = 2; i + 1 < buf.length; i += 2) {
      swapped[i - 2] = buf[i + 1];
      swapped[i - 1] = buf[i];
    }
    text = swapped.toString("utf16le");
  } else {
    text = buf.toString("utf8").replace(/^\uFEFF/, "");
  }
  return text.replace(/<\?xml[\s\S]*?\?>\s*/i, "");
}

async function convertViaInkscape(
  inkscapePath: string,
  inputPath: string,
  outDir: string,
  baseName: string,
  timeoutMs: number,
) {
  await fs.mkdir(outDir, { recursive: true });
  const safeBase =
    baseName.replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^_+|_+$/g, "") ||
    "design";
  const svgFileName = `${safeBase}.svg`;
  const svgOutPath = path.join(outDir, svgFileName);

  // Convert .cdr -> pure vector .svg in a single fast Inkscape call!
  // Avoids rasterizing huge 600cm sublimation sheets at 300 DPI (which would allocate gigabytes of RAM).
  await execFileAsync(
    inkscapePath,
    [
      inputPath,
      "--export-type=svg",
      "--export-plain-svg",
      `--export-filename=${svgOutPath}`,
    ],
    {
      timeout: timeoutMs,
      maxBuffer: 50 * 1024 * 1024,
    },
  );

  const svgText = await readSvgFileSmart(svgOutPath);
  if (!svgText || svgText.length < 20) {
    throw new Error("Inkscape menghasilkan file SVG kosong.");
  }

  return {
    engine: "Inkscape",
    files: [
      {
        fileName: svgFileName,
        svgText,
        groups: [] as NormalizedGroup[],
      },
    ],
  };
}

function isValidCompletePng(buf: Buffer): boolean {
  if (buf.length < 64) return false;
  if (
    buf[0] !== 0x89 ||
    buf[1] !== 0x50 ||
    buf[2] !== 0x4e ||
    buf[3] !== 0x47 ||
    buf[4] !== 0x0d ||
    buf[5] !== 0x0a ||
    buf[6] !== 0x1a ||
    buf[7] !== 0x0a
  ) {
    return false;
  }
  let offset = 8;
  let hasIdat = false;
  let hasIend = false;
  while (offset + 12 <= buf.length) {
    const len = buf.readUInt32BE(offset);
    if (offset + 12 + len > buf.length) return false;
    const type = buf.toString("ascii", offset + 4, offset + 8);
    if (type === "IDAT") hasIdat = true;
    else if (type === "IEND") hasIend = true;
    offset += 12 + len;
  }
  return hasIdat && hasIend;
}

export async function POST(request: NextRequest) {
  let tempDir: string | null = null;

  try {
    const envCfg = getEnvConfig();

    if (envCfg.engine === "disabled") {
      return NextResponse.json(
        {
          error:
            "Konversi .cdr dinonaktifkan di server ini. Silakan upload file .png atau .svg.",
        },
        { status: 400 },
      );
    }

    const formData = await request.formData();
    const file = formData.get("file");

    if (!(file instanceof File)) {
      return NextResponse.json(
        { error: "File .cdr tidak ditemukan dalam permintaan." },
        { status: 400 },
      );
    }

    if (!file.name.toLowerCase().endsWith(".cdr")) {
      return NextResponse.json(
        { error: "Format file harus .cdr (CorelDRAW)." },
        { status: 400 },
      );
    }

    if (file.size > envCfg.maxBytes) {
      return NextResponse.json(
        { error: `Ukuran file .cdr melebihi batas ${envCfg.maxMb} MB.` },
        { status: 400 },
      );
    }

    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gangsheet-cdr-"));
    const baseName = path.basename(file.name, path.extname(file.name));
    const inputPath = path.join(tempDir, "input.cdr");
    const outDir = path.join(tempDir, "out");

    const arrayBuffer = await file.arrayBuffer();
    const fileBuffer = Buffer.from(arrayBuffer);
    await fs.writeFile(inputPath, fileBuffer);

    // Cache original CMYK .cdr on local server for lossless CMYK .cdr export later
    const cdrCacheDir = path.join(os.tmpdir(), "gangsheet-cdr-cache");
    await fs.mkdir(cdrCacheDir, { recursive: true });
    const cdrToken = `cdr_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
    const cachedCdrPath = path.join(cdrCacheDir, `${cdrToken}.cdr`);
    await fs.writeFile(cachedCdrPath, fileBuffer);

    const useInkscapeDirectly =
      envCfg.engine === "inkscape" || process.platform !== "win32";

    if (useInkscapeDirectly) {
      if (envCfg.engine === "coreldraw" && process.platform !== "win32") {
        return NextResponse.json(
          {
            error:
              "Engine coreldraw hanya didukung di Windows. Di VPS Linux, ubah CDR_CONVERTER_ENGINE=inkscape dan install inkscape.",
          },
          { status: 500 },
        );
      }

      try {
        const result = await convertViaInkscape(
          envCfg.inkscapePath,
          inputPath,
          outDir,
          baseName,
          envCfg.timeoutMs,
        );
        return NextResponse.json(result);
      } catch (err) {
        const msg =
          err instanceof Error ? err.message : "Gagal menjalankan Inkscape.";
        return NextResponse.json(
          {
            error: `Gagal mengonversi .cdr via Inkscape (${msg}). Pastikan Inkscape terinstall di VPS (sudo apt install inkscape).`,
          },
          { status: 500 },
        );
      }
    }

    // Windows path: PowerShell + CorelDRAW COM (with automatic Inkscape fallback)
    const scriptPath = path.join(process.cwd(), "scripts", "convert-cdr.ps1");

    let stdout = "";
    let stderr = "";
    try {
      const res = await execFileAsync(
        "powershell.exe",
        [
          "-NoProfile",
          "-ExecutionPolicy",
          "Bypass",
          "-File",
          scriptPath,
          "-InputPath",
          inputPath,
          "-OutDir",
          outDir,
          "-BaseName",
          baseName,
          "-Dpi",
          String(envCfg.dpi),
        ],
        {
          timeout: envCfg.timeoutMs,
          maxBuffer: 50 * 1024 * 1024,
          windowsHide: true,
        },
      );
      stdout = res.stdout;
      stderr = res.stderr;
    } catch (err: unknown) {
      const execErr = err as {
        stdout?: string;
        stderr?: string;
        message?: string;
      };
      stdout = execErr.stdout ?? "";
      stderr = execErr.stderr ?? execErr.message ?? "";
    }

    const lines = stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    const jsonLine = [...lines].reverse().find((l) => l.startsWith("{"));

    if (!jsonLine) {
      return NextResponse.json(
        {
          error:
            stderr.trim() ||
            "Gagal mengonversi file .cdr. Pastikan CorelDRAW atau Inkscape terinstall di server.",
        },
        { status: 500 },
      );
    }

    const parsed = JSON.parse(jsonLine) as ScriptResult;
    if (!parsed.ok || !parsed.files || parsed.files.length === 0) {
      return NextResponse.json(
        { error: parsed.error || "Gagal mengekspor halaman dari file .cdr." },
        { status: 500 },
      );
    }

    const rawConverted = await Promise.all(
      parsed.files.map(async (f) => {
        let base64: string | undefined;
        if (f.path) {
          try {
            const pngBuf = await fs.readFile(f.path);
            if (isValidCompletePng(pngBuf)) {
              base64 = pngBuf.toString("base64");
            }
          } catch {
            base64 = undefined;
          }
        }
        let svgText: string | undefined;
        if (f.svgPath) {
          try {
            svgText = await readSvgFileSmart(f.svgPath);
          } catch {
            svgText = undefined;
          }
        }
        if (!base64 && !svgText) return null;
        return {
          fileName: f.fileName,
          base64,
          svgText,
          widthCm: f.widthCm,
          heightCm: f.heightCm,
          exportDpi: f.exportDpi,
          cdrSource: {
            token: cdrToken,
            pageIndex: f.pageIndex ?? 1,
            shapeStaticId: f.shapeStaticId ?? 0,
            resetMasterRotation: true,
          },
          groups: f.groups ?? [],
        };
      }),
    );
    const convertedFiles = rawConverted.filter(
      (item): item is NonNullable<typeof item> => item !== null,
    );

    if (convertedFiles.length === 0) {
      return NextResponse.json(
        { error: "CorelDRAW tidak menghasilkan gambar PNG/SVG yang valid." },
        { status: 500 },
      );
    }

    return NextResponse.json({
      engine: parsed.engine ?? "CorelDRAW",
      files: convertedFiles,
    });
  } catch (err) {
    return NextResponse.json(
      {
        error:
          err instanceof Error
            ? err.message
            : "Terjadi kesalahan saat memproses file .cdr.",
      },
      { status: 500 },
    );
  } finally {
    if (tempDir) {
      await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}
