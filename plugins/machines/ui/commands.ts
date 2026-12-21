import { ServerPlus } from 'lucide-react';
import type { CommandDef } from '@host/contributions';
import { openAddMachine } from './dialogState';

export const commands = {
  'app.addMachine': {
    icon: ServerPlus,
    run: () => openAddMachine(),
  },
} satisfies Record<string, CommandDef>;
