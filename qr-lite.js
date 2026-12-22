(function (root) {
  'use strict';

  // Pure-JS offline ISO/IEC 18004 QR Code generator (Byte mode, EC Level M, Versions 1..10)
  // Zero external dependencies — safe for 100% offline LAN usage.

  const GF_EXP = new Uint8Array(512);
  const GF_LOG = new Uint8Array(256);
  (function initGalois() {
    let x = 1;
    for (let i = 0; i < 255; i++) {
      GF_EXP[i] = x;
      GF_LOG[x] = i;
      x <<= 1;
      if (x & 0x100) x ^= 0x11d;
    }
    for (let i = 255; i < 512; i++) {
      GF_EXP[i] = GF_EXP[i - 255];
    }
  })();

  function gfMul(a, b) {
    if (a === 0 || b === 0) return 0;
    return GF_EXP[GF_LOG[a] + GF_LOG[b]];
  }

  function rsGeneratorPoly(degree) {
    let poly = [1];
    for (let i = 0; i < degree; i++) {
      const next = new Array(poly.length + 1).fill(0);
      const factor = GF_EXP[i];
      for (let j = 0; j < poly.length; j++) {
        next[j] ^= poly[j];
        next[j + 1] ^= gfMul(poly[j], factor);
      }
      poly = next;
    }
    return poly;
  }

  function rsComputeEcc(data, ecLen) {
    const gen = rsGeneratorPoly(ecLen);
    const rem = new Uint8Array(ecLen);
    for (let i = 0; i < data.length; i++) {
      const factor = data[i] ^ rem[0];
      for (let j = 0; j < ecLen - 1; j++) {
        rem[j] = rem[j + 1] ^ gfMul(gen[j + 1], factor);
      }
      rem[ecLen - 1] = gfMul(gen[ecLen], factor);
    }
    return rem;
  }

  // [version, totalCodewords, ecPerBlock, g1Blocks, g1Data, g2Blocks, g2Data, alignCoords]
  const VERSION_SPECS = [
    null,
    [1, 26, 10, 1, 16, 0, 0, []],
    [2, 44, 16, 1, 28, 0, 0, [6, 18]],
    [3, 70, 26, 1, 44, 0, 0, [6, 22]],
    [4, 100, 18, 2, 32, 0, 0, [6, 26]],
    [5, 134, 24, 2, 43, 0, 0, [6, 30]],
    [6, 172, 16, 4, 27, 0, 0, [6, 34]],
    [7, 196, 18, 4, 31, 0, 0, [6, 22, 38]],
    [8, 242, 22, 2, 38, 2, 39, [6, 24, 42]],
    [9, 292, 22, 3, 36, 2, 37, [6, 26, 46]],
    [10, 346, 26, 4, 43, 1, 44, [6, 28, 50]],
  ];

  function toUtf8Bytes(text) {
    if (typeof TextEncoder !== 'undefined') {
      return Array.from(new TextEncoder().encode(String(text || '')));
    }
    const str = unescape(encodeURIComponent(String(text || '')));
    const out = [];
    for (let i = 0; i < str.length; i++) out.push(str.charCodeAt(i));
    return out;
  }

  function pickVersion(byteLen) {
    for (let v = 1; v < VERSION_SPECS.length; v++) {
      const spec = VERSION_SPECS[v];
      const dataCapacityBytes = spec[3] * spec[4] + spec[5] * spec[6];
      const countBits = v <= 9 ? 8 : 16;
      const neededBits = 4 + countBits + byteLen * 8;
      if (neededBits <= dataCapacityBytes * 8) {
        return spec;
      }
    }
    throw new Error('QR 코드에 담기에는 텍스트가 너무 깁니다.');
  }

  function buildCodewords(bytes, spec) {
    const version = spec[0];
    const ecLen = spec[2];
    const g1Blocks = spec[3];
    const g1Data = spec[4];
    const g2Blocks = spec[5];
    const g2Data = spec[6];
    const totalDataBytes = g1Blocks * g1Data + g2Blocks * g2Data;

    const bits = [];
    function pushBits(val, len) {
      for (let i = len - 1; i >= 0; i--) {
        bits.push((val >>> i) & 1);
      }
    }

    // Mode indicator: Byte (0100)
    pushBits(0x4, 4);
    pushBits(bytes.length, version <= 9 ? 8 : 16);
    for (let i = 0; i < bytes.length; i++) {
      pushBits(bytes[i], 8);
    }

    // Terminator (up to 4 zeros)
    const maxBits = totalDataBytes * 8;
    const termLen = Math.min(4, maxBits - bits.length);
    for (let i = 0; i < termLen; i++) bits.push(0);
    // Pad to byte boundary
    while (bits.length % 8 !== 0) bits.push(0);

    const dataBytes = [];
    for (let i = 0; i < bits.length; i += 8) {
      let b = 0;
      for (let k = 0; k < 8; k++) b = (b << 1) | bits[i + k];
      dataBytes.push(b);
    }

    // Pad codewords 0xEC, 0x11 alternating
    let padToggle = 0;
    while (dataBytes.length < totalDataBytes) {
      dataBytes.push(padToggle === 0 ? 0xec : 0x11);
      padToggle ^= 1;
    }

    // Split into RS blocks
    const dataBlocks = [];
    const eccBlocks = [];
    let offset = 0;
    for (let b = 0; b < g1Blocks; b++) {
      const slice = dataBytes.slice(offset, offset + g1Data);
      offset += g1Data;
      dataBlocks.push(slice);
      eccBlocks.push(rsComputeEcc(slice, ecLen));
    }
    for (let b = 0; b < g2Blocks; b++) {
      const slice = dataBytes.slice(offset, offset + g2Data);
      offset += g2Data;
      dataBlocks.push(slice);
      eccBlocks.push(rsComputeEcc(slice, ecLen));
    }

    // Interleave data codewords, then ECC codewords
    const out = [];
    const maxDataLen = Math.max(g1Data, g2Data);
    for (let i = 0; i < maxDataLen; i++) {
      for (let b = 0; b < dataBlocks.length; b++) {
        if (i < dataBlocks[b].length) out.push(dataBlocks[b][i]);
      }
    }
    for (let i = 0; i < ecLen; i++) {
      for (let b = 0; b < eccBlocks.length; b++) {
        out.push(eccBlocks[b][i]);
      }
    }
    return out;
  }

  function computeFormatBits(ecBits, maskId) {
    const data = (ecBits << 3) | maskId;
    let rem = data << 10;
    const gen = 0x537;
    for (let i = 14; i >= 10; i--) {
      if ((rem >>> i) & 1) rem ^= gen << (i - 10);
    }
    return ((data << 10) | rem) ^ 0x5412;
  }

  function computeVersionBits(version) {
    let rem = version << 12;
    const gen = 0x1f25;
    for (let i = 17; i >= 12; i--) {
      if ((rem >>> i) & 1) rem ^= gen << (i - 12);
    }
    return (version << 12) | rem;
  }

  function makeFunctionGrid(version, alignCoords) {
    const size = version * 4 + 17;
    const modules = Array.from({ length: size }, () => new Uint8Array(size));
    const isFunc = Array.from({ length: size }, () => new Uint8Array(size));

    function setFunc(r, c, dark) {
      if (r < 0 || c < 0 || r >= size || c >= size) return;
      modules[r][c] = dark ? 1 : 0;
      isFunc[r][c] = 1;
    }

    // Finder patterns + separators
    function drawFinder(top, left) {
      for (let dr = -1; dr <= 7; dr++) {
        for (let dc = -1; dc <= 7; dc++) {
          const r = top + dr;
          const c = left + dc;
          if (r < 0 || c < 0 || r >= size || c >= size) continue;
          const dist = Math.max(Math.abs(dr - 3), Math.abs(dc - 3));
          const dark = dist !== 2 && dist !== 4;
          setFunc(r, c, dark);
        }
      }
    }
    drawFinder(0, 0);
    drawFinder(0, size - 7);
    drawFinder(size - 7, 0);

    // Timing patterns
    for (let i = 8; i < size - 8; i++) {
      setFunc(6, i, i % 2 === 0);
      setFunc(i, 6, i % 2 === 0);
    }

    // Alignment patterns
    for (let i = 0; i < alignCoords.length; i++) {
      for (let j = 0; j < alignCoords.length; j++) {
        const cr = alignCoords[i];
        const cc = alignCoords[j];
        if ((cr <= 8 && cc <= 8) || (cr <= 8 && cc >= size - 9) || (cr >= size - 9 && cc <= 8)) {
          continue;
        }
        for (let dr = -2; dr <= 2; dr++) {
          for (let dc = -2; dc <= 2; dc++) {
            const dist = Math.max(Math.abs(dr), Math.abs(dc));
            setFunc(cr + dr, cc + dc, dist !== 1);
          }
        }
      }
    }

    // Reserve format info & dark module
    for (let i = 0; i <= 8; i++) {
      if (i !== 6) {
        setFunc(8, i, false);
        setFunc(i, 8, false);
      }
    }
    for (let i = 0; i < 8; i++) {
      setFunc(8, size - 1 - i, false);
      setFunc(size - 1 - i, 8, false);
    }
    setFunc(size - 8, 8, true);

    // Version info for v >= 7
    if (version >= 7) {
      const vBits = computeVersionBits(version);
      for (let i = 0; i < 18; i++) {
        const dark = ((vBits >>> i) & 1) === 1;
        const a = Math.floor(i / 3);
        const b = i % 3;
        setFunc(a, size - 11 + b, dark);
        setFunc(size - 11 + b, a, dark);
      }
    }

    return { size, modules, isFunc };
  }

  function applyFormatInfo(modules, size, maskId) {
    // EC Level M = 0b00
    const bits = computeFormatBits(0, maskId);
    const getBit = (idx) => (bits >>> idx) & 1;

    // Top-left horizontal & vertical
    modules[8][0] = getBit(14);
    modules[8][1] = getBit(13);
    modules[8][2] = getBit(12);
    modules[8][3] = getBit(11);
    modules[8][4] = getBit(10);
    modules[8][5] = getBit(9);
    modules[8][7] = getBit(8);
    modules[8][8] = getBit(7);
    modules[7][8] = getBit(6);
    modules[5][8] = getBit(5);
    modules[4][8] = getBit(4);
    modules[3][8] = getBit(3);
    modules[2][8] = getBit(2);
    modules[1][8] = getBit(1);
    modules[0][8] = getBit(0);

    // Bottom-left vertical & top-right horizontal
    for (let i = 0; i < 7; i++) {
      modules[size - 1 - i][8] = getBit(14 - i);
    }
    modules[size - 8][8] = 1; // Always dark module
    for (let i = 0; i < 8; i++) {
      modules[8][size - 8 + i] = getBit(7 - i);
    }
  }

  function placeData(modules, isFunc, size, codewords) {
    let bitIdx = 0;
    const totalBits = codewords.length * 8;
    let upward = true;
    for (let right = size - 1; right >= 1; right -= 2) {
      if (right === 6) right = 5;
      for (let step = 0; step < size; step++) {
        const r = upward ? size - 1 - step : step;
        for (let dx = 0; dx < 2; dx++) {
          const c = right - dx;
          if (isFunc[r][c]) continue;
          let bit = 0;
          if (bitIdx < totalBits) {
            bit = (codewords[bitIdx >>> 3] >>> (7 - (bitIdx & 7))) & 1;
            bitIdx++;
          }
          modules[r][c] = bit;
        }
      }
      upward = !upward;
    }
  }

  function maskBit(maskId, r, c) {
    switch (maskId) {
      case 0: return (r + c) % 2 === 0;
      case 1: return r % 2 === 0;
      case 2: return c % 3 === 0;
      case 3: return (r + c) % 3 === 0;
      case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
      case 5: return ((r * c) % 2 + (r * c) % 3) === 0;
      case 6: return (((r * c) % 2 + (r * c) % 3) % 2) === 0;
      case 7: return (((r + c) % 2 + (r * c) % 3) % 2) === 0;
      default: return false;
    }
  }

  function computePenalty(modules, size) {
    let penalty = 0;
    // Rule 1: Adjacent runs of 5+
    for (let r = 0; r < size; r++) {
      let runVal = modules[r][0];
      let runLen = 1;
      for (let c = 1; c < size; c++) {
        if (modules[r][c] === runVal) {
          runLen++;
        } else {
          if (runLen >= 5) penalty += runLen - 2;
          runVal = modules[r][c];
          runLen = 1;
        }
      }
      if (runLen >= 5) penalty += runLen - 2;
    }
    for (let c = 0; c < size; c++) {
      let runVal = modules[0][c];
      let runLen = 1;
      for (let r = 1; r < size; r++) {
        if (modules[r][c] === runVal) {
          runLen++;
        } else {
          if (runLen >= 5) penalty += runLen - 2;
          runVal = modules[r][c];
          runLen = 1;
        }
      }
      if (runLen >= 5) penalty += runLen - 2;
    }
    // Rule 2: 2x2 blocks
    for (let r = 0; r < size - 1; r++) {
      for (let c = 0; c < size - 1; c++) {
        const v = modules[r][c];
        if (v === modules[r][c + 1] && v === modules[r + 1][c] && v === modules[r + 1][c + 1]) {
          penalty += 3;
        }
      }
    }
    // Rule 4: Dark balance
    let darkCount = 0;
    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) {
        if (modules[r][c]) darkCount++;
      }
    }
    const pct = (darkCount * 100) / (size * size);
    const k = Math.floor(Math.abs(pct - 50) / 5);
    penalty += k * 10;
    return penalty;
  }

  function encodeMatrix(text) {
    const bytes = toUtf8Bytes(text);
    const spec = pickVersion(bytes.length);
    const version = spec[0];
    const alignCoords = spec[7];
    const codewords = buildCodewords(bytes, spec);
    const { size, modules, isFunc } = makeFunctionGrid(version, alignCoords);
    placeData(modules, isFunc, size, codewords);

    let bestMask = 0;
    let bestScore = Infinity;
    let bestGrid = null;

    for (let maskId = 0; maskId < 8; maskId++) {
      const candidate = modules.map((row) => row.slice());
      for (let r = 0; r < size; r++) {
        for (let c = 0; c < size; c++) {
          if (!isFunc[r][c] && maskBit(maskId, r, c)) {
            candidate[r][c] ^= 1;
          }
        }
      }
      applyFormatInfo(candidate, size, maskId);
      const score = computePenalty(candidate, size);
      if (score < bestScore) {
        bestScore = score;
        bestMask = maskId;
        bestGrid = candidate;
      }
    }

    return {
      version,
      size,
      mask: bestMask,
      matrix: bestGrid,
    };
  }

  function toSvg(text, opts = {}) {
    const quiet = Number.isFinite(opts.margin) ? opts.margin : 4;
    const fg = opts.fg || '#0f172a';
    const bg = opts.bg || '#ffffff';
    const px = opts.size || 220;
    const { size, matrix } = encodeMatrix(text);
    const total = size + quiet * 2;
    const paths = [];
    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) {
        if (matrix[r][c]) {
          paths.push(`M${c + quiet},${r + quiet}h1v1h-1z`);
        }
      }
    }
    return (
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" width="${px}" height="${px}" shape-rendering="crispEdges" role="img" aria-label="QR Code">` +
      `<rect width="${total}" height="${total}" fill="${bg}"/>` +
      `<path d="${paths.join('')}" fill="${fg}"/>` +
      `</svg>`
    );
  }

  const api = { encodeMatrix, toSvg };
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.QrLite = api;
  }
})(typeof window !== 'undefined' ? window : globalThis);
