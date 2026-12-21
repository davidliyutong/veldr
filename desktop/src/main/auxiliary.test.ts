import assert from 'node:assert/strict';
import test from 'node:test';
import type { BrowserWindow, WebContents, WebFrameMain } from 'electron';
import { AuxiliaryWindows } from './auxiliary';
import { channelSender, auxiliaryTarget, MAIN_WINDOW_ID, windowForContents, type MainState } from './state';
import { channels } from '../bridge';
import { validateIpcCall, type IpcSenderPolicy } from '../ipcContract';
import { APP_ORIGIN, remoteHubOrigin } from '../origin';
import { DEFAULT_LOCAL_HUB_ID } from '../vscodeHost';

function page(origin = APP_ORIGIN) {
  const mainFrame = { origin, url: origin + '/' } as WebFrameMain;
  Object.assign(mainFrame, { top: mainFrame });
  return { mainFrame, isDestroyed: () => false } as WebContents;
}
test('a permit expires, belongs to one opener document and hub, and is consumed before creating the child', (t) => {
  const grants = new AuxiliaryWindows();
  const opener = page();
  let registered = 0;
  let destroyed = 0;
  const win = { destroy: () => destroyed++ } as unknown as BrowserWindow;
  const permit = () => grants.issue({ opener, hub: 'a', options: { width: 650 }, register: () => registered++ });
  const token = permit();
  assert.equal(grants.begin(token, page(), 'a'), undefined);
  assert.equal(grants.begin(token, opener, 'b'), undefined);
  assert.equal(grants.begin(token, opener, 'a')?.width, 650);
  assert.equal(grants.begin(token, opener, 'a'), undefined);
  grants.finish(token, opener, 'a', win);
  grants.finish(token, opener, 'a', win);
  assert.equal(registered, 1);
  assert.equal(destroyed, 1);
  const stale = permit();
  grants.begin(stale, opener, 'a');
  Object.assign(opener, { mainFrame: page().mainFrame });
  grants.finish(stale, opener, 'a', win);
  assert.equal(destroyed, 2);
  const revoked = permit();
  grants.revoke(opener);
  assert.equal(grants.begin(revoked, opener, 'a'), undefined);
  const expires = permit();
  const now = Date.now();
  t.mock.method(Date, 'now', () => now + 60_000);
  assert.equal(grants.begin(expires, opener, 'a'), undefined);
});

for (const hub of [DEFAULT_LOCAL_HUB_ID, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa']) {
  test('only registered senders reach the bridge and hub channels on ' + hub, () => {
    const origin = hub === DEFAULT_LOCAL_HUB_ID ? APP_ORIGIN : remoteHubOrigin(hub);
    const main = page(origin),
      program = page(origin),
      aux = page(origin),
      unknown = page(origin),
      vscode = page(),
      browser = page();
    const win = (webContents: WebContents) => ({ webContents, isDestroyed: () => false });
    const id = 'detached:test';
    const entry = { id, kind: 'detached', win: win(aux), hubId: hub, closeRequest: 'request' };
    const state = {
      mainWindow: win(main),
      origin: APP_ORIGIN,
      mainHubId: hub,
      adapters: { isVscodeView: (sender: WebContents) => sender === vscode },
      programs: new WeakMap([[program, origin]]),
      windows: new Map<string, unknown>([
        [MAIN_WINDOW_ID, { kind: 'main', win: win(main) }],
        [id, entry],
      ]),
    } as unknown as MainState;
    const policy: IpcSenderPolicy = {
      platform: 'darwin',
      origin,
      mainMode: (sender) =>
        windowForContents(state, sender as WebContents)?.kind === 'main' ? (hub === DEFAULT_LOCAL_HUB_ID ? 'local' : 'remote') : undefined,
      resolveTarget: (...args) => auxiliaryTarget(state, ...args),
    };
    const send = (sender: WebContents, request = 'request', frame = sender.mainFrame) =>
      validateIpcCall(channels.closeAnswer, 'send', { sender, senderFrame: frame }, ['close', { id, request }], policy);
    for (const sender of [aux, unknown, browser]) {
      assert.equal(channelSender(state, sender, sender.mainFrame), undefined);
      assert.equal(send(sender).ok, false);
    }
    assert.equal(channelSender(state, vscode, vscode.mainFrame), 'vscode');
    assert.equal(send(vscode).ok, false);
    assert.equal(send(program).ok, false);
    for (const sender of [main, program]) {
      assert.equal(channelSender(state, sender, sender.mainFrame), 'app');
      const sub = { origin, top: sender.mainFrame } as WebFrameMain;
      assert.equal(channelSender(state, sender, sub), 'app');
      assert.equal(send(sender, 'request', sub).ok, false);
      assert.equal(channelSender(state, sender, { ...sub, origin: 'https://foreign.invalid' } as WebFrameMain), undefined);
      assert.equal(channelSender(state, sender, aux.mainFrame), undefined);
    }
    assert.equal(send(main).ok, true);
    for (const [name, kind, arg] of [
      [channels.windowOpenTab, 'call', { m: 'm', pane: 'a' }],
      [channels.unsaved, 'send', 1],
    ] as const) {
      assert.equal(validateIpcCall(name, kind, { sender: main, senderFrame: main.mainFrame }, [arg, { id }], policy).ok, false);
    }
    assert.equal(send(main, 'stale').ok, false);
    entry.hubId = 'other';
    assert.equal(send(main).ok, false);
  });
}
