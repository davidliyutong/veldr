// Normal-material test only. Never fall back to a display capture. Read the
// window id from the isolated Electron process and discard all pixels after
// counting marker colours and translucent title pixels.
import { spawnSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import type { Desktop } from './desktop';

export function canCaptureTestWindow() {
  if (process.platform !== 'darwin') return false;
  return (
    spawnSync(
      'python3',
      [
        '-c',
        `import ctypes
lib=ctypes.CDLL('/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics')
lib.CGPreflightScreenCaptureAccess.restype=ctypes.c_bool
raise SystemExit(0 if lib.CGPreflightScreenCaptureAccess() else 1)`,
      ],
      { timeout: 3000, stdio: 'ignore' },
    ).status === 0
  );
}

type Mark = 'red' | 'green';

async function paint(d: Desktop, mark: Mark | 'blue') {
  await d.win.evaluate(async (mark) => {
    let marker = document.getElementById('fixture-title');
    if (!marker) {
      marker = document.createElement('div');
      marker.id = 'fixture-title';
      marker.style.cssText = 'position:fixed;top:5px;width:90px;height:20px;pointer-events:none;z-index:10000;';
      document.body.append(marker);
    }
    marker.style.left = { red: '40%', green: '60%', blue: '20%' }[mark];
    marker.style.background = { red: '#ff0030', green: '#00ff40', blue: '#0030ff' }[mark];
    marker.textContent = { red: 'A', green: 'B', blue: '' }[mark];
    await document.fonts.ready;
    await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
  }, mark);
}

async function readTitle(d: Desktop, source: string) {
  const id = source?.match(/^window:([1-9][0-9]{0,9}):[0-9]+$/)?.[1];
  if (!id || Number(id) > 0xffffffff) throw new Error('missing test window id');
  const file = join(d.home.dir, 'window-sample.png');
  try {
    const capture = spawnSync('/usr/sbin/screencapture', ['-x', '-o', '-l' + id, file], { timeout: 5000, stdio: 'ignore' });
    if (capture.status !== 0) throw new Error('isolated window capture unavailable');
    return await d.app.evaluate(
      async ({ BrowserWindow, nativeImage }, { source, file }) => {
        const win = BrowserWindow.getAllWindows().find(
          (w: { isDestroyed(): boolean; getMediaSourceId(): string }) => !w.isDestroyed() && w.getMediaSourceId() === source,
        );
        if (!win) throw new Error('isolated window no longer exists');
        function analyze(image: ReturnType<typeof nativeImage.createFromPath>) {
          if (image.isEmpty()) throw new Error('empty capture');
          const small = image.resize({ width: 800 });
          const bytes = small.toBitmap({ scaleFactor: 1 });
          const { width, height } = small.getSize();
          if (bytes.length !== width * height * 4) throw new Error('unsupported scale');
          let red = 0,
            green = 0,
            blue = 0,
            translucent = 0,
            maxAlpha = 0;
          for (let y = 0; y < Math.min(28, height); y++) {
            for (let x = 0; x < width; x++) {
              const i = (y * width + x) * 4;
              const a = bytes[i + 3];
              if (!a) continue;
              const b = (bytes[i] * 255) / a,
                g = (bytes[i + 1] * 255) / a,
                r = (bytes[i + 2] * 255) / a;
              maxAlpha = Math.max(maxAlpha, a);
              if (a < 250) translucent++;
              if (x >= 160 && x < 248 && b > 180 && r < 90 && g < 130) blue++;
              if (x >= 320 && x < 408 && r > 180 && g < 90 && b < 130) red++;
              if (x >= 480 && x < 568 && g > 180 && r < 90 && b < 130) green++;
            }
          }
          return { width, height, red, green, blue, translucent, maxAlpha };
        }
        return { page: analyze(await win.webContents.capturePage()), window: analyze(nativeImage.createFromPath(file)) };
      },
      { source, file },
    );
  } finally {
    rmSync(file, { force: true });
  }
}

// A renderer animation frame can precede WindowServer's first composition
// after opacity rises from zero. Only the independent blue marker gets a
// second synchronization read. Every measured frame has exactly one shot.
export async function sampleTitles<T extends { mark: Mark }>(d: Desktop, frames: readonly T[], prepare: (frame: T) => Promise<void>) {
  if (d.screenshotMode || process.platform !== 'darwin') throw new Error('native material sample needs a regular macOS test window');
  const page = d.win;
  const handle = await d.app.browserWindow(page);
  const read = async () => {
    const source = await handle.evaluate((win) => {
      if (win.isDestroyed()) throw new Error('isolated window unavailable');
      return win.getMediaSourceId();
    });
    return readTitle(d, source);
  };
  let hidden = false;
  try {
    hidden = await handle.evaluate((win) => {
      if (win.getOpacity() !== 0) return false;
      win.setOpacity(5 / 255);
      return true;
    });
    const samples = [];
    for (const frame of frames) {
      await prepare(frame);
      if (d.win !== page) throw new Error('isolated window changed');
      if (!samples.length) {
        for (let attempt = 1; attempt <= 2; attempt++) {
          await paint(d, 'blue');
          const probe = await read();
          if (probe.page.blue > 20 && probe.window.blue > probe.page.blue * 0.8) break;
          if (attempt === 2) throw new Error(`WindowServer did not present the blue marker: ${JSON.stringify(probe)}`);
        }
      }
      await paint(d, frame.mark);
      samples.push({ ...frame, ...(await read()) });
    }
    return samples;
  } finally {
    try {
      if (hidden)
        await handle.evaluate((win) => {
          if (!win.isDestroyed()) win.setOpacity(0);
        });
      if (!page.isClosed()) await page.evaluate(() => document.getElementById('fixture-title')?.remove());
    } finally {
      await handle.dispose();
    }
  }
}

// Calibrate against the opaque window on the same display. Both a blank
// capture and a retained marker from the previous frame must fail.
export function clearFrame(current: number, previous: number, reference: number) {
  return reference > 20 && current > reference * 0.8 && previous < reference * 0.05;
}
