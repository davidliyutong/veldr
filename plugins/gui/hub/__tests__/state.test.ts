import { describe, expect, test } from 'bun:test';
import { GUIDisplay, type GUICommand, type GUIStatus } from '../../../../backend/shared/proto/agentproto/index.ts';
import { discard } from '../../../../backend/shared/lib/log.ts';
import { noAudit } from '../../../../backend/kernel/audit.ts';
import { sshSpec, localSpec, testMachines } from '../../../../backend/kernel/testing.ts';
import { decide, exportCommand, typeExport } from '../enable.ts';
import { Manager } from '../manager.ts';
import { plan, retryDelay, wantGPU } from '../plan.ts';
import { Phase, startArgs, type PhaseName } from '../state.ts';
import { testSettings } from '../../tests/fixtures/testing.ts';
import { DEFAULT_TIMING } from '../timing.ts';
import { marshalCommand, parseCodecs, parseViewerCommand, sharedCodecs } from '../../shared/wire.ts';

const machines = () => testMachines([localSpec(), sshSpec('m1'), sshSpec('a'), sshSpec('b')]);

function manager(flags: Record<string, string> = {}, s = testSettings(flags)) {
  const ms = machines();
  const mgr = new Manager({ machines: ms, settings: s, audit: noAudit, logger: discard, publish: () => {} });
  /** Gives machine id a display in phase with status. */
  const set = (id: string, status: GUIStatus, phase: PhaseName) => {
    const d = mgr.display(ms.get(id)!);
    d.status = status;
    d.phase = phase;
    return d;
  };
  return { mgr, ms, settings: s, set, m: (id: string) => ms.get(id)! };
}

describe('pane environment', () => {
  // Panes get the display, and VirtualGL as configured, only while the
  // display is usable and never on the local machine.
  test('the display while ready', () => {
    const status: GUIStatus = {
      supported: true,
      running: true,
      display: ':20',
      xauthority: '/h/.x/run/xauth',
      gpu: true,
      vgl_preload: '/usr/lib/libdlfaker.so:/usr/lib/libvglfaker.so',
    };
    const t = manager();
    t.set('m1', status, Phase.Ready);
    expect(t.mgr.paneEnv(t.m('m1'))).toEqual({ DISPLAY: ':20', XAUTHORITY: status.xauthority!, VGL_DISPLAY: 'egl0' });
    t.set('local', status, Phase.Ready);
    expect(t.mgr.paneEnv(t.m('local'))).toBeUndefined();
    t.set('m1', status, Phase.Unavailable);
    expect(t.mgr.paneEnv(t.m('m1'))).toBeUndefined();
    t.set('m1', status, Phase.Starting);
    expect(t.mgr.paneEnv(t.m('m1'))).toBeUndefined();

    const all = manager({ 'gui-gpu': 'all' });
    all.set('m1', status, Phase.Ready);
    expect(all.mgr.paneEnv(all.m('m1'))).toMatchObject({ LD_PRELOAD: status.vgl_preload!, VGL_ISACTIVE: '1' });
    const off = manager({ gui: 'off' });
    off.set('m1', status, Phase.Ready);
    expect(off.mgr.paneEnv(off.m('m1'))).toBeUndefined();
  });

  // A machine's own value decides; machines without one follow the
  // global.
  test('per machine', async () => {
    const t = manager();
    const status: GUIStatus = {
      supported: true,
      running: true,
      display: ':20',
      xauthority: '/x',
      gpu: true,
      vgl_preload: '/l/a.so:/l/b.so',
    };
    t.set('a', status, Phase.Ready);
    t.set('b', status, Phase.Ready);
    t.settings.set('gui.enabled', 'a', false);
    t.settings.set('gui.gpu', 'b', 'all');
    expect(t.mgr.paneEnv(t.m('a'))).toBeUndefined();
    expect(t.mgr.paneEnv(t.m('b'))?.LD_PRELOAD).toBe(status.vgl_preload!);
    t.settings.reset('gui.enabled', 'a');
    expect(t.mgr.paneEnv(t.m('a'))).toEqual({ DISPLAY: ':20', XAUTHORITY: '/x', VGL_DISPLAY: 'egl0' });

    const shells = { all: () => [], shell: async () => ({ pid: 0, idle: false }), send: async () => {} };
    t.set('a', status, Phase.Starting);
    await expect(t.mgr.enable(t.m('a'), shells, [], AbortSignal.timeout(1000))).rejects.toMatchObject({ code: 'not_ready', status: 409 });
    t.settings.set('gui.enabled', 'a', false);
    await expect(t.mgr.enable(t.m('a'), shells, [], AbortSignal.timeout(1000))).rejects.toMatchObject({ code: 'off', status: 409 });
  });

  // On a machine with several NVIDIA GPUs pages are told which one windows
  // of Vulkan programs come from. With the setting on and the library
  // installed, panes get it with the table of GPUs, before VirtualGL's
  // libraries; on the GPU display VirtualGL is not preloaded.
  test('GPUs', () => {
    const status = (): GUIStatus => ({
      supported: true,
      display: ':20',
      xauthority: '/h/.x/run/xauth',
      running: true,
      kind: GUIDisplay.Xvfb,
      gpu: true,
      vgl_preload: '/usr/lib/libdlfaker.so:/usr/lib/libvglfaker.so',
      pick: '/h/.x/gpupick/0123/gpupick.so',
      gpus: [
        { index: 0, minor: 1, uuid: 'GPU-70987003', model: 'A' },
        { index: 1, minor: 0, uuid: 'GPU-dd0ff3fe', model: 'A' },
      ],
    });
    const gpus = [
      { index: 0, uuid: 'GPU-70987003', minor: 1, model: 'A' },
      { index: 1, uuid: 'GPU-dd0ff3fe', minor: 0, model: 'A' },
    ];
    const off = manager();
    off.set('m1', status(), Phase.Ready);
    expect(off.mgr.states()).toEqual([{ m: 'm1', phase: 'ready', gpu: true, display: 'xvfb', vulkan_gpu: 1, gpus, windows: [] }]);
    expect(off.mgr.paneEnv(off.m('m1'))).toEqual({ DISPLAY: ':20', XAUTHORITY: '/h/.x/run/xauth', VGL_DISPLAY: 'egl0' });

    const on = manager({ 'gui-gpu-pick': 'true' });
    on.set('m1', status(), Phase.Ready);
    expect(on.mgr.states()[0].pick).toBe(true);
    expect(on.mgr.paneEnv(on.m('m1'))).toEqual({
      DISPLAY: ':20',
      XAUTHORITY: '/h/.x/run/xauth',
      LD_PRELOAD: '/h/.x/gpupick/0123/gpupick.so',
      GPUPICK_TABLE: 'GPU-70987003=1,GPU-dd0ff3fe=0',
      VGL_DISPLAY: 'egl0',
    });
    // The GPU display draws with one of them; GPUs of two models.
    const gpu = status();
    gpu.kind = GUIDisplay.Xwayland;
    gpu.display_minor = 0;
    gpu.gpus![1].model = 'B';
    on.set('m1', gpu, Phase.Ready);
    expect(on.mgr.states()[0].display).toBe('xwayland');
    expect(on.mgr.paneEnv(on.m('m1'))).toMatchObject({ GPUPICK_DISPLAY: '0', GPUPICK_MIXED: '1' });
    // Not without the library, nor with a single GPU.
    on.set('m1', { ...status(), pick: undefined }, Phase.Ready);
    expect(on.mgr.states()[0].pick).toBeUndefined();
    expect(on.mgr.paneEnv(on.m('m1'))).toEqual({ DISPLAY: ':20', XAUTHORITY: '/h/.x/run/xauth', VGL_DISPLAY: 'egl0' });
    const one = status();
    one.gpus = one.gpus!.slice(0, 1);
    on.set('m1', one, Phase.Ready);
    expect(on.mgr.states()[0]).toEqual({ m: 'm1', phase: 'ready', gpu: true, display: 'xvfb', gpus: gpus.slice(0, 1), windows: [] });
    expect(on.mgr.paneEnv(on.m('m1'))?.LD_PRELOAD).toBeUndefined();

    // With every program under VirtualGL: both libraries, gpupick first.
    const all = manager({ 'gui-gpu-pick': 'true', 'gui-gpu': 'all' });
    all.set('m1', status(), Phase.Ready);
    expect(all.mgr.paneEnv(all.m('m1'))).toMatchObject({
      LD_PRELOAD: '/h/.x/gpupick/0123/gpupick.so:/usr/lib/libdlfaker.so:/usr/lib/libvglfaker.so',
      VGL_ISACTIVE: '1',
    });
    all.set('m1', gpu, Phase.Ready);
    const env = all.mgr.paneEnv(all.m('m1'))!;
    expect(env).toMatchObject({ LD_PRELOAD: '/h/.x/gpupick/0123/gpupick.so', VGL_DISPLAY: 'egl0' });
    expect(env.VGL_ISACTIVE).toBeUndefined();
  });

  // A GPU chosen for the machine (gui.gpuChoice) or for one pane: programs
  // that name no GPU get it (gpupick's default, without gui.gpuPick),
  // VirtualGL renders on its DRI device, and Vulkan windows come from it.
  test('a GPU chosen', () => {
    const status: GUIStatus = {
      supported: true,
      display: ':20',
      xauthority: '/x',
      running: true,
      kind: GUIDisplay.Xwayland,
      gpu: true,
      pick: '/p/gpupick.so',
      display_gpu: 'GPU-dd0ff3fe',
      gpus: [
        { index: 0, minor: 1, uuid: 'GPU-70987003', model: 'A', card: '/dev/dri/card2' },
        { index: 1, minor: 0, uuid: 'GPU-dd0ff3fe', model: 'A', card: '/dev/dri/card1' },
      ],
    };
    const t = manager();
    t.settings.set('gui.gpuChoice', 'm1', 'GPU-70987003');
    t.set('m1', status, Phase.Ready);
    expect(t.mgr.paneEnv(t.m('m1'))).toEqual({
      DISPLAY: ':20',
      XAUTHORITY: '/x',
      LD_PRELOAD: '/p/gpupick.so',
      GPUPICK_TABLE: 'GPU-70987003=1,GPU-dd0ff3fe=0',
      GPUPICK_DEFAULT: 'GPU-70987003',
      VGL_DISPLAY: '/dev/dri/card2',
    });
    expect(t.mgr.states()[0]).toMatchObject({ vulkan_gpu: 0, pick: true, display_gpu: 'GPU-dd0ff3fe' });
    // A pane asked for another one.
    expect(t.mgr.paneEnv(t.m('m1'), { gpu: 'GPU-dd0ff3fe' })).toMatchObject({
      GPUPICK_DEFAULT: 'GPU-dd0ff3fe',
      VGL_DISPLAY: '/dev/dri/card1',
    });
    // A UUID the machine has not is no choice.
    expect(t.mgr.paneEnv(t.m('m1'), { gpu: 'GPU-ffffffff' })).toMatchObject({ GPUPICK_DEFAULT: 'GPU-70987003' });
    // The setting takes only auto or a UUID.
    expect(() => t.settings.set('gui.gpuChoice', 'm1', '0')).toThrow();
  });

  // Overrides for now: paused (no display for new panes), no GPU (the
  // display only), GPUs blocked (gpupick hides them from programs that
  // name none; a chosen GPU that is blocked falls back to auto, noted).
  test('overrides', () => {
    const status: GUIStatus = {
      supported: true,
      display: ':20',
      xauthority: '/x',
      running: true,
      kind: GUIDisplay.Xvfb,
      gpu: true,
      pick: '/p/gpupick.so',
      gpus: [
        { index: 0, minor: 0, uuid: 'GPU-70987003', model: 'A' },
        { index: 1, minor: 1, uuid: 'GPU-dd0ff3fe', model: 'A' },
      ],
    };
    const t = manager();
    t.set('m1', status, Phase.Ready);
    t.settings.set('gui.gpuChoice', 'm1', 'GPU-70987003');
    t.mgr.setOverrides(t.m('m1'), { blockedGPUs: ['GPU-70987003'] });
    expect(t.mgr.paneEnv(t.m('m1'))).toMatchObject({ GPUPICK_BLOCK: 'GPU-70987003', VGL_DISPLAY: 'egl0' });
    expect(t.mgr.paneEnv(t.m('m1'))?.GPUPICK_DEFAULT).toBeUndefined();
    expect(t.mgr.states()[0]).toMatchObject({ choice_blocked: 'GPU-70987003', overrides: { blocked: ['GPU-70987003'] }, vulkan_gpu: 1 });
    t.mgr.setOverrides(t.m('m1'), { noGPU: true });
    expect(t.mgr.paneEnv(t.m('m1'))).toEqual({ DISPLAY: ':20', XAUTHORITY: '/x' });
    expect(t.mgr.states()[0].overrides).toEqual({ no_gpu: true, blocked: ['GPU-70987003'] });
    t.mgr.setOverrides(t.m('m1'), { paused: true });
    expect(t.mgr.paneEnv(t.m('m1'))).toBeUndefined();
    expect(t.mgr.states()[0]).toMatchObject({ phase: 'paused', overrides: { paused: true } });
    // Restored: as the settings say.
    t.mgr.setOverrides(t.m('m1'), { paused: false, noGPU: false, blockedGPUs: [] });
    expect(t.mgr.states()[0].overrides).toBeUndefined();
    expect(startArgs('auto', 'GPU-70987003', { paused: false, noGPU: true, blocked: ['GPU-70987003', 'GPU-dd0ff3fe'] })).toEqual([
      'xvfb',
      'auto',
      'GPU-70987003,GPU-dd0ff3fe',
    ]);
  });
});

describe('states', () => {
  // The phase is starting before any; an error and the display's kind
  // show; machines come sorted.
  test('shape', () => {
    const t = manager();
    t.mgr.display(t.m('m1'));
    const d = t.set('a', { supported: true, running: true, kind: 'xvfb' }, Phase.Error);
    d.err = 'agent gui: no Xvfb';
    expect(t.mgr.states()).toEqual([
      { m: 'a', phase: 'error', error: 'agent gui: no Xvfb', windows: [] },
      { m: 'm1', phase: 'starting', windows: [] },
    ]);
    expect(JSON.stringify(t.mgr.states()[0])).toBe('{"m":"a","phase":"error","error":"agent gui: no Xvfb","windows":[]}');
  });
});

// The GPU display is started where the machine can run it and the setting
// does not say xvfb; a display of the other kind is started anew (the
// agent replaces it while no program uses it).
test('plan', () => {
  const xvfb = GUIDisplay.Xvfb;
  const xwl = GUIDisplay.Xwayland;
  const auto = GUIDisplay.Auto;
  const s = (st: Partial<GUIStatus>): GUIStatus => ({ supported: false, running: false, ...st });
  const cases: Array<[GUIStatus, string, string, string]> = [
    [s({}), auto, '', Phase.Unsupported],
    [s({ supported: true }), auto, '', Phase.Unavailable],
    [s({ supported: true, installable: true }), auto, 'install start', ''],
    [s({ supported: true, xvfb: '/usr/bin/Xvfb' }), auto, 'start', ''],
    // The GPU display needs no Xvfb; with xvfb asked for it is not used.
    [s({ supported: true, gpu_display: true }), auto, 'start', ''],
    [s({ supported: true, gpu_display: true }), xvfb, '', Phase.Unavailable],
    [s({ supported: true, gpu_display: true, installable: true }), xvfb, 'install start', ''],
    // A display that runs: attached when it is of the kind wanted, or of
    // an agent that names none; started anew otherwise.
    [s({ supported: true, running: true, kind: xwl, gpu_display: true }), auto, '', ''],
    [s({ supported: true, running: true, kind: xvfb, gpu_display: true }), auto, 'start', ''],
    [s({ supported: true, running: true, kind: xwl, gpu_display: true }), xvfb, 'start', ''],
    [s({ supported: true, running: true, kind: xvfb, gpu_display: true }), xvfb, '', ''],
    [s({ supported: true, running: true, kind: xvfb }), auto, '', ''],
    [s({ supported: true, running: true, gpu_display: true }), auto, '', ''],
  ];
  for (const [st, asked, actions, stop] of cases) {
    const got = plan(st, [asked]);
    expect([JSON.stringify(st), asked, got.actions.join(' '), got.stop]).toEqual([JSON.stringify(st), asked, actions, stop]);
  }
  // The GPU display on another GPU than the one chosen (or, auto, the
  // lowest minor not blocked) is started anew.
  const gpus = [
    { index: 0, minor: 1, uuid: 'GPU-70987003' },
    { index: 1, minor: 0, uuid: 'GPU-dd0ff3fe' },
  ];
  const on = (display_gpu: string): GUIStatus => s({ supported: true, running: true, kind: xwl, gpu_display: true, gpus, display_gpu });
  expect(plan(on('GPU-dd0ff3fe'), [auto]).actions).toEqual([]);
  expect(plan(on('GPU-dd0ff3fe'), [auto, 'GPU-70987003']).actions).toEqual(['start']);
  expect(plan(on('GPU-70987003'), [auto, 'GPU-70987003']).actions).toEqual([]);
  expect(plan(on('GPU-dd0ff3fe'), [auto, 'auto', 'GPU-dd0ff3fe']).actions).toEqual(['start']);
  expect(wantGPU(on(''), 'GPU-ffffffff', [])).toBe('GPU-dd0ff3fe');
});

test('retry delay', () => {
  expect([retryDelay(0, DEFAULT_TIMING), retryDelay(1, DEFAULT_TIMING)]).toEqual([5000, 10_000]);
  expect([retryDelay(6, DEFAULT_TIMING), retryDelay(100, DEFAULT_TIMING)]).toEqual([300_000, 300_000]);
});

describe('enable', () => {
  // Values are single-quoted for the shell, whatever they contain.
  test('export command', () => {
    expect(exportCommand({ XAUTHORITY: "/home/o'neil/.x/run/xauth", DISPLAY: ':20' })).toBe(
      ` export DISPLAY=':20' XAUTHORITY='/home/o'\\''neil/.x/run/xauth'`,
    );
  });

  // Only known shells waiting at their prompt are typed into.
  test('decide', () => {
    const shell = { pid: 10, comm: 'zsh' };
    const cases: Array<[Parameters<typeof decide>[0], boolean, boolean, string]> = [
      [shell, true, false, 'type'],
      [shell, false, false, 'busy'],
      [{ pid: 10, comm: 'python3' }, true, false, 'busy'], // exec python
      [{ pid: 10, comm: 'claude' }, true, false, 'busy'],
      [{ pid: 10, comm: 'tcsh' }, true, false, 'busy'], // no export
      [undefined, true, false, 'busy'],
      [{ pid: 10, comm: 'bash', display: true }, false, false, 'already'],
      [shell, true, true, 'already'],
    ];
    for (const [p, idle, typed, want] of cases) expect<unknown[]>([p, idle, typed, decide(p, idle, typed)]).toEqual([p, idle, typed, want]);
  });

  // Ctrl-C goes first, on its own, then the command with Enter; a failed
  // interrupt types nothing.
  test('type export', async () => {
    const sent: string[] = [];
    await typeExport(async (s) => void sent.push(s), " export DISPLAY=':20'", 1);
    expect(sent).toEqual(['\x03', " export DISPLAY=':20'\r"]);
    sent.length = 0;
    const failing = async (s: string) => {
      sent.push(s);
      throw new Error('gone');
    };
    await expect(typeExport(failing, 'x', 1)).rejects.toThrow('gone');
    expect(sent).toEqual(['\x03']);
  });
});

describe('wire', () => {
  // Browsers name the video streams they decode; anything else is dropped.
  test('video codecs parameter', () => {
    const cases: Record<string, string> = {
      '': '',
      'avc1,vp8': 'avc1,vp8',
      'vp8,vp8,AVC1,../x,a b': 'vp8',
      'a,b,c,d,e': 'a,b,c,d',
      averyverylongcodecname: '',
    };
    for (const [q, want] of Object.entries(cases)) expect([q, parseCodecs(q).join(',')]).toEqual([q, want]);
  });

  test('shared codecs', () => {
    expect(sharedCodecs([['vp8', 'avc1'], ['vp8']])).toEqual(['vp8']);
    expect(sharedCodecs([['zz', 'vp8', 'av01', 'avc1']])).toEqual(['avc1', 'vp8', 'av01', 'zz']);
    expect(sharedCodecs([])).toEqual([]);
  });

  // A command is one JSON object of its set members.
  test('commands', () => {
    const cases: GUICommand[] = [
      { cmd: 'control', id: 0 },
      { cmd: 'watch', id: 7, codecs: [] },
      { cmd: 'key', id: 7, keycode: 38, down: false, x: 0 },
      { cmd: 'key', id: 7, keycode: 38, down: true, capsLock: true },
      { cmd: 'text', id: 7, text: 'é', mode: 'paste' },
    ];
    for (const c of cases) expect(JSON.parse(marshalCommand(c))).toEqual(c);
    expect(marshalCommand({ cmd: 'clipboard', id: 7, text: undefined })).toBe('{"cmd":"clipboard","id":7}');
  });

  // A browser window's message keeps the fields of a command; anything
  // that is not one is ignored.
  test('viewer commands', () => {
    expect(parseViewerCommand('{"cmd":"pointer","x":3,"y":4,"extra":1}')).toEqual({ cmd: 'pointer', id: 0, x: 3, y: 4 });
    expect(parseViewerCommand('{"cmd":"ack","seq":4294967295}')).toEqual({ cmd: 'ack', id: 0, seq: 4294967295 });
    expect(parseViewerCommand('{"cmd":"key","keycode":38,"down":true,"capsLock":false}')).toEqual({
      cmd: 'key',
      id: 0,
      keycode: 38,
      down: true,
      capsLock: false,
    });
    for (const bad of [
      '[]',
      '"x"',
      'null',
      '{"cmd":3}',
      '{"seq":-1}',
      '{"x":1.5}',
      '{"down":"yes"}',
      '{"capsLock":1}',
      '{"codecs":null}',
      'not json',
    ])
      expect([bad, parseViewerCommand(bad)]).toEqual([bad, undefined]);
  });
});
