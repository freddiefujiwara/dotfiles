'use strict';

// Pure text parsing for the Withings web journal measurement detail page.
// The page is a SPA whose exact layout may change, so parsing is label based:
// find a known metric label, then take the first number (or "--") after it.

const METRICS = [
  { key: 'weight_kg', labels: ['Weight', '体重'], unit: 'kg' },
  { key: 'bmi', labels: ['BMI'] },
  { key: 'body_fat_percent', labels: ['Body fat', 'Body Fat', '体脂肪率'], unit: '%' },
  { key: 'fat_mass_kg', labels: ['Fat mass', 'Fat Mass', '体脂肪量'], unit: 'kg' },
  { key: 'visceral_fat_level', labels: ['Visceral fat', 'Visceral Fat', '内臓脂肪'] },
  { key: 'lean_mass_kg', labels: ['Lean mass', 'Lean Mass', '除脂肪量', '除脂肪体重'], unit: 'kg' },
  { key: 'body_water_kg', labels: ['Water mass', 'Water Mass', 'Body water', 'Body Water', '水分量', '体水分量'], unit: 'kg' },
  { key: 'bone_mass_kg', labels: ['Bone mass', 'Bone Mass', '骨量'], unit: 'kg' },
  { key: 'muscle_mass_kg', labels: ['Muscle mass', 'Muscle Mass', '筋肉量'], unit: 'kg' },
  { key: 'heart_rate_bpm', labels: ['Heart rate', 'Heart Rate', '心拍数'], unit: 'bpm' },
  { key: 'vascular_age_years', labels: ['Vascular age', 'Vascular Age', '血管年齢'] },
  { key: 'pulse_wave_velocity_m_s', labels: ['Pulse wave velocity', 'Pulse Wave Velocity', '脈波伝播速度'], unit: 'm/s' },
  { key: 'nerve_health_score', labels: ['Nerve health', 'Nerve Health', '神経健康'] },
];

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Extract the value following a label. Returns a number, null for an explicit
// "--" placeholder, or undefined when the label is not present at all.
function valueAfterLabel(text, labels, unit) {
  for (const label of labels) {
    const unitPart = unit
      ? `\\s*${escapeRegExp(unit)}${/[A-Za-z0-9]$/.test(unit) ? '(?![A-Za-z])' : ''}`
      : '';
    const re = new RegExp(
      `${escapeRegExp(label)}(?![A-Za-z])[^0-9\\-]{0,40}(-{2}|-?\\d+(?:[.,]\\d+)?)${unitPart}`,
      'i',
    );
    const m = text.match(re);
    if (m) {
      if (m[1] === '--') return null;
      return Number(m[1].replace(',', '.'));
    }
    // Explicit placeholder without a unit, e.g. "Fat mass --".
    const placeholder = new RegExp(
      `${escapeRegExp(label)}(?![A-Za-z])[^0-9\\-]{0,16}--`,
      'i',
    );
    if (placeholder.test(text)) return null;
  }
  return undefined;
}

const MONTHS = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
  jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
};

function pad(n) {
  return String(n).padStart(2, '0');
}

function toIsoJst(year, month, day, hour, minute) {
  return `${year}-${pad(month)}-${pad(day)}T${pad(hour)}:${pad(minute)}:00+09:00`;
}

// Parse a measurement timestamp out of page text. Supports the English
// journal format ("Dec 6, 2026 at 8:56 PM"), ISO-like dates, and Japanese
// dates. Returns an ISO string with +09:00, or null.
function parseMeasuredAt(text, now = new Date()) {
  let m = text.match(
    /\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.?\s+(\d{1,2}),?\s+(\d{4})(?:\s+at)?\s+(\d{1,2}):(\d{2})\s*(AM|PM)?/i,
  );
  if (m) {
    let hour = Number(m[4]);
    const ampm = m[6] && m[6].toUpperCase();
    if (ampm === 'PM' && hour < 12) hour += 12;
    if (ampm === 'AM' && hour === 12) hour = 0;
    return toIsoJst(Number(m[3]), MONTHS[m[1].slice(0, 3).toLowerCase()], Number(m[2]), hour, Number(m[5]));
  }
  m = text.match(/(\d{4})[-/](\d{1,2})[-/](\d{1,2})[ T](\d{1,2}):(\d{2})/);
  if (m) {
    return toIsoJst(Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5]));
  }
  m = text.match(/(?:(\d{4})年)?\s*(\d{1,2})月(\d{1,2})日\s*(\d{1,2}):(\d{2})/);
  if (m) {
    const year = m[1] ? Number(m[1]) : now.getFullYear();
    return toIsoJst(year, Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5]));
  }
  return null;
}

// Parse one measurement detail page's visible text into a measurement
// object, or return null when no weight/timestamp pair is recognizable.
function parseMeasurementText(text, now = new Date()) {
  const clean = String(text || '').replace(/\u00a0/g, ' ');
  const measuredAt = parseMeasuredAt(clean, now);
  if (!measuredAt) return null;
  const out = { measured_at: measuredAt };
  for (const metric of METRICS) {
    const value = valueAfterLabel(clean, metric.labels, metric.unit);
    if (value !== undefined && value !== null && Number.isFinite(value)) {
      out[metric.key] = value;
    }
  }
  if (typeof out.weight_kg !== 'number') {
    // Detail pages may show the headline weight without a label next to it.
    // Take the first plausible kg value that is not a labelled mass metric.
    for (const m of clean.matchAll(/(\d+(?:[.,]\d+)?)\s*kg\b/gi)) {
      const before = clean.slice(Math.max(0, m.index - 32), m.index);
      if (/mass|量/i.test(before)) continue;
      const value = Number(m[1].replace(',', '.'));
      if (value >= 20 && value <= 300) {
        out.weight_kg = value;
        break;
      }
    }
  }
  if (typeof out.weight_kg !== 'number') return null;
  out.source = 'withings-web-journal';
  return out;
}

module.exports = { METRICS, parseMeasuredAt, parseMeasurementText, valueAfterLabel };
