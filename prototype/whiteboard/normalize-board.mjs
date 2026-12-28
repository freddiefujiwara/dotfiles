// Canonical board normalization used by the distributor and migration.
// Property order is part of the board content hash; preserve the legacy shape.
import {validateBoard} from './vendor/board-json-1.0.1/validation.mjs';

export function normalize(s) {
  // Schema 2 uses the shared package contract. Schema 1 must retain its
  // original property order and historical validation behavior for digests.
  if (s?.schema === 2) return validateBoard(s);
  if (!s || s.demo !== true || s.schema !== 1 || !Array.isArray(s.objects) || s.objects.length > 50) throw Error('invalid board');
  const orientation = s.orientation;
  if (orientation !== undefined && orientation !== 'landscape' && orientation !== 'portrait') throw Error('invalid orientation');
  const seen = new Set();
  return { schema: 1, demo: true, ...(orientation === undefined ? {} : { orientation }), objects: s.objects.map(o => {
    if (!o || typeof o.id !== 'string' || !/^[\w-]{1,40}$/.test(o.id) || seen.has(o.id) || !['rect','text','line','image'].includes(o.type)) throw Error('invalid object');
    seen.add(o.id);
    const { id, type, x, y, w, h, color = '#214267', text = '', src } = o;
    if ([x,y,w,h].some(n => typeof n !== 'number' || !Number.isFinite(n) || n < 0 || n > 1800) || w <= 0 || h <= 0 || !/^#[0-9a-f]{6}$/i.test(color) || typeof text !== 'string' || text.length > 200) throw Error('invalid geometry');
    if (type === 'image' && (typeof src !== 'string' || src.length > 120000 || !/^data:image\/(png|jpeg|webp);base64,[0-9A-Za-z+/]+=*$/.test(src))) throw Error('invalid image');
    return { id, type, x, y, w, h, color, text, ...(type === 'image' ? { src } : {}) };
  }) };
}
