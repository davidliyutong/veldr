// Names and marks of the registry's entries and purposes.

import { AGENT_KINDS as KINDS, usageProvider } from '../conversation/kinds';
import { hasMessage, t, type MessageKey } from '../i18n';
import type { Capability, ProviderType, ProviderView, PurposeView } from './types';
import { providerName } from './providers';

/** A coding agent's name ("Claude Code"). */
export function agentTitle(kind: string): string {
  return KINDS.find((k) => k.id === kind)?.title ?? kind;
}

/** An entry's name for people. */
export const nameOf = (p: Pick<ProviderView, 'name' | 'type' | 'kind' | 'id'>): string => providerName(p, agentTitle);

/** The kind of entry, as the list and the Add menu say it. */
export function typeLabel(type: ProviderType): string {
  return t(`aiProviders.type.${type}` as MessageKey);
}

/** The mark ProviderLogo draws for an entry (usage/logos.tsx). */
export function logoOf(p: Pick<ProviderView, 'type' | 'kind' | 'baseUrl' | 'name'>): string {
  if (p.type === 'agent' && p.kind) return usageProvider(p.kind) ?? p.kind;
  if (p.type === 'anthropic') return 'claude';
  if (p.type === 'openai') return 'codex';
  if (p.type === 'gemini') return 'antigravity';
  const where = `${p.baseUrl ?? ''} ${p.name}`.toLowerCase();
  if (where.includes('generativelanguage.googleapis.com') || where.includes('gemini')) return 'antigravity';
  if (where.includes('deepseek')) return 'deepseek';
  if (where.includes('moonshot') || where.includes('kimi')) return 'kimi';
  if (where.includes('x.ai') || where.includes('grok')) return 'grok';
  return p.type;
}

/** A purpose's name: its plugin's message purpose.<id>, a chat's agent. */
export function purposeTitle(p: Pick<PurposeView, 'id' | 'needs'>): string {
  const k = `settings.purpose.${p.id}`;
  if (hasMessage(k)) return t(k as MessageKey);
  if (p.needs.startsWith('chat:')) return agentTitle(p.needs.slice(5));
  return p.id;
}

export function purposeDescription(p: Pick<PurposeView, 'id' | 'needs'>): string | undefined {
  const k = `settings.purpose.${p.id}.desc`;
  if (hasMessage(k)) return t(k as MessageKey);
  if (p.needs.startsWith('chat:')) return t('aiProviders.purpose.chatDesc', { agent: agentTitle(p.needs.slice(5)) });
  return undefined;
}

/** What an entry can be used for, as its row's summary lists it. */
export function capsLabel(caps: readonly Capability[]): string {
  const out: string[] = [];
  if (caps.some((c) => c.startsWith('chat:'))) out.push(t('aiProviders.cap.chat'));
  if (caps.includes('text')) out.push(t('aiProviders.cap.text'));
  if (caps.includes('fim')) out.push(t('aiProviders.cap.fim'));
  if (caps.includes('speech')) out.push(t('aiProviders.cap.speech'));
  return out.join(t('aiProviders.listSeparator'));
}
