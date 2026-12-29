/**
 * Pixel dimensions from an encoded image's header (PNG, JPEG, WebP), so an
 * oversized texture can be scaled down while it is decoded instead of after.
 */
export function imageSize(bytes: Uint8Array): [width: number, height: number] | undefined {
  if (bytes.length < 24) return undefined;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0) === 0x89504e47) return [view.getUint32(16), view.getUint32(20)];
  if (view.getUint16(0) === 0xffd8) return jpegSize(view);
  if (view.getUint32(0) === 0x52494646 && view.getUint32(8) === 0x57454250) return webpSize(view);
  return undefined;
}

/** Walk the marker segments to the frame header (SOF0–SOF15, minus DHT / JPG / DAC). */
function jpegSize(view: DataView): [number, number] | undefined {
  let at = 2;
  while (at + 9 < view.byteLength) {
    if (view.getUint8(at) !== 0xff) return undefined;
    const marker = view.getUint8(at + 1);
    if (marker === 0xff) {
      at++; // fill byte
      continue;
    }
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return [view.getUint16(at + 7), view.getUint16(at + 5)];
    }
    at += 2 + view.getUint16(at + 2);
  }
  return undefined;
}

function webpSize(view: DataView): [number, number] | undefined {
  if (view.byteLength < 30) return undefined;
  switch (view.getUint32(12)) {
    case 0x56503858: // "VP8X": 24-bit canvas size minus one
      return [
        (view.getUint16(24, true) | (view.getUint8(26) << 16)) + 1,
        (view.getUint16(27, true) | (view.getUint8(29) << 16)) + 1,
      ];
    case 0x5650384c: {
      // "VP8L": 14-bit width and height minus one, after the signature byte
      const bits = view.getUint32(21, true);
      return [(bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1];
    }
    case 0x56503820: // "VP8 ": 14-bit sizes after the key-frame start code
      return [view.getUint16(26, true) & 0x3fff, view.getUint16(28, true) & 0x3fff];
    default:
      return undefined;
  }
}
