import { imageSize } from "./image-header.ts";

export type PreviewImage = { url?: string; error?: string };

// Стопка, карточка и диалог могут показывать один и тот же неизменяемый Blob.
const checks = new WeakMap<Blob, Promise<string>>();

async function check(blob: Blob) {
  try {
    const { width, height } = await imageSize(blob);
    if (!width || !height) return "Некорректный размер изображения.";
    // До 128 МБ на один кадр RGBA. OCR отдельно ограничивает размер своего холста.
    if (width > 16384 || height > 16384 || width * height > 32_000_000)
      return "Изображение слишком велико для просмотра. Уменьшите его до 32 Мп и 16 384 пикселей по каждой стороне.";
    return "";
  } catch {
    return "Не удалось определить размер изображения. Сохраните его в PNG или JPEG.";
  }
}

export function previewImage(blob: Blob, show: (image: PreviewImage) => void) {
  const checked = checks.get(blob) ?? check(blob);
  checks.set(blob, checked);
  let active = true;
  let url: string | undefined;
  void checked.then((error) => {
    if (!active) return;
    if (error) return show({ error });
    try {
      url = URL.createObjectURL(blob);
    } catch {
      return show({ error: "Изображение недоступно" });
    }
    show({ url });
  });
  return () => {
    active = false;
    if (url) URL.revokeObjectURL(url);
  };
}
