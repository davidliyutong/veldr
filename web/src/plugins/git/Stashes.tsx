// The Git panel's Stashes tab: the repository's stashes, each shown in the
// graph (a click, or Enter), applied, popped or dropped from its row, or
// all dropped at once; the empty space's menu stashes the changes.

import { useEffect, useState } from 'react';
import { Archive, ArrowUp, Check } from 'lucide-react';
import { useStore } from '../../state/store';
import type { MenuEntry } from '../../contextMenu';
import { t } from '../../i18n';
import { EmptyState, IconButton, List, RowContent } from '../../ui';
import { gitApi, type Stash } from './api';
import { copy, openGraph, stashDrop, stashDropAll, stashParams, stashPush } from './ops';
import { runGit } from './state';
import { panelMemory } from './memory';

/** The stashes, read again when the refs moved (version); none when they
 * could not be read (an entry shown must be one the machine has). Those
 * last read are shown while the panel comes back (memory.ts). */
export function useStashes(m: string, root: string, version: number): Stash[] {
  const [stashes, setStashes] = useState<Stash[]>(() => panelMemory(m, root).stashes ?? []);
  useEffect(() => {
    const ac = new AbortController();
    const set = (s: Stash[]) => {
      if (ac.signal.aborted) return;
      panelMemory(m, root).stashes = s;
      setStashes(s);
    };
    gitApi
      .stashes(m, root, ac.signal)
      .then(set)
      .catch(() => set([]));
    return () => {
      ac.abort();
    };
  }, [m, root, version]);
  return stashes;
}

export function Stashes({ m, root, stashes }: { m: string; root: string; stashes: readonly Stash[] }) {
  const viewOnly = useStore((s) => s.viewOnly);
  const menu = (s: Stash): MenuEntry[] => [
    { label: t('git.graph.showInGraph'), run: () => void openGraph(m, root, s.hash) },
    'sep',
    { label: t('git.stash.apply'), disabled: viewOnly, run: () => void runGit(m, root, 'stashApply', stashParams(s)) },
    { label: t('git.stash.pop'), disabled: viewOnly, run: () => void runGit(m, root, 'stashPop', stashParams(s)) },
    'sep',
    { label: t('git.graph.copyHash'), run: () => copy(s.hash) },
    { label: t('git.stash.copyMessage'), run: () => copy(s.message) },
    'sep',
    { label: t('git.stash.drop'), danger: true, disabled: viewOnly, run: () => void stashDrop(m, root, s) },
    { label: t('git.stash.dropAll'), danger: true, disabled: viewOnly, run: () => void stashDropAll(m, root, stashes) },
  ];
  return (
    <List<Stash>
      label={t('git.group.stashes')}
      items={stashes}
      getKey={(s) => s.hash}
      textValue={(s) => s.message}
      // Its changes: the stash selected in the graph, with its files.
      onAction={(_k, s) => void openGraph(m, root, s.hash)}
      renderRow={(s) => <RowContent icon={<Archive />} title={s.message} />}
      rowActions={(s) =>
        viewOnly ? null : (
          <>
            <IconButton icon={Check} label={t('git.stash.apply')} onPress={() => void runGit(m, root, 'stashApply', stashParams(s))} />
            <IconButton icon={ArrowUp} label={t('git.stash.pop')} onPress={() => void runGit(m, root, 'stashPop', stashParams(s))} />
          </>
        )
      }
      rowMenu={({ items }) => (items[0] ? menu(items[0]) : [])}
      blankMenu={() => [
        { label: t('git.stash.push'), disabled: viewOnly, run: () => void stashPush(m, root) },
        {
          label: t('git.stash.dropAll'),
          danger: true,
          disabled: viewOnly || !stashes.length,
          run: () => void stashDropAll(m, root, stashes),
        },
      ]}
      empty={<EmptyState icon={<Archive />}>{t('git.stash.none')}</EmptyState>}
    />
  );
}
