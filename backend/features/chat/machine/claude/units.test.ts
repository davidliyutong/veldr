// The Claude Code adapter's parts on their own: prompts as Claude Code's
// content, the rules "allow for this session" sends, the kinds of
// permissions, Claude Code's own trust, the modes, and the cut of strings.
import { describe, expect, test } from 'bun:test';
import { mkdirSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import * as chat from '#shared/proto/chatproto/index.ts';
import { ChatProtoError, Code } from '#shared/proto/chatproto/index.ts';
import { chatMode, claudeMode, cut } from './config.ts';
import { claudeContent } from './content.ts';
import { SessionControls, type ControlsHost } from './controls.ts';
import { permissionKind, sessionRules } from './permissions.ts';
import { Run } from './run.ts';
import { isolateHome, tempDir } from './testing.ts';
import { MAX_GLOBAL_CONFIG, trustedByClaude } from './trust.ts';

isolateHome();

const codeOf = (f: () => unknown): string => {
  try {
    f();
    return 'no error';
  } catch (e) {
    return e instanceof ChatProtoError ? e.code : String(e);
  }
};

describe('content', () => {
  test("a prompt is Claude Code's content: the images first, one text block last, resource links as @ mentions", () => {
    const got = claudeContent(
      [
        { type: 'text', text: 'look at' },
        { type: 'resource_link', uri: 'file:///work/src/a.go', name: 'a.go' },
        { type: 'resource_link', uri: 'file:///elsewhere/my%20file.txt', name: 'f' },
        { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgo=' },
        { type: 'text', text: 'and say why' },
        { type: 'resource', resource: { uri: 'mem://x', text: 'notes' } },
      ],
      '/work',
    );
    expect(got).toEqual([
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' } },
      { type: 'text', text: 'look at @src/a.go @"/elsewhere/my file.txt" and say why\n\nnotes' },
    ]);
  });

  test('what is no prompt is refused', () => {
    const bad: Record<string, unknown> = {
      svg: { type: 'image', mimeType: 'image/svg+xml', data: 'PHN2Zz4=' },
      'not base64': { type: 'image', mimeType: 'image/png', data: '@@@' },
      'no data': { type: 'image', mimeType: 'image/png' },
      audio: { type: 'audio', mimeType: 'audio/wav', data: 'AAAA' },
      'no uri': { type: 'resource_link' },
      blob: { type: 'resource', resource: { uri: 'x', mimeType: 'application/pdf', blob: 'AAAA' } },
      empty: { type: 'text', text: '' },
      'no resource': { type: 'resource' },
      'no object': 'text',
    };
    for (const [name, b] of Object.entries(bad))
      expect(`${name}: ${codeOf(() => claudeContent([b], '/work'))}`).toBe(`${name}: ${Code.BadRequest}`);
  });
});

describe('permissions', () => {
  test('"allow for this session" sends only the addRules suggestions, their destination the session', () => {
    const in_ = [
      { type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'touch a' }], behavior: 'allow', destination: 'localSettings' },
      { type: 'addDirectories', directories: ['/work'], destination: 'session' },
      { type: 'setMode', mode: 'acceptEdits', destination: 'session' },
      { type: 'addRules', rules: [{ toolName: 'Bash' }], behavior: 'deny', destination: 'userSettings' },
      42,
    ];
    expect(sessionRules(in_)).toEqual([
      { type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'touch a' }], behavior: 'allow', destination: 'session' },
    ]);
    expect(sessionRules(in_.slice(1, 3))).toEqual([]);
    expect(sessionRules(undefined)).toEqual([]);
  });

  test('the kinds of permissions', () => {
    expect(
      Object.fromEntries(['Bash', 'KillShell', 'Write', 'NotebookEdit', 'mcp__x__y', 'WebFetch'].map((t) => [t, permissionKind(t)])),
    ).toEqual({
      Bash: chat.PermissionKind.Command,
      KillShell: chat.PermissionKind.Command,
      Write: chat.PermissionKind.File,
      NotebookEdit: chat.PermissionKind.File,
      mcp__x__y: chat.PermissionKind.MCP,
      WebFetch: chat.PermissionKind.Tool,
    });
  });
});

describe('modes', () => {
  test("Claude Code's permission modes and the chat's", () => {
    for (const m of [chat.Mode.Default, chat.Mode.AcceptEdits, chat.Mode.Plan, chat.Mode.Full]) {
      expect(chatMode(claudeMode(m))).toBe(m);
    }
    // Claude Code has no native Mode.Auto; falls back safely to default.
    expect(claudeMode(chat.Mode.Auto)).toBe('default');
    expect(claudeMode('')).toBe('default');
    for (const m of ['dontAsk', 'auto', '', 42]) expect(chatMode(m)).toBe('');
  });
});

test('cut keeps whole characters', () => {
  expect(cut('abc', 5)).toBe('abc');
  expect(cut('aéb', 2)).toBe('a');
  expect(cut('aéb', 3)).toBe('aé');
  expect(cut('😀😀', 5)).toBe('😀');
});

describe('trust', () => {
  test("a folder is Claude Code's trusted one when its configuration says the user accepted its trust dialog for it or one above it", async () => {
    // Claude Code names folders as getcwd has them: without links.
    const home = tempDir('cth');
    const work = join(home, 'src', 'proj', 'sub');
    mkdirSync(work, { recursive: true });
    const env = { HOME: home, PATH: '/usr/bin' };
    const logs: string[] = [];
    const trusts = (e: Record<string, string>, dir: string) => trustedByClaude(e, dir, (l) => logs.push(l));
    expect(await trusts(env, work)).toBe(false);
    const cfg = join(home, '.claude.json');
    const write = (file: string, s: string) => {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, s, { mode: 0o600 });
    };
    write(
      cfg,
      JSON.stringify({
        numStartups: 3,
        projects: {
          [join(home, 'src', 'proj')]: { hasTrustDialogAccepted: true, allowedTools: [] },
          [work]: { hasTrustDialogAccepted: false },
        },
      }),
    );
    expect(await trusts(env, work)).toBe(true);
    expect(await trusts(env, join(home, 'src', 'proj'))).toBe(true);
    expect(await trusts(env, join(home, 'src'))).toBe(false);
    expect(await trusts(env, home)).toBe(false);
    // The folder by another name (a link) is the same folder.
    const link = join(tempDir('ctl'), 'link');
    symlinkSync(work, link);
    expect(await trusts(env, link)).toBe(true);
    write(cfg, '{"projects":');
    expect(await trusts(env, work)).toBe(false);
    expect(logs.join('\n')).toContain('is no configuration');
    writeFileSync(cfg, '');
    truncateSync(cfg, MAX_GLOBAL_CONFIG + 1);
    expect(await trusts(env, work)).toBe(false);
    expect(logs.join('\n')).toContain('not read');
    rmSync(cfg);
    mkdirSync(cfg);
    expect(await trusts(env, work)).toBe(false);
    rmSync(cfg, { recursive: true });

    // CLAUDE_CONFIG_DIR's configuration, not the home's.
    const trusted = JSON.stringify({ projects: { [work]: { hasTrustDialogAccepted: true } } });
    write(cfg, trusted);
    const dir = tempDir('ctc');
    const withDir = { ...env, CLAUDE_CONFIG_DIR: dir };
    expect(await trusts(withDir, work)).toBe(false);
    write(join(dir, '.claude.json'), trusted);
    expect(await trusts(withDir, work)).toBe(true);
    // A legacy configuration first.
    write(join(dir, '.config.json'), '{"projects":{}}');
    expect(await trusts(withDir, work)).toBe(false);
    // Nothing written.
    expect(await Bun.file(cfg).text()).toBe(trusted);
  });
});

describe('controls 1M model resolution', () => {
  test('never emits default[1m], honors resolved default model, and applies [1m] on mid-session setModel', async () => {
    const setModels: Array<string | undefined> = [];
    const reports: Array<readonly chat.HarnessAppliedItem[] | undefined> = [];
    const chatState: chat.Chat = {
      id: chat.newChatID(),
      kind: 'claude',
      title: 't',
      cwd: '/w',
      state: chat.State.Idle,
      status: chat.Status.Idle,
      created: '2026-01-01T00:00:00Z',
      updated: '2026-01-01T00:00:00Z',
      seq: 0,
      seen: 0,
      sessionId: '',
      capabilities: {
        images: false,
        compact: false,
        queue: false,
        plan: false,
        questions: false,
        effort: false,
        model: false,
        cancelQueued: false,
      },
      appliedReport: [{ feature: 'context_window', status: 'unsupported', detail: 'model_default_pending' }],
    };
    const fakeRun = new Run();
    const fakeQuery = {
      setModel: async (m?: string) => {
        setModels.push(m);
      },
      applyFlagSettings: async () => {},
    };
    const makeControls = (startOptions: chat.Options, contextWindowTokens = 1_000_000) => {
      const host: ControlsHost = {
        startOptions,
        contextWindowTokens,
        log: () => {},
        isClosed: () => false,
        launchedFull: () => false,
        current: () => fakeRun,
        call: async (_r, _what, f) => f(fakeQuery as never),
        update: (fn) => {
          fn(chatState);
          reports.push(chatState.appliedReport);
        },
        restartFull: async () => {},
      };
      return new SessionControls(host, startOptions);
    };

    // 1. Explicit 'default' with empty resolved NEVER emits 'default[1m]'.
    const c1 = makeControls({ model: 'default' });
    c1.prepareLaunchModel();
    await c1.applyInitModelAndEffort(
      fakeRun,
      {
        models: [
          { value: 'default', displayName: 'Default' },
          { value: 'sonnet', displayName: 'Sonnet 4.6' },
        ],
      },
      new AbortController().signal,
    );
    expect(setModels).not.toContain('default[1m]');

    // 2. Unset model with concrete resolved default ('claude-opus-4-6') promotes that default (not sonnet[1m]) to 'claude-opus-4-6[1m]'.
    setModels.length = 0;
    const c2 = makeControls({});
    c2.prepareLaunchModel();
    await c2.applyInitModelAndEffort(
      fakeRun,
      {
        models: [
          { value: 'default', resolvedModel: 'claude-opus-4-6', displayName: 'Default (Opus 4.6)' },
          { value: 'claude-sonnet-4-6', displayName: 'Sonnet 4.6' },
          { value: 'claude-haiku-4-5', displayName: 'Haiku 4.5' },
        ],
      },
      new AbortController().signal,
    );
    expect(setModels).toEqual(['claude-opus-4-6[1m]']);
    expect(chatState.appliedReport?.find((i) => i.feature === 'context_window')).toEqual({
      feature: 'context_window',
      status: 'native',
      detail: 'claude-opus-4-6[1m]',
    });

    // 3. Mid-session setModel applies [1m] for 1M-capable models and updates appliedReport.
    setModels.length = 0;
    await c2.setConfig('model', 'claude-sonnet-4-6', new AbortController().signal);
    expect(setModels).toEqual(['claude-sonnet-4-6[1m]']);
    expect(chatState.appliedReport?.find((i) => i.feature === 'context_window')).toEqual({
      feature: 'context_window',
      status: 'native',
      detail: 'claude-sonnet-4-6[1m]',
    });

    // 4. Mid-session setModel to non-1M model omits [1m] and marks context_window unsupported.
    setModels.length = 0;
    await c2.setConfig('model', 'claude-haiku-4-5', new AbortController().signal);
    expect(setModels).toEqual(['claude-haiku-4-5']);
    expect(chatState.appliedReport?.find((i) => i.feature === 'context_window')).toEqual({
      feature: 'context_window',
      status: 'unsupported',
      detail: 'model_no_1m_variant',
    });
  });
});
