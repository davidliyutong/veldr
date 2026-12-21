// Names and marks of the registry's entries and purposes.

import { AGENT_KINDS as KINDS } from '@workspace/client-core/agents';
import { hasMessage, t, type MessageKey } from '../i18n';
import type { providers as Contract } from '../core/builtinContracts';
import { providerName } from './providers';

/** A coding agent's name ("Claude Code"). */
export function agentTitle(kind: string): string {
  return KINDS.find((k) => k.id === kind)?.title ?? kind;
}

/** An entry's name for people. */
export const nameOf = (p: Pick<Contract.ProviderView, 'name' | 'type' | 'kind' | 'id'>): string => providerName(p, agentTitle);

/** A purpose's name: its plugin's message purpose.<id>, a chat's agent. */
export function purposeTitle(p: Pick<Contract.PurposeView, 'id' | 'needs'>): string {
  const k = `settings.purpose.${p.id}`;
  if (hasMessage(k)) return t(k as MessageKey);
  if (p.needs.startsWith('chat:')) return agentTitle(p.needs.slice(5));
  return p.id;
}
