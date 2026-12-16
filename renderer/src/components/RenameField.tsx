import { useState } from 'react';
import { InlineRename } from '@workspace/ui/InlineRename';
import { useStore, type Renaming } from '../state/store';

// Keep the displayed default stable even when a terminal changes its title.
export function RenameField({ edit, value, className }: { edit: Renaming; value: string; className?: string }) {
  const [initial] = useState(value);
  return (
    <InlineRename
      className={className}
      value={initial}
      unchanged="cancel"
      onDone={(name) => {
        const s = useStore.getState();
        if (s.renaming !== edit) return;
        s.setRenaming(undefined);
        if (name !== undefined) edit.save(name);
      }}
    />
  );
}
