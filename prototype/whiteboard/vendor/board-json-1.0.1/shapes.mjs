import {normalizeObjectBase} from './validation.mjs';

/**
 * Board JSON schema 2 shapes (01-1A2). Registered in the shared entry
 * points by 01-1C: `validateBoard` dispatches schema 2 shapes to
 * `normalizeShape`, and `drawObject` delegates them to `drawShape`.
 *
 * - ellipse: filled ellipse inscribed in the bounding box `x, y, w, h`.
 * - polygon: filled polygon whose 3-64 `points` are `[u, v]` in 0..1,
 *   mapped to `(x + u * w, y + v * h)`. It closes automatically and must be
 *   non-degenerate and simple (no self-intersection, overlap or touching).
 *
 * Simplicity is checked in unit coordinates: positive axis scaling preserves
 * intersections, so the result is the same in board coordinates.
 */

export const SHAPE_TYPES = Object.freeze(['ellipse', 'polygon']);
export const MIN_POLYGON_POINTS = 3;
export const MAX_POLYGON_POINTS = 64;

const unit = n => typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= 1;

function cross(o, a, b) {
  return (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
}

// q is collinear with p-r: is it within their bounding box?
function onSegment(p, q, r) {
  return Math.min(p[0], r[0]) <= q[0] && q[0] <= Math.max(p[0], r[0]) &&
    Math.min(p[1], r[1]) <= q[1] && q[1] <= Math.max(p[1], r[1]);
}

/** Closed-segment intersection test, including touching and collinear overlap. */
export function segmentsIntersect(p1, p2, p3, p4) {
  const d1 = cross(p3, p4, p1), d2 = cross(p3, p4, p2);
  const d3 = cross(p1, p2, p3), d4 = cross(p1, p2, p4);
  if (((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0))) return true;
  return (d1 === 0 && onSegment(p3, p1, p4)) || (d2 === 0 && onSegment(p3, p2, p4)) ||
    (d3 === 0 && onSegment(p1, p3, p2)) || (d4 === 0 && onSegment(p1, p4, p2));
}

/** True when the closed polygon is non-degenerate and simple. */
export function isSimplePolygon(points) {
  const n = points.length;
  let area = 0;
  for (let i = 0; i < n; i++) {
    const a = points[i], b = points[(i + 1) % n], c = points[(i + 2) % n];
    area += a[0] * b[1] - b[0] * a[1];
    if (a[0] === b[0] && a[1] === b[1]) return false; // zero-length edge
    // Adjacent edges a-b and b-c may be collinear only when continuing forward.
    if (cross(a, b, c) === 0 && (b[0] - a[0]) * (c[0] - b[0]) + (b[1] - a[1]) * (c[1] - b[1]) < 0) return false;
  }
  if (area === 0) return false;
  for (let i = 0; i < n; i++) {
    // Skip the edge itself and both neighbours; avoid checking pairs twice.
    for (let j = i + 2; j < n; j++) {
      if (i === 0 && j === n - 1) continue;
      if (segmentsIntersect(points[i], points[i + 1], points[j], points[(j + 1) % n])) return false;
    }
  }
  return true;
}

function normalizePoints(points) {
  if (!Array.isArray(points) || points.length < MIN_POLYGON_POINTS || points.length > MAX_POLYGON_POINTS) {
    throw new RangeError('Invalid polygon point count');
  }
  const normalized = Array.from(points, point => {
    if (!Array.isArray(point) || point.length !== 2 || !point.every(unit)) throw new RangeError('Invalid polygon point');
    return [point[0], point[1]];
  });
  if (!isSimplePolygon(normalized)) throw new RangeError('Polygon must be simple and non-degenerate');
  return normalized;
}

/** Validate an ellipse/polygon object and return a new canonical copy. */
export function normalizeShape(object) {
  const base = normalizeObjectBase(object, SHAPE_TYPES);
  return base.type === 'polygon' ? {...base, points: normalizePoints(object.points)} : base;
}

/** Paint a normalized shape in board (logical) coordinates. */
export function drawShape(ctx, object) {
  ctx.save();
  try {
    ctx.fillStyle = object.color;
    ctx.beginPath();
    switch (object.type) {
      case 'ellipse':
        ctx.ellipse(object.x + object.w / 2, object.y + object.h / 2, object.w / 2, object.h / 2, 0, 0, Math.PI * 2);
        break;
      case 'polygon':
        object.points.forEach(([u, v], i) => {
          const px = object.x + u * object.w, py = object.y + v * object.h;
          if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
        });
        ctx.closePath();
        break;
      default: throw new TypeError('Unsupported shape type');
    }
    ctx.fill();
  } finally { ctx.restore(); }
}
