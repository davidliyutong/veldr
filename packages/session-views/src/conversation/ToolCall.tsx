import { commandWindow } from '@workspace/ui/window';
// A tool call in the conversation view: one quiet row (what the tool did,
// to what, how it went), which opens on what it gave: a command's output as
// a terminal shows text, an edit's diff, what was read, searched or fetched,
// a task's result, or the call's input. What only the opened call shows (a
// text diff's comparison, the input as JSON) is made when it is opened, so
// that a long conversation of closed calls costs little to draw.

import { conversationHost } from './host';
import { useContext, useMemo, type ReactNode } from 'react';
import {
  ArrowRightLeft,
  Ban,
  ChevronRight,
  CircleX,
  FilePenLine,
  FileSymlink,
  FileText,
  Globe,
  Search,
  SquareTerminal,
  Trash2,
  Workflow,
  Wrench,
} from 'lucide-react';
import { resolveMarkdownFileHref, type MarkdownFileTarget } from '../markdown/links';
import { Markdown } from '../markdown/Markdown';
import { findFilePaths, formatPathLocation } from '@workspace/terminal/links';
import { t } from '@workspace/session-i18n';
import { Spinner } from '@workspace/ui/Spinner';
import { Badge } from '@workspace/ui/Badge';
import { CopyButton } from '@workspace/ui/CopyButton';
import { diffStat, hunks, lineDiff, patchLines, type DiffRow, type LineDiff, type Patch } from './diff';
import { commandOf, exitCodeOf, formatTokens, inputText, interrupted, jsonText, plainOutput, splitPath, subjectOf } from './format';
import {
  asText,
  isDiffV2,
  taskMeta,
  type ToolCallContent,
  type ToolDiff,
  type ToolItem,
  type ToolKind,
} from '@workspace/conversation/model';
import { Blocks, formatDuration, isShortened, TaskStopButton, TimelineActionsContext, type ItemContext } from './parts';
import type { TaskMeta } from '@workspace/conversation/model';
import { useItemOpen } from './view/openItems';

const KIND_ICONS: Record<ToolKind, typeof Wrench> = {
  read: FileText,
  edit: FilePenLine,
  delete: Trash2,
  move: FileSymlink,
  search: Search,
  execute: SquareTerminal,
  think: Workflow,
  fetch: Globe,
  switch_mode: ArrowRightLeft,
  other: Wrench,
};

/** The most lines of a diff drawn; the rest are counted. */
const MAX_DIFF_ROWS = 800;

/** The most pairs of lines a closed call's row compares to count the lines
 * a text diff adds and removes; beyond it the row shows no count until the
 * call is opened. */
const STAT_CELLS = 100_000;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** A text diff: a file's text before (null: a new file) and after. */
type TextDiff = {
  type: 'text';
  path?: string;
  oldText: string | null;
  newText: string;
};

/** A diff of the call, read once: a text diff (v1), a patch, or a v2
 * diff's list of changes without one. */
export type Change =
  TextDiff | { type: 'patch'; path?: string; patch: Patch } | { type: 'list'; changes: { operation: string; path: string }[] };

/** Parsed diffs cached per immutable ToolDiff object so virtualized remounts
 * avoid reparsing patch lines or re-creating TextDiff identities. */
const parsedDiffs = new WeakMap<ToolDiff, Change>();

export function readDiff(d: ToolDiff): Change {
  const cached = parsedDiffs.get(d);
  if (cached) return cached;
  const raw = d as unknown as Record<string, unknown>;
  const path = asText(raw.path);
  const patch = isObject(raw.patch) ? asText(raw.patch.text) : undefined;
  let change: Change;
  if (patch !== undefined) change = { type: 'patch', path, patch: patchLines(patch) };
  else if (isDiffV2(d)) {
    const changes = (d.changes as unknown[]).flatMap((c) => {
      const p = isObject(c) ? asText(c.path) : undefined;
      return p === undefined ? [] : [{ operation: asText((c as Record<string, unknown>).operation) ?? '', path: p }];
    });
    change = { type: 'list', changes };
  } else {
    change = {
      type: 'text',
      path,
      oldText: asText(raw.oldText) ?? null,
      newText: asText(raw.newText) ?? '',
    };
  }
  parsedDiffs.set(d, change);
  return change;
}

/** The lines of text diffs compared, once each. */
const compared = new WeakMap<TextDiff, LineDiff>();

/** Collapsed +/- line counts cached per TextDiff (null when exceeding STAT_CELLS). */
const statCache = new WeakMap<TextDiff, { added: number; removed: number } | null>();

function textDiff(c: TextDiff): LineDiff {
  let d = compared.get(c);
  if (!d) compared.set(c, (d = lineDiff(c.oldText, c.newText)));
  return d;
}

function textDiffStat(c: TextDiff): { added: number; removed: number } | undefined {
  const full = compared.get(c);
  if (full) return full;
  const cached = statCache.get(c);
  if (cached !== undefined) return cached ?? undefined;
  const stat = diffStat(c.oldText, c.newText, STAT_CELLS);
  statCache.set(c, stat ?? null);
  return stat;
}

export const isDiff = (c: ToolCallContent): c is ToolDiff => c.type === 'diff';

/** The files diffs change, for a call that names no locations. */
export function changedPaths(changes: readonly Change[]): { path: string }[] {
  const out: string[] = [];
  for (const c of changes) {
    const paths = c.type === 'list' ? c.changes.map((x) => x.path) : c.type === 'patch' && !c.path ? c.patch.paths : c.path ? [c.path] : [];
    for (const p of paths) if (!out.includes(p)) out.push(p);
  }
  return out.map((path) => ({ path }));
}

/** The lines the diffs add and remove: a text diff's compared when the call
 * is open or was, else within STAT_CELLS; undefined when one is not. */
function counts(changes: readonly Change[], open: boolean): { added: number; removed: number } | undefined {
  let added = 0;
  let removed = 0;
  let any = false;
  for (const c of changes) {
    if (c.type === 'text') {
      const s = open ? textDiff(c) : textDiffStat(c);
      if (!s) return undefined;
      added += s.added;
      removed += s.removed;
      any = true;
    } else if (c.type === 'patch') {
      added += c.patch.added;
      removed += c.patch.removed;
      any = true;
    }
  }
  return any ? { added, removed } : undefined;
}

export function StatusIcon({ kind, status }: { kind: ToolKind; status: string }) {
  if (status === 'in_progress') return <Spinner className="conv-kind-icon" />;
  if (status === 'failed') return <CircleX className="conv-kind-icon" aria-hidden />;
  if (status === 'cancelled') return <Ban className="conv-kind-icon" aria-hidden />;
  const Icon = KIND_ICONS[kind];
  return <Icon className="conv-kind-icon" aria-hidden />;
}

/** Bounds for linkifying file paths inside tool `<pre>` blocks. */
const MAX_PRE_LINK_CHARS = 64_000;
const MAX_PRE_LINK_LINES = 400;
const MAX_PRE_LINKS_PER_LINE = 8;
const MAX_PRE_LINKS_TOTAL = 200;

type OpenFileWithCol = (path: string, line?: number, col?: number) => void;

function openFileTarget(openFile: ItemContext['openFile'], target: MarkdownFileTarget): void {
  if (!openFile) return;
  const fn = openFile as OpenFileWithCol;
  if (target.col !== undefined) fn(target.path, target.line, target.col);
  else fn(target.path, target.line);
}

/** Linkifies file paths and compiler/stack-trace locations (`path:line:col`) in
 * a `<pre className="conv-pre">` block, bounded for performance. */
function LinkedPre({ text, className, ctx }: { text: string; className: string; ctx: ItemContext }) {
  const content = useMemo<ReactNode>(() => {
    if (!ctx.openFile || !text || (!text.includes('/') && !text.includes('.'))) return text;
    const open = ctx.openFile;
    const opts = { dir: ctx.base?.dir, home: ctx.base?.home, allowAbsolute: true };
    const head = text.length > MAX_PRE_LINK_CHARS ? text.slice(0, MAX_PRE_LINK_CHARS) : text;
    const tail = text.length > MAX_PRE_LINK_CHARS ? text.slice(MAX_PRE_LINK_CHARS) : '';
    const lines = head.split('\n');
    const out: ReactNode[] = [];
    let totalLinks = 0;
    let linkedAny = false;
    let plainBuf = '';

    const flushPlain = () => {
      if (plainBuf) {
        out.push(plainBuf);
        plainBuf = '';
      }
    };

    for (let li = 0; li < lines.length; li++) {
      const line = lines[li];
      const suffix = li < lines.length - 1 ? '\n' : '';
      if (li >= MAX_PRE_LINK_LINES || totalLinks >= MAX_PRE_LINKS_TOTAL || (!line.includes('/') && !line.includes('.'))) {
        plainBuf += line + suffix;
        continue;
      }
      const matches = findFilePaths(line, {
        mode: 'output',
        maxLinks: Math.min(MAX_PRE_LINKS_PER_LINE, MAX_PRE_LINKS_TOTAL - totalLinks),
      });
      if (!matches.length) {
        plainBuf += line + suffix;
        continue;
      }
      let cursor = 0;
      for (let mi = 0; mi < matches.length; mi++) {
        const m = matches[mi];
        const resolved = resolveMarkdownFileHref(m.text, opts);
        if (!resolved) continue;
        const target: MarkdownFileTarget = {
          ...resolved,
          ...(resolved.line === undefined && m.line !== undefined ? { line: m.line } : {}),
          ...(resolved.col === undefined && m.col !== undefined ? { col: m.col } : {}),
        };
        linkedAny = true;
        totalLinks++;
        if (m.start > cursor) plainBuf += line.slice(cursor, m.start);
        flushPlain();
        out.push(
          <a
            key={`${li}:${mi}`}
            href="#"
            className="conv-file-link"
            data-tip={formatPathLocation(target)}
            data-file-path={target.path}
            data-file-line={target.line}
            data-file-col={target.col}
            onClick={(e) => {
              e.preventDefault();
              openFileTarget(open, target);
            }}
          >
            {m.text}
          </a>,
        );
        cursor = m.end;
      }
      plainBuf += line.slice(cursor) + suffix;
    }
    if (!linkedAny) return text;
    if (tail) plainBuf += tail;
    flushPlain();
    return out;
  }, [text, ctx.openFile, ctx.base?.dir, ctx.base?.home]);

  return <pre className={className}>{content}</pre>;
}

/** A path the call acts on: its name, and the directories above it apart,
 * a button that opens it when the view can. */
export function PathButton({ path, line, ctx }: { path: string; line?: number | null; ctx: ItemContext }) {
  const { name, dir } = splitPath(path);
  const body = (
    <>
      <span className="conv-path-name">
        {name}
        {line ? `:${line}` : ''}
      </span>
      {dir && <span className="conv-path-dir">{dir}</span>}
    </>
  );
  if (!ctx.openFile) {
    return (
      <span className="conv-path" data-tip={path} data-file-path={path} data-file-line={line ?? undefined}>
        {body}
      </span>
    );
  }
  const open = ctx.openFile;
  return (
    <button
      type="button"
      className="conv-path"
      data-tip={t('conversation.tool.open', { path })}
      data-file-path={path}
      data-file-line={line ?? undefined}
      onClick={() => open(path, line ?? undefined)}
    >
      {body}
    </button>
  );
}

/** The click on a diff's line that opens its file at that line: a line
 * that knows where it is (data-line, and data-path when not the change's
 * file), never while text of the diff is selected. */
function lineOpener(path: string | undefined, ctx: ItemContext) {
  const open = ctx.openFile;
  if (!open) return undefined;
  return (e: React.MouseEvent) => {
    const el = (e.target as Element).closest<HTMLElement>('[data-line]');
    const p = el?.dataset.path || path;
    if (!el || !p || commandWindow().getSelection()?.toString()) return;
    open(p, Number(el.dataset.line));
  };
}

/** A line's place in its file, as the line's attributes. */
const placed = (line: number | undefined, path?: string) =>
  line ? { 'data-line': line, ...(path ? { 'data-path': path } : {}), title: t('conversation.diff.openLine', { line }) } : {};

/** numbered: the rows are a whole file's (a new one), numbered from 1. */
function DiffRows({ rows, path, ctx, numbered }: { rows: readonly DiffRow[]; path?: string; ctx: ItemContext; numbered?: boolean }) {
  const shown = rows.length > MAX_DIFF_ROWS ? rows.slice(0, MAX_DIFF_ROWS) : rows;
  const onClick = numbered ? lineOpener(path, ctx) : undefined;
  return (
    <div className="conv-diff">
      <div className={onClick ? 'conv-diff-lines linked' : 'conv-diff-lines'} onClick={onClick}>
        {shown.map((r, i) =>
          r.op === 'skip' ? (
            <div key={i} className="conv-dl skip">
              {t('conversation.diff.unchanged', { n: r.count })}
            </div>
          ) : (
            <div
              key={i}
              className={`conv-dl ${r.op === '+' ? 'add' : r.op === '-' ? 'del' : 'ctx'}`}
              data-op={r.op}
              {...(onClick ? placed(i + 1) : {})}
            >
              {r.text || ' '}
            </div>
          ),
        )}
        {rows.length > shown.length && <div className="conv-dl skip">{t('conversation.diff.more', { n: rows.length - shown.length })}</div>}
      </div>
    </div>
  );
}

const PATCH_OPS = { add: '+', del: '-', ctx: ' ', hunk: '', meta: '' } as const;

function PatchRows({ patch, path, ctx }: { patch: Patch; path?: string; ctx: ItemContext }) {
  const shown = patch.lines.length > MAX_DIFF_ROWS ? patch.lines.slice(0, MAX_DIFF_ROWS) : patch.lines;
  // Lines its hunks number open their file there.
  const onClick = patch.lines.some((l) => l.line) ? lineOpener(path, ctx) : undefined;
  return (
    <div className="conv-diff">
      <div className={onClick ? 'conv-diff-lines linked' : 'conv-diff-lines'} onClick={onClick}>
        {shown.map((l, i) => (
          <div key={i} className={`conv-dl ${l.kind}`} data-op={PATCH_OPS[l.kind]} {...(onClick ? placed(l.line, l.path) : {})}>
            {(l.marked ? l.text.slice(1) : l.text) || ' '}
          </div>
        ))}
        {patch.lines.length > shown.length && (
          <div className="conv-dl skip">{t('conversation.diff.more', { n: patch.lines.length - shown.length })}</div>
        )}
      </div>
    </div>
  );
}

export function ChangeView({ change, header, ctx }: { change: Change; header: boolean; ctx: ItemContext }) {
  const head = header && change.type !== 'list' && change.path ? <PathButton path={change.path} ctx={ctx} /> : null;
  if (change.type === 'list') {
    return (
      <ul className="conv-changes">
        {change.changes.map((c, i) => (
          <li key={i}>
            <span className="conv-change-op">{c.operation}</span> <PathButton path={c.path} ctx={ctx} />
          </li>
        ))}
      </ul>
    );
  }
  return (
    <div className="conv-change">
      {head}
      {change.type === 'patch' ? <PatchRows patch={change.patch} path={change.path} ctx={ctx} /> : <TextChange change={change} ctx={ctx} />}
    </div>
  );
}

/** A text diff: a new file whole, else its changes with the lines around
 * them. */
function TextChange({ change, ctx }: { change: TextDiff; ctx: ItemContext }) {
  const created = change.oldText === null;
  const diff = useMemo(() => textDiff(change), [change]);
  const rows = useMemo(() => (created ? diff.lines : hunks(diff.lines)), [diff, created]);
  return (
    <>
      {created && <div className="conv-note">{t('conversation.diff.newFile')}</div>}
      {!diff.exact && <div className="conv-note">{t('conversation.diff.notCompared')}</div>}
      {rows.length ? (
        <DiffRows rows={rows} path={change.path} ctx={ctx} numbered={created} />
      ) : (
        <div className="conv-note">{t('conversation.diff.noChanges')}</div>
      )}
    </>
  );
}

/** The kinds whose text results are Markdown (a page, a task's answer, a
 * plan), not a program's output. */
const PROSE: ReadonlySet<ToolKind> = new Set(['fetch', 'think', 'switch_mode']);

/** The text, images and links a call gave, as its kind shows them. */
export function Results({ content, kind, ctx }: { content: readonly ToolCallContent[]; kind: ToolKind; ctx: ItemContext }) {
  const blocks = content.flatMap((c) => (c.type === 'content' ? [c.content] : []));
  const text = blocks.flatMap((b) => (b.type === 'text' ? (asText(b.text) ?? []) : [])).join('\n');
  const terminal = content.some((c) => c.type === 'terminal');
  const cut = blocks.some(isShortened);
  const out: ReactNode[] = [];
  if (text.trim()) {
    if (PROSE.has(kind))
      out.push(<Markdown key="md" text={text} variant="compact" base={ctx.base} onOpenPath={ctx.openFile} className="conv-tool-md" />);
    else
      out.push(
        <LinkedPre
          key="pre"
          text={kind === 'execute' ? plainOutput(text) : text}
          className={kind === 'execute' ? 'conv-pre conv-term' : 'conv-pre'}
          ctx={ctx}
        />,
      );
  }
  out.push(<Blocks key="blocks" blocks={blocks} ctx={ctx} />);
  if (cut)
    out.push(
      <div key="cut" className="conv-note">
        {t('conversation.tool.outputShortened')}
      </div>,
    );
  if (terminal)
    out.push(
      <div key="term" className="conv-note">
        {t('conversation.tool.inTerminal')}
      </div>,
    );
  return <>{out}</>;
}

export function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="conv-section">
      <div className="conv-section-title">{title}</div>
      {children}
    </div>
  );
}

/** Live background task metadata & stop button for a tool call; mounted only
 * while running or when task metadata exists so completed normal calls do not
 * subscribe to TimelineActionsContext. */
function ToolTaskControls({
  toolCallId,
  tm,
  status,
  label,
  agent,
}: {
  toolCallId: string;
  tm?: TaskMeta;
  status: string;
  label: string;
  agent: string;
}) {
  const actions = useContext(TimelineActionsContext);
  const liveTask = actions.tasksByToolCall.get(toolCallId);
  const isBg = liveTask?.backgrounded === true || tm?.backgrounded === true || liveTask?.kind === 'shell';
  const durationMs = liveTask?.durationMs ?? tm?.durationMs;
  const tokens = liveTask?.tokens ?? tm?.tokens;
  const stoppable =
    !!actions.stopTask && (liveTask?.status === 'running' || liveTask?.status === 'pending') && liveTask.stoppable !== false;

  if (!isBg && !tm?.lastTool && !durationMs && !tokens && !stoppable) return null;
  return (
    <>
      {isBg && (
        <Badge tone="accent" data-badge="background">
          {t('conversation.task.background')}
        </Badge>
      )}
      {status === 'in_progress' && tm?.lastTool && (
        <span className="conv-task-live">{t('conversation.task.runningTool', { tool: tm.lastTool })}</span>
      )}
      {tokens !== undefined && tokens > 0 && (
        <span className="conv-task-stat">{t('conversation.task.tokens', { tokens: formatTokens(tokens) })}</span>
      )}
      {durationMs !== undefined && durationMs > 0 && <span className="conv-task-stat">{formatDuration(durationMs)}</span>}
      {stoppable && <TaskStopButton taskId={liveTask.id} name={label} agent={agent} stopTask={actions.stopTask!} />}
    </>
  );
}

/** Builds the copyable text for a tool call lazily on click: output first,
 * else diff/patch, summary/error, plan/prompt/command, or JSON input. */
function buildToolCopyText(
  item: ToolItem,
  kind: ToolKind,
  changes: readonly Change[],
  results: readonly ToolCallContent[],
  command: string | undefined,
  prompt: string | undefined,
  plan: string | undefined,
  summary: string | undefined,
  error: string | undefined,
): string {
  const blocks = results.flatMap((c) => (c.type === 'content' ? [c.content] : []));
  const rawText = blocks.flatMap((b) => (b.type === 'text' ? (asText(b.text) ?? []) : [])).join('\n');
  const outText = kind === 'execute' ? plainOutput(rawText) : rawText;
  if (outText.trim()) return outText;
  if (changes.length > 0) {
    const parts = changes
      .map((c) => {
        if (c.type === 'patch') return c.patch.lines.map((l) => l.text).join('\n');
        if (c.type === 'list') return c.changes.map((x) => `${x.operation} ${x.path}`).join('\n');
        return c.newText;
      })
      .filter((s) => s.trim().length > 0);
    if (parts.length) return parts.join('\n\n');
  }
  if (summary?.trim()) return summary;
  if (error?.trim()) return error;
  if (plan?.trim()) return plan;
  if (prompt?.trim()) return prompt;
  if (command?.trim()) return results.length ? outText : command;
  if (item.rawInput !== undefined) return jsonText(item.rawInput);
  return '';
}

export function ToolCallView({ item, ctx }: { item: ToolItem; ctx: ItemContext }) {
  const [open, setOpen] = useItemOpen(item.id);
  const kind: ToolKind = item.toolKind ?? 'other';
  const status = item.status ?? 'pending';
  const changes = useMemo(() => item.content.filter(isDiff).map(readDiff), [item.content]);
  const stat = useMemo(() => counts(changes, open), [changes, open]);
  const results = useMemo(() => item.content.filter((c) => c.type !== 'diff'), [item.content]);
  const command = kind === 'execute' ? commandOf(item.rawInput) : undefined;
  const code = kind === 'execute' ? exitCodeOf(item) : undefined;
  const stopped = kind === 'execute' && interrupted(item);
  const tm = useMemo(() => taskMeta(item), [item]);
  const rawToolCallId = item.id.startsWith('tool:') ? item.id.slice(5) : item.id;
  const kindLabel = t(`conversation.toolKind.${kind}`);
  const title = item.title.trim();

  // The row: the kind of call (or the agent's own words for it, where the
  // kind says little), and what it acts on.
  let label = kindLabel;
  let subject = subjectOf(item);
  if (kind === 'execute') {
    if (title && command && title !== command && !command.startsWith(title)) label = title;
  } else if (kind === 'think' || kind === 'other' || kind === 'switch_mode') {
    if (title) label = title;
    if (subject === title) subject = undefined;
  } else if (!subject && !item.locations.length && title && title !== kindLabel) subject = title;
  const paths: { path: string; line?: number | null }[] = useMemo(
    () => (item.locations.length ? item.locations : changedPaths(changes)),
    [item.locations, changes],
  );
  const shownPaths = paths.slice(0, 3);

  // What opens below it.
  const prompt = kind === 'think' ? inputText(item.rawInput, 'prompt') : undefined;
  const plan = kind === 'switch_mode' ? inputText(item.rawInput, 'plan') : undefined;
  // Even a short command may be clipped by a narrow pane or a wide
  // filename. Keep expansion independent of layout and font metrics.
  const longCommand = !!command && (command.includes('\n') || command.length > 80);
  const hasInput = kind === 'other' && item.rawInput !== undefined;
  const rawInput = open && hasInput ? jsonText(item.rawInput) : undefined;
  const hasSummary = !!tm?.summary && results.length === 0;
  const hasError = !!tm?.error;
  const hasBody =
    results.length > 0 ||
    changes.length > 0 ||
    !!prompt ||
    !!plan ||
    !!command ||
    hasInput ||
    hasSummary ||
    hasError ||
    (kind === 'execute' && code !== undefined);

  const statusLabel = t(`conversation.toolStatus.${status}`);
  const meta: ReactNode[] = [];
  if (stat && (stat.added || stat.removed)) {
    meta.push(
      <span key="stat" className="conv-stat" data-tip={t('conversation.diff.stat', stat)}>
        <span className="add">+{stat.added}</span> <span className="del">−{stat.removed}</span>
      </span>,
    );
  }
  if (stopped) meta.push(<span key="int">{t('conversation.tool.interrupted')}</span>);
  else if (code !== undefined && code !== 0)
    meta.push(
      <span key="exit" className="conv-bad">
        {t('conversation.tool.exit', { code })}
      </span>,
    );
  if (status === 'failed' && code === undefined)
    meta.push(
      <span key="failed" className="conv-bad">
        {statusLabel}
      </span>,
    );
  if (status === 'cancelled') meta.push(<span key="cancelled">{statusLabel}</span>);
  const watchTask = status === 'in_progress' || !!tm;

  const hint = command ? t(open ? 'conversation.tool.hideCommand' : 'conversation.tool.showCommand') : (subject ?? title);
  const head = (
    <>
      <ChevronRight className="conv-chevron" aria-hidden />
      <StatusIcon kind={kind} status={status} />
      <span className="conv-tool-label">{label}</span>
      {subject && (
        <span className="conv-tool-subject">
          {longCommand ? Array.from(subject.split('\n')[0]).slice(0, 80).join('') + '…' : subject.split('\n')[0]}
        </span>
      )}
      <span className="conv-sr">, {statusLabel}</span>
    </>
  );

  const canCopy =
    results.length > 0 || changes.length > 0 || !!command || !!prompt || !!plan || item.rawInput !== undefined || hasSummary || hasError;
  const copyOutput = kind === 'execute' && results.some((c) => c.type === 'content' && c.content.type === 'text' && !!c.content.text);
  const copyCommandOnly = !!command && !copyOutput && !changes.length && !hasSummary && !hasError;
  const rowCopy = canCopy && !(open && copyCommandOnly);
  const getCopyText = () => buildToolCopyText(item, kind, changes, results, command, prompt, plan, tm?.summary, tm?.error);

  return (
    <div className="conv-item conv-quiet conv-tool" data-item={item.id} data-kind={kind} data-status={status} tabIndex={-1}>
      <div className="conv-row">
        {hasBody ? (
          <button
            type="button"
            className="conv-toggle"
            aria-expanded={open}
            data-tip={hint}
            onClick={(e) => {
              const row = e.currentTarget.parentElement;
              if (row) conversationHost.recordToolLayout?.(row);
              setOpen((o) => !o);
            }}
          >
            {head}
          </button>
        ) : (
          <div className="conv-toggle static" data-tip={hint}>
            {head}
          </div>
        )}
        {shownPaths.map((l, i) => (
          <PathButton key={i} path={l.path} line={l.line} ctx={ctx} />
        ))}
        {paths.length > shownPaths.length && <span className="conv-more">+{paths.length - shownPaths.length}</span>}
        {(meta.length > 0 || watchTask || rowCopy) && (
          <span className="conv-meta">
            {watchTask && (
              <ToolTaskControls toolCallId={rawToolCallId} tm={tm} status={status} label={subject ?? label} agent={ctx.agent} />
            )}
            {meta}
            {rowCopy && (
              <CopyButton
                text={copyCommandOnly ? command : getCopyText}
                label={t(
                  copyCommandOnly ? 'conversation.tool.copyCommand' : copyOutput ? 'conversation.menu.copyOutput' : 'conversation.copyTool',
                )}
                className="conv-user-action conv-tool-copy"
              />
            )}
          </span>
        )}
      </div>
      {open && hasBody && (
        <div className="conv-tool-body">
          {command && (
            <>
              <pre className="conv-pre conv-command">{command}</pre>
              <CopyButton text={command} label={t('conversation.tool.copyCommand')} />
            </>
          )}
          {prompt && (
            <Section title={t('conversation.tool.task')}>
              <div className="conv-prompt">{prompt}</div>
            </Section>
          )}
          {plan && <Markdown text={plan} variant="compact" base={ctx.base} onOpenPath={ctx.openFile} className="conv-tool-md" />}
          {rawInput && (
            <Section title={t('conversation.tool.input')}>
              <pre className="conv-pre">{rawInput}</pre>
            </Section>
          )}
          {changes.map((c, i) => (
            <ChangeView key={i} change={c} header={changes.length > 1} ctx={ctx} />
          ))}
          {results.length > 0 &&
            (prompt || rawInput ? (
              <Section title={t('conversation.tool.result')}>
                <Results content={results} kind={kind} ctx={ctx} />
              </Section>
            ) : (
              <Results content={results} kind={kind} ctx={ctx} />
            ))}
          {hasSummary && (
            <Section title={t('conversation.tool.result')}>
              <Markdown text={tm!.summary!} variant="compact" base={ctx.base} onOpenPath={ctx.openFile} className="conv-tool-md" />
            </Section>
          )}
          {hasError && <div className="conv-ask-error">{tm!.error}</div>}
          {kind === 'execute' && !results.length && status === 'completed' && (
            <div className="conv-note">{t('conversation.tool.noOutput')}</div>
          )}
          {kind === 'execute' && code !== undefined && <div className="conv-note">{t('conversation.tool.exitCode', { code })}</div>}
        </div>
      )}
    </div>
  );
}
