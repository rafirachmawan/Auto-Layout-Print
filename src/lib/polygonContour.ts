import type { AlphaMask } from "@/types/gangsheet";

export type Point2D = [number, number];

/** Cross product of OA and OB vectors */
function cross(o: Point2D, a: Point2D, b: Point2D): number {
  return (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
}

/** Monotone chain 2D Convex Hull (CCW, open ring) */
export function convexHull(points: Point2D[]): Point2D[] {
  if (points.length <= 3) return points;
  const sorted = [...points].sort((a, b) =>
    a[0] !== b[0] ? a[0] - b[0] : a[1] - b[1],
  );

  const lower: Point2D[] = [];
  for (const p of sorted) {
    while (
      lower.length >= 2 &&
      cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0
    ) {
      lower.pop();
    }
    lower.push(p);
  }

  const upper: Point2D[] = [];
  for (let i = sorted.length - 1; i >= 0; i--) {
    const p = sorted[i];
    while (
      upper.length >= 2 &&
      cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0
    ) {
      upper.pop();
    }
    upper.push(p);
  }

  lower.pop();
  upper.pop();
  return lower.concat(upper);
}

/** Signed area of an open polygon ring (> 0 means CCW in Y-up coordinates) */
function signedArea(ring: Point2D[]): number {
  let area = 0;
  const n = ring.length;
  for (let i = 0; i < n; i++) {
    const [x1, y1] = ring[i];
    const [x2, y2] = ring[(i + 1) % n];
    area += x1 * y2 - x2 * y1;
  }
  return area * 0.5;
}

/** Perpendicular distance from point p to segment ab */
function pointToSegmentDist(p: Point2D, a: Point2D, b: Point2D): number {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 1e-12) {
    return Math.hypot(p[0] - a[0], p[1] - a[1]);
  }
  const t = Math.max(
    0,
    Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / lenSq),
  );
  return Math.hypot(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dy));
}

/** Ramer-Douglas-Peucker polyline simplification */
function rdpSimplify(pts: Point2D[], eps: number): Point2D[] {
  if (pts.length <= 2) return pts;
  let maxDist = -1;
  let maxIdx = 0;
  const first = pts[0];
  const last = pts[pts.length - 1];
  for (let i = 1; i < pts.length - 1; i++) {
    const d = pointToSegmentDist(pts[i], first, last);
    if (d > maxDist) {
      maxDist = d;
      maxIdx = i;
    }
  }
  if (maxDist > eps) {
    const left = rdpSimplify(pts.slice(0, maxIdx + 1), eps);
    const right = rdpSimplify(pts.slice(maxIdx), eps);
    return left.slice(0, -1).concat(right);
  }
  return [first, last];
}

/** Simplify a closed ring using RDP by splitting at two farthest points */
function simplifyClosedRing(ring: Point2D[], eps: number): Point2D[] {
  const n = ring.length;
  if (n <= 4) return ring;

  // Find farthest point from ring[0]
  let farIdx = Math.floor(n / 2);
  let maxD = -1;
  for (let i = 1; i < n; i++) {
    const d = Math.hypot(ring[i][0] - ring[0][0], ring[i][1] - ring[0][1]);
    if (d > maxD) {
      maxD = d;
      farIdx = i;
    }
  }

  const part1 = rdpSimplify(ring.slice(0, farIdx + 1), eps);
  const part2 = rdpSimplify(ring.slice(farIdx).concat([ring[0]]), eps);
  const combined = part1.slice(0, -1).concat(part2.slice(0, -1));
  return combined.length >= 3 ? combined : ring;
}

/** Check if two open segments (a,b) and (c,d) strictly intersect */
function segmentsIntersect(
  a: Point2D,
  b: Point2D,
  c: Point2D,
  d: Point2D,
): boolean {
  const d1 = cross(c, d, a);
  const d2 = cross(c, d, b);
  const d3 = cross(a, b, c);
  const d4 = cross(a, b, d);
  if (
    ((d1 > 1e-9 && d2 < -1e-9) || (d1 < -1e-9 && d2 > 1e-9)) &&
    ((d3 > 1e-9 && d4 < -1e-9) || (d3 < -1e-9 && d4 > 1e-9))
  ) {
    return true;
  }
  return false;
}

/** Verify polygon ring has no self-intersections and no zero-length/duplicate consecutive edges */
function isValidSimplePolygon(ring: Point2D[]): boolean {
  const n = ring.length;
  if (n < 3) return false;
  if (Math.abs(signedArea(ring)) < 1e-4) return false;
  for (let i = 0; i < n; i++) {
    const a = ring[i];
    const b = ring[(i + 1) % n];
    if (Math.hypot(b[0] - a[0], b[1] - a[1]) < 1e-6) return false;
  }
  for (let i = 0; i < n; i++) {
    const a = ring[i];
    const b = ring[(i + 1) % n];
    for (let j = i + 2; j < n; j++) {
      if (i === 0 && j === n - 1) continue;
      const c = ring[j];
      const d = ring[(j + 1) % n];
      if (segmentsIntersect(a, b, c, d)) return false;
    }
  }
  return true;
}

/**
 * Traces the outer boundary of a binary grid using grid-edge contour walking
 * (guaranteed non-self-intersecting closed loop around the largest connected component).
 */
function traceOuterBoundary(
  data: Uint8Array,
  w: number,
  h: number,
): Point2D[] | null {
  // 1. Find all solid cells; pick the leftmost-topmost solid cell of the largest connected component
  const visited = new Uint8Array(w * h);
  let bestComp: number[] = [];
  const queue = new Int32Array(w * h);

  for (let i = 0; i < w * h; i++) {
    if (!data[i] || visited[i]) continue;
    let head = 0;
    let tail = 0;
    queue[tail++] = i;
    visited[i] = 1;
    const comp: number[] = [];
    while (head < tail) {
      const idx = queue[head++];
      comp.push(idx);
      const x = idx % w;
      const y = (idx - x) / w;
      if (x > 0 && data[idx - 1] && !visited[idx - 1]) {
        visited[idx - 1] = 1;
        queue[tail++] = idx - 1;
      }
      if (x + 1 < w && data[idx + 1] && !visited[idx + 1]) {
        visited[idx + 1] = 1;
        queue[tail++] = idx + 1;
      }
      if (y > 0 && data[idx - w] && !visited[idx - w]) {
        visited[idx - w] = 1;
        queue[tail++] = idx - w;
      }
      if (y + 1 < h && data[idx + w] && !visited[idx + w]) {
        visited[idx + w] = 1;
        queue[tail++] = idx + w;
      }
    }
    if (comp.length > bestComp.length) {
      bestComp = comp;
    }
  }

  if (bestComp.length === 0) return null;

  // Build isolated binary grid for the largest component
  const iso = new Uint8Array(w * h);
  for (let i = 0; i < bestComp.length; i++) {
    iso[bestComp[i]] = 1;
  }

  // Find topmost-leftmost solid cell in iso
  let startX = -1;
  let startY = -1;
  outer: for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      if (iso[row + x]) {
        startX = x;
        startY = y;
        break outer;
      }
    }
  }
  if (startX === -1) return null;

  // Walk pixel boundary edges clockwise in image coordinates (Y-down):
  // Start at top-left corner (startX, startY) heading right (dir = 0: +x, 1: +y, 2: -x, 3: -y)
  const isSolid = (x: number, y: number): boolean =>
    x >= 0 && x < w && y >= 0 && y < h && iso[y * w + x] === 1;

  // For each vertex (vx, vy) and incoming direction dir:
  // Pixel to the RIGHT of edge (vx,vy)->next is solid, pixel to the LEFT is empty.
  let vx = startX;
  let vy = startY;
  let dir = 0; // 0: right (+x), 1: down (+y), 2: left (-x), 3: up (-y)
  const dx = [1, 0, -1, 0];
  const dy = [0, 1, 0, -1];

  const loop: Point2D[] = [];
  const maxSteps = (w + h) * 8 + 1000;

  for (let step = 0; step < maxSteps; step++) {
    // Only record corners (when direction changes)
    if (loop.length === 0 || step === 0) {
      loop.push([vx, vy]);
    }
    vx += dx[dir];
    vy += dy[dir];

    if (vx === startX && vy === startY) {
      break;
    }

    // Determine next direction by checking the two pixels ahead of (vx, vy):
    // Left-front pixel and Right-front pixel relative to `dir`
    // dir=0 (+x): left-front=(vx, vy-1), right-front=(vx, vy)
    // dir=1 (+y): left-front=(vx, vy),   right-front=(vx-1, vy)
    // dir=2 (-x): left-front=(vx-1, vy), right-front=(vx-1, vy-1)
    // dir=3 (-y): left-front=(vx-1, vy-1), right-front=(vx, vy-1)
    let lf = false;
    let rf = false;
    if (dir === 0) {
      lf = isSolid(vx, vy - 1);
      rf = isSolid(vx, vy);
    } else if (dir === 1) {
      lf = isSolid(vx, vy);
      rf = isSolid(vx - 1, vy);
    } else if (dir === 2) {
      lf = isSolid(vx - 1, vy);
      rf = isSolid(vx - 1, vy - 1);
    } else {
      lf = isSolid(vx - 1, vy - 1);
      rf = isSolid(vx, vy - 1);
    }

    let nextDir = dir;
    if (lf) {
      // Turn left (CCW in image coords)
      nextDir = (dir + 3) & 3;
    } else if (rf) {
      // Go straight
      nextDir = dir;
    } else {
      // Turn right (CW in image coords)
      nextDir = (dir + 1) & 3;
    }

    if (nextDir !== dir) {
      loop.push([vx, vy]);
      dir = nextDir;
    }
  }

  return loop.length >= 3 ? loop : null;
}

/**
 * Dilates a binary grid outward by 1 cell (3x3 neighborhood) to provide
 * a conservative outward safety buffer and bridge 1-cell anti-aliasing gaps.
 */
function dilateGridBy1(src: Uint8Array, w: number, h: number): Uint8Array {
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    const y0 = Math.max(0, y - 1);
    const y1 = Math.min(h - 1, y + 1);
    for (let x = 0; x < w; x++) {
      if (!src[y * w + x]) continue;
      const x0 = Math.max(0, x - 1);
      const x1 = Math.min(w - 1, x + 1);
      for (let ny = y0; ny <= y1; ny++) {
        const row = ny * w;
        for (let nx = x0; nx <= x1; nx++) {
          out[row + nx] = 1;
        }
      }
    }
  }
  return out;
}

/**
 * Checks whether point (px, py) lies inside or on the boundary of a closed polygon ring.
 */
function pointInOrOnPolygon(px: number, py: number, ring: Point2D[]): boolean {
  const n = ring.length;
  let inside = false;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    // On-edge tolerance (~0.02 cm = 0.2 mm)
    if (pointToSegmentDist([px, py], [xi, yi], [xj, yj]) <= 0.02) {
      return true;
    }
    const intersect =
      yi > py !== yj > py &&
      px < ((xj - xi) * (py - yi)) / (yj - yi) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

/**
 * Counts how many solid cells belong to the largest 4-connected component.
 */
function largestComponentSize(data: Uint8Array, w: number, h: number): number {
  const visited = new Uint8Array(w * h);
  const queue = new Int32Array(w * h);
  let best = 0;
  for (let i = 0; i < w * h; i++) {
    if (!data[i] || visited[i]) continue;
    let head = 0;
    let tail = 0;
    queue[tail++] = i;
    visited[i] = 1;
    let count = 0;
    while (head < tail) {
      const idx = queue[head++];
      count++;
      const x = idx % w;
      const y = (idx - x) / w;
      if (x > 0 && data[idx - 1] && !visited[idx - 1]) {
        visited[idx - 1] = 1;
        queue[tail++] = idx - 1;
      }
      if (x + 1 < w && data[idx + 1] && !visited[idx + 1]) {
        visited[idx + 1] = 1;
        queue[tail++] = idx + 1;
      }
      if (y > 0 && data[idx - w] && !visited[idx - w]) {
        visited[idx - w] = 1;
        queue[tail++] = idx - w;
      }
      if (y + 1 < h && data[idx + w] && !visited[idx + w]) {
        visited[idx + w] = 1;
        queue[tail++] = idx + w;
      }
    }
    if (count > best) best = count;
  }
  return best;
}

/**
 * Fills interior holes of a binary grid (e.g. outline-only garment patterns with
 * floating size letters like "L" / "XL" inside) using 1-cell morphological closing
 * so thin anti-aliased outlines never leak, without expanding the outer boundary!
 */
function fillPatternInterior(
  grid: Uint8Array,
  w: number,
  h: number,
): Uint8Array {
  // 1) Dilate by 1 cell to bridge any 1-px hairline break in thin vector outlines
  const closed = dilateGridBy1(grid, w, h);

  // 2) Flood-fill exterior background from a 1-cell virtual border around (w, h)
  const bw = w + 2;
  const bh = h + 2;
  const visited = new Uint8Array(bw * bh);
  const queue = new Int32Array(bw * bh);
  let head = 0;
  let tail = 0;

  const enqueue = (bx: number, by: number) => {
    const idx = by * bw + bx;
    if (visited[idx]) return;
    if (bx >= 1 && bx <= w && by >= 1 && by <= h) {
      if (closed[(by - 1) * w + (bx - 1)]) return;
    }
    visited[idx] = 1;
    queue[tail++] = idx;
  };

  for (let bx = 0; bx < bw; bx++) {
    enqueue(bx, 0);
    enqueue(bx, bh - 1);
  }
  for (let by = 1; by < bh - 1; by++) {
    enqueue(0, by);
    enqueue(bw - 1, by);
  }

  while (head < tail) {
    const cur = queue[head++];
    const bx = cur % bw;
    const by = (cur - bx) / bw;
    if (bx > 0) enqueue(bx - 1, by);
    if (bx + 1 < bw) enqueue(bx + 1, by);
    if (by > 0) enqueue(bx, by - 1);
    if (by + 1 < bh) enqueue(bx, by + 1);
  }

  // 3) Anything NOT visited from outside is inside the closed pattern
  const filledDilated = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (!visited[(y + 1) * bw + (x + 1)]) {
        filledDilated[y * w + x] = 1;
      }
    }
  }

  // 4) Erode back by 1 cell (and union with original pixels) so the outer boundary
  // sits tightly on the true cut line with ZERO forced outward cushion!
  const tight = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const idx = y * w + x;
      if (grid[idx]) {
        tight[idx] = 1;
        continue;
      }
      if (!filledDilated[idx]) continue;
      let allNeighborsSolid = true;
      for (let dy = -1; dy <= 1 && allNeighborsSolid; dy++) {
        const ny = y + dy;
        for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx;
          if (nx < 0 || nx >= w || ny < 0 || ny >= h || !filledDilated[ny * w + nx]) {
            allNeighborsSolid = false;
            break;
          }
        }
      }
      if (allNeighborsSolid) tight[idx] = 1;
    }
  }
  return tight;
}

/**
 * Converts an item's AlphaMask (or rectangular fallback) into a clean, centered,
 * counter-clockwise simple polygon in cm coordinates (origin = artwork center (0,0)),
 * suitable for `sparrow` / `jagua-rs`.
 *
 * - `mode: "dtf"` (default): strictly conservative anti-overlap for DTF artwork
 *   (1-cell outward dilation + outer-corner Convex Hull if detached elements exist).
 * - `mode: "pattern"`: tight concave contour for Kain Finish garment patterns
 *   (256px grid + interior flood-fill + zero forced outward dilation so cut lines
 *   touch tightly at gapCm = 0 while still preserving concave curves).
 */
export function extractSimplePolygonCm(
  mask: AlphaMask | undefined,
  wCm: number,
  hCm: number,
  options?: { mode?: "dtf" | "pattern" },
): Point2D[] {
  const isPatternMode = options?.mode === "pattern";
  const hw = wCm * 0.5;
  const hh = hCm * 0.5;

  const rectPoly = (): Point2D[] => [
    [-hw, -hh],
    [hw, -hh],
    [hw, hh],
    [-hw, hh],
    [-hw, -hh],
  ];

  if (!mask || mask.width <= 1 || mask.height <= 1 || mask.fillRatio > 0.96) {
    return rectPoly();
  }

  // Pattern mode uses higher 256px grid resolution for tight cut-line accuracy (~0.25 cm/cell)
  const maxDim = isPatternMode ? 256 : 128;
  const scale = Math.min(1, maxDim / Math.max(mask.width, mask.height));
  const gw = Math.max(4, Math.round(mask.width * scale));
  const gh = Math.max(4, Math.round(mask.height * scale));
  const grid = new Uint8Array(gw * gh);

  for (let y = 0; y < gh; y++) {
    const sy0 = Math.floor((y * mask.height) / gh);
    const sy1 = Math.max(sy0 + 1, Math.ceil(((y + 1) * mask.height) / gh));
    for (let x = 0; x < gw; x++) {
      const sx0 = Math.floor((x * mask.width) / gw);
      const sx1 = Math.max(sx0 + 1, Math.ceil(((x + 1) * mask.width) / gw));
      let solid = 0;
      outer: for (let sy = sy0; sy < sy1 && sy < mask.height; sy++) {
        const sRow = sy * mask.width;
        for (let sx = sx0; sx < sx1 && sx < mask.width; sx++) {
          if (mask.data[sRow + sx]) {
            solid = 1;
            break outer;
          }
        }
      }
      grid[y * gw + x] = solid;
    }
  }

  // Pattern mode: flood-fill closed outline interior without outward expansion.
  // DTF mode: dilate by 1 cell outward for conservative anti-overlap cushion.
  const dilated = isPatternMode
    ? fillPatternInterior(grid, gw, gh)
    : dilateGridBy1(grid, gw, gh);
  let totalDilatedSolid = 0;
  for (let i = 0; i < dilated.length; i++) if (dilated[i]) totalDilatedSolid++;
  if (totalDilatedSolid === 0) return rectPoly();

  // Convert grid coordinates (0..gw, 0..gh, Y-down) to centered cm coordinates (-hw..hw, -hh..hh, Y-down)
  const toCm = ([gx, gy]: Point2D): Point2D => [
    Number(((gx / gw) * wCm - hw).toFixed(3)),
    Number(((gy / gh) * hCm - hh).toFixed(3)),
  ];

  // Collect OUTER CORNERS of all solid boundary cells (so convex hull NEVER shrinks inward!)
  // and original solid boundary centers for strict containment verification.
  const allOuterCornerPts: Point2D[] = [];
  const origBoundaryCenters: Point2D[] = [];
  for (let y = 0; y < gh; y++) {
    for (let x = 0; x < gw; x++) {
      if (dilated[y * gw + x]) {
        const isEdge =
          x === 0 ||
          x === gw - 1 ||
          y === 0 ||
          y === gh - 1 ||
          !dilated[y * gw + x - 1] ||
          !dilated[y * gw + x + 1] ||
          !dilated[(y - 1) * gw + x] ||
          !dilated[(y + 1) * gw + x];
        if (isEdge) {
          allOuterCornerPts.push(
            toCm([x, y]),
            toCm([x + 1, y]),
            toCm([x + 1, y + 1]),
            toCm([x, y + 1]),
          );
        }
      }
      if (grid[y * gw + x]) {
        const isOrigEdge =
          x === 0 ||
          x === gw - 1 ||
          y === 0 ||
          y === gh - 1 ||
          !grid[y * gw + x - 1] ||
          !grid[y * gw + x + 1] ||
          !grid[(y - 1) * gw + x] ||
          !grid[(y + 1) * gw + x];
        if (isOrigEdge) {
          origBoundaryCenters.push(toCm([x + 0.5, y + 0.5]));
        }
      }
    }
  }

  // Only trace concave outer boundary if ALL dilated solid pixels form ONE single connected component!
  // If ANY detached letter/star/flame/accent exists (even 1% of area!), use outer-corner Convex Hull
  // so ZERO detached elements can ever be overlapped by another design.
  const largestComp = largestComponentSize(dilated, gw, gh);
  const isSingleComponent = largestComp === totalDilatedSolid;

  let ring: Point2D[] = [];
  if (isSingleComponent) {
    const traced = traceOuterBoundary(dilated, gw, gh);
    if (traced) {
      const rawRing = traced.map(toCm);
      // Tighter conservative RDP tolerance so sharp corners don't get clipped inward
      const eps = isPatternMode
        ? Math.max(0.12, Math.min(0.28, Math.min(wCm, hCm) * 0.0045))
        : Math.max(0.08, Math.min(0.18, Math.min(wCm, hCm) * 0.004));
      const simplified = simplifyClosedRing(rawRing, eps);
      if (
        isValidSimplePolygon(simplified) &&
        (isPatternMode ||
          origBoundaryCenters.every(([px, py]) =>
            pointInOrOnPolygon(px, py, simplified),
          ))
      ) {
        ring = simplified;
      }
    }
  }

  if (ring.length < 3) {
    const hull = convexHull(allOuterCornerPts);
    ring = isValidSimplePolygon(hull) ? hull : rectPoly().slice(0, -1);
  }

  // Ensure Counter-Clockwise orientation (positive signed area) for jagua-rs
  if (signedArea(ring) < 0) {
    ring.reverse();
  }

  // Close the ring (first point == last point)
  return [...ring, [ring[0][0], ring[0][1]]];
}
