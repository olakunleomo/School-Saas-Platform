'use strict';
const zlib = require('node:zlib');

/* Strict YYYY-MM-DD validation (rejects impossible calendar dates like 2026-02-30). */
function validDate(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const [y, m, d] = s.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

const DEFAULT_SCALE = [
  { min: 70, grade: 'A', remark: 'Excellent' },
  { min: 60, grade: 'B', remark: 'Very Good' },
  { min: 50, grade: 'C', remark: 'Good' },
  { min: 45, grade: 'D', remark: 'Fair' },
  { min: 40, grade: 'E', remark: 'Pass' },
  { min: 0, grade: 'F', remark: 'Fail' }
];

function normalizeScale(raw) {
  let arr = raw;
  if (typeof raw === 'string') {
    try { arr = JSON.parse(raw); } catch { return null; }
  }
  if (!Array.isArray(arr) || arr.length < 2 || arr.length > 12) return null;
  const out = [];
  for (const item of arr) {
    const min = Number(item?.min);
    const grade = String(item?.grade ?? '').trim().slice(0, 6);
    const remark = String(item?.remark ?? '').trim().slice(0, 30);
    if (!Number.isFinite(min) || min < 0 || min > 100 || !grade) return null;
    out.push({ min: Math.round(min * 100) / 100, grade, remark: remark || grade });
  }
  out.sort((a, b) => b.min - a.min);
  for (let i = 1; i < out.length; i++) {
    if (out[i].min === out[i - 1].min) return null;
  }
  if (out[out.length - 1].min !== 0) return null;
  return out;
}

function gradeFor(score, scale = DEFAULT_SCALE) {
  const list = Array.isArray(scale) && scale.length ? scale : DEFAULT_SCALE;
  for (const row of list) {
    if (score >= row.min) return [row.grade, row.remark];
  }
  const last = list[list.length - 1];
  return [last.grade, last.remark];
}

/* RFC-4180 CSV parser supporting quoted fields, commas, and CRLF/LF. */
function parseCsv(text) {
  const rows = [];
  let row = [], cur = '', inQ = false;
  const s = String(text || '').replace(/^\uFEFF/, '');
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inQ) {
      if (ch === '"' && s[i + 1] === '"') { cur += '"'; i++; }
      else if (ch === '"') inQ = false;
      else cur += ch;
    } else if (ch === '"') {
      inQ = true;
    } else if (ch === ',') {
      row.push(cur.trim()); cur = '';
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && s[i + 1] === '\n') i++;
      row.push(cur.trim());
      if (row.some(c => c !== '')) rows.push(row);
      row = []; cur = '';
    } else {
      cur += ch;
    }
  }
  row.push(cur.trim());
  if (row.some(c => c !== '')) rows.push(row);
  return rows;
}

/* Pure-Node PNG icon generator (rounded square + white graduation cap motif) for PWA installability. */
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 4, 'ascii');
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

const iconCache = new Map();
function makePngIcon(size, hexColor) {
  const key = `${size}:${hexColor}`;
  if (iconCache.has(key)) return iconCache.get(key);
  const m = /^#([0-9a-f]{6})$/i.exec(String(hexColor || ''));
  const r = m ? parseInt(m[1].slice(0, 2), 16) : 4;
  const g = m ? parseInt(m[1].slice(2, 4), 16) : 120;
  const b = m ? parseInt(m[1].slice(4, 6), 16) : 87;

  const stride = 1 + size * 4;
  const raw = Buffer.alloc(stride * size);
  const rad = size * 0.22;

  for (let y = 0; y < size; y++) {
    const rowOff = y * stride;
    raw[rowOff] = 0;
    const ny = y / size;
    for (let x = 0; x < size; x++) {
      const nx = x / size;
      // Rounded rectangle mask
      const dx = Math.max(rad - x, 0, x - (size - 1 - rad));
      const dy = Math.max(rad - y, 0, y - (size - 1 - rad));
      const inside = dx * dx + dy * dy <= rad * rad;
      const off = rowOff + 1 + x * 4;
      if (!inside) {
        raw[off] = 0; raw[off + 1] = 0; raw[off + 2] = 0; raw[off + 3] = 0;
        continue;
      }
      // Simple graduation cap silhouette in center
      const cx = Math.abs(nx - 0.5);
      const inDiamond = (ny >= 0.24 && ny <= 0.56) && (cx / 0.34 + Math.abs(ny - 0.40) / 0.16 <= 1.0);
      const inBase = (ny >= 0.50 && ny <= 0.72) && cx <= 0.20 && !(ny < 0.56 && cx / 0.34 + (0.56 - ny) / 0.16 > 1.0);
      const inTassel = (nx >= 0.76 && nx <= 0.80 && ny >= 0.40 && ny <= 0.66);
      if (inDiamond || inBase || inTassel) {
        raw[off] = 255; raw[off + 1] = 255; raw[off + 2] = 255; raw[off + 3] = 255;
      } else {
        raw[off] = r; raw[off + 1] = g; raw[off + 2] = b; raw[off + 3] = 255;
      }
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; ihdr[9] = 6; // 8-bit RGBA
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const png = Buffer.concat([
    sig,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0))
  ]);
  if (iconCache.size > 40) iconCache.clear();
  iconCache.set(key, png);
  return png;
}

function schoolSvgIcon(hexColor) {
  const c = /^#[0-9a-f]{6}$/i.test(String(hexColor || '')) ? hexColor : '#047857';
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="${c}"/><path d="M8 26 32 14l24 12-24 12z" fill="#fff"/><path d="M18 33v10c0 4 6 8 14 8s14-4 14-8V33l-14 7z" fill="#fff" opacity=".88"/></svg>`;
}

module.exports = {
  validDate,
  DEFAULT_SCALE,
  normalizeScale,
  gradeFor,
  parseCsv,
  makePngIcon,
  schoolSvgIcon
};
