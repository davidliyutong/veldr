// Only a local, explicitly delegated main document. Rebuild from one
// bitmap representation so an unmasked high-DPI variant cannot be encoded.
import { nativeImage, type BrowserWindow } from 'electron';
import type { CapturePlan } from '@workspace/desktop-contract';

export async function captureWindow(win: BrowserWindow, plan: CapturePlan) {
  const current = () => !win.isDestroyed() && win.isFocused() && !win.webContents.isDestroyed() && win.webContents.isFocused();
  if (!current() || plan.width * plan.height > 16_000_000) return;
  const source = await win.webContents.capturePage();
  if (!current() || source.isEmpty()) return;
  const size = source.getSize();
  if (size.width < 1 || size.height < 1 || Math.abs(size.width / plan.width - size.height / plan.height) > 0.02) return;
  const scaled = source.resize({ width: plan.width, height: plan.height });
  const { width, height } = scaled.getSize();
  if (width !== plan.width || height !== plan.height) return;
  const bitmap = scaled.toBitmap({ scaleFactor: 1 });
  if (bitmap.length !== width * height * 4) return;
  for (const rect of plan.masks) {
    const x = Math.max(0, rect.x - 2);
    const end = Math.min(width, rect.x + rect.width + 2);
    const bottom = Math.min(height, rect.y + rect.height + 2);
    for (let y = Math.max(0, rect.y - 2); y < bottom; y++) bitmap.fill(255, (y * width + x) * 4, (y * width + end) * 4);
  }
  const png = nativeImage.createFromBitmap(bitmap, { width, height }).toPNG();
  if (png.length > 0 && png.length <= 5 * 1024 * 1024) return png.toString('base64');
}
