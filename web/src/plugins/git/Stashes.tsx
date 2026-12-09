// The Git panel's stashes: a section of the repository's stashes, each
// shown in the graph (a click), applied, popped or dropped from its row,
// or all dropped at once.

import { useEffect, useState } from 'react';
import { Archive, ArrowUp, Check } from 'lucide-react';
import { useStore } from '../../state/store';
import { openMenu, type MenuEntry } from '../../contextMenu';
import { t } from '../../i18n';
import { useSize } from '../../lib/sizes';
import { Section, TreeRow } from '../../components/tree';
import { gitApi, type Stash } from './api';
import { copy, openGraph, stashDrop, stashDropAll, stashParams } from './ops';
import { runGit } from './state';
import { panelMemory } from './memory';

/** The stashes, read again when the refs moved (version); none shown when
 * they could not be read (an entry shown must be one the machine has).
 * Those last read are shown while the panel comes back (memory.ts). */
export function Stashes({ m, root, version }: { m: string; root: string; version: number }) {
  const viewOnly = useStore((s) => s.viewOnly);
  const rowH = useSize('row');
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
  if (!stashes.length) return null;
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
    <Section id="git.stashes" title={t('git.group.stashes')} count={stashes.length} defaultOpen={false}>
      <div className="git-rows" style={{ height: stashes.length * rowH }}>
        {stashes.map((s, i) => (
          <TreeRow
            key={s.hash}
            className="git-row"
            style={{ top: i * rowH, height: rowH }}
            depth={0}
            icon={<Archive className="git-row-icon" />}
            label={s.message}
            title={s.message}
            // Its changes: the stash selected in the graph, with its files.
            onClick={() => void openGraph(m, root, s.hash)}
            onContextMenu={(e) => openMenu(e, menu(s))}
            actions={
              viewOnly ? undefined : (
                <>
                  <button
                    className="icon"
                    title={t('git.stash.apply')}
                    aria-label={t('git.stash.apply')}
                    onClick={() => void runGit(m, root, 'stashApply', stashParams(s))}
                  >
                    <Check />
                  </button>
                  <button
                    className="icon"
                    title={t('git.stash.pop')}
                    aria-label={t('git.stash.pop')}
                    onClick={() => void runGit(m, root, 'stashPop', stashParams(s))}
                  >
                    <ArrowUp />
                  </button>
                </>
              )
            }
          />
        ))}
      </div>
    </Section>
  );
}
