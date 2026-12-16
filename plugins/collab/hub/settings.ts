// Settings for Agent Collaboration (P8, docs/features/47-agent-collab.md).
// All settings are backend-owned (owner: 'backend'); Collaboration MCP and
// Managed Config default OFF and are enabled per workspace by the user.
import { bool, defineModule, int } from '../../../backend/kernel/config/settings/index.ts';

const section = 'collab';

export const COLLAB_MCP_DEFAULT = 'collab.mcp.default';
export const COLLAB_MANAGED_CONFIG_DEFAULT = 'collab.managedConfig.default';
export const COLLAB_APPROVAL_TIMEOUT = 'collab.approvalTimeout';
export const COLLAB_WAIT_TIMEOUT = 'collab.waitTimeout';

export const settings = defineModule({
  sections: [{ id: section, order: 79, domain: 'ai', plugin: 'collab' }],
  settings: {
    [COLLAB_MCP_DEFAULT]: bool({
      owner: 'backend',
      default: false,
      section,
      order: 10,
    }),
    [COLLAB_MANAGED_CONFIG_DEFAULT]: bool({
      owner: 'backend',
      default: false,
      section,
      order: 20,
    }),
    [COLLAB_APPROVAL_TIMEOUT]: int({
      owner: 'backend',
      default: 60,
      min: 10,
      max: 600,
      section,
      order: 30,
    }),
    [COLLAB_WAIT_TIMEOUT]: int({
      owner: 'backend',
      default: 30,
      min: 1,
      max: 120,
      section,
      order: 40,
    }),
  },
});
