import { commandWindow } from '@workspace/ui/window';
/** Start a save from the current window. Keep the object URL only long
 * enough for the shell to accept the download. */
export function saveDownload(data: string | Uint8Array<ArrayBuffer>, name: string, mime: string) {
  const url = URL.createObjectURL(new Blob([data], { type: mime }));
  const a = commandWindow()?.document.createElement('a');
  try {
    a.href = url;
    a.download = name;
    a.style.display = 'none';
    commandWindow()?.document.body.appendChild(a);
    a.click();
  } finally {
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  }
}
