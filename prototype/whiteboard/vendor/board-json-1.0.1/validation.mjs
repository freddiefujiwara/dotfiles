import {boardDimensions} from './geometry.mjs';
import {SHAPE_TYPES, normalizeShape} from './shapes.mjs';
import {normalizeAnimation, assertAnimationImageBudget} from './animation.mjs';

export const V1_TYPES = Object.freeze(['rect', 'text', 'line', 'image']);
export const SUPPORTED_SCHEMAS = Object.freeze([1, 2]);
export const MAX_IMAGE_DATA_URI_LENGTH = 120_000;
const IMAGE_URI = /^data:image\/(?:png|jpeg|webp);base64,([A-Za-z0-9+/]+={0,2})(?![\s\S])/;
const ID = /^[A-Za-z0-9_-]{1,40}$/;
const COLOR = /^#[0-9a-f]{6}$/i;
const coordinate = n => Number.isFinite(n) && n >= 0 && n <= 1800;

export function validateImageSource(src) {
  if (typeof src !== 'string' || src.length > MAX_IMAGE_DATA_URI_LENGTH) {
    throw new TypeError('Invalid embedded image');
  }
  const match = IMAGE_URI.exec(src);
  if (!match || match[1].length % 4 !== 0) {
    throw new TypeError('Invalid embedded image');
  }
  return src;
}

// These base fields and ordering match the existing Whiteboard v1 canonical form.
// v2 extensions should reuse this helper and append their own validated fields.
export function normalizeObjectBase(object, types = V1_TYPES) {
  if (!object || typeof object !== 'object' || Array.isArray(object)) throw new TypeError('Invalid board object');
  const {id, type, x, y, w, h, color = '#214267', text = '', src} = object;
  if (typeof id !== 'string' || !ID.test(id) || !types.includes(type)) throw new TypeError('Invalid object id or type');
  if (![x, y, w, h].every(coordinate) || w <= 0 || h <= 0) throw new RangeError('Invalid object position or size');
  if (typeof color !== 'string' || !COLOR.test(color) || typeof text !== 'string' || text.length > 200) {
    throw new TypeError('Invalid object color or text');
  }
  const result = {id, type, x, y, w, h, color, text};
  if (type === 'image') result.src = validateImageSource(src);
  return result;
}

// schema 2: v1 types plus ellipse/polygon, each with an optional element
// animation (01-1C). The canonical animation is appended after the base
// fields (and after polygon points / image src), and invalid animation
// data fails closed instead of being dropped.
function normalizeV2Object(object) {
  const base = SHAPE_TYPES.includes(object?.type) ? normalizeShape(object) : normalizeObjectBase(object);
  if (object.animation === undefined) return base;
  return {...base, animation: normalizeAnimation(object.animation, base)};
}

export function validateBoard(board) {
  if (!board || typeof board !== 'object' || Array.isArray(board) || board.demo !== true ||
      !Array.isArray(board.objects) || board.objects.length > 50) throw new TypeError('Invalid Board JSON');
  const {schema} = board;
  if (!SUPPORTED_SCHEMAS.includes(schema)) throw new TypeError('Unsupported Board JSON schema (v1 or v2 required)');
  boardDimensions(board);
  const normalize = schema === 1 ? object => normalizeObjectBase(object) : normalizeV2Object;
  const seen = new Set();
  const objects = Array.from(board.objects, object => {
    const normalized = normalize(object);
    if (seen.has(normalized.id)) throw new TypeError('Duplicate board object id');
    seen.add(normalized.id);
    return normalized;
  });
  // Charge the board-wide image budget on the authored objects: every
  // authored keyframe src occurrence counts, repeats included, while the
  // canonical form above keeps only actual switches. Running this after
  // normalization means malformed objects report their own error first,
  // and re-validating a canonical board stays within the budget it
  // already passed.
  if (schema === 2) assertAnimationImageBudget(board.objects);
  const {orientation} = board;
  return {schema, demo: true, ...(orientation === undefined ? {} : {orientation}), objects};
}

export function parseBoard(json) {
  if (typeof json !== 'string') throw new TypeError('Board JSON must be a string');
  return validateBoard(JSON.parse(json));
}
