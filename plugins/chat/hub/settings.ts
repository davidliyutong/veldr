// The chat feature's settings (section "chat"), each per machine: they bound
// what the machine's chat host runs and keeps (chatproto's host settings,
// whose bounds these are), and reach each machine's host with Op.Configure
// (hostSettings).
import {
  bool,
  defineModule,
  enumOf,
  int,
  number as num,
  text,
  type Setting,
  type Store,
} from '../../../backend/kernel/config/settings/index.ts';
import * as chat from '../../../backend/shared/proto/chatproto/index.ts';
import * as agentkinds from '../../../backend/shared/agents/kinds.ts';
import { PURPOSES_SECTION, purposeSettings } from '../../providers/shared/purpose.ts';
import type { PurposeDecl } from '../../providers/shared/types.ts';

const section = 'chat';

/** The agent kinds with chats (shared/agents/kinds.ts, those with a chat
 * spec), each with its own settings, in UI order. */
export const CHAT_PROVIDERS: readonly string[] = agentkinds.chatIds();
export type ChatProvider = string;

/** Selectable per-provider permission modes (`inherit` follows
 * `chat.permissionMode`): the host's permission modes the agent's adapter
 * offers (its kind's chat modes). */
export const PROVIDER_PERMISSION_MODES: Readonly<Record<ChatProvider, readonly [string, ...string[]]>> = Object.fromEntries(
  agentkinds.chatKinds().map((k) => [k.id, ['inherit', ...k.chat!.modes] as const]),
);

/** The model a new chat starts with when it is the one chosen last
 * (chat.lastModel.<kind>); no model id begins with "@". */
export const LAST_MODEL = '@last';

/** Chats with each agent are a purpose of the AI provider registry
 * (purpose.chat.<kind> = "<kind>/<model>"): '' hides the agent in chats,
 * an empty model starts with the agent's default, LAST_MODEL with the one
 * chosen last. Which of the agent's models are shown is the registry
 * entry's (shared with every other purpose). */
export const CHAT_PURPOSES: readonly PurposeDecl[] = CHAT_PROVIDERS.map((k, i): PurposeDecl => ({
  id: `chat.${k}`,
  plugin: 'chat',
  needs: `chat:${k}`,
  order: 10 + i,
  allowDefault: true,
  allowLast: true,
  default: `${k}/`,
  entity: { kind: 'agent', id: k },
}));

const validModel = (s: string): string | undefined =>
  s === '' || (s.trim() !== '' && Buffer.byteLength(s) <= 256) ? undefined : 'a model id of at most 256 bytes';

const number = (def: number, min: number, max: number, step: number, order: number, atMost?: string) =>
  int({
    owner: 'backend',
    default: def,
    min,
    max,
    step,
    scope: 'machine',
    section,
    group: 'chatLimits',
    order,
    ...(atMost ? { atMost } : {}),
  });

/** Full access needs the machine to allow it: without, the host starts the
 * chat asking (chatproto hostMode), so the UIs disable it and say why. */
const FULL_NEEDS = { full: [{ key: 'chat.allowFullAccess', values: [true] }] } as const;

export const settings = defineModule({
  sections: [{ id: section, order: 77, domain: 'ai', plugin: 'chat' }, PURPOSES_SECTION],
  settings: {
    /** The machine's chats may give their agents full access: listed
     * first, the modes below need it for full access. */
    'chat.allowFullAccess': bool({ owner: 'backend', default: false, scope: 'machine', section, group: 'chatPermissions', order: 10 }),
    /** The permission mode a new chat starts in; full only with
     * chat.allowFullAccess. */
    'chat.permissionMode': enumOf(chat.MODES, {
      owner: 'backend',
      default: chat.Mode.Default,
      scope: 'machine',
      section,
      group: 'chatPermissions',
      order: 15,
      vocab: 'chat.mode',
      // Each agent brings its own modes (PROVIDER_PERMISSION_MODES).
      growing: true,
      optionRequires: FULL_NEEDS,
      effect: 'newChats',
    }),
    /** Desired context window cap (tokens) passed to AgentHarnessCompiler;
     * 0 follows each model's native default, and each harness clamps to its
     * target model's known maximum window. */
    'chat.contextWindowTokens': int({
      owner: 'backend',
      default: chat.CONTEXT_WINDOW_TOKENS_DEFAULT,
      min: 0,
      max: chat.CONTEXT_WINDOW_TOKENS_MAX,
      step: 1000,
      scope: 'machine',
      section,
      group: 'chatHarness',
      order: 16,
      effect: 'newChats',
    }),
    /** Auto-compaction trigger threshold as a fraction of the effective
     * context window (0 = agent default; 0.1..0.95 when enabled). */
    'chat.autoCompactRatio': num({
      owner: 'backend',
      default: chat.AUTO_COMPACT_RATIO_DEFAULT,
      min: 0,
      max: chat.AUTO_COMPACT_RATIO_MAX,
      step: 0.05,
      scope: 'machine',
      section,
      group: 'chatHarness',
      order: 17,
      effect: 'newChats',
    }),
    /** Optional global instructions layered above workspace managed rules. */
    'chat.globalInstructions': text({
      owner: 'backend',
      default: '',
      multiline: true,
      scope: 'machine',
      section,
      group: 'chatHarness',
      order: 18,
      effect: 'newChats',
    }),
    /** Minutes an agent with nothing to do keeps running. */
    'chat.idleStopMinutes': number(chat.IDLE_STOP_MINUTES_DEFAULT, chat.IDLE_STOP_MINUTES_MIN, chat.IDLE_STOP_MINUTES_MAX, 5, 20),
    /** The most agents running at once on the machine. */
    'chat.maxLive': number(chat.MAX_LIVE_DEFAULT, chat.MAX_LIVE_MIN, chat.MAX_LIVE_MAX, 1, 30),
    /** The most chats the machine keeps. */
    'chat.maxChats': number(chat.MAX_CHATS_DEFAULT, chat.MAX_CHATS_MIN, chat.MAX_CHATS_MAX, 50, 40),
    /** Days a closed chat is kept. */
    'chat.retentionDays': number(chat.RETENTION_DAYS_DEFAULT, chat.RETENTION_DAYS_MIN, chat.RETENTION_DAYS_MAX, 1, 50),
    /** The most megabytes of every chat's log. */
    'chat.maxTotalMB': number(chat.MAX_TOTAL_MB_DEFAULT, chat.MAX_TOTAL_MB_MIN, chat.MAX_TOTAL_MB_MAX, 64, 60),
    /** The most megabytes of one chat's log. */
    'chat.maxChatMB': number(chat.MAX_CHAT_MB_DEFAULT, chat.MAX_CHAT_MB_MIN, chat.MAX_CHAT_MB_MAX, 8, 70, 'chat.maxTotalMB'),
    /** Default UTF-8 byte budget (in KiB) for Markdown exports and cross-agent handoff digests. */
    'chat.handoffMaxKB': int({
      owner: 'ui',
      default: 96,
      min: 16,
      max: 512,
      step: 16,
      scope: 'app',
      section,
      group: 'chatView',
      order: 75,
      advanced: true,
    }),
    /** Show the focus-instructions input and confirmation before compacting
     * from the context ring popover (off: clicking compacts immediately). */
    'chat.compactOptions': bool({ owner: 'ui', default: false, scope: 'app', section, group: 'chatView', order: 78 }),
    /** A rail of the conversation's messages at the left of a chat and of
     * the terminal preview: the user's and the agent's replies, the part in
     * view, and a click to go to one. */
    'chat.minimap': bool({ owner: 'ui', default: true, scope: 'app', section, group: 'chatView', order: 79 }),
    /** Per-provider permission mode overrides for new chats (`inherit`
     * follows `chat.permissionMode`), shown on each agent's page. */
    ...Object.fromEntries(
      CHAT_PROVIDERS.map((k, i): [string, Setting] => [
        `chat.permissionMode.${k}`,
        enumOf(PROVIDER_PERMISSION_MODES[k], {
          owner: 'backend',
          default: 'inherit',
          scope: 'machine',
          section,
          group: 'chatAgents',
          order: 80 + i,
          vocab: 'chat.mode',
          growing: true,
          inheritsFrom: 'chat.permissionMode',
          optionRequires: FULL_NEEDS,
          effect: 'newChats',
          entity: { kind: 'agent', id: k },
        }),
      ]),
    ),
    /** Each agent's item in the tab bar's new-tab menu (a client's own
     * choice, shown on the agent's page): off keeps the menu short, the
     * agent's chats stay offered everywhere else. */
    ...Object.fromEntries(
      CHAT_PROVIDERS.map((k, i): [string, Setting] => [
        `chat.newTabMenu.${k}`,
        bool({ owner: 'ui', default: true, scope: 'app', section, group: 'chatAgents', order: 100 + i, entity: { kind: 'agent', id: k } }),
      ]),
    ),
    /** Each agent's chats: on, and the model they start with. */
    ...purposeSettings(CHAT_PURPOSES),
    /** Per-provider model chosen last in a chat's model picker, kept while
     * purpose.chat.<kind> is <kind>/@last. */
    ...Object.fromEntries(
      CHAT_PROVIDERS.map((k, i): [string, Setting] => [
        `chat.lastModel.${k}`,
        text({ owner: 'backend', default: '', scope: 'app', section, group: 'chatAgents', order: 120 + i, check: validModel }),
      ]),
    ),
  },
});

const MIB = 1 << 20;

/** Keys that affect hostSettings() and require Op.Configure on live chat hosts.
 * Hub/UI-only keys (chat.handoffMaxKB, chat.compactOptions, chat.minimap, purpose.chat.*,
 * chat.lastModel.*, chat.newTabMenu.*)
 * do not affect the host process and should not trigger Op.Configure churn. */
const HOST_SETTING_KEYS = new Set<string>([
  'chat.permissionMode',
  'chat.allowFullAccess',
  'chat.contextWindowTokens',
  'chat.autoCompactRatio',
  'chat.globalInstructions',
  'chat.idleStopMinutes',
  'chat.maxLive',
  'chat.maxChats',
  'chat.retentionDays',
  'chat.maxTotalMB',
  'chat.maxChatMB',
]);

export const isHostSettingKey = (key: string): boolean => HOST_SETTING_KEYS.has(key) || key.startsWith('chat.permissionMode.');

/** Machine m's settings for its chat host, clamped. */
export function hostSettings(store: Store, m: string): chat.ClampedHostSettings {
  const s = store.of(settings);
  const defaultModes: Record<string, string> = {};
  for (const k of CHAT_PROVIDERS) {
    const raw = store.get(`chat.permissionMode.${k}`, m);
    if (typeof raw === 'string' && raw !== 'inherit') defaultModes[k] = raw;
  }
  const contextWindowTokens = s.number('chat.contextWindowTokens', m);
  const autoCompactRatio = s.number('chat.autoCompactRatio', m);
  const globalInstructions = s.string('chat.globalInstructions', m);
  return chat.clampHostSettings({
    idleStopMinutes: s.number('chat.idleStopMinutes', m),
    maxLive: s.number('chat.maxLive', m),
    maxChats: s.number('chat.maxChats', m),
    retentionDays: s.number('chat.retentionDays', m),
    maxTotalBytes: s.number('chat.maxTotalMB', m) * MIB,
    maxChatBytes: s.number('chat.maxChatMB', m) * MIB,
    defaultMode: s.string('chat.permissionMode', m),
    ...(Object.keys(defaultModes).length > 0 ? { defaultModes } : {}),
    allowFull: s.bool('chat.allowFullAccess', m),
    ...(contextWindowTokens > 0 ? { contextWindowTokens } : {}),
    ...(autoCompactRatio > 0 ? { autoCompactRatio } : {}),
    ...(globalInstructions.trim() ? { globalInstructions } : {}),
  });
}

/** Whether two settings of a host are the same. */
export const sameSettings = (a: chat.HostSettings, b: chat.HostSettings): boolean => JSON.stringify(a) === JSON.stringify(b);
