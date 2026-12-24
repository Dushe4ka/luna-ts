// Ограничиваем чтение даже при длинной цепочке метаданных JPEG.
// resizeWidth у createImageBitmap не гарантирует ограничение памяти декодера.
const headerLimit = 256 * 1024;

export async function imageSize(blob: Blob) {
  const buffer = await blob.slice(0, headerLimit).arrayBuffer();
  const view = new DataView(buffer);
  const bytes = new Uint8Array(buffer);
  if (
    bytes.length >= 33 &&
    view.getUint32(0) === 0x89504e47 &&
    view.getUint32(4) === 0x0d0a1a0a &&
    view.getUint32(8) === 13 &&
    view.getUint32(12) === 0x49484452 // IHDR
  )
    return { width: view.getUint32(16), height: view.getUint32(20) };

  if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    for (let offset = 2; offset < bytes.length; ) {
      if (bytes[offset] !== 0xff) break;
      while (bytes[offset] === 0xff) offset++;
      const marker = bytes[offset++];
      if (marker === undefined || offset + 2 > bytes.length) break;
      const length = view.getUint16(offset);
      if (length < 2 || offset + length > bytes.length) break;
      if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
        if (length < 11 || length !== 8 + 3 * view.getUint8(offset + 7)) break;
        return { width: view.getUint16(offset + 5), height: view.getUint16(offset + 3) };
      }
      // Только сегменты с длиной до первого кадра. Не ищем SOF внутри APP/EXIF или данных скана.
      if (!(marker >= 0xe0 && marker <= 0xef) && ![0xfe, 0xdb, 0xc4, 0xdd].includes(marker)) break;
      offset += length;
    }
  }
  throw Error("Не удалось определить размер изображения. Сохраните его в PNG или JPEG.");
}
