/**
 * Minimal, zero-dependency ISO/IEC 18004 QR Code Version 1 (21x21, Error Correction Level M)
 * byte-mode encoder for short table corner markers (<= 14 ASCII chars):
 * `MEJA_TL`, `MEJA_TR`, `MEJA_BR`, `MEJA_BL`.
 */

export const TABLE_QR_CODES = [
  { code: 'MEJA_TL', title: '1. KIRI-ATAS (TL)', desc: 'Tempel di pojok Kiri-Atas meja (0, 0)' },
  { code: 'MEJA_TR', title: '2. KANAN-ATAS (TR)', desc: 'Tempel di pojok Kanan-Atas meja (Lebar, 0)' },
  { code: 'MEJA_BR', title: '3. KANAN-BAWAH (BR)', desc: 'Tempel di pojok Kanan-Bawah meja (Lebar, Panjang)' },
  { code: 'MEJA_BL', title: '4. KIRI-BAWAH (BL)', desc: 'Tempel di pojok Kiri-Bawah meja (0, Panjang)' },
] as const;

// GF(256) multiplication with primitive polynomial 0x11d (x^8 + x^4 + x^3 + x^2 + 1)
function gfMul(a: number, b: number): number {
  let res = 0;
  let x = a;
  let y = b;
  while (y > 0) {
    if (y & 1) res ^= x;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
    y >>= 1;
  }
  return res;
}

// Compute `ecLen` Reed-Solomon error correction bytes for `data`
function rsEncode(data: number[], ecLen: number): number[] {
  // Generator polynomial: prod_{i=0..ecLen-1} (x - alpha^i)
  let gen = [1];
  let alphaPow = 1;
  for (let i = 0; i < ecLen; i++) {
    const next = new Array<number>(gen.length + 1).fill(0);
    for (let j = 0; j < gen.length; j++) {
      next[j] ^= gen[j];
      next[j + 1] ^= gfMul(gen[j], alphaPow);
    }
    gen = next;
    alphaPow = gfMul(alphaPow, 2);
  }

  const rem = new Array<number>(ecLen).fill(0);
  for (const byte of data) {
    const factor = byte ^ rem[0];
    rem.shift();
    rem.push(0);
    if (factor !== 0) {
      for (let j = 0; j < ecLen; j++) {
        rem[j] ^= gfMul(gen[j + 1], factor);
      }
    }
  }
  return rem;
}

/**
 * Encodes an ASCII string (max 14 bytes) into a 21x21 QR Version 1-M boolean matrix.
 */
export function encodeQrV1M(text: string): boolean[][] {
  const bytes = Array.from(new TextEncoder().encode(text));
  if (bytes.length > 14) {
    throw new Error('QR V1-M supports at most 14 bytes');
  }

  // Version 1-M: 16 data codewords (128 bits), 10 EC codewords -> 26 total codewords
  const bits: number[] = [];
  const pushBits = (val: number, len: number) => {
    for (let i = len - 1; i >= 0; i--) {
      bits.push((val >> i) & 1);
    }
  };

  pushBits(0b0100, 4); // Byte mode indicator
  pushBits(bytes.length, 8); // Character count (8 bits for V1 byte mode)
  for (const b of bytes) pushBits(b, 8);

  // Terminator (up to 4 zero bits)
  const dataBitsCap = 16 * 8;
  const termLen = Math.min(4, dataBitsCap - bits.length);
  for (let i = 0; i < termLen; i++) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);

  const dataBytes: number[] = [];
  for (let i = 0; i < bits.length; i += 8) {
    let v = 0;
    for (let k = 0; k < 8; k++) v = (v << 1) | bits[i + k];
    dataBytes.push(v);
  }
  const padCycle = [0xec, 0x11];
  let pIdx = 0;
  while (dataBytes.length < 16) {
    dataBytes.push(padCycle[pIdx++ & 1]);
  }

  const ecBytes = rsEncode(dataBytes, 10);
  const allBytes = [...dataBytes, ...ecBytes];

  const size = 21;
  const mat: boolean[][] = Array.from({ length: size }, () =>
    new Array<boolean>(size).fill(false),
  );
  const isFunc: boolean[][] = Array.from({ length: size }, () =>
    new Array<boolean>(size).fill(false),
  );

  const setFunc = (r: number, c: number, dark: boolean) => {
    if (r < 0 || c < 0 || r >= size || c >= size) return;
    mat[r][c] = dark;
    isFunc[r][c] = true;
  };

  // Finder patterns + separators (top-left, top-right, bottom-left)
  const drawFinder = (top: number, left: number) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const r = top + dr;
        const c = left + dc;
        if (r < 0 || c < 0 || r >= size || c >= size) continue;
        const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const onOuterBorder = dr === 0 || dr === 6 || dc === 0 || dc === 6;
        const inCenter = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
        setFunc(r, c, inOuter && (onOuterBorder || inCenter));
      }
    }
  };
  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  // Timing patterns
  for (let i = 8; i < size - 8; i++) {
    setFunc(6, i, i % 2 === 0);
    setFunc(i, 6, i % 2 === 0);
  }

  // Dark module
  setFunc(size - 8, 8, true);

  // Reserve format info cells
  for (let i = 0; i <= 8; i++) {
    if (i !== 6) {
      isFunc[8][i] = true;
      isFunc[i][8] = true;
    }
  }
  for (let i = 0; i < 8; i++) {
    isFunc[8][size - 1 - i] = true;
    isFunc[size - 1 - i][8] = true;
  }

  // Place data + EC bits in standard upward/downward 2-column zigzag
  const allBits: number[] = [];
  for (const b of allBytes) {
    for (let i = 7; i >= 0; i--) allBits.push((b >> i) & 1);
  }

  // Use mask pattern 0: (r + c) % 2 === 0
  let bitIdx = 0;
  let upward = true;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5; // skip vertical timing column
    for (let step = 0; step < size; step++) {
      const r = upward ? size - 1 - step : step;
      for (let dc = 0; dc < 2; dc++) {
        const c = right - dc;
        if (isFunc[r][c]) continue;
        const rawBit = bitIdx < allBits.length ? allBits[bitIdx++] : 0;
        const maskBit = (r + c) % 2 === 0 ? 1 : 0;
        mat[r][c] = (rawBit ^ maskBit) === 1;
      }
    }
    upward = !upward;
  }

  // Format info for EC Level M (00) + Mask 0 (000) -> data=0b00000 -> BCH(15,5) ^ 0x5412 = 0x5412
  const formatBits = 0x5412;
  const getFmt = (i: number) => ((formatBits >> i) & 1) === 1;

  // Around top-left finder (bits 14..0)
  const tlCoords: Array<[number, number]> = [
    [8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8],
    [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8],
  ];
  for (let i = 0; i < 15; i++) {
    const [r, c] = tlCoords[i];
    mat[r][c] = getFmt(14 - i);
  }

  // Split across bottom-left (bits 14..8) and top-right (bits 7..0)
  for (let i = 0; i < 7; i++) {
    mat[size - 1 - i][8] = getFmt(14 - i);
  }
  for (let i = 0; i < 8; i++) {
    mat[8][size - 8 + i] = getFmt(7 - i);
  }

  return mat;
}

/** Builds a crisp inline SVG string for a QR Version 1-M matrix with quiet zone */
export function buildQrSvg(text: string, sizePx = 280): string {
  const mat = encodeQrV1M(text);
  const quiet = 4;
  const n = mat.length;
  const total = n + quiet * 2;
  const rects: string[] = [];
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (mat[r][c]) {
        rects.push(`<rect x="${c + quiet}" y="${r + quiet}" width="1" height="1" />`);
      }
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${sizePx}" height="${sizePx}" viewBox="0 0 ${total} ${total}" shape-rendering="crispEdges"><rect width="${total}" height="${total}" fill="#ffffff"/><g fill="#000000">${rects.join('')}</g></svg>`;
}

/**
 * Opens a ready-to-print A4 sheet containing all 4 corner QR markers (`MEJA_TL`, `MEJA_TR`, `MEJA_BR`, `MEJA_BL`)
 * at ~8.5x8.5 cm each so operators can print, cut, and tape them permanently to the 4 corners of the cutting table.
 */
export function openPrintableQrMarkersSheet(): void {
  const cards = TABLE_QR_CODES.map((m) => {
    const svg = buildQrSvg(m.code, 260);
    return `
      <div class="card">
        <div class="title">${m.title}</div>
        <div class="qr-wrap">${svg}</div>
        <div class="code">${m.code}</div>
        <div class="desc">${m.desc}</div>
      </div>
    `;
  }).join('');

  const html = `<!doctype html>
<html lang="id">
<head>
  <meta charset="utf-8" />
  <title>4 Stiker QR Sudut Meja — Auto Gang Sheet</title>
  <style>
    @page { size: A4 portrait; margin: 12mm; }
    * { box-sizing: border-box; font-family: system-ui, -apple-system, Segoe UI, sans-serif; }
    body { margin: 0; padding: 16px; color: #0f172a; background: #fff; }
    h1 { font-size: 16px; margin: 0 0 4px; }
    .sub { font-size: 12px; color: #475569; margin: 0 0 14px; }
    .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 14px; }
    .card { border: 2px dashed #94a3b8; border-radius: 10px; padding: 12px; text-align: center; page-break-inside: avoid; }
    .title { font-size: 13px; font-weight: 800; color: #b91c1c; margin-bottom: 6px; }
    .qr-wrap { display: inline-block; border: 2px solid #0f172a; padding: 4px; background: #fff; }
    .qr-wrap svg { display: block; width: 72mm; height: 72mm; }
    .code { font-size: 12px; font-weight: 700; letter-spacing: 0.08em; margin-top: 6px; font-family: monospace; }
    .desc { font-size: 11px; color: #475569; margin-top: 2px; }
    .tips { margin-top: 14px; padding: 10px 12px; border: 1px solid #cbd5e1; border-radius: 8px; font-size: 11px; line-height: 1.5; background: #f8fafc; }
    .no-print { margin-bottom: 12px; }
    .btn { background: #dc2626; color: #fff; border: 0; padding: 8px 14px; border-radius: 6px; font-weight: 700; cursor: pointer; font-size: 12px; }
    @media print { .no-print { display: none; } body { padding: 0; } }
  </style>
</head>
<body>
  <div class="no-print">
    <button class="btn" onclick="window.print()">Cetak Sekarang (A4)</button>
  </div>
  <h1>4 Stiker QR Sudut Meja Potong (Scan Otomatis)</h1>
  <p class="sub">Gunting masing-masing kotak lalu tempel permanen di 4 sudut meja potong (tepat di pinggir area bentangan kain).</p>
  <div class="grid">${cards}</div>
  <div class="tips">
    <strong>Panduan Pemasangan (1× Saja):</strong><br/>
    1. Ukur jarak pasti dari <strong>titik tengah QR Kiri-Atas (TL)</strong> ke <strong>Kanan-Atas (TR)</strong> = <em>Lebar Area (cm)</em>, dan ke <strong>Kiri-Bawah (BL)</strong> = <em>Panjang Area (cm)</em>.<br/>
    2. Pastikan keempat QR selalu masuk dalam bingkai foto HP saat memotret kain bolong.<br/>
    3. Saat foto di-upload ke <strong>Scan Foto Meja</strong>, sistem otomatis membaca 4 QR ini, meluruskan perspektif, dan mendeteksi lubang tanpa klik pojok manual.
  </div>
</body>
</html>`;

  const w = window.open('', '_blank', 'width=900,height=900');
  if (!w) {
    alert('Popup diblokir browser. Izinkan popup untuk mencetak lembar QR.');
    return;
  }
  w.document.open();
  w.document.write(html);
  w.document.close();
}
