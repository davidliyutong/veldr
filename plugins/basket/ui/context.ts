// What objects give a coding agent they are handed to (Hand to Agent and
// the basket, docs/features/07-agent-native-workflow.md): each object's
// part, read when it is handed (a reference names an object, which may
// have changed since it was picked), joined into one context within
// bounds. The core's kinds are here: a file or folder of the agent's
// machine is attached as the chat composer attaches one (the agent reads
// it itself); one of another machine, which the agent cannot read, is its
// text (a file's head, a folder's entries); a terminal is the text its
// screen shows; selected text is itself. The plugins give theirs
// (PluginDef.agentContext): Git's changes and commits, the task manager's
// processes. A vault variable is never one: its value must not reach a
// conversation by a menu.
import type { HandContext, HandPart, HandReadOptions } from '@host/contributions';
import { captureMachine } from '@host/writeContext';
import { pluginAgentContext } from '@host/registry';
import { t } from '@host/i18n';
import { listDir, readFileHead } from '@host/files';
import { terminalTitle } from '@host/machine';
import type { ObjectKind, ObjectRef, ObjectRefOf } from '@workspace/ui/objects';
import { paneHandle } from '@workspace/terminal/panes';
import { useStore } from '@host/windowState';
import { terms } from '@host/terminals';

/** The kinds an agent can be handed, the core's and the plugins'. */
export const HAND_KINDS: readonly ObjectKind[] = ['file', 'dir', 'terminal', 'textSelection', 'gitChange', 'commit', 'process'];

/** The most characters one object gives; past it, its text is cut. */
export const MAX_PART = 64 * 1024;
/** The most bytes of another machine's file read for its text. */
export const MAX_FILE_BYTES = 64 * 1024;
/** The most characters one hand-off gives together; the objects past it
 * are left out, and said to be. */
export const MAX_CONTEXT = 512 * 1024;
/** The most entries of another machine's folder listed. */
export const MAX_ENTRIES = 200;

/** A machine's name as shown. */
export const machineName = (m: string): string => useStore.getState().machines[m]?.label || m;

/** What an object is called in a context: as it is, or with its machine
 * when that is not the agent's. */
export function at(what: string, m: string, target: string): string {
  return m && m !== target ? t('basket.context.at', { what, machine: machineName(m) }) : what;
}

/** Text in a fence longer than any run of backticks it holds. */
export function fenced(text: string, lang = ''): string {
  let longest = 2;
  for (const run of text.match(/`{3,}/g) ?? []) longest = Math.max(longest, run.length);
  const fence = '`'.repeat(longest + 1);
  return `${fence}${lang}\n${text.replace(/\n+$/, '')}\n${fence}`;
}

/** A size for people: 64 KB. */
const sizeText = (n: number) => (n >= 1024 ? `${Math.round(n / 1024)} KB` : `${n} B`);

/** Text cut to max characters, saying where it was cut. */
export function cut(text: string, max = MAX_PART): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n${t('basket.context.cut', { size: sizeText(max) })}`;
}

/** The last part of a path. */
export const baseName = (p: string): string => p.replace(/\/+$/, '').split('/').pop() || p;

/** A terminal's name as its tab has it. */
export const terminalName = (m: string, address: string): string => terminalTitle(terms.terminal(m, address), address);

const isBinary = (bytes: Uint8Array) => bytes.includes(0);

async function readFile(ref: ObjectRefOf<'file'>, o: HandReadOptions): Promise<HandPart | undefined> {
  if (ref.m === o.target) return { file: { path: ref.path } };
  const path = at(`\`${ref.path}\``, ref.m, o.target);
  const head = await readFileHead(ref.m, ref.path, MAX_FILE_BYTES + 1, o.signal);
  if (!head) throw new Error(t('basket.context.unreadable', { path: ref.path }));
  if (isBinary(head)) return { text: t('basket.context.fileBinary', { path }) };
  const whole = head.length <= MAX_FILE_BYTES;
  const text = new TextDecoder().decode(whole ? head : head.subarray(0, MAX_FILE_BYTES));
  const lang = /\.([A-Za-z0-9]+)$/.exec(ref.path)?.[1]?.toLowerCase() ?? '';
  return {
    text: [
      t('basket.context.file', { path }),
      fenced(text, lang),
      ...(whole ? [] : [t('basket.context.cut', { size: sizeText(MAX_FILE_BYTES) })]),
    ].join('\n'),
  };
}

async function readDir(ref: ObjectRefOf<'dir'>, o: HandReadOptions): Promise<HandPart | undefined> {
  if (ref.m === o.target) return { file: { path: ref.path, isDir: true } };
  const { entries } = await listDir(ref.m, ref.path, o.signal);
  const names = entries
    .map((e) => (e.is_dir ? `${e.name}/` : e.name))
    .sort()
    .slice(0, MAX_ENTRIES);
  const more = entries.length > names.length ? [`… (+${entries.length - names.length})`] : [];
  return {
    text: [t('basket.context.folder', { path: at(`\`${ref.path}\``, ref.m, o.target) }), fenced([...names, ...more].join('\n'))].join('\n'),
  };
}

function readTerminal(ref: ObjectRefOf<'terminal'>, o: HandReadOptions): HandPart | undefined {
  if (!terms.terminal(ref.m, ref.terminal)) return undefined;
  const name = at(terminalName(ref.m, ref.terminal), ref.m, o.target);
  const screen = paneHandle(ref.m, ref.terminal)?.screenText().replace(/\s+$/, '');
  if (!screen) return { text: t('basket.context.terminalHidden', { name }) };
  return { text: `${t('basket.context.terminal', { name })}\n${fenced(cut(screen))}` };
}

function readSelection(ref: ObjectRefOf<'textSelection'>, o: HandReadOptions): HandPart {
  const inTerminal = !!ref.pane && !!terms.terminal(ref.m, ref.pane);
  const head = inTerminal
    ? t('basket.context.selectionIn', { name: at(terminalName(ref.m, ref.pane!), ref.m, o.target) })
    : t('basket.context.selection');
  return { text: `${head}\n${fenced(cut(ref.text))}` };
}

/** The core's context of its kinds. */
const CORE: { [K in ObjectKind]?: (ref: ObjectRefOf<K>, o: HandReadOptions) => Promise<HandPart | undefined> | HandPart | undefined } = {
  file: readFile,
  dir: readDir,
  terminal: readTerminal,
  textSelection: readSelection,
};

// Capture each source when the choice opens, but defer all reads until
// the user picks a recipient. Reconnecting cannot revive an old choice.
export function captureContext(refs: readonly ObjectRef[]) {
  return refs.map((ref) => {
    const machine = ref.m ? captureMachine(ref.m) : undefined;
    const core = CORE[ref.kind] as
      ((ref: ObjectRef, o: HandReadOptions) => Promise<HandPart | undefined> | HandPart | undefined) | undefined;
    const provider = core ? undefined : pluginAgentContext(ref);
    const program = ref.kind === 'terminal' ? terms.guardProgram(ref.m, ref.terminal) : undefined;
    const current = () => (machine?.() ?? true) && (program?.() ?? true) && (provider?.current() ?? true);
    return { ref, read: core ?? provider?.read, current };
  });
}

/** Whether an agent can be handed the object: a kind with a context, of
 * the core or of a plugin that is on. */
export function handable(ref: ObjectRef): boolean {
  return HAND_KINDS.includes(ref.kind) && !!(CORE[ref.kind] ?? pluginAgentContext(ref));
}

/** A plugin's name of an object, where it gives one (AgentContextKind.label). */
export function pluginLabel(ref: ObjectRef): string | undefined {
  return CORE[ref.kind] ? undefined : pluginAgentContext(ref)?.label?.(ref);
}

/** What a hand-off reads: the context, and the objects that gave none
 * (gone, unreadable: why) or were left out past MAX_CONTEXT. */
export interface ReadResult {
  context: HandContext;
  current(): boolean;
  failed: { ref: ObjectRef; why: string }[];
  left: number;
}

/** Reads what refs give an agent on machine target, together, in their
 * order: the text of each after the other's (a blank line between), its
 * files. */
export async function readContext(sources: ReturnType<typeof captureContext>, target: string, signal: AbortSignal): Promise<ReadResult> {
  const parts = await Promise.all(
    sources.map(async ({ ref, read, current }): Promise<HandPart | { why: string } | undefined> => {
      if (!read || !current() || signal.aborted) return { why: t('basket.reason.cannotHand') };
      try {
        return await read(ref, { target, signal });
      } catch (e) {
        return { why: e instanceof Error && e.message ? e.message : String(e) };
      }
    }),
  );
  const texts: string[] = [];
  const files: { path: string; isDir?: boolean }[] = [];
  const failed: ReadResult['failed'] = [];
  let chars = 0;
  let left = 0;
  // A fast source can retire while a slower sibling is still reading.
  const included: Array<() => boolean> = [];
  parts.forEach((p, i) => {
    const { ref, current } = sources[i];
    if (!current() || signal.aborted) return void failed.push({ ref, why: t('basket.reason.cannotHand') });
    if (!p) return void failed.push({ ref, why: t('basket.reason.gone') });
    if ('why' in p) return void failed.push({ ref, why: p.why });
    // A plugin's part cut where it is too long for one (each cuts its own
    // text where it can, inside its fences).
    const text = p.text ? cut(p.text, 2 * MAX_PART) : '';
    if (chars + text.length > MAX_CONTEXT) return void left++;
    included.push(current);
    chars += text.length;
    if (text) texts.push(text);
    if (p.file && !files.some((f) => f.path === p.file!.path))
      files.push(p.file.isDir ? { path: p.file.path, isDir: true } : { path: p.file.path });
  });
  return {
    current: () => !signal.aborted && included.every((valid) => valid()),
    context: { text: texts.join('\n\n'), files },
    failed,
    left,
  };
}
