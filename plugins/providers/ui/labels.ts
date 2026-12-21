import { usageProvider } from '@workspace/client-core/agents';
import { hasMessage, t, type MessageKey } from '@host/i18n';
import type { Capability, ProviderType, ProviderView, PurposeView } from '../shared/contract.ts';
import { agentTitle } from '@host/aiLabels';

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

export function purposeDescription(p: Pick<PurposeView, 'id' | 'needs'>): string | undefined {
  const k = `settings.purpose.${p.id}.desc`;
  if (hasMessage(k)) return t(k as MessageKey);
  if (p.needs.startsWith('chat:')) return t('providers.purpose.chatDesc', { agent: agentTitle(p.needs.slice(5)) });
  return undefined;
}

/** What an entry can be used for, as its row's summary lists it. */
export function capsLabel(caps: readonly Capability[]): string {
  const out: string[] = [];
  if (caps.some((c) => c.startsWith('chat:'))) out.push(t('providers.cap.chat'));
  if (caps.includes('text')) out.push(t('providers.cap.text'));
  if (caps.includes('fim')) out.push(t('providers.cap.fim'));
  if (caps.includes('speech')) out.push(t('providers.cap.speech'));
  return out.join(t('providers.listSeparator'));
}
