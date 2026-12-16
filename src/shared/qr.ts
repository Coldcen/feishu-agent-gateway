/**
 * A minimal QR encoder, byte mode, error-correction level M.
 *
 * The scan-to-bind flow needs a QR whose content is a short URL, and the Host draws it so the
 * browser only ever receives an image. This is a self-contained implementation on purpose: the
 * plugin declares no dependencies, and no QR package is present in the Harness or the vendored
 * closures.
 *
 * Scope is deliberately narrow — byte mode, level M, versions 1–10 — because that is exactly what a
 * short link needs (a `<base>/feishu-channel/bind/qr/<token>` URL is well under 62 bytes, i.e.
 * version 4-M). Anything that does not fit fails loudly rather than silently producing an
 * unscannable code.
 *
 * Correctness is not taken on faith: `scripts/qr.mjs` compares this encoder's matrix against
 * Python's `qrcode` for every version 1–10 and every mask 0–7, byte-for-byte. See
 * `docs/` for why the long Feishu URL is not encoded directly.
 *
 * The structure follows ISO/IEC 18004: encoding and padding, Reed–Solomon over GF(256), block
 * interleaving, function patterns, data placement in the zig-zag, mask selection by penalty, and
 * the BCH-coded format/version information.
 *
 * @module src/shared/qr
 */

const ECC_M = 'M';

/**
 * Reed–Solomon block layout per version for level M.
 *
 * `total` is every codeword in the symbol, `ec` the error-correction codewords per block, and the
 * groups give how many blocks carry how many data codewords (two groups exist from version 8).
 */
const BLOCKS_M = {
  1: { total: 26, ec: 10, groups: [[1, 16]] },
  2: { total: 44, ec: 16, groups: [[1, 28]] },
  3: { total: 70, ec: 26, groups: [[1, 44]] },
  4: { total: 100, ec: 18, groups: [[2, 32]] },
  5: { total: 134, ec: 24, groups: [[2, 43]] },
  6: { total: 172, ec: 16, groups: [[4, 27]] },
  7: { total: 196, ec: 18, groups: [[4, 31]] },
  8: { total: 242, ec: 22, groups: [[2, 38], [2, 39]] },
  9: { total: 292, ec: 22, groups: [[3, 36], [2, 37]] },
  10: { total: 346, ec: 26, groups: [[4, 43], [1, 44]] },
};

/** Alignment-pattern centre coordinates per version (versions 1 and 2 have none/one). */
const ALIGNMENT = {
  1: [],
  2: [6, 18],
  3: [6, 22],
  4: [6, 26],
  5: [6, 30],
  6: [6, 34],
  7: [6, 22, 38],
  8: [6, 24, 42],
  9: [6, 26, 46],
  10: [6, 28, 50],
};

/** Total codewords for one version, from {@link BLOCKS_M}. */
function blockSpec(version) {
  const spec = BLOCKS_M[version];
  if (!spec) throw new Error(`QR version ${version} is outside the supported range 1–10`);
  return spec;
}

/** Data codewords available for one version. */
function dataCodewords(version) {
  const { total, ec, groups } = blockSpec(version);
  const blocks = groups.reduce((sum, [count]: any) => sum + count, 0);
  return total - ec * blocks;
}

/**
 * The largest version (1–10) that fits `byteLength` payload bytes in byte mode at level M, or
 * `undefined` when none does.
 */
export function fitVersion(byteLength) {
  for (let version = 1; version <= 10; version += 1) {
    const capacity = dataCodewords(version) * 8 - 4 - (version >= 10 ? 16 : 8);
    if (byteLength <= Math.floor(capacity / 8)) return version;
  }
  return undefined;
}

// ── GF(256) and Reed–Solomon ───────────────────────────────────────────────────────

const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i += 1) {
    EXP[i] = x;
    LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d; // primitive polynomial x^8+x^4+x^3+x^2+1
  }
  for (let i = 255; i < 512; i += 1) EXP[i] = EXP[i - 255];
})();

const gfMul = (a, b) => (a === 0 || b === 0 ? 0 : EXP[LOG[a] + LOG[b]]);

/** Generator polynomial of degree `degree`, highest power first. */
function generatorPoly(degree) {
  let poly: any[] = [1];
  for (let i = 0; i < degree; i += 1) {
    const next = new Array(poly.length + 1).fill(0);
    for (let j = 0; j < poly.length; j += 1) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], EXP[i]);
    }
    poly = next;
  }
  return poly;
}

/** Reed–Solomon remainder of `data` under the generator of degree `ecLength`. */
function rsRemainder(data, ecLength) {
  const generator = generatorPoly(ecLength);
  const remainder = new Array(ecLength).fill(0);
  for (const byte of data) {
    const factor = byte ^ remainder[0];
    remainder.shift();
    remainder.push(0);
    for (let i = 0; i < ecLength; i += 1) {
      remainder[i] ^= gfMul(generator[i + 1], factor);
    }
  }
  return remainder;
}

// ── bit stream ─────────────────────────────────────────────────────────────────────

/** Append `length` bits of `value`, most significant first. */
function pushBits(bits, value, length) {
  for (let i = length - 1; i >= 0; i -= 1) bits.push((value >>> i) & 1);
}

/** Encode `bytes` as a byte-mode segment followed by terminator and pad codewords. */
function encodeData(bytes, version) {
  const capacityBytes = dataCodewords(version);
  const bits: any[] = [];
  pushBits(bits, 0b0100, 4); // byte mode
  pushBits(bits, bytes.length, version >= 10 ? 16 : 8);
  for (const byte of bytes) pushBits(bits, byte, 8);

  // Terminator, then pad to a codeword boundary, then the alternating pad codewords.
  const capacityBits = capacityBytes * 8;
  pushBits(bits, 0, Math.min(4, capacityBits - bits.length));
  while (bits.length % 8 !== 0) bits.push(0);

  const codewords: any[] = [];
  for (let i = 0; i < bits.length; i += 8) {
    let byte = 0;
    for (let j = 0; j < 8; j += 1) byte = (byte << 1) | bits[i + j];
    codewords.push(byte);
  }
  for (let pad = 0; codewords.length < capacityBytes; pad += 1) {
    codewords.push(pad % 2 === 0 ? 0xec : 0x11);
  }
  return codewords;
}

/** Split one version's data codewords into blocks, add EC codewords, and interleave. */
function interleave(codewords, version) {
  const { ec, groups } = blockSpec(version);
  const dataBlocks: any[] = [];
  const ecBlocks: any[] = [];
  let offset = 0;
  for (const [count, size] of groups) {
    for (let i = 0; i < count; i += 1) {
      const block = codewords.slice(offset, offset + size);
      offset += size;
      dataBlocks.push(block);
      ecBlocks.push(rsRemainder(block, ec));
    }
  }

  const result: any[] = [];
  const maxData = Math.max(...dataBlocks.map((block) => block.length));
  for (let i = 0; i < maxData; i += 1) {
    for (const block of dataBlocks) if (i < block.length) result.push(block[i]);
  }
  for (let i = 0; i < ec; i += 1) {
    for (const block of ecBlocks) result.push(block[i]);
  }
  return result;
}

// ── symbol construction ────────────────────────────────────────────────────────────

/** A size×size grid; `undefined` marks a module not yet assigned. */
function emptyMatrix(size) {
  return Array.from({ length: size }, () => new Array(size).fill(undefined));
}

function placeFinder(matrix, reserved, row, col) {
  for (let dy = -1; dy <= 7; dy += 1) {
    for (let dx = -1; dx <= 7; dx += 1) {
      const y = row + dy;
      const x = col + dx;
      if (y < 0 || x < 0 || y >= matrix.length || x >= matrix.length) continue;
      const inRing = dy >= 0 && dy <= 6 && dx >= 0 && dx <= 6;
      const dark = inRing && (dy === 0 || dy === 6 || dx === 0 || dx === 6 || (dy >= 2 && dy <= 4 && dx >= 2 && dx <= 4));
      matrix[y][x] = dark ? 1 : 0;
      reserved[y][x] = true;
    }
  }
}

/**
 * Place the alignment patterns.
 *
 * A centre is omitted only when its 5×5 would collide with a finder pattern — the three corner
 * combinations. An alignment pattern that lands on the timing pattern is drawn (and overrides it),
 * which is why this must not skip on "already reserved": for version 7+ the centres at `(6, 22)`
 * and `(22, 6)` sit on a timing line on purpose.
 */
function placeAlignment(matrix, reserved, version) {
  const size = matrix.length;
  for (const cy of ALIGNMENT[version]) {
    for (const cx of ALIGNMENT[version]) {
      const nearFinder =
        (cy <= 8 && cx <= 8) || (cy <= 8 && cx >= size - 9) || (cy >= size - 9 && cx <= 8);
      if (nearFinder) continue;
      for (let dy = -2; dy <= 2; dy += 1) {
        for (let dx = -2; dx <= 2; dx += 1) {
          const dark = Math.max(Math.abs(dy), Math.abs(dx)) !== 1;
          matrix[cy + dy][cx + dx] = dark ? 1 : 0;
          reserved[cy + dy][cx + dx] = true;
        }
      }
    }
  }
}

function placeTiming(matrix, reserved) {
  for (let i = 8; i < matrix.length - 8; i += 1) {
    if (!reserved[6][i]) {
      matrix[6][i] = i % 2 === 0 ? 1 : 0;
      reserved[6][i] = true;
    }
    if (!reserved[i][6]) {
      matrix[i][6] = i % 2 === 0 ? 1 : 0;
      reserved[i][6] = true;
    }
  }
}

/** Reserve the format-information areas; the values are written after masking. */
function reserveFormat(reserved) {
  const size = reserved.length;
  for (let i = 0; i < 9; i += 1) {
    reserved[8][i] = true;
    reserved[i][8] = true;
  }
  for (let i = 0; i < 8; i += 1) {
    reserved[8][size - 1 - i] = true;
    reserved[size - 1 - i][8] = true;
  }
  reserved[size - 8][8] = true;
}

/** Reserve the version-information areas (versions 7+). */
function reserveVersion(matrix, reserved, version) {
  if (version < 7) return;
  const size = matrix.length;
  for (let i = 0; i < 6; i += 1) {
    for (let j = 0; j < 3; j += 1) {
      reserved[size - 11 + j][i] = true;
      reserved[i][size - 11 + j] = true;
    }
  }
}

/** Place the interleaved codewords in the two-module-wide zig-zag, skipping function patterns. */
function placeData(matrix, reserved, codewords) {
  const size = matrix.length;
  let bitIndex = 0;
  const nextBit = () => {
    const byte = codewords[bitIndex >> 3];
    const bit = byte === undefined ? 0 : (byte >> (7 - (bitIndex & 7))) & 1;
    bitIndex += 1;
    return bit;
  };

  let upward = true;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5; // the vertical timing pattern is skipped entirely
    for (let step = 0; step < size; step += 1) {
      const row = upward ? size - 1 - step : step;
      for (const col of [right, right - 1]) {
        if (reserved[row][col]) continue;
        matrix[row][col] = nextBit();
      }
    }
    upward = !upward;
  }
}

const MASKS: any[] = [
  (row, col) => (row + col) % 2 === 0,
  (row) => row % 2 === 0,
  (_row, col) => col % 3 === 0,
  (row, col) => (row + col) % 3 === 0,
  (row, col) => (Math.floor(row / 2) + Math.floor(col / 3)) % 2 === 0,
  (row, col) => ((row * col) % 2) + ((row * col) % 3) === 0,
  (row, col) => (((row * col) % 2) + ((row * col) % 3)) % 2 === 0,
  (row, col) => (((row + col) % 2) + ((row * col) % 3)) % 2 === 0,
];

/** Apply a mask to every data module (function patterns keep their values). */
function applyMask(matrix, reserved, maskIndex) {
  const size = matrix.length;
  const masked = matrix.map((row) => [...row]);
  const condition = MASKS[maskIndex];
  for (let row = 0; row < size; row += 1) {
    for (let col = 0; col < size; col += 1) {
      if (reserved[row][col]) continue;
      if (condition(row, col)) masked[row][col] ^= 1;
    }
  }
  return masked;
}

// ── format and version information (BCH) ───────────────────────────────────────────

/** The 5 format bits for one (level, mask) pair, BCH(15,5) coded and XOR-masked. */
function formatBits(eccBits, maskIndex) {
  const data = (eccBits << 3) | maskIndex;
  let remainder = data << 10;
  for (let i = 14; i >= 10; i -= 1) {
    if ((remainder >> i) & 1) remainder ^= 0b10100110111 << (i - 10);
  }
  return ((data << 10) | remainder) ^ 0b101010000010010;
}

/** The 18 version bits, BCH(18,6) coded (versions 7+). */
function versionBits(version) {
  let remainder = version << 12;
  for (let i = 17; i >= 12; i -= 1) {
    if ((remainder >> i) & 1) remainder ^= 0b1111100100101 << (i - 12);
  }
  return (version << 12) | remainder;
}

/**
 * Write both copies of the 15-bit format information, plus the always-dark module.
 *
 * The two copies are *not* transposes of each other — the first runs down column 8 and then along
 * row 8, the second along row 8 and then down column 8 — so the (row, column) of each bit matters.
 */
function placeFormat(matrix, eccBits, maskIndex) {
  const size = matrix.length;
  const bits = formatBits(eccBits, maskIndex);
  const bit = (i) => (bits >> i) & 1;

  // First copy, around the top-left finder: six bits down column 8, then eight along row 8.
  for (let i = 0; i <= 5; i += 1) matrix[i][8] = bit(i);
  matrix[7][8] = bit(6);
  matrix[8][8] = bit(7);
  matrix[8][7] = bit(8);
  for (let i = 9; i <= 14; i += 1) matrix[8][14 - i] = bit(i);

  // Second copy: eight bits along row 8 from the right edge, seven bits down column 8.
  for (let i = 0; i <= 7; i += 1) matrix[8][size - 1 - i] = bit(i);
  for (let i = 8; i <= 14; i += 1) matrix[size - 15 + i][8] = bit(i);
  matrix[size - 8][8] = 1;
}

function placeVersionInfo(matrix, version) {
  if (version < 7) return;
  const size = matrix.length;
  const bits = versionBits(version);
  for (let i = 0; i < 18; i += 1) {
    const bit = (bits >> i) & 1;
    const row = Math.floor(i / 3);
    const col = i % 3;
    matrix[size - 11 + col][row] = bit;
    matrix[row][size - 11 + col] = bit;
  }
}

/** Penalty score for one masked symbol, used to pick the least objectionable mask. */
function penalty(matrix) {
  const size = matrix.length;
  let score = 0;

  // Rule 1: runs of five or more same-coloured modules in a row or column.
  for (let i = 0; i < size; i += 1) {
    for (const line of [matrix[i], matrix.map((row) => row[i])]) {
      let run = 1;
      for (let j = 1; j < size; j += 1) {
        if (line[j] === line[j - 1]) run += 1;
        else {
          if (run >= 5) score += 3 + (run - 5);
          run = 1;
        }
      }
      if (run >= 5) score += 3 + (run - 5);
    }
  }

  // Rule 2: every 2×2 block of one colour.
  for (let row = 0; row < size - 1; row += 1) {
    for (let col = 0; col < size - 1; col += 1) {
      const v = matrix[row][col];
      if (v === matrix[row][col + 1] && v === matrix[row + 1][col] && v === matrix[row + 1][col + 1]) {
        score += 3;
      }
    }
  }

  // Rule 3: finder-like 1:1:3:1:1 patterns with four light modules on either side.
  const pattern: any[] = [1, 0, 1, 1, 1, 0, 1];
  const matches = (line, start) => {
    for (let k = 0; k < 7; k += 1) if (line[start + k] !== pattern[k]) return false;
    const before = line.slice(Math.max(0, start - 4), start);
    const after = line.slice(start + 7, start + 11);
    const quiet = (segment) => segment.length === 4 && segment.every((v) => v === 0);
    return quiet(before) || quiet(after);
  };
  for (let i = 0; i < size; i += 1) {
    const row = matrix[i];
    const col = matrix.map((r) => r[i]);
    for (let j = 0; j + 7 <= size; j += 1) {
      if (matches(row, j)) score += 40;
      if (matches(col, j)) score += 40;
    }
  }

  // Rule 4: deviation of the dark-module proportion from one half.
  const dark = matrix.flat().reduce((sum, v) => sum + v, 0);
  const percent = (dark * 100) / (size * size);
  score += Math.floor(Math.abs(percent - 50) / 5) * 10;
  return score;
}

// ── public API ─────────────────────────────────────────────────────────────────────

/**
 * Encode `text` (UTF-8) as a QR symbol.
 *
 * @param {string} text
 * @param {object} [options]
 * @param {number} [options.version] Force a version instead of the smallest that fits.
 * @param {number} [options.mask] Force a mask instead of the lowest-penalty one.
 * @returns {{ version: number, size: number, modules: number[][] }}
 */
export function encodeQr(text, options: any = {}) {
  const bytes = Array.from(new TextEncoder().encode(text));
  const version = options.version ?? fitVersion(bytes.length);
  if (version === undefined) {
    throw new Error(`QR: ${bytes.length} bytes exceed the version-10 level-M capacity (213 bytes)`);
  }
  const size = version * 4 + 17;

  const reserved = Array.from({ length: size }, () => new Array(size).fill(false));
  const base = emptyMatrix(size);

  // Order matters. The timing patterns run through the format-information areas — (8, 6) and
  // (6, 8) belong to them — so they must be written before `reserveFormat` claims those cells;
  // otherwise the two areas reserve modules that neither the timing pattern nor the format bits
  // ever fill, and the discarded `undefined` propagates into the penalty score as `NaN`.
  placeFinder(base, reserved, 0, 0);
  placeFinder(base, reserved, 0, size - 7);
  placeFinder(base, reserved, size - 7, 0);
  placeTiming(base, reserved);
  placeAlignment(base, reserved, version);
  reserveFormat(reserved);
  if (version >= 7) reserveVersion(base, reserved, version);
  placeData(base, reserved, interleave(encodeData(bytes, version), version));

  const eccBits = { L: 0b01, M: 0b00, Q: 0b11, H: 0b10 }[ECC_M];
  let best;
  let bestScore = Infinity;
  const candidates = options.mask === undefined ? [0, 1, 2, 3, 4, 5, 6, 7] : [options.mask];
  for (const mask of candidates) {
    const masked = applyMask(base, reserved, mask);
    placeFormat(masked, eccBits, mask);
    placeVersionInfo(masked, version);
    const score = penalty(masked);
    if (score < bestScore) {
      bestScore = score;
      best = masked;
    }
  }

  return { version, size, modules: best };
}

/**
 * Draw a symbol as a standalone SVG document.
 *
 * `light` is deliberately opaque rather than `none`: a transparent QR on a dark card stops
 * scanning, and every phone camera expects dark-on-light.
 *
 * @param {string} text
 * @param {{ scale?: number, margin?: number, dark?: string, light?: string }} [options]
 * @returns {string}
 */
export function renderQrSvg(text, options: any = {}) {
  const { modules, size } = encodeQr(text);
  const scale = options.scale ?? 6;
  const margin = options.margin ?? 4;
  const dark = options.dark ?? '#1f2329';
  const light = options.light ?? '#ffffff';
  const extent = (size + margin * 2) * scale;

  let path = '';
  for (let row = 0; row < size; row += 1) {
    for (let col = 0; col < size; col += 1) {
      if (modules[row][col] !== 1) continue;
      path += `M${(col + margin) * scale} ${(row + margin) * scale}h${scale}v${scale}h-${scale}z`;
    }
  }

  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${extent}" height="${extent}" ` +
    `viewBox="0 0 ${extent} ${extent}" shape-rendering="crispEdges" role="img" aria-label="QR code">` +
    `<rect width="${extent}" height="${extent}" fill="${light}"/>` +
    `<path d="${path}" fill="${dark}"/></svg>`
  );
}

/** The SVG as a `data:` URL, which is what the page renders in an `<img>`. */
export function renderQrDataUrl(text, options: any = {}) {
  const svg = renderQrSvg(text, options);
  return `data:image/svg+xml;base64,${Buffer.from(svg, 'utf8').toString('base64')}`;
}
