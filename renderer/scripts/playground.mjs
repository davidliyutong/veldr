// A loopback-only fixture server, independent of every hub and desktop instance.
import { release } from 'node:os';
import { capture, evidenceDirectory, readBaseline, sourceDigest } from './playgroundEvidence.mjs';
import { geometry, sampleCommand, scrollCommand, stableLayout } from '../../scripts/lib/playgroundSample.mjs';
import { createServer } from 'vite';
import { uiResolve } from '@workspace/ui/vite';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import { join } from 'node:path';
import assert from 'node:assert/strict';
const root = fileURLToPath(new URL('..', import.meta.url));
const { values } = parseArgs({
  options: {
    check: { type: 'boolean' },
    extended: { type: 'boolean' },
    scene: { type: 'string' },
    case: { type: 'string' },
    evidence: { type: 'boolean' },
    save: { type: 'string' },
    compare: { type: 'string' },
  },
});
const { scenes, fixtures } = JSON.parse(readFileSync(join(root, 'src/pages/playgroundFixtures.json'), 'utf8'));
if (
  !scenes.length ||
  !fixtures.length ||
  new Set(scenes).size !== scenes.length ||
  new Set(fixtures.map((f) => f.id)).size !== fixtures.length
)
  throw Error('Expected unique, nonempty Playground scenes and cases');
if (!scenes.every((s) => /^[a-z-]+$/.test(s)) || !fixtures.every((f) => /^[a-z0-9-]+$/.test(f.id))) throw Error('Invalid fixture id');
if (values.scene && !scenes.includes(values.scene)) throw new Error('Unknown scene');
if (values.case && !fixtures.some((f) => f.id === values.case)) throw new Error('Unknown case');
const cases = fixtures.filter((f) => (values.case ? f.id === values.case : values.extended || f.zoom === 1));
if (!cases.length) throw Error('No Playground cases selected');
const dir = join(root, '../dist/playground');
if (values.save !== undefined && values.compare !== undefined) throw Error('Choose --save or --compare');
const saving = values.save !== undefined;
const out = saving ? evidenceDirectory(dir, values.save, true) : dir;
const baseline = values.compare === undefined ? undefined : readBaseline(evidenceDirectory(dir, values.compare, false));
if (saving || baseline) values.evidence = true;
const check = values.check || values.scene || values.case || values.extended || values.evidence;
const sourceSha256 = values.evidence ? sourceDigest(root) : undefined;

const server = await createServer({
  root,
  configFile: false,
  envDir: false,
  publicDir: false,
  resolve: uiResolve(root),
  // The desktop dev server has a different entry graph and optimizer.
  cacheDir: 'node_modules/.vite/playground',
  server: {
    host: '127.0.0.1',
    port: 0,
    hmr: false,
    fs: { allow: [root, fileURLToPath(new URL('../../backend/shared', import.meta.url))] },
  },
  optimizeDeps: { entries: ['playground.html'] },
  oxc: { jsx: { runtime: 'automatic' } },
});
await server.listen();
const url = server.resolvedUrls.local[0] + 'playground.html';
console.log(check ? url : url + '?lab=1');
if (check) {
  let browser;
  const results = [];
  const errors = [];
  const report = {
    version: 2,
    osRelease: release(),
    sourceSha256,
    baseline: values.compare,
    baselineSourceSha256: baseline?.report.sourceSha256,
    design: ['docs/features/24-design-tokens.md', 'docs/features/52-ui-components.md'],
    platform: process.platform,
    arch: process.arch,
    commit: spawnSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).stdout?.trim() || null,
    build: 'vite',
    seed: 'synthetic',
    results,
  };
  try {
    const { chromium } = createRequire(new URL('../../e2e/package.json', import.meta.url))('@playwright/test');
    const macChrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
    browser = await chromium.launch({ executablePath: existsSync(macChrome) ? macChrome : undefined });
    report.browser = browser.version();
    if (values.evidence) mkdirSync(out, { recursive: true });
    for (const fixture of cases) {
      const { width, height, zoom, id, ...params } = fixture;
      const viewport = { width: Math.floor(width / zoom), height: Math.floor(height / zoom) };
      const page = await browser.newPage({ viewport, deviceScaleFactor: zoom, reducedMotion: 'reduce' });
      await page.route('**/*', (route) =>
        new URL(route.request().url()).origin === new URL(url).origin ? route.continue() : route.abort(),
      );
      // Never read or overwrite the desktop clipboard.
      await page.addInitScript(() => {
        Object.defineProperty(navigator, 'clipboard', {
          value: {
            writeText: async (text) => {
              window.fixtureCopy = text;
            },
          },
        });
      });
      page.on('pageerror', (e) => errors.push(e.message.slice(0, 250)));

      const stable = () => page.evaluate(stableLayout);
      if (values.extended && id === 'desktop' && !values.scene) {
        await page.goto(url + '?lab=1&case=zoom125&layout=split&scene=actions&panel0=116&panel1=183&motion=full');
        await page.locator('iframe').nth(1).waitFor();
        for (const i of [0, 1]) {
          const sample = page.frameLocator('iframe').nth(i).locator('[data-scene=actions]');
          await sample.waitFor();
          const appearance = await sample.evaluate((el) => [el.getBoundingClientRect().width, document.documentElement.dataset.motion]);
          assert.deepEqual(appearance, [i === 0 ? 116 : 183, 'full']);
        }
        await page.getByRole('button', { name: '复制链接', exact: true }).click();
        const copied = new URL(await page.evaluate(() => window.fixtureCopy));
        assert.equal(copied.searchParams.get('panel0'), '116');
        assert.equal(copied.searchParams.get('panel1'), '183');
        assert.equal(copied.searchParams.get('layout'), 'split');
        await page.goto(copied.href);
        await page.frameLocator('iframe').nth(1).locator('[data-scene=actions]').waitFor();
        assert.deepEqual(errors, []);
        report.interactive = 'passed';
      }
      for (const scene of values.scene ? [values.scene] : scenes) {
        const query = new URLSearchParams({
          ...params,
          scene,
          motion: 'reduced',
          ...(scene === 'menu' ? { width: '174' } : scene === 'chart' ? { width: '210' } : {}),
        });
        const target = url + '?' + query;
        const steps = [],
          measures = [];
        const record = {
          fixture,
          viewport,
          motion: 'reduced',
          scene,
          steps,
          measures,
          replay: 'make playground PLAYGROUND_ARGS="--check --case ' + id + ' --scene ' + scene + '"',
          status: 'failed',
        };
        results.push(record);
        const measure = async (locator, kind) => {
          const result = await locator.evaluate(geometry, kind);
          measures.push(result);
          assert.deepEqual(result.failures, [], JSON.stringify(result));
          return result;
        };
        const captureOverlay = async () => {
          if (!values.evidence) return;
          await capture(page, out, report, record, 'overlay', baseline, saving);
        };
        errors.length = 0;
        try {
          await page.goto(target);
          const panel = page.locator('[data-scene]');
          await panel.waitFor({ timeout: 12000 });
          await stable();
          record.fonts = await page.evaluate(() => {
            const ctx = document.createElement('canvas').getContext('2d');
            const family = getComputedStyle(document.body).fontFamily;
            const metrics = [family, 'monospace'].map((f) => {
              ctx.font = '16px ' + f;
              const m = ctx.measureText('Ag 字体 → 123');
              return [m.width, m.actualBoundingBoxAscent, m.actualBoundingBoxDescent];
            });
            return { family, metrics, scale: devicePixelRatio };
          });
          if (params.locale === 'zh-CN' || scene === 'wide') {
            // Resolving a CSS family or measuring a nonzero advance does not
            // prove that the selected fonts render distinct Chinese glyphs.
            const supported = await page.evaluate(() => {
              const canvas = document.createElement('canvas');
              canvas.width = canvas.height = 48;
              const ctx = canvas.getContext('2d', { willReadFrequently: true });
              const sample = (letter) => {
                ctx.clearRect(0, 0, 48, 48);
                ctx.fillText(letter, 4, 36);
                return ctx.getImageData(0, 0, 48, 48).data;
              };
              return [getComputedStyle(document.body).fontFamily, 'monospace'].every((family) => {
                ctx.font = '32px ' + family;
                const a = sample('目'),
                  b = sample('录');
                return a.some(Boolean) && b.some(Boolean) && a.some((v, i) => v !== b[i]);
              });
            });
            if (!supported) {
              record.missing = ['cjk-glyphs'];
              throw Error('Cannot render distinct Chinese glyphs in the UI and monospace fonts');
            }
          }
          steps.push('mounted');
          await measure(panel, 'panel');
          if (scene === 'touch') {
            const touch = await page.context().newCDPSession(page);
            const press = async (locator, hold) => {
              const box = await locator.boundingBox();
              const point = { x: box.x + Math.min(box.width / 2, 25), y: box.y + Math.min(box.height / 2, 16) };
              await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
              try {
                if (hold) await hold();
              } finally {
                await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
              }
            };
            try {
              await touch.send('Emulation.setDeviceMetricsOverride', { ...viewport, mobile: true, deviceScaleFactor: zoom });
              await touch.send('Emulation.setTouchEmulationEnabled', { enabled: true });
              const button = panel.locator('.conv-toggle');
              await measure(button, 'action');
              await press(button);
              const code = panel.locator('.conv-command');
              await code.waitFor({ timeout: 2200 });
              await stable();
              // Calibrate long press against plain text on this same browser.
              // Some desktop Chrome builds dispatch selectstart on touch but
              // provide no OS selection handles, even on a bare paragraph.
              await code.evaluate((el) => {
                const control = document.createElement('pre');
                control.textContent = 'echo example';
                control.id = 'touch-control';
                control.style.cssText = 'position:fixed;left:0;top:0;margin:0;padding:7px 10px;';
                document.body.append(control);
                window.fixturePresses = [];
                for (const type of ['pointerdown', 'touchstart', 'selectstart'])
                  document.addEventListener(type, (e) => window.fixturePresses.push(e), true);
                if (getComputedStyle(el).userSelect === 'none') throw new Error('selection disabled');
              });
              const hold = async (locator) => {
                await page.evaluate(() => {
                  window.fixturePresses = [];
                  getSelection()?.removeAllRanges();
                });
                await press(locator, async () => {
                  await page.waitForTimeout(650);
                  assert.equal(await page.locator('.ui-tooltip:visible').count(), 0);
                });
                await stable();
                return locator.evaluate((el) => {
                  const s = getSelection();
                  return {
                    selected: !!(s && el.contains(s.anchorNode) && s.toString().length > 0),
                    events: window.fixturePresses.map((e) => ({ type: e.type, prevented: e.defaultPrevented })),
                  };
                });
              };
              const reference = await hold(page.locator('#touch-control'));
              await page.locator('#touch-control').evaluate((el) => el.remove());
              const actual = await hold(code);
              record.touch = { reference, actual };
              assert.ok(actual.events.some((e) => e.type === 'touchstart'));
              assert.ok(!actual.events.some((e) => e.prevented), 'selection intercepted');
              if (reference.events.some((e) => e.type === 'selectstart')) assert.ok(actual.events.some((e) => e.type === 'selectstart'));
              if (reference.selected) assert.ok(actual.selected, 'touch selection lost');
              if (!actual.selected) {
                record.missing = ['native-touch-selection'];
                await code.dblclick({ position: { x: 25, y: 16 } });
                assert.ok(await code.evaluate((el) => el.contains(getSelection()?.anchorNode) && getSelection().toString().length > 0));
                steps.push('text selected by real double click');
              }
              steps.push('tap to expand', 'long press without hint or cancellation');
            } finally {
              await touch.send('Emulation.setTouchEmulationEnabled', { enabled: false });
              await touch.send('Emulation.clearDeviceMetricsOverride');
              await touch.detach();
            }
          } else if (scene === 'shortcut') {
            const button = panel.locator('button');
            await page.keyboard.press('Tab');
            assert.equal(await button.getAttribute('aria-disabled'), 'true');
            const tip = page.locator('.ui-tooltip');
            await tip.waitFor({ timeout: 2400 });
            await stable();
            await measure(tip, 'hint');
            assert.equal(await tip.locator('kbd').textContent(), 'Ctrl+Shift+ArrowRight '.repeat(5).trim());
            assert.ok(await tip.locator('.ui-tooltip-reason').textContent());
            steps.push('disabled reason and long chord');
            await captureOverlay();
          } else if (scene === 'table') {
            const scroll = panel.locator('.md-table');
            await scroll.waitFor({ timeout: 8000 });
            await stable();
            await measure(scroll, 'table');
            record.tableBaselines = await scroll.evaluate((el) => {
              const markers = Array.from(el.querySelectorAll('tbody tr:first-child td'), (cell) => {
                const marker = document.createElement('span');
                marker.style.cssText = 'display:inline-block;width:0;height:0;vertical-align:baseline';
                cell.append(marker);
                return marker;
              });
              try {
                const read = () => markers.map((m) => m.getBoundingClientRect().top);
                const actual = read();
                markers[0].style.transform = 'translateY(6px)';
                return { actual, control: read() };
              } finally {
                for (const m of markers) m.remove();
              }
            });
            const spread = (values) => Math.max(...values) - Math.min(...values);
            assert.equal(record.tableBaselines.actual.length, 22);
            assert.ok(spread(record.tableBaselines.actual) <= 1, 'misaligned table text');
            assert.ok(spread(record.tableBaselines.control) > 4, 'misaligned control escaped detection');
            steps.push('table text baselines and displaced control');
            const view = await scroll.evaluate((el) => {
              const end = el.scrollWidth - el.clientWidth;
              el.scrollLeft = end;
              return { end, actual: el.scrollLeft, overflow: getComputedStyle(el).overflowX };
            });
            record.tableScroll = view;
            assert.ok(
              view.end > 0 && Math.abs(view.actual - view.end) <= 1 && ['auto', 'scroll'].includes(view.overflow),
              JSON.stringify(view),
            );
            const last = scroll.locator('td').last();
            await measure(last, 'cell');
            assert.equal(await last.textContent(), 'field21');
            const link = panel.locator('a').first();
            await link.hover();
            const hint = page.locator('.ui-tooltip');
            await hint.waitFor({ timeout: 2500 });
            await stable();
            await measure(hint, 'hint');
            assert.ok((await hint.textContent()).includes('example.invalid'));
            steps.push('scroll table and inspect link');
            await captureOverlay();
          } else if (['command', 'failed', 'wide', 'multiline'].includes(scene)) {
            const button = page.locator('.conv-toggle');
            await measure(panel.locator('.conv-tool > .conv-row'), 'tool-row');
            await measure(button, 'action');
            if (scene !== 'failed') {
              await page.mouse.move(1, 1);
              await page.keyboard.press('Tab');
              assert.ok(await button.evaluate((el) => el === document.activeElement));
              steps.push('Tab');
            } else {
              await button.hover();
              steps.push('hover');
            }
            const tip = page.locator('.ui-tooltip');
            await tip.waitFor({ timeout: 3000 });
            await stable();
            await measure(tip, 'hint');
            assert.ok(await button.getAttribute('aria-describedby'));
            // Exercise the same check on a deliberately clipped duplicate without disturbing the real overlay.
            const control = await tip.evaluate(geometry, 'control');
            assert.deepEqual(control.failures, ['clipped', 'overflow'], JSON.stringify(control));
            steps.push('hint and negative control');
            await captureOverlay();
            if (scene !== 'failed') await page.keyboard.press('Enter');
            else await button.click();
            steps.push('expand');
            const command = sampleCommand(scene);
            const code = page.locator('.conv-command');
            assert.equal(await code.textContent(), command);
            const scroll = await code.evaluate(scrollCommand);
            record.commandScroll = scroll;
            assert.ok(
              (scene === 'wide' || scene === 'multiline' || scroll.end > 0) &&
                Math.abs(scroll.actual - scroll.end) <= 1 &&
                ['auto', 'scroll'].includes(scroll.overflow),
              JSON.stringify(scroll),
            );
            steps.push('scroll to end');
            const copy = page.locator('.conv-tool-body button').first();
            await copy.scrollIntoViewIfNeeded();
            await stable();
            await measure(copy, 'action');
            await copy.click();
            await page.waitForFunction((value) => window.fixtureCopy === value, command, { timeout: 2000 });
            steps.push('copy');
          } else if (scene === 'chart') {
            const chart = panel.getByRole('slider');
            await chart.press('ArrowRight');
            await stable();
            assert.match(await chart.getAttribute('aria-valuetext'), /Objective-C/);
            await measure(chart, 'panel');
            await measure(panel.locator('[data-sample-label]'), 'hint');
            const contrast = await chart.evaluate((el) => {
              const ctx = document.createElement('canvas').getContext('2d');
              const light = (color) => {
                ctx.fillStyle = color;
                ctx.fillRect(0, 0, 1, 1);
                return Array.from(ctx.getImageData(0, 0, 1, 1).data.slice(0, 3))
                  .map((v) => v / 255)
                  .map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4))
                  .reduce((sum, c, i) => sum + c * [0.2126, 0.7152, 0.0722][i], 0);
              };
              const a = light(getComputedStyle(el.querySelector('g rect')).fill);
              const b = light(getComputedStyle(document.body).backgroundColor);
              return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
            });
            assert.ok(contrast >= 3, 'bar contrast ' + contrast);
            steps.push('keyboard and contrast ' + contrast.toFixed(2));
          } else if (scene === 'menu') {
            const trigger = panel.locator('button[aria-haspopup="menu"]:visible').last();
            await measure(trigger, 'action');
            await trigger.click();
            steps.push('open menu');
            const menu = page.getByRole('menu');
            await menu.waitFor({ timeout: 2500 });
            await stable();
            await measure(menu, 'menu');
            await captureOverlay();
            await page.keyboard.press('Escape');
            await menu.waitFor({ state: 'hidden', timeout: 2000 });
            steps.push('Escape');
          } else if (scene === 'header' || scene === 'actions') {
            const states = [];
            record.toolbar = states;
            const narrow = scene === 'actions' ? 52 : 180;
            const inspectWidth = async (width) => {
              await panel.evaluate((el, w) => {
                el.style.width = w + 'px';
              }, width);
              await stable();
              steps.push('resize ' + width);
              const buttons = panel.locator('button:visible');
              const count = await buttons.count();
              assert.ok(count > 0);
              const labels = [];
              let center, right;
              for (let i = 0; i < count; i++) {
                const button = buttons.nth(i);
                const {
                  rect: [x, y, end, bottom],
                } = await measure(button, 'action');
                const icon = await button.locator('svg').first().boundingBox();
                assert.ok(icon, 'missing toolbar icon');
                const offset = Math.abs(icon.y + icon.height / 2 - (y + bottom) / 2);
                assert.ok(offset <= 1, 'icon center offset ' + offset);
                labels.push(await button.getAttribute('aria-label'));
                center ??= (y + bottom) / 2;
                assert.ok(Math.abs((y + bottom) / 2 - center) <= 1, 'misaligned buttons');
                if (right !== undefined) assert.ok(x >= right - 1, 'overlapping actions');
                right = end;
              }
              return labels;
            };
            for (const width of [narrow, 320, narrow]) states.push(await inspectWidth(width));
            assert.deepEqual(states[0], states[2]);
            if (scene === 'actions') {
              assert.ok(states[0].length < states[1].length, 'actions did not fold');
              let lo = narrow,
                hi = 320;
              while (hi - lo > 1) {
                const mid = Math.floor((lo + hi) / 2);
                if ((await inspectWidth(mid)).length === states[0].length) lo = mid;
                else hi = mid;
              }
              record.fold = { collapsed: lo, expanded: hi };
              for (const width of [lo, hi, lo, hi]) {
                assert.deepEqual(await inspectWidth(width), states[width === lo ? 0 : 1], 'unstable folding at ' + width);
              }
              assert.deepEqual(await inspectWidth(narrow), states[0]);
            }
          }
          const overflow = await panel.evaluate((el) => el.scrollWidth - el.clientWidth);
          assert.ok(overflow <= 1, 'panel overflow ' + overflow);
          assert.deepEqual(errors, []);
          record.status = record.missing?.length ? 'partial' : 'passed';
          if (record.missing?.length) console.log('PARTIAL', id, scene, record.missing);
          else console.log('PASS', id, scene);
        } catch (e) {
          record.reason = String(e.message).slice(0, 640);
          process.exitCode = 1;
          console.error('FAIL', record.replay, record.reason);
        } finally {
          if (values.evidence) {
            await capture(page, out, report, record, 'image', baseline, saving);
          }
        }
      }
      await page.close();
    }
  } finally {
    await browser?.close();
    await server.close();
    if (values.evidence && existsSync(out)) {
      if (baseline) {
        const diffs = results.flatMap((row) => Object.values(row.comparison ?? {}));
        report.visual = Object.fromEntries(
          ['identical', 'review', 'unavailable'].map((status) => [status, diffs.filter((diff) => diff.status === status).length]),
        );
        console.log('VISUAL', report.visual);
      }
      writeFileSync(join(out, 'report.json'), JSON.stringify(report, null, 2) + '\n', { flag: saving ? 'wx' : 'w' });
    }
  }
}
