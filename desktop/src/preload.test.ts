import test from 'node:test';
import assert from 'node:assert/strict';
import { posted } from './fakeWindow';
import {
  CONTRACT_LIMITS,
  HOST_ENDPOINT_LIST,
  HOST_ENDPOINTS,
  type DesktopShell,
  type EndpointSpec,
  type OpenedFolders,
} from '@workspace/desktop-contract';
import { LOCAL_ONLY, MAC_ONLY, MAIN_ONLY, booleanSchema, voidSchema } from '@workspace/desktop-contract/contract/schema';
import { channels } from './bridge';
import { answers, exposed, invoked, onDisk, receive, sent } from './fakeElectron';
import { desktopShellFor, initPreload } from './preload';
import { APP_ORIGIN } from './origin';

const shell = exposed.desktopShell as DesktopShell;
const common = [
  'answerClose',
  'browser',
  'diagnostics',
  'downloads',
  'hubs',
  'materials',
  'metrics',
  'mode',
  'notifications',
  'onCloseRequest',
  'onCommand',
  'onOpenFolders',
  'openExtension',
  'pathForFile',
  'plugin',
  'pluginProcesses',
  'profiles',
  'setDisabledCommands',
  'setUnsaved',
  'verifyUser',
  'vscode',
  'windows',
];

const remoteCommon = [
  'answerClose',
  'browser',
  'diagnostics',
  'downloads',
  'forwards',
  'hubs',
  'materials',
  'metrics',
  'mode',
  'notifications',
  'onCloseRequest',
  'onCommand',
  'openExtension',
  'pathForFile',
  'plugin',
  'pluginProcesses',
  'profiles',
  'setDisabledCommands',
  'setUnsaved',
  'verifyUser',
  'vscode',
  'windows',
];

test('only the workbench can request a local extension port and receive the matching ticket', () => {
  const ticket = shell.openExtension!('basket');
  assert.match(ticket, /^[a-f0-9]{32}$/);
  assert.deepEqual(sent.at(-1), { channel: channels.openExtension, value: { id: 'basket', ticket } });
  const before = sent.length;
  shell.openExtension!('../escape');
  assert.equal(sent.length, before);
  assert.equal('openExtension' in desktopShellFor('linux', 'second'), false);
  assert.equal('pluginProcesses' in desktopShellFor('linux', 'second'), false);
  const port = {};
  receive(channels.extensionPort, ticket, [port]);
  assert.deepEqual(posted.at(-1), [{ extensionPort: ticket }, self.origin, [port]]);
});

test('the page gets its channels and the desktopShell bridge, with these functions', () => {
  assert.deepEqual(Object.keys(exposed), ['desktopChannels', 'desktopShell']);
  assert.deepEqual(Object.keys(shell).sort(), process.platform === 'darwin' ? [...common, 'haptic', 'privacy', 'titlebar'].sort() : common);
  assert.deepEqual(Object.keys(desktopShellFor('darwin')).sort(), [...common, 'haptic', 'privacy', 'titlebar'].sort());
  for (const platform of ['win32', 'linux']) assert.deepEqual(Object.keys(desktopShellFor(platform)).sort(), common);

  // Remote mode disables local-only folderQueue (onOpenFolders) & privacy,
  // exposes remote loopback forwards, and keeps hubs + verifyUser.
  assert.deepEqual(
    Object.keys(desktopShellFor('darwin', false, '15.5.0', 'remote')).sort(),
    [...remoteCommon, 'haptic', 'titlebar'].sort(),
  );
  for (const platform of ['win32', 'linux']) {
    assert.deepEqual(Object.keys(desktopShellFor(platform, false, '6.8.0', 'remote')).sort(), remoteCommon);
  }
});

// The materials the page may let through are those the shell draws on the
// system: macOS's vibrancy, Windows 11 22H2's backdrops, none elsewhere; a
// detached window gets the same.
test('window materials follow the system', () => {
  assert.deepEqual(desktopShellFor('darwin', false, '15.5.0').materials, ['glass']);
  assert.deepEqual(desktopShellFor('win32', false, '10.0.22621').materials, ['glass']);
  assert.deepEqual(desktopShellFor('win32', false, '10.0.26100').windows!.auxiliary!('win').materials, ['glass']);
  assert.deepEqual(desktopShellFor('win32', false, '10.0.19045').materials, []);
  assert.deepEqual(desktopShellFor('linux', false, '6.8.0').materials, []);
  assert.ok(Object.isFrozen(desktopShellFor('darwin').materials));
});

test("integrated title bar is macOS's: reports geometry and boolean full-screen updates", () => {
  const tb = desktopShellFor('darwin').titlebar!;
  assert.equal(tb.kind, 'mac');
  assert.ok(tb.inset >= 80);
  assert.ok(tb.minHeight >= 42);
  assert.ok(tb.topSpace > 0);
  sent.length = 0;
  const states: boolean[] = [];
  const off = tb.onFullScreen((full) => states.push(full));
  assert.deepEqual(sent, [{ channel: channels.fullScreenQuery, value: undefined }]);
  receive(channels.fullScreen, true);
  receive(channels.fullScreen, 'yes');
  receive(channels.fullScreen, 1);
  receive(channels.fullScreen, false);
  off();
  receive(channels.fullScreen, true);
  assert.deepEqual(states, [true, false]);
  sent.length = 0;
});

test("the privacy permissions are macOS's: the page names a permission and programs of a fixed set, never a path or URL", () => {
  const privacy = desktopShellFor('darwin').privacy!;
  assert.deepEqual(Object.keys(privacy).sort(), ['grant', 'relaunch']);
  sent.length = 0;
  const anything = privacy as unknown as Record<string, (arg: unknown) => void>;
  anything.grant('https://example.com');
  anything.grant({ permission: 'accessibility', programs: ['/etc/passwd'] });
  anything.grant({ permission: 'camera', programs: [] });
  const request = { permission: 'accessibility', programs: ['internal', 'app'] };
  anything.grant(request);
  anything.relaunch('--inspect');
  assert.deepEqual(sent, [
    { channel: channels.grantPrivacy, value: request },
    { channel: channels.relaunch, value: undefined },
  ]);
  sent.length = 0;
});

test("the haptic tick is macOS's: a request on its own channel, carrying nothing from the page", () => {
  const haptic = desktopShellFor('darwin').haptic as unknown as (arg: unknown) => void;
  sent.length = 0;
  haptic({ pattern: 'buzz', times: 1000 });
  assert.deepEqual(sent, [{ channel: channels.haptic, value: undefined }]);
  sent.length = 0;
});

test('the menu sends the page commands, strings only, while it listens', () => {
  const got: string[] = [];
  const off = shell.onCommand((c) => got.push(c));
  receive(channels.command, 'tab.new');
  receive(channels.command, { command: 'tab.new' });
  off();
  receive(channels.command, 'pane.close');
  assert.deepEqual(got, ['tab.new']);
  assert.deepEqual(sent, []);
});

test('a dropped file has its path; other files and objects have none', () => {
  const folder = new File([], 'app');
  onDisk.set(folder, '/Users/u/Projects/app');
  assert.equal(shell.pathForFile(folder), '/Users/u/Projects/app');
  assert.equal(shell.pathForFile(new File(['x'], 'made-in-js.txt')), '');
  assert.equal(shell.pathForFile({ name: 'not a file' } as unknown as File), '');
  // Nothing goes to the main process for it.
  assert.deepEqual(sent, []);
});

test('folders opened with the app reach the page while it listens, which it tells the shell', () => {
  sent.length = 0;
  const got: OpenedFolders[] = [];
  const off = shell.onOpenFolders!((o) => got.push(o));
  assert.deepEqual(sent, [{ channel: channels.foldersWanted, value: true }]);
  receive(channels.openFolders, { folders: ['/Users/u/Projects/app'], skipped: 1 });
  for (const bad of ['/Users/u/x', { folders: [1], skipped: 0 }, { folders: [], skipped: -1 }, { folders: ['/a'] }, null])
    receive(channels.openFolders, bad);
  assert.deepEqual(got, [{ folders: ['/Users/u/Projects/app'], skipped: 1 }]);
  off();
  receive(channels.openFolders, { folders: ['/Users/u/Projects/lib'], skipped: 0 });
  assert.equal(got.length, 1);
  assert.deepEqual(sent, [
    { channel: channels.foldersWanted, value: true },
    { channel: channels.foldersWanted, value: false },
  ]);
});

test('the page tells the shell which commands to disable, as strings', () => {
  sent.length = 0;
  shell.setDisabledCommands!(['tab.close', 7 as unknown as string, 'pane.zoom']);
  shell.setDisabledCommands!('tab.close' as unknown as string[]);
  assert.deepEqual(sent, [{ channel: channels.menuState, value: ['tab.close', 'pane.zoom'] }]);
});

test('closing with unsaved changes: a count and an answer from the page, a request without data to it', () => {
  sent.length = 0;
  shell.setUnsaved(3);
  shell.setUnsaved(-1);
  shell.setUnsaved(1.5);
  shell.setUnsaved('2' as unknown as number);
  shell.setUnsaved(20000);
  shell.answerClose('asking');
  shell.answerClose('quit' as unknown as 'close');
  shell.answerClose('close');
  assert.deepEqual(sent, [
    { channel: channels.unsaved, value: 3 },
    { channel: channels.unsaved, value: 10000 },
    { channel: channels.closeAnswer, value: 'asking' },
    { channel: channels.closeAnswer, value: 'close' },
  ]);
  let asked = 0;
  const reasons: Array<'close' | 'quit' | 'switch' | undefined> = [];
  const off = shell.onCloseRequest((reason) => {
    asked++;
    reasons.push(reason);
  });
  receive(channels.closeRequest, undefined);
  receive(channels.closeRequest, 'close');
  receive(channels.closeRequest, 'quit');
  receive(channels.closeRequest, 'switch');
  receive(channels.closeRequest, 'payload');
  off();
  receive(channels.closeRequest, undefined);
  assert.equal(asked, 4);
  assert.deepEqual(reasons, [undefined, 'close', 'quit', 'switch']);
  sent.length = 0;
});

test('detached tab windows bridge exposes only per-window methods and validates requests', async () => {
  const expectedDetached = [
    'answerClose',
    'browser',
    'detached',
    'diagnostics',
    'downloads',
    'materials',
    'mode',
    'onCloseRequest',
    'onCommand',
    'pathForFile',
    'plugin',
    'profiles',
    'setDisabledCommands',
    'vscode',
    'windows',
  ];
  for (const platform of ['darwin', 'linux', 'win32']) {
    const det = desktopShellFor(platform).windows!.auxiliary!('child');
    assert.equal(det.detached, true);
    assert.deepEqual(Object.keys(det).sort(), expectedDetached);
    assert.equal('deletePartition' in det.profiles!, false, 'detached windows cannot delete profile partitions');
    assert.equal(typeof det.profiles!.catalog, 'function');
    assert.equal(typeof det.profiles!.saveCatalog, 'function');
    assert.ok(det.vscode);
    assert.equal('titlebar' in det, false);
    assert.equal('privacy' in det, false);
    assert.equal('verifyUser' in det, false);
    assert.equal('notifications' in det, false);
    assert.equal('metrics' in det, false);
    assert.equal('onOpenFolders' in det, false);
    assert.equal(typeof det.setDisabledCommands, 'function');
  }
  invoked.length = 0;
  sent.length = 0;
  answers.set(channels.windowOpenTab, 'token');
  answers.set(channels.windowIsOverMain, true);
  assert.equal(await shell.windows!.openTab!({ m: '', pane: 't1' }), '');
  assert.equal(await shell.windows!.openTab!({ m: 'local', pane: 't1', x: 50, y: 60 }), 'token');
  answers.set(channels.windowDock, true);
  assert.equal(await shell.windows!.dock(), true);
  assert.equal(await shell.windows!.isOverMain(NaN, 10), false);
  assert.equal(await shell.windows!.isOverMain(100, 200), true);
  assert.deepEqual(invoked, [
    { channel: channels.windowOpenTab, args: [{ m: 'local', pane: 't1', x: 50, y: 60 }] },
    { channel: channels.windowDock, args: [] },
    { channel: channels.windowIsOverMain, args: [{ x: 100, y: 200 }] },
  ]);
  assert.deepEqual(sent, []);
  invoked.length = 0;
  sent.length = 0;
});

test('the main window reads validated plugin processes only', async () => {
  const row = { renderer: 42, extensions: [{ id: 'sample', pid: 13, digest: 'a'.repeat(64) }] };
  answers.set(channels.pluginProcesses, row);
  assert.deepEqual(await shell.pluginProcesses!(), row);
  for (const bad of [undefined, { renderer: 0, extensions: [] }, { ...row, extensions: [{ pid: 13 }] }, new Error('gone')]) {
    answers.set(channels.pluginProcesses, bad);
    assert.equal(await shell.pluginProcesses!(), null);
  }
});

test('metrics passes on processes with a kind, as amounts and short text', async () => {
  answers.set(channels.metrics, [
    { type: 'GPU', cpu: 12.5, memory: 2048, extra: 'dropped' },
    { type: 'Tab', name: 'x'.repeat(100), cpu: -1, memory: 'much' },
    { name: 'no kind', cpu: 1, memory: 1 },
    'text',
    null,
  ]);
  assert.deepEqual(await shell.metrics!(), [
    { type: 'GPU', name: '', cpu: 12.5, memory: 2048 },
    { type: 'Tab', name: 'x'.repeat(64), cpu: 0, memory: 0 },
  ]);
  for (const bad of [null, 'text', {}, new Error('no handler')]) {
    answers.set(channels.metrics, bad);
    assert.deepEqual(await shell.metrics!(), []);
  }
});

test('verifyUser asks the main process and passes on only what has the right form', async () => {
  const { verifyUser } = shell;
  assert.deepEqual(Object.keys(verifyUser!).sort(), ['available', 'canUnlock', 'enroll', 'prove', 'unlock']);
  for (const [got, want] of [
    ['touchid', 'touchid'],
    ['hello', 'hello'],
    [null, null],
    [undefined, null],
    ['biometrics', null],
    [{ kind: 'touchid' }, null],
    [new Error('no handler'), null],
  ] as const) {
    answers.set(channels.verifyAvailable, got);
    assert.equal(await verifyUser!.available(), want);
  }
  const mac = 'ab'.repeat(32);
  for (const [got, want] of [
    [mac, mac],
    [mac.toUpperCase(), null],
    [mac + 'a', null],
    ['not hex'.padEnd(64, 'a'), null],
    [null, null],
    [7, null],
    [new Error('refused'), null],
  ] as const) {
    answers.set(channels.verifyProve, got);
    assert.equal(await verifyUser!.prove('n'.repeat(43)), want);
  }
  // Only a string nonce goes on, and nothing else with it.
  invoked.length = 0;
  answers.set(channels.verifyProve, mac);
  for (const bad of [undefined, null, 5, {}, ['x'], { toString: () => 'x' }])
    assert.equal(await verifyUser!.prove(bad as unknown as string), null);
  assert.deepEqual(invoked, []);
  assert.equal(await verifyUser!.prove('n'.repeat(43)), mac);
  assert.deepEqual(invoked, [{ channel: channels.verifyProve, args: ['n'.repeat(43)] }]);
  for (const platform of ['win32', 'linux', 'darwin']) assert.ok(desktopShellFor(platform).verifyUser);
});

test('the unlock key: only true is true, and only an id and a relay, a MAC and a relay, of their forms pass', async () => {
  const verifyUser = shell.verifyUser!;
  for (const [got, want] of [
    [true, true],
    [false, false],
    ['true', false],
    [1, false],
    [null, false],
    [new Error('no handler'), false],
  ] as const) {
    answers.set(channels.verifyCanUnlock, got);
    assert.equal(await verifyUser.canUnlock(), want);
  }
  const id = 'E'.repeat(22);
  const relay = 'r'.repeat(100);
  const mac = 'ab'.repeat(32);
  const n = 'n'.repeat(43);
  for (const [got, want] of [
    [
      { id, relay },
      { id, relay },
    ],
    // This install has no entry: exactly 'none', nothing like it.
    ['none', 'none'],
    ['None', null],
    ['none ', null],
    [{ none: true }, null],
    [
      { id, relay: 'x'.repeat(8192) },
      { id, relay: 'x'.repeat(8192) },
    ],
    [{ id, relay: 'x'.repeat(8193) }, null],
    [{ id, relay: '' }, null],
    [{ id, relay: relay + '=' }, null],
    [{ id, relay: relay + '+' }, null],
    [{ id: 'E'.repeat(21), relay }, null],
    [{ id: 'E'.repeat(23), relay }, null],
    [{ id: 'E'.repeat(21) + '/', relay }, null],
    [{ id, relay, extra: 1 }, null],
    [{ id }, null],
    [{ id: 5, relay }, null],
    [[id, relay], null],
    [null, null],
    ['text', null],
    [new Error('refused'), null],
  ] as const) {
    answers.set(channels.verifyUnlock, got);
    assert.deepEqual(await verifyUser.unlock(n), want, JSON.stringify(got));
  }
  for (const [got, want] of [
    [
      { mac, relay },
      { mac, relay },
    ],
    [{ mac: mac.toUpperCase(), relay }, null],
    [{ mac: mac + 'a', relay }, null],
    [{ mac, relay: 'x'.repeat(8193) }, null],
    [{ mac, relay: 'not/base64url' }, null],
    [{ mac, relay, id: 'x' }, null],
    [{ relay }, null],
    [mac, null],
    [undefined, null],
    [new Error('refused'), null],
  ] as const) {
    answers.set(channels.verifyEnroll, got);
    assert.deepEqual(await verifyUser.enroll(n), want, JSON.stringify(got));
  }
  // The answer is a copy: nothing else of the main process's object goes on.
  const answer = { id, relay };
  answers.set(channels.verifyUnlock, answer);
  assert.notEqual(await verifyUser.unlock(n), answer);
  // Only a string nonce goes on, and nothing else with it.
  invoked.length = 0;
  for (const bad of [undefined, null, 5, {}, ['x']]) {
    assert.equal(await verifyUser.unlock(bad as unknown as string), null);
    assert.equal(await verifyUser.enroll(bad as unknown as string), null);
  }
  assert.deepEqual(invoked, []);
  await verifyUser.unlock(n);
  await verifyUser.enroll(n);
  await verifyUser.canUnlock();
  assert.deepEqual(invoked, [
    { channel: channels.verifyUnlock, args: [n] },
    { channel: channels.verifyEnroll, args: [n] },
    { channel: channels.verifyCanUnlock, args: [] },
  ]);
});

test('browser.onKeyUp delivers Cmd or Alt let go in a webview, nothing else, while it listens', () => {
  const got: string[] = [];
  const off = shell.browser!.onKeyUp!((key) => got.push(key));
  receive(channels.browserKeyUp, 'Meta');
  receive(channels.browserKeyUp, 'Alt');
  for (const bad of ['a', 'Shift', 'Control', '', 5, null, { key: 'Meta' }]) receive(channels.browserKeyUp, bad);
  off();
  receive(channels.browserKeyUp, 'Meta');
  assert.deepEqual(got, ['Meta', 'Alt']);
});

test('notifications validates options and targets in both directions', async () => {
  const notifications = shell.notifications!;
  assert.deepEqual(Object.keys(notifications).sort(), ['close', 'onClick', 'setBadgeCount', 'show', 'supported']);

  answers.set(channels.notifySupported, true);
  assert.equal(await notifications.supported(), true);
  answers.set(channels.notifySupported, 'yes');
  assert.equal(await notifications.supported(), false);
  answers.set(channels.notifySupported, new Error('ipc failed'));
  assert.equal(await notifications.supported(), false);

  invoked.length = 0;
  answers.set(channels.notifyShow, true);
  assert.equal(
    await notifications.show({
      title: '  Agent blocked  ',
      body: 'gpu · 1',
      tag: 'm|t1',
      silent: true,
      urgency: 'critical',
      target: { kind: 'chat', machine: 'm', chat: 'c1', agent: 'claude' },
    }),
    true,
  );
  assert.deepEqual(invoked, [
    {
      channel: channels.notifyShow,
      args: [
        {
          title: 'Agent blocked',
          body: 'gpu · 1',
          tag: 'm|t1',
          silent: true,
          urgency: 'critical',
          target: { kind: 'chat', machine: 'm', chat: 'c1', agent: 'claude' },
        },
      ],
    },
  ]);

  // Invalid payloads are dropped before crossing IPC.
  invoked.length = 0;
  for (const bad of [
    { title: '   ' },
    { title: 'ok', extra: 1 },
    { title: 'ok', urgency: 'high' },
    { title: 'ok', target: { kind: 'pane', machine: 'm', pane: 't1', extra: 1 } },
  ]) {
    assert.equal(await notifications.show(bad as unknown as Parameters<typeof notifications.show>[0]), false);
  }
  assert.deepEqual(invoked, []);

  sent.length = 0;
  notifications.close('m|t1');
  notifications.close('bad\ntag');
  notifications.close('');
  notifications.setBadgeCount!(3);
  notifications.setBadgeCount!(0);
  notifications.setBadgeCount!(50000);
  notifications.setBadgeCount!(-1);
  notifications.setBadgeCount!(1.5);
  notifications.setBadgeCount!('2' as unknown as number);
  assert.deepEqual(sent, [
    { channel: channels.notifyClose, value: 'm|t1' },
    { channel: channels.notifyBadge, value: 3 },
    { channel: channels.notifyBadge, value: 0 },
    { channel: channels.notifyBadge, value: 9999 },
  ]);

  sent.length = 0;
  const clicks: unknown[] = [];
  const off = notifications.onClick((target) => clicks.push(target));
  assert.deepEqual(sent, [{ channel: channels.notifyClickWanted, value: true }]);
  receive(channels.notifyClick, { kind: 'pane', machine: 'm', pane: 't1' });
  receive(channels.notifyClick, { kind: 'chat', machine: 'm', chat: 'c1' });
  receive(channels.notifyClick, { kind: 'bad', machine: 'm' });
  receive(channels.notifyClick, { kind: 'pane', machine: 'm', pane: 't1', extra: 1 });
  off();
  receive(channels.notifyClick, { kind: 'panel', panel: 'usage' });
  assert.deepEqual(clicks, [
    { kind: 'pane', machine: 'm', pane: 't1' },
    { kind: 'chat', machine: 'm', chat: 'c1' },
  ]);
  assert.deepEqual(sent, [
    { channel: channels.notifyClickWanted, value: true },
    { channel: channels.notifyClickWanted, value: false },
  ]);
});

test('bridge channels align 1-to-1 with HOST_ENDPOINTS (plus frame hub channels)', () => {
  const contractChannels = new Set<string>(HOST_ENDPOINT_LIST.map((ep) => ep.channel));
  assert.equal(contractChannels.size, HOST_ENDPOINT_LIST.length, 'every endpoint has a distinct channel');
  const bridgeChannels = new Set<string>(Object.values(channels));
  for (const ch of contractChannels) {
    assert.ok(bridgeChannels.has(ch), `bridge.ts includes contract channel ${ch}`);
  }
  const extra = [...bridgeChannels].filter((ch) => !contractChannels.has(ch)).sort();
  assert.deepEqual(extra, [channels.channelPort, channels.openChannel]);
  for (const [name, ep] of Object.entries(HOST_ENDPOINTS)) {
    assert.equal(ep.name, name);
    assert.ok(ep.channel.startsWith('desktop:'), ep.channel);
    assert.ok(ep.windows.length > 0, name);
    assert.ok(ep.modes.length > 0, name);
    if (ep.kind === 'call') assert.ok(ep.result, `${name} call endpoint defines a result schema`);
  }
});

test('remote mode omits local-only preload APIs and blocks pathForFile while keeping remote-allowed ones', () => {
  const remoteMac = desktopShellFor('darwin', false, '15.5.0', 'remote');
  assert.equal(remoteMac.mode, 'remote');
  assert.equal('onOpenFolders' in remoteMac, false);
  assert.equal('privacy' in remoteMac, false);
  assert.ok(remoteMac.titlebar);
  assert.ok(remoteMac.haptic);
  assert.ok(remoteMac.verifyUser);
  assert.ok(remoteMac.notifications);
  assert.ok(remoteMac.windows);
  assert.ok(remoteMac.browser);
  assert.ok(remoteMac.metrics);

  const file = new File([], 'local-file.txt');
  onDisk.set(file, '/Users/u/local-file.txt');
  assert.equal(remoteMac.pathForFile(file), '');
  assert.equal(desktopShellFor('darwin', false, '15.5.0', 'remote').windows!.auxiliary!('child').pathForFile(file), '');
  assert.equal(desktopShellFor('darwin', false, '15.5.0', 'local').pathForFile(file), '/Users/u/local-file.txt');
});

test('preload enforces contract parameter and event payload limits', async () => {
  // Nonces outside 20..128 base64url chars never cross IPC.
  invoked.length = 0;
  answers.set(channels.verifyProve, 'ab'.repeat(32));
  for (const bad of ['', 'short', 'n'.repeat(19), 'n'.repeat(129), 'bad nonce!'.padEnd(24, 'a')]) {
    assert.equal(await shell.verifyUser!.prove(bad), null, bad);
    assert.equal(await shell.verifyUser!.unlock(bad), null, bad);
    assert.equal(await shell.verifyUser!.enroll(bad), null, bad);
  }
  assert.deepEqual(invoked, []);

  // Screen coordinates beyond contract limits never cross IPC.
  assert.equal(await shell.windows!.isOverMain(CONTRACT_LIMITS.maxScreenCoord + 1, 0), false);
  assert.equal(await shell.windows!.isOverMain(0, -(CONTRACT_LIMITS.maxScreenCoord + 1)), false);
  assert.deepEqual(invoked, []);

  // Oversized or control-char event payloads are dropped.
  const cmds: string[] = [];
  const offCmd = shell.onCommand((c) => cmds.push(c));
  receive(channels.command, '');
  receive(channels.command, 'tab.new\n');
  receive(channels.command, 'a'.repeat(CONTRACT_LIMITS.maxCommandLen + 1));
  receive(channels.command, 'view.panel.files');
  offCmd();
  assert.deepEqual(cmds, ['view.panel.files']);

  const popups: unknown[] = [];
  const offPopup = shell.browser!.onPopupOpen!((p) => popups.push(p));
  receive(channels.browserPopupOpen, {
    viewId: 'local|p1',
    openerViewId: 'local|v1',
    url: `https://example.com/${'a'.repeat(CONTRACT_LIMITS.maxWebUrlLen)}`,
  });
  receive(channels.browserPopupOpen, {
    viewId: 'local|p1',
    openerViewId: 'local|v1',
    url: 'javascript:alert(1)',
  });
  receive(channels.browserPopupOpen, {
    viewId: 'local|p1',
    openerViewId: 'local|v1',
    url: 'https://example.com/ok',
  });
  offPopup();
  assert.deepEqual(popups, [{ viewId: 'local|p1', openerViewId: 'local|v1', url: 'https://example.com/ok' }]);

  const batches: OpenedFolders[] = [];
  const offFolders = shell.onOpenFolders!((b) => batches.push(b));
  receive(channels.openFolders, { folders: Array(CONTRACT_LIMITS.maxOpenFolders + 1).fill('/a'), skipped: 0 });
  receive(channels.openFolders, { folders: ['/' + 'a'.repeat(CONTRACT_LIMITS.maxFolderPathLen)], skipped: 0 });
  receive(channels.openFolders, { folders: ['/a'], skipped: 0, extra: true });
  receive(channels.openFolders, { folders: ['/ok'], skipped: 0 });
  offFolders();
  assert.deepEqual(batches, [{ folders: ['/ok'], skipped: 0 }]);
  sent.length = 0;
});

test('Step 2 native browser, profiles, and isolated VS Code preload bridges validate arguments and events', async () => {
  invoked.length = 0;
  sent.length = 0;
  answers.set(channels.browserCreate, { ok: true });
  answers.set(channels.browserDevtools, true);
  const catalog = { version: 1, apps: [], profiles: [{ id: 'work', name: 'Work', color: 'blue' }], rev: 1, digest: 'f'.repeat(64) };
  answers.set(channels.profilesCatalog, { ok: true, catalog });
  answers.set(channels.profilesDeletePartition, true);
  answers.set(channels.vscodeOpen, true);

  // Invalid browser view creation drops before IPC.
  assert.deepEqual(await shell.browser!.create!({ viewId: 'bad view', url: 'https://example.com' }), { ok: false, error: 'unavailable' });
  assert.deepEqual(await shell.browser!.create!({ viewId: 'local|v1', url: 'https://example.com', profile: '../evil' }), {
    ok: false,
    error: 'unavailable',
  });
  assert.deepEqual(await shell.browser!.create!({ viewId: 'local|v1', url: 'https://example.com', profile: 'work' }), { ok: true });
  assert.equal(await shell.browser!.devtools!('local|v1'), true);
  shell.browser!.place!({ viewId: 'local|v1', rect: { x: 1, y: 2, width: 300, height: 200 } });
  shell.browser!.place!({ viewId: 'local|v1', rect: null });
  shell.browser!.setShortcuts!(['cmd+l', 'ctrl+shift+p']);
  shell.browser!.setShortcuts!(Array(65).fill('cmd+l')); // exceeds 64 cap -> dropped

  assert.deepEqual(await shell.profiles!.catalog(), { ok: true, catalog });
  // A document that is not one drops before IPC.
  assert.deepEqual(await shell.profiles!.saveCatalog({ ...catalog, version: 2 } as never), { ok: false, error: 'unavailable' });
  assert.equal(await shell.profiles!.deletePartition!({ profileId: '../escape', removalId: 'a'.repeat(64) }), false);
  assert.equal(await shell.profiles!.deletePartition!({ profileId: 'work', removalId: 'a'.repeat(64) }), true);

  assert.equal(await shell.vscode!.open({ viewId: 'local|c1', machineId: 'local', folder: '/tmp' }), true);
  shell.vscode!.place({ viewId: 'local|c1', rect: { x: 0, y: 0, width: 400, height: 300 } });

  assert.deepEqual(
    invoked.map((i) => i.channel),
    [channels.browserCreate, channels.browserDevtools, channels.profilesCatalog, channels.profilesDeletePartition, channels.vscodeOpen],
  );
  assert.deepEqual(
    sent.map((s) => s.channel),
    [channels.browserPlace, channels.browserPlace, channels.browserSetShortcuts, channels.vscodePlace],
  );

  // Event decoders drop malformed payloads and deliver valid ones.
  const navs: unknown[] = [];
  const offNav = shell.browser!.onNavState!((n) => navs.push(n));
  receive(channels.browserNavState, {
    viewId: 'local|v1',
    url: 'https://example.com',
    title: 'Example',
    favicon: 'javascript:alert(1)',
    loading: false,
    canGoBack: false,
    canGoForward: false,
  });
  receive(channels.browserNavState, {
    viewId: 'local|v1',
    url: 'https://example.com',
    title: 'Example',
    favicon: 'data:image/png;base64,AA==',
    loading: false,
    canGoBack: true,
    canGoForward: false,
  });
  offNav();
  assert.equal(navs.length, 1);

  const codeFocus: unknown[] = [];
  const offCodeFocus = shell.vscode!.onFocus((f) => codeFocus.push(f));
  receive(channels.vscodeViewFocus, { viewId: 'local|c1', machineId: 'local' });
  receive(channels.vscodeViewFocus, { viewId: 'bad id', machineId: 'local' });
  offCodeFocus();
  assert.deepEqual(codeFocus, [{ viewId: 'local|c1', machineId: 'local' }]);
  invoked.length = 0;
  sent.length = 0;
});

test('windows.onPresence queries current state and validates shell presence snapshots in local and remote modes', () => {
  for (const s of [desktopShellFor('darwin', false, '15.5.0', 'local'), desktopShellFor('darwin', false, '15.5.0', 'remote')]) {
    sent.length = 0;
    const states: unknown[] = [];
    const off = s.windows!.onPresence!((st) => states.push(st));
    assert.deepEqual(sent, [{ channel: channels.presenceQuery, value: undefined }]);
    receive(channels.presenceState, { idleMs: -1, focused: true, screenLocked: false });
    receive(channels.presenceState, { idleMs: 0, focused: 'yes', screenLocked: false });
    receive(channels.presenceState, { idleMs: 0, focused: true, screenLocked: false, extra: 1 });
    receive(channels.presenceState, { idleMs: 1200, focused: true, screenLocked: false });
    receive(channels.presenceState, { idleMs: 0, focused: false, screenLocked: true });
    off();
    receive(channels.presenceState, { idleMs: 0, focused: true, screenLocked: false });
    assert.deepEqual(states, [
      { idleMs: 1200, focused: true, screenLocked: false },
      { idleMs: 0, focused: false, screenLocked: true },
    ]);
  }
  sent.length = 0;
});

test('desktopShell exposes generic plugin(id) bridge without hardcoded inspection key and validates params/results', async () => {
  assert.equal('inspection' in shell, false);
  const insp = shell.plugin!('inspection');
  assert.ok(insp);
  assert.equal(shell.plugin!('inspection'), insp, 'plugin(id) returns a stable bridge reference');
  assert.equal(shell.plugin!('unknown'), undefined);
  assert.equal(shell.plugin!('constructor'), undefined);
  // Inspection is main-window only: detached windows get undefined.
  assert.equal(desktopShellFor('darwin').windows!.auxiliary!('child').plugin!('inspection'), undefined);
  assert.ok(desktopShellFor('darwin', false, '15.5.0', 'remote').plugin!('inspection'));

  invoked.length = 0;
  sent.length = 0;
  answers.set('desktop:plugin:inspection:offer', true);
  assert.equal(await insp.call('offer'), true);
  answers.set('desktop:plugin:inspection:offer', { bogus: true });
  assert.equal(await insp.call('offer'), false, 'malformed reply falls back to endpoint fallback');

  // Invalid params drop before IPC and return endpoint fallback.
  invoked.length = 0;
  assert.deepEqual(await insp.call('allow', { machine: 'bad/id', workspace: 'ws1' }), { ok: false });
  assert.equal(await insp.call('undeclared'), undefined);
  assert.equal(await insp.call('stop'), undefined, 'send endpoint cannot be invoked via call');
  assert.deepEqual(invoked, []);

  answers.set('desktop:plugin:inspection:allow', { ok: true, grant: 1 });
  assert.deepEqual(await insp.call('allow', { machine: 'local', workspace: 'ws1' }), { ok: true, grant: 1 });
  assert.deepEqual(invoked, [{ channel: 'desktop:plugin:inspection:allow', args: [{ machine: 'local', workspace: 'ws1' }] }]);

  insp.send('stop', 'unexpected');
  insp.send('revoke', 0);
  insp.send('offer');
  insp.send('undeclared');
  assert.deepEqual(sent, []);
  insp.send('revoke', 1);
  insp.send('stop');
  assert.deepEqual(sent, [
    { channel: 'desktop:plugin:inspection:revoke', value: 1 },
    { channel: 'desktop:plugin:inspection:stop', value: undefined },
  ]);

  // Empty plugin registry exposes no plugin bridges; mode/platform restrictions filter per window.
  assert.equal(desktopShellFor('darwin', false, '15.5.0', 'local', {}).plugin!('inspection'), undefined);
  const macLocal: Record<string, EndpointSpec<unknown, unknown>> = {
    check: {
      name: 'maconly.check',
      channel: 'desktop:plugin:maconly:check',
      kind: 'call',
      windows: MAIN_ONLY,
      modes: LOCAL_ONLY,
      platforms: MAC_ONLY,
      params: voidSchema,
      result: booleanSchema,
      fallback: false,
    },
  };
  assert.ok(desktopShellFor('darwin', false, '15.5.0', 'local', { maconly: macLocal }).plugin!('maconly'));
  assert.equal(desktopShellFor('darwin', false, '15.5.0', 'remote', { maconly: macLocal }).plugin!('maconly'), undefined);
  assert.equal(desktopShellFor('linux', false, '6.8.0', 'local', { maconly: macLocal }).plugin!('maconly'), undefined);
  invoked.length = 0;
  sent.length = 0;
});

test('the opener routes commands and close replies to one child and forgets an answered request', async () => {
  const child = shell.windows!.auxiliary!('abc');
  const other = shell.windows!.auxiliary!('def');
  const commands: string[] = [];
  const offs = [
    child.onCommand((c) => commands.push(c)),
    other.onCommand(() => assert.fail()),
    shell.onCommand(() => assert.fail()),
    child.onCloseRequest(() => child.answerClose('stay')),
    other.onCloseRequest(() => assert.fail()),
  ];
  try {
    sent.length = invoked.length = 0;
    receive(channels.command, 'tab.close', [], 'detached:abc');
    assert.deepEqual(commands, ['tab.close']);
    receive(channels.closeRequest, 'close', [], 'detached:abc', 'once');
    assert.equal('setUnsaved' in child, false);
    assert.equal(child.windows?.openTab, undefined);
    assert.deepEqual(sent, [{ channel: channels.closeAnswer, value: 'stay', extra: [{ id: 'detached:abc', request: 'once' }] }]);
    await child.windows!.dock();
    assert.deepEqual(invoked, [{ channel: channels.windowDock, args: [undefined, { id: 'detached:abc', request: undefined }] }]);
    sent.length = 0;
    shell.windows!.ready!();
    child.windows!.ready!();
    assert.deepEqual(sent, [
      { channel: channels.windowReady, value: undefined },
      { channel: channels.windowReady, value: undefined, extra: [{ id: 'detached:abc', request: undefined }] },
    ]);
  } finally {
    for (const off of offs) off();
  }
});

test('initPreload skips inherited about:blank auxiliary popups without exposing bridges', () => {
  const prevChannels = exposed.desktopChannels;
  const prevShell = exposed.desktopShell;
  delete exposed.desktopChannels;
  delete exposed.desktopShell;
  try {
    assert.equal(initPreload({ origin: APP_ORIGIN, pathname: 'blank' }, true), false);
    assert.deepEqual(Object.keys(exposed), []);
  } finally {
    exposed.desktopChannels = prevChannels;
    exposed.desktopShell = prevShell;
  }
});
