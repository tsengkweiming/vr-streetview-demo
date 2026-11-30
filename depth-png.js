import { unzlibSync } from './vendor/fflate.js';

function paeth(a, b, c) {
  const estimate = a + b - c;
  const first = Math.abs(estimate - a);
  const second = Math.abs(estimate - b);
  const third = Math.abs(estimate - c);
  if (first <= second && first <= third) return a;
  return second <= third ? b : c;
}

export function decodeDepthPng(buffer, unit) {
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);
  if (bytes.length < 33 || view.getUint32(0) !== 0x89504e47 || view.getUint32(4) !== 0x0d0a1a0a) {
    throw new Error('無效的 PNG 深度圖');
  }
  let width;
  let height;
  const chunks = [];
  for (let offset = 8; offset + 12 <= bytes.length;) {
    const length = view.getUint32(offset);
    const type = view.getUint32(offset + 4);
    const start = offset + 8;
    if (start + length + 4 > bytes.length) throw new Error('PNG 區塊不完整');
    if (type === 0x49484452) {
      if (length !== 13 || bytes[start + 8] !== 16 || bytes[start + 9] !== 0 || bytes[start + 12] !== 0) {
        throw new Error('需要 16-bit 灰階、無交錯的 PNG 深度圖');
      }
      width = view.getUint32(start);
      height = view.getUint32(start + 4);
    } else if (type === 0x49444154) {
      chunks.push(bytes.subarray(start, start + length));
    } else if (type === 0x49454e44) {
      break;
    }
    offset = start + length + 4;
  }
  if (!width || width !== 2 * height || width > 1024 || !(unit > 0)) {
    throw new Error('PNG 深度圖尺寸或單位有誤');
  }

  const input = new Uint8Array(chunks.reduce((length, chunk) => length + chunk.length, 0));
  let offset = 0;
  for (const chunk of chunks) {
    input.set(chunk, offset);
    offset += chunk.length;
  }
  const stride = width * 2;
  const expected = height * (stride + 1);
  const raw = unzlibSync(input);
  if (raw.length !== expected) throw new Error('PNG 深度資料大小有誤');
  const rows = new Uint8Array(height * stride);
  const depths = new Float32Array(width * height);
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (stride + 1)];
    if (filter > 4) throw new Error('PNG 深度圖使用了無效的濾鏡');
    for (let x = 0; x < stride; x += 1) {
      const index = y * stride + x;
      const left = x > 1 ? rows[index - 2] : 0;
      const up = y ? rows[index - stride] : 0;
      const aboveLeft = y && x > 1 ? rows[index - stride - 2] : 0;
      let predictor = 0;
      switch (filter) {
        case 1: predictor = left; break;
        case 2: predictor = up; break;
        case 3: predictor = (left + up) >> 1; break;
        case 4: predictor = paeth(left, up, aboveLeft); break;
      }
      rows[index] = raw[y * (stride + 1) + x + 1] + predictor;
    }
    for (let x = 0; x < width; x += 1) {
      const index = y * stride + x * 2;
      const code = (rows[index] << 8) | rows[index + 1];
      depths[y * width + x] = code === 65535 ? -1 : code * unit;
    }
  }
  return { depths, width, height };
}
