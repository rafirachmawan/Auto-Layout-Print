import { PixelSize, SvgViewBox, TrimBox } from '@/types/gangsheet';

export interface ParsedSvgMeta {
  viewBox: SvgViewBox;
  widthCm?: number;
  heightCm?: number;
}

export interface NormalizedGroupRegion {
  label: string;
  xNorm: number;
  yNorm: number;
  wNorm: number;
  hNorm: number;
}

/**
 * Converts a CSS/SVG length string (e.g. "210mm", "21cm", "8.5in", "300pt", "400px")
 * into centimeters. Returns undefined if percentage or invalid.
 */
function parseLengthToCm(raw: string | null): number | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.endsWith('%')) return undefined;

  const match = trimmed.match(/^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)\s*([a-z]*)$/i);
  if (!match) return undefined;

  const value = parseFloat(match[1]);
  if (!Number.isFinite(value) || value <= 0) return undefined;

  const unit = match[2].toLowerCase();
  switch (unit) {
    case 'cm':
      return value;
    case 'mm':
      return value / 10;
    case 'in':
      return value * 2.54;
    case 'pt':
      return (value / 72) * 2.54;
    case 'pc':
      return (value / 6) * 2.54;
    case 'px':
    case '':
      // Standard SVG 96 DPI CSS pixel
      return (value / 96) * 2.54;
    default:
      return undefined;
  }
}

/**
 * Parses an SVG string in the browser to extract its viewBox and physical cm dimensions.
 */
export function parseSvgMetadata(svgText: string): ParsedSvgMeta {
  const parser = new DOMParser();
  const doc = parser.parseFromString(svgText, 'image/svg+xml');
  const svgEl = doc.documentElement;

  const widthCm = parseLengthToCm(svgEl.getAttribute('width'));
  const heightCm = parseLengthToCm(svgEl.getAttribute('height'));

  const vbAttr = svgEl.getAttribute('viewBox');
  if (vbAttr) {
    const parts = vbAttr
      .trim()
      .split(/[\s,]+/)
      .map(Number);
    if (
      parts.length === 4 &&
      parts.every(Number.isFinite) &&
      parts[2] > 0 &&
      parts[3] > 0
    ) {
      return {
        viewBox: { x: parts[0], y: parts[1], w: parts[2], h: parts[3] },
        widthCm,
        heightCm,
      };
    }
  }

  // Fallback viewBox from width/height or 100x100
  const fallbackW = widthCm ? (widthCm / 2.54) * 96 : 100;
  const fallbackH = heightCm ? (heightCm / 2.54) * 96 : 100;
  return {
    viewBox: { x: 0, y: 0, w: fallbackW, h: fallbackH },
    widthCm,
    heightCm,
  };
}

/**
 * Computes the exact sub-viewBox corresponding to the auto-trimmed pixel region.
 */
export function computeTrimmedViewBox(
  viewBox: SvgViewBox,
  originalPx: PixelSize,
  trimBox: TrimBox,
  trimmedPx: PixelSize
): SvgViewBox {
  if (originalPx.w <= 0 || originalPx.h <= 0) return viewBox;
  return {
    x: viewBox.x + (trimBox.minX / originalPx.w) * viewBox.w,
    y: viewBox.y + (trimBox.minY / originalPx.h) * viewBox.h,
    w: (trimmedPx.w / originalPx.w) * viewBox.w,
    h: (trimmedPx.h / originalPx.h) * viewBox.h,
  };
}

/**
 * Measures the true geometric bounding box of all vector shapes inside an SVG
 * using an off-screen DOM mount + getBBox(). This automatically rescues SVGs
 * exported from CorelDRAW where artwork sits outside the page viewBox (e.g. negative X/Y).
 */
export function measureSvgContentMeta(svgText: string): ParsedSvgMeta {
  const baseMeta = parseSvgMetadata(svgText);
  if (typeof document === 'undefined') return baseMeta;

  const host = document.createElement('div');
  host.style.position = 'fixed';
  host.style.left = '-99999px';
  host.style.top = '-99999px';
  host.style.width = '0';
  host.style.height = '0';
  host.style.overflow = 'hidden';
  host.style.pointerEvents = 'none';
  host.style.visibility = 'hidden';

  try {
    const parser = new DOMParser();
    const doc = parser.parseFromString(svgText, 'image/svg+xml');
    const parsedEl = doc.documentElement;
    if (!parsedEl || parsedEl.nodeName.toLowerCase() !== 'svg') {
      return baseMeta;
    }

    const svgNode = document.importNode(parsedEl, true) as unknown as SVGSVGElement;
    svgNode.setAttribute('width', '1000');
    svgNode.setAttribute('height', '1000');
    host.appendChild(svgNode);
    document.body.appendChild(host);

    const bbox = svgNode.getBBox();
    if (
      bbox &&
      Number.isFinite(bbox.x) &&
      Number.isFinite(bbox.y) &&
      Number.isFinite(bbox.width) &&
      Number.isFinite(bbox.height) &&
      bbox.width > 0 &&
      bbox.height > 0
    ) {
      // Add a tiny 0.5% padding so strokes on outer edges are never clipped
      const padX = bbox.width * 0.005;
      const padY = bbox.height * 0.005;
      const tightVb: SvgViewBox = {
        x: bbox.x - padX,
        y: bbox.y - padY,
        w: bbox.width + padX * 2,
        h: bbox.height + padY * 2,
      };

      // Scale physical cm proportionally from original viewBox -> tight content bbox
      let widthCm = baseMeta.widthCm;
      let heightCm = baseMeta.heightCm;
      if (baseMeta.widthCm && baseMeta.viewBox.w > 0) {
        widthCm = baseMeta.widthCm * (tightVb.w / baseMeta.viewBox.w);
      }
      if (baseMeta.heightCm && baseMeta.viewBox.h > 0) {
        heightCm = baseMeta.heightCm * (tightVb.h / baseMeta.viewBox.h);
      }

      return {
        viewBox: tightVb,
        widthCm,
        heightCm,
      };
    }
  } catch {
    // Fall back to declared viewBox
  } finally {
    if (host.parentNode) {
      host.parentNode.removeChild(host);
    }
  }

  return baseMeta;
}

const NON_DRAWABLE_TAGS = new Set([
  'defs',
  'style',
  'metadata',
  'title',
  'desc',
  'script',
  'clippath',
  'mask',
  'lineargradient',
  'radialgradient',
  'pattern',
]);

/**
 * Extracts normalized (0..1) bounding boxes of top-level groups/objects inside an SVG
 * relative to baseViewBox. Automatically drills into CorelDRAW's single Layer wrapper <g>.
 */
export function extractSvgGroupRegions(
  svgText: string,
  baseViewBox: SvgViewBox
): NormalizedGroupRegion[] {
  if (typeof document === 'undefined') return [];

  const host = document.createElement('div');
  host.style.position = 'fixed';
  host.style.left = '-99999px';
  host.style.top = '-99999px';
  host.style.width = '1000px';
  host.style.height = '1000px';
  host.style.overflow = 'hidden';
  host.style.pointerEvents = 'none';
  host.style.visibility = 'hidden';

  try {
    const parser = new DOMParser();
    const doc = parser.parseFromString(svgText, 'image/svg+xml');
    const parsedEl = doc.documentElement;
    if (!parsedEl || parsedEl.nodeName.toLowerCase() !== 'svg') return [];

    const svgNode = document.importNode(
      parsedEl,
      true
    ) as unknown as SVGSVGElement;
    svgNode.setAttribute(
      'viewBox',
      `${baseViewBox.x} ${baseViewBox.y} ${baseViewBox.w} ${baseViewBox.h}`
    );
    svgNode.setAttribute('preserveAspectRatio', 'none');
    svgNode.setAttribute('width', '1000');
    svgNode.setAttribute('height', '1000');
    host.appendChild(svgNode);
    document.body.appendChild(host);

    const getDrawableChildren = (parent: Element): Element[] =>
      Array.from(parent.children).filter(
        (el) => !NON_DRAWABLE_TAGS.has(el.localName.toLowerCase())
      );

    // Drill down if wrapped in a single layer <g> (standard CorelDRAW SVG structure)
    let container: Element = svgNode;
    for (let depth = 0; depth < 3; depth++) {
      const children = getDrawableChildren(container);
      if (children.length === 1 && children[0].localName.toLowerCase() === 'g') {
        container = children[0];
      } else {
        break;
      }
    }

    const targets = getDrawableChildren(container);
    if (targets.length <= 1) return [];

    const rootRect = svgNode.getBoundingClientRect();
    if (rootRect.width <= 0 || rootRect.height <= 0) return [];

    const groups: NormalizedGroupRegion[] = [];
    for (let i = 0; i < targets.length && groups.length < 100; i++) {
      const el = targets[i];
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) continue;

      const xNorm = Math.max(
        0,
        Math.min(1, (r.left - rootRect.left) / rootRect.width)
      );
      const yNorm = Math.max(
        0,
        Math.min(1, (r.top - rootRect.top) / rootRect.height)
      );
      const wNorm = Math.max(0, Math.min(1 - xNorm, r.width / rootRect.width));
      const hNorm = Math.max(0, Math.min(1 - yNorm, r.height / rootRect.height));

      if (wNorm > 0.96 && hNorm > 0.96) continue;
      if (wNorm * hNorm < 0.0003) continue;

      const rawId = el.getAttribute('id') || '';
      const cleanLabel =
        rawId && !/^_?\d+$/.test(rawId)
          ? rawId.replace(/_x0020_/g, ' ')
          : `Grup ${groups.length + 1}`;

      groups.push({
        label: cleanLabel,
        xNorm: Number(xNorm.toFixed(5)),
        yNorm: Number(yNorm.toFixed(5)),
        wNorm: Number(wNorm.toFixed(5)),
        hNorm: Number(hNorm.toFixed(5)),
      });
    }

    groups.sort((a, b) => {
      const rowDiff = Math.floor(a.yNorm * 10) - Math.floor(b.yNorm * 10);
      if (rowDiff !== 0) return rowDiff;
      return a.xNorm - b.xNorm;
    });

    return groups;
  } catch {
    return [];
  } finally {
    if (host.parentNode) {
      host.parentNode.removeChild(host);
    }
  }
}

/**
 * Rasterizes an SVG string into a transparent PNG File (for Auto-Trim, Alpha-Mask,
 * preview canvas, and PNG/PDF fallback) while preserving aspect ratio.
 */
export async function rasterizeSvgToPng(
  svgText: string,
  fileName: string,
  maxDim = 2048
): Promise<{ pngFile: File; meta: ParsedSvgMeta }> {
  const meta = measureSvgContentMeta(svgText);
  const aspect = meta.viewBox.w / meta.viewBox.h;

  // Target ~300 DPI if physical cm is known, capped to maxDim for fast browser decoding
  let targetW = maxDim;
  let targetH = maxDim;
  if (meta.widthCm && meta.heightCm) {
    targetW = Math.round((meta.widthCm / 2.54) * 300);
    targetH = Math.round((meta.heightCm / 2.54) * 300);
  } else if (aspect >= 1) {
    targetW = maxDim;
    targetH = Math.max(1, Math.round(maxDim / aspect));
  } else {
    targetH = maxDim;
    targetW = Math.max(1, Math.round(maxDim * aspect));
  }

  const scale = Math.min(1, maxDim / Math.max(targetW, targetH, 1));
  const canvasW = Math.max(16, Math.round(targetW * scale));
  const canvasH = Math.max(16, Math.round(targetH * scale));

  // Ensure root <svg> has explicit width/height/viewBox so Chrome renders at exact canvas size
  const parser = new DOMParser();
  const doc = parser.parseFromString(svgText, 'image/svg+xml');
  const svgEl = doc.documentElement;
  if (!svgEl.getAttribute('xmlns')) {
    svgEl.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
  }
  svgEl.setAttribute(
    'viewBox',
    `${meta.viewBox.x} ${meta.viewBox.y} ${meta.viewBox.w} ${meta.viewBox.h}`
  );
  svgEl.setAttribute('width', String(canvasW));
  svgEl.setAttribute('height', String(canvasH));

  const serialized = new XMLSerializer().serializeToString(svgEl);
  const svgBlob = new Blob([serialized], { type: 'image/svg+xml;charset=utf-8' });
  const url = URL.createObjectURL(svgBlob);

  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error(`Gagal merender file SVG: ${fileName}`));
      el.src = url;
    });

    const canvas = document.createElement('canvas');
    canvas.width = canvasW;
    canvas.height = canvasH;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('Gagal membuat canvas 2D untuk rasterisasi SVG.');
    }
    ctx.clearRect(0, 0, canvasW, canvasH);
    ctx.drawImage(img, 0, 0, canvasW, canvasH);

    const pngBlob = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob((b) => {
        if (b) resolve(b);
        else reject(new Error('Gagal mengonversi SVG ke PNG preview.'));
      }, 'image/png');
    });

    const pngFile = new File([pngBlob], fileName, { type: 'image/png' });
    return { pngFile, meta };
  } finally {
    URL.revokeObjectURL(url);
  }
}

export interface NamespacedSvgContent {
  styles: string;
  defs: string;
  body: string;
}

/**
 * Extracts and namespaces <style> classes, <defs>, and inner vector elements from an SVG
 * so multiple designs (especially CorelDRAW SVGs with .fil0/.str0) can be safely combined
 * into a single 1:1 master cutting SVG with zero style or ID collisions.
 */
export function extractNamespacedSvg(
  svgText: string,
  prefix: string
): NamespacedSvgContent {
  const parser = new DOMParser();
  const doc = parser.parseFromString(svgText, 'image/svg+xml');
  const svgEl = doc.documentElement;

  const serializer = new XMLSerializer();

  // 1. Collect and prefix all id attributes
  const idMap = new Map<string, string>();
  const allWithId = svgEl.querySelectorAll('[id]');
  allWithId.forEach((el) => {
    const oldId = el.getAttribute('id');
    if (oldId) {
      const newId = `${prefix}_${oldId}`;
      idMap.set(oldId, newId);
      el.setAttribute('id', newId);
    }
  });

  // 2. Collect and prefix CSS class names from <style> blocks (e.g. CorelDRAW .fil0, .str0)
  const classNames = new Set<string>();
  const styleBlocks: string[] = [];
  const styleEls = Array.from(svgEl.querySelectorAll('style'));

  for (const st of styleEls) {
    let css = st.textContent ?? '';
    // Match class selectors like .fil0, .str1
    css = css.replace(/\.([a-zA-Z_-][a-zA-Z0-9_-]*)/g, (_m, cls: string) => {
      classNames.add(cls);
      return `.${prefix}_${cls}`;
    });
    // Rewrite url(#id) inside CSS
    css = css.replace(/url\(\s*#([^)\s]+)\s*\)/g, (_m, id: string) => {
      const mapped = idMap.get(id);
      return mapped ? `url(#${mapped})` : `url(#${id})`;
    });
    styleBlocks.push(css);
    st.parentNode?.removeChild(st);
  }

  // Rewrite class="..." attributes on all elements
  if (classNames.size > 0) {
    svgEl.querySelectorAll('[class]').forEach((el) => {
      const raw = el.getAttribute('class') ?? '';
      const updated = raw
        .split(/\s+/)
        .filter(Boolean)
        .map((c) => (classNames.has(c) ? `${prefix}_${c}` : c))
        .join(' ');
      el.setAttribute('class', updated);
    });
  }

  // Rewrite url(#id) and href/#id references on all elements
  if (idMap.size > 0) {
    const allEls = svgEl.querySelectorAll('*');
    allEls.forEach((el) => {
      for (const attr of Array.from(el.attributes)) {
        let val = attr.value;
        let changed = false;

        if (val.includes('url(#')) {
          val = val.replace(/url\(\s*#([^)\s]+)\s*\)/g, (_m, id: string) => {
            const mapped = idMap.get(id);
            return mapped ? `url(#${mapped})` : `url(#${id})`;
          });
          changed = true;
        }
        if (
          (attr.name === 'href' || attr.name === 'xlink:href') &&
          val.startsWith('#')
        ) {
          const oldId = val.slice(1);
          const mapped = idMap.get(oldId);
          if (mapped) {
            val = `#${mapped}`;
            changed = true;
          }
        }
        if (changed) {
          el.setAttribute(attr.name, val);
        }
      }
    });
  }

  // 3. Separate <defs> from drawable body elements
  const defsParts: string[] = [];
  const bodyParts: string[] = [];

  for (const child of Array.from(svgEl.childNodes)) {
    if (child.nodeType !== Node.ELEMENT_NODE) continue;
    const el = child as Element;
    const tag = el.localName.toLowerCase();
    if (tag === 'defs') {
      for (const defChild of Array.from(el.childNodes)) {
        if (defChild.nodeType === Node.ELEMENT_NODE) {
          defsParts.push(serializer.serializeToString(defChild));
        }
      }
    } else if (tag === 'metadata' || tag === 'title' || tag === 'desc') {
      continue;
    } else {
      bodyParts.push(serializer.serializeToString(el));
    }
  }

  return {
    styles: styleBlocks.join('\n'),
    defs: defsParts.join('\n'),
    body: bodyParts.join('\n'),
  };
}
