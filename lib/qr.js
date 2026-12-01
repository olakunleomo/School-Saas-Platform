'use strict';
/* Minimal zero-dependency QR Code SVG generator (Byte mode, ECC Level L, Versions 1-6). */

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255];
})();

function gfMul(a, b) {
  return (a === 0 || b === 0) ? 0 : GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsGenerator(deg) {
  let poly = [1];
  for (let i = 0; i < deg; i++) {
    const next = new Array(poly.length + 1).fill(0);
    const root = GF_EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], root);
    }
    poly = next;
  }
  return poly;
}

function rsEncode(data, ecLen) {
  const gen = rsGenerator(ecLen);
  const msg = new Uint8Array(data.length + ecLen);
  msg.set(data);
  for (let i = 0; i < data.length; i++) {
    const coef = msg[i];
    if (coef !== 0) {
      for (let j = 0; j < gen.length; j++) {
        msg[i + j] ^= gfMul(gen[j], coef);
      }
    }
  }
  return msg.slice(data.length);
}

// Version specs for ECC Level L: [size, totalDataCodewords, ecCodewordsPerBlock, alignmentCenter]
const VERSIONS = [
  null,
  [21, 19, 7, 0],
  [25, 34, 10, 18],
  [29, 55, 15, 22],
  [33, 80, 20, 26],
  [37, 108, 26, 30],
  [41, 136, 18, 34] // Version 6 has 2 blocks of (68 data, 18 ec)
];

function chooseVersion(byteLen) {
  for (let v = 1; v < VERSIONS.length; v++) {
    // 4-bit mode + 8-bit length + bytes + 4-bit terminator
    const capBits = VERSIONS[v][1] * 8;
    if (12 + byteLen * 8 <= capBits) return v;
  }
  return 0;
}

function encodeData(bytes, version) {
  const [, totalData, ecPerBlock] = VERSIONS[version];
  const bits = [];
  const pushBits = (val, len) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >> i) & 1);
  };
  pushBits(0b0100, 4); // Byte mode
  pushBits(bytes.length, 8);
  for (const b of bytes) pushBits(b, 8);
  const maxBits = totalData * 8;
  for (let i = 0; i < 4 && bits.length < maxBits; i++) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);
  const data = [];
  for (let i = 0; i < bits.length; i += 8) {
    let val = 0;
    for (let j = 0; j < 8; j++) val = (val << 1) | bits[i + j];
    data.push(val);
  }
  const padBytes = [0xec, 0x11];
  for (let i = 0; data.length < totalData; i++) data.push(padBytes[i & 1]);

  if (version === 6) {
    // 2 blocks of 68 data bytes + 18 EC bytes each
    const b1 = data.slice(0, 68), b2 = data.slice(68, 136);
    const e1 = rsEncode(b1, ecPerBlock), e2 = rsEncode(b2, ecPerBlock);
    const out = [];
    for (let i = 0; i < 68; i++) out.push(b1[i], b2[i]);
    for (let i = 0; i < ecPerBlock; i++) out.push(e1[i], e2[i]);
    return out;
  }
  const ec = rsEncode(data, ecPerBlock);
  return [...data, ...ec];
}

function buildMatrix(codewords, version) {
  const [size, , , alignCenter] = VERSIONS[version];
  const mat = Array.from({ length: size }, () => new Int8Array(size).fill(-1));
  const reserved = Array.from({ length: size }, () => new Uint8Array(size));

  const setFixed = (r, c, v) => {
    if (r >= 0 && r < size && c >= 0 && c < size) {
      mat[r][c] = v ? 1 : 0;
      reserved[r][c] = 1;
    }
  };
  const drawFinder = (r0, c0) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const r = r0 + dr, c = c0 + dc;
        if (r < 0 || r >= size || c < 0 || c >= size) continue;
        const on = (dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6) &&
          (dr === 0 || dr === 6 || dc === 0 || dc === 6 || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4));
        setFixed(r, c, on);
      }
    }
  };
  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  if (alignCenter > 0) {
    for (let dr = -2; dr <= 2; dr++) {
      for (let dc = -2; dc <= 2; dc++) {
        const on = Math.abs(dr) === 2 || Math.abs(dc) === 2 || (dr === 0 && dc === 0);
        setFixed(alignCenter + dr, alignCenter + dc, on);
      }
    }
  }
  for (let i = 8; i < size - 8; i++) {
    setFixed(6, i, i % 2 === 0);
    setFixed(i, 6, i % 2 === 0);
  }
  setFixed(size - 8, 8, 1);

  // Reserve format info cells
  for (let i = 0; i < 9; i++) {
    if (i !== 6) { reserved[8][i] = 1; reserved[i][8] = 1; }
  }
  for (let i = 0; i < 8; i++) {
    reserved[8][size - 1 - i] = 1;
    reserved[size - 1 - i][8] = 1;
  }

  // Place data bits (mask 0: (r + c) % 2 === 0)
  const allBits = [];
  for (const cw of codewords) {
    for (let b = 7; b >= 0; b--) allBits.push((cw >> b) & 1);
  }
  let idx = 0;
  let up = true;
  for (let col = size - 1; col > 0; col -= 2) {
    if (col === 6) col--;
    for (let i = 0; i < size; i++) {
      const r = up ? size - 1 - i : i;
      for (let dc = 0; dc < 2; dc++) {
        const c = col - dc;
        if (!reserved[r][c]) {
          const bit = idx < allBits.length ? allBits[idx++] : 0;
          mat[r][c] = ((r + c) % 2 === 0) ? (bit ^ 1) : bit;
        }
      }
    }
    up = !up;
  }

  // Format info for ECC L (01) + Mask 0 (000) -> 0b01000 -> BCH+mask = 0x77c4 (15 bits: 111011111000100)
  const fmt = 0x77c4;
  for (let i = 0; i < 15; i++) {
    const bit = (fmt >> i) & 1;
    if (i < 6) mat[i][8] = bit;
    else if (i < 8) mat[i + 1][8] = bit;
    else mat[size - 15 + i][8] = bit;

    if (i < 8) mat[8][size - 1 - i] = bit;
    else if (i < 9) mat[8][7] = bit;
    else mat[8][14 - i] = bit;
  }
  return mat;
}

function qrSvg(text, pxSize = 96) {
  const bytes = Buffer.from(String(text || ''), 'utf8');
  const version = chooseVersion(bytes.length);
  if (!version) return '';
  const codewords = encodeData(bytes, version);
  const mat = buildMatrix(codewords, version);
  const n = mat.length;
  const quiet = 2;
  const total = n + quiet * 2;
  let pathD = '';
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (mat[r][c] === 1) {
        pathD += `M${c + quiet},${r + quiet}h1v1h-1z`;
      }
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" width="${pxSize}" height="${pxSize}" shape-rendering="crispEdges" role="img" aria-label="Verification QR"><rect width="${total}" height="${total}" fill="#fff"/><path d="${pathD}" fill="#0f172a"/></svg>`;
}

module.exports = { qrSvg };
