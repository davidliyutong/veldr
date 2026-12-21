import { commandWindow } from '@workspace/ui/window';
// Copy Image of a picture shown (an image file's preview, a Markdown
// document's image): its pixels as PNG, the one kind every clipboard takes,
// drawn from the element itself, so a picture from the media cache or from
// a machine's file needs no second read.
import { t } from '@workspace/session-i18n';
import { showToast } from '@workspace/ui/toast';

/** Copies img's picture and says what came of it. */
export async function copyImage(img: HTMLImageElement): Promise<boolean> {
  try {
    const canvas = commandWindow()?.document.createElement('canvas');
    canvas.width = img.naturalWidth;
    canvas.height = img.naturalHeight;
    const ctx = canvas.getContext('2d');
    if (!ctx || !canvas.width || !canvas.height || typeof ClipboardItem === 'undefined' || !navigator.clipboard?.write)
      throw new Error(t('preview.copyFailed'));
    ctx.drawImage(img, 0, 0);
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
    if (!blob) throw new Error(t('preview.copyFailed'));
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
    showToast(t('preview.imageCopied'));
    return true;
  } catch (e) {
    showToast(t('preview.copyImageFailed', { error: e instanceof Error ? e.message : String(e) }), 'error');
    return false;
  }
}
