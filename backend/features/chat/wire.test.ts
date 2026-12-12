import { describe, expect, test } from 'bun:test';
import * as chat from '#shared/proto/chatproto/index.ts';
import { Settings } from '#kernel/config/settings/index.ts';
import * as webConv from '../../../web/src/conversation/model/types.ts';
import * as webProto from '../../../web/src/plugins/chat/protocol.ts';
import { auditText, MAX_AUDIT } from './audit.ts';
import { statusOf } from './errors.ts';
import { NOT_RUNNING } from './protocol.ts';
import { validCwd } from './routes.ts';
import { hostSettings, isHostSettingKey, settings } from './settings.ts';
import {
  ack,
  attached,
  clientMessage,
  COMMAND_OPS,
  commandLine,
  HubCode,
  detached,
  eventPrefix,
  MAX_CLIENT_MESSAGE,
  MAX_PAGE_ID,
  MAX_SUBS,
  MAX_SUBS_PER_MACHINE,
  stateOf,
  type StatesData,
  type StatesSnapshot,
} from './wire.ts';

describe('wire', () => {
  // The WebSocket's messages as the page reads and writes them
  // (web/src/plugins/chat/protocol.ts).
  test('messages', () => {
    expect(attached('s1', { id: 'c1' }, 1)).toBe('{"t":"attached","sub":"s1","chat":{"id":"c1"},"first":1}');
    expect(attached('s1', { id: 'c1' }, 1, { replayFrom: 10, replayTo: 20, hasLater: true })).toBe(
      '{"t":"attached","sub":"s1","chat":{"id":"c1"},"first":1,"replayFrom":10,"replayTo":20,"hasLater":true}',
    );
    expect(attached('s1', undefined, 0)).toBe('{"t":"attached","sub":"s1"}');
    expect(eventPrefix('s1') + '{"seq":3,"t":"turn","state":"start"}}').toBe(
      '{"t":"event","sub":"s1","ev":{"seq":3,"t":"turn","state":"start"}}',
    );
    expect(detached('s1', { code: HubCode.Offline, message: 'm' })).toBe(
      '{"t":"detached","sub":"s1","error":{"code":"offline","message":"m"}}',
    );
    expect(ack('k1')).toBe('{"t":"ack","id":"k1"}');
    expect(ack('k1', { code: HubCode.Forbidden, message: 'm' })).toBe('{"t":"ack","id":"k1","error":{"code":"forbidden","message":"m"}}');
    const st = stateOf({
      id: 'c1',
      kind: 'claude',
      title: '',
      cwd: '',
      state: 'working',
      status: 'working',
      updated: '2026-01-02T03:04:05Z',
      seq: 0,
      sessionId: '',
    });
    expect(JSON.stringify({ t: 'states', states: [st], full: true, rev: 4 })).toBe(
      '{"t":"states","states":[{"id":"c1","kind":"claude","title":"","cwd":"","state":"working","status":"working","updated":"2026-01-02T03:04:05Z","seq":0,"sessionId":""}],"full":true,"rev":4}',
    );
    // A side chat's state keeps whose it is, through the hub's reading of it.
    expect(JSON.stringify(stateOf({ ...st, sideOf: 'c2' }))).toEndWith('"sessionId":"","sideOf":"c2"}');
    expect(MAX_CLIENT_MESSAGE).toBeGreaterThan(chat.MAX_PROMPT);
    expect([MAX_SUBS, MAX_SUBS_PER_MACHINE, MAX_PAGE_ID]).toEqual([64, 32, 64]);
  });

  // A page's message with members of other types is none; a command keeps
  // chatproto's members only, those that are empty left out, under the
  // hub's id.
  test('a page message', () => {
    const m = clientMessage.parse({ op: 'command', id: 'p1', m: 'gpu', chat: 'c1', cmd: { op: 'cancel', id: 'x', extra: 1, title: null } });
    expect(m).toMatchObject({ op: 'command', id: 'p1', m: 'gpu', chat: 'c1', sub: '', from: 0 });
    expect(commandLine(m.cmd!, 'k1')).toBe('{"op":"cancel","id":"k1"}\n');
    // Empty answers ({}) on CommandOp.Answer is preserved for all-optional questions.
    const emptyAns = clientMessage.parse({
      op: 'command',
      id: 'p2',
      m: 'gpu',
      chat: 'c1',
      cmd: { op: chat.CommandOp.Answer, id: 'x', request: 'q1', answers: {} },
    });
    expect(commandLine(emptyAns.cmd!, 'k2')).toBe('{"op":"answer","id":"k2","request":"q1","answers":{}}\n');
    const p = clientMessage.parse({
      op: 'command',
      cmd: {
        op: 'permission',
        request: 'r',
        option: 'o',
        cancelled: false,
        answers: { a: ['x'] },
        content: [{ type: 'text', text: 'hi' }],
      },
    }).cmd!;
    expect(commandLine(p, 'k2')).toBe(
      '{"op":"permission","id":"k2","content":[{"type":"text","text":"hi"}],"request":"r","option":"o","answers":{"a":["x"]}}\n',
    );
    expect(clientMessage.parse({ op: 'attach', sub: 's1', m: 'gpu', chat: 'c1', tail: 300, around: 50 })).toMatchObject({
      op: 'attach',
      sub: 's1',
      m: 'gpu',
      chat: 'c1',
      tail: 300,
      around: 50,
    });
    for (const bad of [
      { op: 1 },
      { op: 'attach', from: -1 },
      { op: 'attach', from: 1.5 },
      { op: 'attach', tail: -1 },
      { op: 'attach', around: -5 },
      { op: 'command', cmd: { op: 'x', cancelled: 'yes' } },
    ])
      expect(clientMessage.safeParse(bad).success).toBe(false);
  });

  // The statuses of the codes the routes answer with.
  test('statuses', () => {
    const want: Record<string, number> = {
      [chat.Code.UnknownChat]: 404,
      [chat.Code.Busy]: 409,
      [chat.Code.TooMany]: 409,
      [chat.Code.BadRequest]: 400,
      [chat.Code.StartFailed]: 502,
      [chat.Code.Unsupported]: 422,
      [chat.Code.NotAllowed]: 403,
      [chat.Code.Sleeping]: 409,
      [chat.Code.TooLarge]: 413,
      [NOT_RUNNING]: 409,
      upgrading: 503,
      no_terminal_core: 503,
      [chat.Code.UnsafeFolder]: 403,
      forbidden: 403,
      offline: 409,
      timeout: 504,
      transport: 502,
      '': 200,
    };
    for (const [code, status] of Object.entries(want)) expect([code, statusOf(code)]).toEqual([code, status]);
  });

  test('paths and audit values', () => {
    for (const ok of ['/', '/w', '/w/x', '/a.b/c..d']) expect([ok, validCwd(ok)]).toEqual([ok, true]);
    for (const bad of ['', 'w', '/w/', '//w', '/w/../x', '/./w', '/w/.', '/w\0', '/' + 'x'.repeat(4096)])
      expect([bad, validCwd(bad)]).toEqual([bad, false]);
    expect(auditText('abc')).toBe('abc');
    const long = 'é'.repeat(200);
    const cut = auditText(long);
    expect(Buffer.byteLength(cut)).toBe(MAX_AUDIT + Buffer.byteLength('…'));
    expect(long.startsWith(cut.slice(0, -1))).toBe(true);
    const odd = 'a' + 'é'.repeat(200);
    expect(odd.startsWith(auditText(odd).slice(0, -1))).toBe(true);
  });

  // Structural type contract between the backend wire protocol and the web
  // mirror (web/src/plugins/chat/protocol.ts & web/src/conversation/model/types.ts),
  // checked at compile time by `pnpm -C backend typecheck` (tsconfig.bun.json)
  // without fragile raw-source string or indentation matching.
  type AssertEqual<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : never;
  type AssertExtends<A extends B, B> = [A, B];
  type AssertSameKeys<A, B> = AssertEqual<keyof A, keyof B>;

  // Exported via `void` type reference below so `noUnusedLocals` stays satisfied
  // while TypeScript verifies every structural contract on every typecheck.
  type WireMirrorTypeContracts = [
    // ConfigValue (including `full?: boolean`)
    AssertExtends<chat.ConfigValue, webConv.ConfigValue>,
    AssertExtends<webConv.ConfigValue, chat.ConfigValue>,
    AssertSameKeys<chat.ConfigValue, webConv.ConfigValue>,
    AssertEqual<webConv.ConfigValue['full'], boolean | undefined>,
    // HostSettings (including `allowFull?: boolean`)
    AssertSameKeys<chat.HostSettings, webProto.HostSettings>,
    AssertExtends<webProto.HostSettings, chat.HostSettings>,
    AssertEqual<webProto.HostSettings['allowFull'], boolean | undefined>,
    // Shared wire shapes
    AssertSameKeys<chat.ChatState, webProto.ChatState>,
    AssertExtends<chat.ChatState, webProto.ChatState>,
    AssertExtends<webProto.ChatState, chat.ChatState>,
    AssertSameKeys<StatesData, webProto.StatesData>,
    AssertExtends<StatesData, webProto.StatesData>,
    AssertExtends<webProto.StatesData, StatesData>,
    AssertSameKeys<StatesSnapshot, webProto.StatesSnapshot>,
    AssertExtends<StatesSnapshot, webProto.StatesSnapshot>,
    AssertExtends<webProto.StatesSnapshot, StatesSnapshot>,
    AssertSameKeys<chat.Capabilities, webConv.Capabilities>,
    AssertExtends<chat.Capabilities, webConv.Capabilities>,
    AssertExtends<webConv.Capabilities, chat.Capabilities>,
    AssertSameKeys<chat.BackgroundTask, webConv.BackgroundTask>,
    AssertExtends<chat.BackgroundTask, webConv.BackgroundTask>,
    AssertExtends<webConv.BackgroundTask, chat.BackgroundTask>,
    AssertSameKeys<chat.ModelOption, webProto.ModelOption>,
    AssertExtends<chat.ModelOption, webProto.ModelOption>,
    AssertExtends<webProto.ModelOption, chat.ModelOption>,
    AssertSameKeys<chat.AgentStatus, webProto.AgentStatus>,
    AssertExtends<chat.AgentStatus, webProto.AgentStatus>,
    AssertExtends<webProto.AgentStatus, chat.AgentStatus>,
    AssertSameKeys<chat.TrustedFolder, webProto.TrustedFolder>,
    AssertExtends<chat.TrustedFolder, webProto.TrustedFolder>,
    AssertExtends<webProto.TrustedFolder, chat.TrustedFolder>,
    AssertSameKeys<chat.ChatError, webConv.ChatError>,
    AssertExtends<chat.ChatError, webConv.ChatError>,
    AssertExtends<webConv.ChatError, chat.ChatError>,
    AssertSameKeys<chat.SlashCommand, webConv.SlashCommand>,
    AssertExtends<chat.SlashCommand, webConv.SlashCommand>,
    AssertExtends<webConv.SlashCommand, chat.SlashCommand>,
    AssertSameKeys<chat.Limit, webConv.Limit>,
    AssertExtends<chat.Limit, webConv.Limit>,
    AssertExtends<webConv.Limit, chat.Limit>,
    AssertSameKeys<chat.Question, webConv.Question>,
    AssertExtends<chat.Question, webConv.Question>,
    AssertExtends<webConv.Question, chat.Question>,
    AssertSameKeys<chat.Options, webProto.Options>,
    AssertExtends<chat.Options, webProto.Options>,
    AssertExtends<webProto.Options, chat.Options>,
    AssertSameKeys<chat.Command, webProto.Command>,
  ];
  const _typeContractsChecked: WireMirrorTypeContracts | undefined = undefined;
  void _typeContractsChecked;

  // The page's mirror of the protocol (the chat plugin's protocol.ts, and
  // what a session carries in the conversation's types) lists every code an
  // error it receives may have, by where it comes from, and the bounds it
  // relies on.
  test("the page's mirror", () => {
    expect([...webProto.HOST_CODES]).toEqual(Object.values(chat.Code));
    expect([...webProto.MACHINE_CODES]).toEqual([NOT_RUNNING, 'upgrading', 'no_terminal_core', 'start_failed', 'transport']);
    expect([...webProto.HUB_CODES]).toEqual(Object.values(HubCode));
    expect(webProto.PROTO).toBe(chat.PROTO);
    expect(webProto.MAX_STDERR).toBe(chat.MAX_STDERR);
    expect(webProto.MAX_PROMPT).toBe(chat.MAX_PROMPT);
    expect(webProto.MAX_IMAGE).toBe(chat.MAX_IMAGE);
    expect(webProto.MAX_SUBS).toBe(MAX_SUBS);
    expect(webProto.MAX_SUBS_PER_MACHINE).toBe(MAX_SUBS_PER_MACHINE);
    expect(webProto.MAX_PAGE_ID).toBe(MAX_PAGE_ID);
    expect(webProto.MAX_CLIENT_MESSAGE).toBe(MAX_CLIENT_MESSAGE);
    expect([...webProto.MODES]).toEqual([...chat.MODES]);
    expect([...webProto.DELIVERIES]).toEqual(Object.values(chat.Delivery));
    expect([...webProto.TASK_KINDS]).toEqual(Object.values(chat.TaskKind));
    expect([...webProto.TASK_STATUSES]).toEqual(Object.values(chat.TaskStatus));
    expect([...webProto.COMMAND_OPS] as string[]).toEqual([...COMMAND_OPS]);
    expect(webProto.STATE_DELETED).toBe(chat.State.Deleted);
    expect([...webProto.CHAT_STATES]).toEqual(Object.values(chat.State).filter((s) => s !== chat.State.Deleted));
    expect([...webProto.CHAT_STATUSES]).toEqual(Object.values(chat.Status));
    expect(webProto.CATEGORY_MODE).toBe(chat.Category.Mode);
    expect(webProto.CATEGORY_MODEL).toBe(chat.Category.Model);
    expect(webProto.CATEGORY_THOUGHT_LEVEL).toBe(chat.Category.ThoughtLevel);
    expect([...webConv.PERMISSION_KINDS]).toEqual(Object.values(chat.PermissionKind));
  });
});

describe('settings', () => {
  // The settings are the chat host's, with its bounds, per machine; a
  // machine's own values reach its host clamped.
  test('host settings', () => {
    const st = new Settings('', { modules: [settings] });
    expect(hostSettings(st, 'm')).toEqual(chat.defaultHostSettings());
    for (const d of st.defs()) {
      // Chats with each agent are purposes of the AI provider registry (its section, the hub's scope).
      if (d.key.startsWith('purpose.chat.')) {
        expect([d.key, d.scope, d.section]).toEqual([d.key, 'app', 'aiproviders']);
        continue;
      }
      const wantScope =
        /^chat\.(lastModel|newTabMenu)\./.test(d.key) ||
        d.key === 'chat.handoffMaxKB' ||
        d.key === 'chat.compactOptions' ||
        d.key === 'chat.minimap'
          ? 'app'
          : 'machine';
      expect([d.key, d.scope, d.section]).toEqual([d.key, wantScope, 'chat']);
    }
    expect(st.get('chat.compactOptions', '')).toBe(false);
    expect(isHostSettingKey('chat.compactOptions')).toBe(false);
    expect(st.get('chat.minimap', '')).toBe(true);
    expect(isHostSettingKey('chat.minimap')).toBe(false);
    // Per-provider visible model allowlists default to empty (= show all),
    // and per-provider permission modes default to 'inherit'.
    for (const k of ['claude', 'codex', 'agy', 'kimi', 'grok']) {
      expect(st.get(`chat.permissionMode.${k}`, 'm')).toBe('inherit');
      // On, with the agent's own default model; '' hides the agent in chats.
      expect([st.get(`purpose.chat.${k}` as never, ''), st.get(`chat.lastModel.${k}`, '')]).toEqual([`${k}/`, '']);
      // Listed in the new-tab menu, a client's own choice the host never sees.
      expect(st.get(`chat.newTabMenu.${k}`, '')).toBe(true);
      expect(isHostSettingKey(`chat.newTabMenu.${k}`)).toBe(false);
    }
    st.set('purpose.chat.claude', '', 'claude/@last');
    st.set('purpose.chat.codex', '', 'codex/gpt-6-luna');
    st.set('purpose.chat.agy', '', '');
    st.set('chat.lastModel.claude', '', 'opus');
    expect(() => st.set('purpose.chat.claude', '', 'claude/@first')).toThrow();
    expect(() => st.set('purpose.chat.claude', '', 'no slash')).toThrow();
    expect(() => st.set('chat.lastModel.claude', '', 'x'.repeat(257))).toThrow();
    expect(hostSettings(st, 'm')).toEqual(chat.defaultHostSettings());
    st.set('chat.permissionMode', 'gpu', chat.Mode.Full);
    expect(hostSettings(st, 'gpu')).toEqual(chat.defaultHostSettings());
    // Per-provider full access is clamped to default until allowFullAccess is enabled.
    st.set('chat.permissionMode.agy', 'gpu', chat.Mode.Full);
    st.set('chat.permissionMode.claude', 'gpu', chat.Mode.Plan);
    expect(hostSettings(st, 'gpu').defaultModes).toEqual({ claude: chat.Mode.Plan, agy: chat.Mode.Default });
    st.set('chat.allowFullAccess', 'gpu', true);
    st.set('chat.idleStopMinutes', 'gpu', 1440);
    st.set('chat.maxLive', '', 2);
    st.set('chat.maxChats', 'gpu', 50);
    st.set('chat.retentionDays', 'gpu', 365);
    st.set('chat.maxTotalMB', 'gpu', 2048);
    st.set('chat.maxChatMB', 'gpu', 8);
    expect(hostSettings(st, 'gpu')).toEqual({
      idleStopMinutes: 1440,
      maxLive: 2,
      maxChats: 50,
      retentionDays: 365,
      maxTotalBytes: 2048 * 2 ** 20,
      maxChatBytes: 8 << 20,
      defaultMode: chat.Mode.Full,
      defaultModes: { claude: chat.Mode.Plan, agy: chat.Mode.Full },
      allowFull: true,
    });
    expect(hostSettings(st, 'other')).toMatchObject({ maxLive: 2, defaultMode: 'default', maxTotalBytes: 512 << 20 });
    expect(hostSettings(st, 'other')).not.toHaveProperty('allowFull');
    expect(hostSettings(st, 'other')).not.toHaveProperty('defaultModes');
    // Values beyond the host's bounds are not settings.
    for (const [key, v] of [
      ['chat.idleStopMinutes', 4],
      ['chat.maxLive', 33],
      ['chat.maxChats', 2001],
      ['chat.retentionDays', 0],
      ['chat.maxTotalMB', 4096],
      ['chat.maxChatMB', 7],
      ['chat.permissionMode', 'bypassPermissions'],
    ] as const)
      expect(() => st.set(key, '', v)).toThrow();
  });
});
