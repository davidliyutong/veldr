// @covers-plugin whiteboard mdpreview statistics
// The unpackaged shell serves a private copy of the renderer over the
// normal dev proxy. There are no fixture commands in production sources.
import { cpSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer as tcpServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { clientBuildHelpers, rendererBuildFiles } from '../../scripts/lib/workspace.mts';
import { ENV_PREFIX } from '../../backend/shared/lib/brand.ts';
import { Desktop, desktopUnavailable } from '../harness/desktop';
import { test, expect } from '../harness/fixtures';
import { repoRoot } from '../harness/paths';
import { mod, showPanel } from '../harness/ui';

import { drawRectangle, holdWhiteboardReceipt } from '../harness/whiteboard';
const sample = `
import {activePlugins,pluginCommand,ensurePluginLoaded} from './src/plugin-host/registry';
import {activeFindTarget} from './src/workbench/findTarget';
window.searchDraft=()=>activeFindTarget().open('unsaved');
import {serviceRegistry,FileOpenerService,pluginHost} from './src/plugin-host/platform';
window.openDraft=path=>serviceRegistry.get(FileOpenerService).openEditor('local',path);
import {workingCopies} from './src/editor/workingCopy';
import {openExistingWhiteboard} from '../plugins/whiteboard/ui/state';
import {useAccess} from './src/platform/access';
window.openBoardPane=id=>openExistingWhiteboard('local',id);
window.strokeCount=id=>{
  const copy=workingCopies.get(whiteboardCopyUri(id,useAccess.getState().user));
  return copy?.dirty ? JSON.parse(boardDraft(copy).fingerprint).elements.length : 0;
};
import {whiteboardCopyUri,setBoardDraft,boardDraft} from '../plugins/whiteboard/ui/draft';
let updates=0;
import.meta.hot.on('vite:afterUpdate',()=>updates++);
window.startSample=async()=>{
  const owner=await ensurePluginLoaded('whiteboard');
  const panes=owner.paneViews;
  const uri=whiteboardCopyUri('sample');
  const {copy:doc,release}=workingCopies.acquire({m:'local',uri,path:'sample',name:'sample'},'test');
  setBoardDraft(doc,{fingerprint:JSON.stringify({elements:[],draft:'untouched'}),savedFingerprint:'',version:1},true);
  window.finishSample=()=>{
    setBoardDraft(doc,undefined,false);
    release();
  };
  const calls=window.sampleCalls=[];
  window.sampleListeners=0;
  window.trialRenders=0;
  let previous;
  window.sampleStatus=()=>({updates,calls});
  window.reinstall=async()=>{
    const release=window.releaseCatalog;
    const startup=activePlugins().filter(p=>p.activationEvents?.includes('onStartupFinished')).map(p=>p.id);
    const old=pluginCommand('whiteboard.open');
    const files=serviceRegistry.binding(FileOpenerService);
    await import('./src/app/plugins.ts?replacement');
    release();
    old.run();
    if(!startup.length || startup.some(id=>!['active','activating'].includes(pluginHost.getState(id))))throw Error('startup lost');
    if(!serviceRegistry.has(FileOpenerService)||serviceRegistry.binding(FileOpenerService)===files)throw Error('old file service');
    await ensurePluginLoaded('whiteboard');
  };
  window.runSample=(edited=false)=>{
    const matches=activePlugins().filter(p=>p.id==='whiteboard');
    if(matches.length!==1||(!edited&&matches[0].paneViews!==panes)||matches[0].paneViews.board.subscribe!==panes.board.subscribe||!doc.dirty||JSON.parse(boardDraft(doc).fingerprint).draft!=='untouched'||workingCopies.get(uri)!==doc)throw Error('ownership changed');
    if(window.sampleListeners!==1)throw Error('expected one live panel subscription');
    const cmd=pluginCommand('whiteboard.open');
    if(previous&&previous.owner!==matches[0])previous.cmd.run();
    cmd.run();
    previous={cmd,owner:matches[0]};
    return calls.slice();
  };
};`;

interface SampleWindow extends Window {
  openBoardPane(id: string): Promise<string>;
  strokeCount(id: string): number;
  openDraft(path: string): Promise<string>;
  trialRenders: number;
  searchDraft(): void;
  startSample(): Promise<void>;
  reinstall(): Promise<void>;
  sampleListeners: number;
  finishSample?(): void;
  sampleStatus(): { updates: number; calls: number[] };
  runSample(edited?: boolean): number[];
}

async function vitePort() {
  const server = tcpServer();
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const address = server.address();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  if (!address || typeof address === 'string') throw Error('No TCP address for dev fixture');
  return address.port;
}

test('Electron development window retains drafts and restores generated and custom panels after failed hot updates', async () => {
  test.setTimeout(150_000);
  const unavailable = desktopUnavailable();
  test.skip(!!unavailable, unavailable);
  const root = mkdtempSync(join(tmpdir(), 'wh-hot-'));
  const web = join(root, 'renderer');
  const source = join(repoRoot, 'renderer');
  const require = createRequire(join(source, 'package.json'));
  const previous = process.env.VITE_DESKTOP_HMR_PORT;
  let desktop: Desktop | undefined;
  let vite: { listen(): Promise<unknown>; close(): Promise<void> } | undefined;
  try {
    mkdirSync(web);
    symlinkSync(join(repoRoot, 'packages'), join(root, 'packages'), 'junction');
    mkdirSync(join(root, 'scripts/lib'), { recursive: true });
    cpSync(join(repoRoot, 'plugins'), join(root, 'plugins'), { recursive: true });
    cpSync(join(repoRoot, 'spec'), join(root, 'spec'), { recursive: true });
    for (const file of [...clientBuildHelpers, ...rendererBuildFiles]) cpSync(join(repoRoot, file), join(root, file));
    for (const item of ['src', 'public', 'package.json', 'tsconfig.json']) {
      cpSync(join(source, item), join(web, item), { recursive: true });
    }
    symlinkSync(join(source, 'node_modules'), join(web, 'node_modules'), 'junction');
    writeFileSync(
      join(web, 'index.html'),
      readFileSync(join(source, 'index.html'), 'utf8').replace('</body>', '<script type="module" src="/sample.ts"></script></body>'),
    );
    // Re-evaluate the actual window assembly and release the prior owner
    // afterwards. Only the isolated Vite copy exposes its disposal handle.
    const assembly = join(web, 'src/app/plugins.ts');
    writeFileSync(assembly, readFileSync(assembly, 'utf8') + '\nwindow.releaseCatalog = release;\n');
    writeFileSync(join(web, 'sample.ts'), sample);
    const port = await vitePort();
    process.env.VITE_DESKTOP_HMR_PORT = String(port);
    const { createServer } = await import(pathToFileURL(require.resolve('vite')).href);
    const server = await createServer({
      root: web,
      envFile: false,
      cacheDir: join(root, 'cache'),
      logLevel: 'error',
      server: {
        host: '127.0.0.1',
        port,
        strictPort: true,
        fs: { allow: [root, join(source, 'node_modules'), join(repoRoot, 'packages'), join(repoRoot, 'spec')] },
      },
    });
    vite = server;
    await server.listen();
    desktop = await Desktop.launch({ env: { [ENV_PREFIX + 'DEV_VITE_URL']: 'http://127.0.0.1:' + port } });
    const page = desktop.win;
    const panel = await showPanel(page, 'Whiteboards');
    await page.evaluate(() => (window as unknown as SampleWindow).startSample());
    const expected: number[] = [];
    let accepted = 0;
    for (const id of [1, 2, 3, 4, 5]) {
      const before = await page.evaluate(() => (window as unknown as SampleWindow).sampleStatus().updates);
      const invalid = id === 2;
      const crash = id === 4;
      if (!invalid && !crash) accepted = id;
      writeFileSync(
        join(root, 'plugins/whiteboard/ui/panelCommand.ts'),
        `import {useLayoutEffect} from 'react';
        export function WhiteboardsPanel(){
          useLayoutEffect(()=>{window.sampleListeners++;return ()=>{window.sampleListeners--}},[]);
          ${crash ? "throw Error('broken development panel')" : "return 'sample" + id + "'"}
        }
        export const openBoard=${invalid ? 'null' : '()=>window.sampleCalls.push(' + id + ')'};
        `,
      );
      await page.waitForFunction((n) => (window as unknown as SampleWindow).sampleStatus().updates > n, before, { timeout: 15_000 });
      await expect(panel).toContainText('sample' + accepted);
      expected.push(accepted);
      expect(await page.evaluate(() => (window as unknown as SampleWindow).runSample())).toEqual(expected);
      if (id === 1) {
        await page.evaluate(() => (window as unknown as SampleWindow).reinstall());
        await page.waitForFunction(() => (window as unknown as SampleWindow).sampleListeners === 1);
        await expect(panel).toContainText('sample1');
        expect(await page.evaluate(() => (window as unknown as SampleWindow).sampleStatus().calls)).toEqual(expected);
      }
    }

    const board = await desktop.api<{ id: string }>('POST', '/api/p/whiteboard/boards', { title: 'Refresh sketch' });
    const path = '/api/p/whiteboard/boards/' + board.id;
    await page.evaluate((id) => (window as unknown as SampleWindow).openBoardPane(id), board.id);
    const canvas = page.locator('.whiteboard-excalidraw canvas.interactive');
    await expect(canvas).toBeVisible({ timeout: 25000 });
    const link = await holdWhiteboardReceipt(page, path);
    try {
      await drawRectangle(page);
      await expect.poll(() => link.evaluate((p) => p.report().committed), { timeout: 15000 }).toBe(true);
      await drawRectangle(page, 0.25);
      await page.waitForFunction((id) => (window as unknown as SampleWindow).strokeCount(id) === 2, board.id);
      const renders = await page.evaluate(() => (window as unknown as SampleWindow).trialRenders);
      writeFileSync(
        join(root, 'plugins/whiteboard/ui/paneBody.tsx'),
        "export function WhiteboardPane(){window.trialRenders++;throw Error('failed update during save')}",
      );
      await page.waitForFunction((n) => (window as unknown as SampleWindow).trialRenders > n, renders, { timeout: 15000 });
      await expect(canvas).toHaveCount(0);
      await link.evaluate((p) => p.release());
      await expect(canvas).toBeVisible();
      await expect(page.locator('.pane-header .whiteboard-status')).toContainText('Saved · v3', { timeout: 15000 });
      const stored = await desktop.api<{ data: { elements: unknown[] } }>('GET', path);
      expect(stored.data.elements).toMatchObject([{ type: 'rectangle' }, { type: 'rectangle' }]);
      expect(await link.evaluate((p) => p.report().writes)).toBe(2);
    } finally {
      await link.evaluate((p) => p.restore());
      await link.dispose();
    }
    for (const [body, label] of [
      ["return 'Board one'", 'Board one'],
      ["throw Error('bad pane')", 'Board one'],
      ["return 'Board two'", 'Board two'],
    ] as const) {
      const renders = await page.evaluate(() => (window as unknown as SampleWindow).trialRenders);
      writeFileSync(
        join(root, 'plugins/whiteboard/ui/paneBody.tsx'),
        'export function WhiteboardPane(){window.trialRenders++;' + body + '}',
      );
      await page.waitForFunction((n) => (window as unknown as SampleWindow).trialRenders > n, renders, { timeout: 15000 });
      await expect(page.locator('.plugin-pane').filter({ hasText: label })).toBeVisible();
      expected.push(accepted);
      expect(await page.evaluate(() => (window as unknown as SampleWindow).runSample(true))).toEqual(expected);
    }

    // A manifest-generated boundary accepts the panel module directly.
    // Failed renders must leave the last working view mounted.
    const stats = await showPanel(page, 'Project statistics');
    await expect(stats.getByRole('combobox', { name: 'Absolute folder path' })).toBeVisible();
    for (const [body, label] of [
      ["return 'First revision'", 'First revision'],
      ["throw Error('bad panel')", 'First revision'],
      ["return 'Last revision'", 'Last revision'],
    ] as const) {
      const renders = await page.evaluate(() => (window as unknown as SampleWindow).trialRenders);
      writeFileSync(join(root, 'plugins/statistics/ui/index.tsx'), 'export default function Stats(){window.trialRenders++;' + body + '}');
      await page.waitForFunction((n) => (window as unknown as SampleWindow).trialRenders > n, renders, { timeout: 15000 });
      await expect(stats).toContainText(label);
    }

    const draft = join(root, 'draft.md');
    writeFileSync(draft, '# Original\n\n');
    await page.evaluate((path) => (window as unknown as SampleWindow).openDraft(path), draft);
    const preview = page.locator('.files-md-preview');
    await expect(preview.locator('h1')).toHaveText('Original');
    await page.getByRole('radiogroup', { name: 'Markdown view mode' }).getByRole('radio', { name: 'Split' }).click();
    const lines = page.locator('.files-editor .monaco-editor .view-lines');
    await lines.click();
    await page.keyboard.press(mod + '+End');
    await page.keyboard.type('unsaved');
    await expect(preview).toContainText('unsaved');
    await preview.focus();
    await page.evaluate(() => (window as unknown as SampleWindow).searchDraft());
    const hit = preview.locator('mark.preview-find-mark.current');
    await expect(hit).toHaveText('unsaved');
    for (const [body, label] of [
      ["throw Error('invalid renderer')", 'Original'],
      ["return 'Updated '+text", 'Updated'],
      ["throw Error('replacement failed')", 'Updated'],
    ] as const) {
      const before = await page.evaluate(() => (window as unknown as SampleWindow).sampleStatus().updates);
      const renders = await page.evaluate(() => (window as unknown as SampleWindow).trialRenders);
      writeFileSync(
        join(root, 'plugins/mdpreview/ui/previewBody.tsx'),
        'export default function Draft({text}){window.trialRenders++;' + body + '}',
      );
      await page.waitForFunction((n) => (window as unknown as SampleWindow).sampleStatus().updates > n, before, { timeout: 15000 });
      await page.waitForFunction((n) => (window as unknown as SampleWindow).trialRenders > n, renders, { timeout: 15000 });
      await expect(preview).toContainText(label);
      await expect(hit).toHaveText('unsaved');
      await expect(preview).toContainText('unsaved');
      await expect(lines).toContainText('unsaved');
    }
    await lines.click();
    await page.keyboard.press(mod + '+z');
    await expect(preview).not.toContainText('unsaved');
    expect(readFileSync(draft, 'utf8')).toBe('# Original\n\n');
  } finally {
    if (previous === undefined) delete process.env.VITE_DESKTOP_HMR_PORT;
    else process.env.VITE_DESKTOP_HMR_PORT = previous;
    try {
      // Remove the synthetic unsaved edit only after all ownership checks.
      await desktop?.win.evaluate(() => (window as unknown as SampleWindow).finishSample?.()).catch(() => {});
      await desktop?.close();
    } finally {
      try {
        await vite?.close();
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  }
});
