// How the basket's rows name what they hold: from the reference's fields
// and what the page has at hand (a terminal's name, a plugin's name of its
// object), never from a copy kept with the reference (objects.ts).
import { Cpu, FileDiff, FileText, Folder, GitCommitHorizontal, SquareTerminal, TextQuote, type LucideIcon } from 'lucide-react';
import { t } from '@host/i18n';
import type { ObjectRef } from '@workspace/ui/objects';
import { useStore } from '@host/windowState';
import { terms } from '@host/terminals';
import { baseName, machineName, pluginLabel, terminalName } from './context';

export interface ItemLabel {
  icon: LucideIcon;
  title: string;
  /** Its second words: what kind of thing, where. */
  meta: string;
}

const parentOf = (p: string) => p.replace(/\/+$/, '').replace(/\/[^/]*$/, '') || '/';

/** The first line of a text that has words, cut. */
function firstLine(text: string, max = 120): string {
  const line = text.split('\n').find((l) => l.trim()) ?? '';
  const s = line.trim();
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

/** How a row names an object; machines are named while there are several. */
export function itemLabel(ref: ObjectRef): ItemLabel {
  const several = useStore.getState().order.length > 1;
  const where = (...words: (string | undefined)[]) =>
    [...words, several && ref.m ? machineName(ref.m) : undefined].filter(Boolean).join(' · ');
  switch (ref.kind) {
    case 'file':
      return { icon: FileText, title: baseName(ref.path), meta: where(parentOf(ref.path)) };
    case 'dir':
      return { icon: Folder, title: `${baseName(ref.path)}/`, meta: where(parentOf(ref.path)) };
    case 'terminal':
      return {
        icon: SquareTerminal,
        title: terminalName(ref.m, ref.terminal),
        meta: where(t('basket.kind.terminal'), terms.directory(ref.m, ref.terminal)),
      };
    case 'textSelection': {
      const lines = ref.text.replace(/\n+$/, '').split('\n').length;
      const from = ref.pane && terms.terminal(ref.m, ref.pane) ? terminalName(ref.m, ref.pane) : undefined;
      return { icon: TextQuote, title: firstLine(ref.text), meta: where(t('basket.kind.selection', { n: lines }), from) };
    }
    case 'gitChange': {
      // Its folder in the repository, after the repository's name.
      const dir = ref.path.includes('/') ? `${baseName(ref.repo)}/${parentOf(ref.path)}` : baseName(ref.repo);
      return { icon: FileDiff, title: baseName(ref.path), meta: where(t(ref.staged ? 'basket.kind.staged' : 'basket.kind.change'), dir) };
    }
    case 'commit': {
      const short = ref.hash.slice(0, 7);
      const named = pluginLabel(ref);
      return {
        icon: GitCommitHorizontal,
        title: named ?? short,
        meta: where(t('basket.kind.commit'), named ? short : undefined, baseName(ref.repo)),
      };
    }
    case 'process':
      return {
        icon: Cpu,
        title: pluginLabel(ref) ?? t('basket.kind.process', { pid: ref.pid }),
        meta: where(t('basket.kind.pid', { pid: ref.pid })),
      };
    default:
      return { icon: FileText, title: ref.kind, meta: where() };
  }
}
