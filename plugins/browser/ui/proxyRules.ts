// The hosts browser pages reach through a node, which the shell keeps for
// this computer (docs/features/32-browser-and-ports.md, "Hosts through a
// node"). Without a desktop shell there are none.
import { create } from 'zustand';
import {
  isReservedProxyHost,
  matchProxyRule,
  proxyPattern,
  type ProxyRule,
  type ProxyRuleResult,
  type ProxyRuleSet,
  type ProxyRulesSnapshot,
} from '@workspace/desktop-contract';
import { host } from '@host/desktop';
import { t } from '@host/i18n';
import { useStore } from '@host/windowState';
import { isRemote } from './api';

export { proxyPattern, type ProxyRule };

export const useProxyRules = create<ProxyRulesSnapshot>(() => ({ ok: false, rules: [] }));

export async function loadProxyRules(): Promise<void> {
  useProxyRules.setState(await host().browser.proxyRules(), true);
}

/** Follows the rules, which any window may change, until signal aborts. */
export function bindProxyRules(signal: AbortSignal): void {
  const load = () => void loadProxyRules().catch(() => {});
  signal.addEventListener('abort', host().browser.onProxyRulesChanged(load), { once: true });
  load();
}

class ProxyRuleError extends Error {
  constructor(readonly code: Extract<ProxyRuleResult, { ok: false }>['error']) {
    super(t(`browser.proxy.error.${code}`));
  }
}

async function done(change: Promise<ProxyRuleResult>): Promise<void> {
  const r = await change;
  await loadProxyRules();
  if (!r.ok) throw new ProxyRuleError(r.error);
}

/** A change made outside a form says in a toast why it failed. */
export const sayFailed = (e: unknown) =>
  useStore.getState().toast(e instanceof Error ? e.message : String(e), undefined, undefined, 'error');

/** Each settles once the pages' sessions have the new routes; the shell then
 * loads the pages again whose hosts moved. */
export const setProxyRule = (rule: ProxyRuleSet) => done(host().browser.setProxyRule(rule));
export const enableProxyRule = (pattern: string, enabled: boolean) => done(host().browser.enableProxyRule(pattern, enabled));
export const removeProxyRule = (pattern: string) => done(host().browser.removeProxyRule(pattern));

/** The host of an address as rules know it; none for one no rule can hold. */
export function proxyHost(url: string | undefined): string | undefined {
  try {
    const name = new URL(url ?? '').hostname.replace(/^\[|\]$|\.$/g, '');
    return name && !isReservedProxyHost(name) ? name : undefined;
  } catch {
    return undefined;
  }
}

/** The rule an address goes by now. */
export const proxyRuleOf = (rules: readonly ProxyRule[], url: string | undefined) => {
  const name = proxyHost(url);
  return name ? matchProxyRule(rules, name) : undefined;
};

/** Whether machine m can be a proxy: pages already connect from this computer. */
export const canProxy = (m: string) => isRemote(m);

/** The node of a rule: this hub's by its label, another hub's by its id. */
export function proxyNode(rule: ProxyRule): { label: string; here: boolean; ready: boolean } {
  const here = rule.hubId === useProxyRules.getState().hubId;
  const machine = here ? useStore.getState().machines[rule.machine] : undefined;
  return { label: machine?.label ?? rule.machine, here, ready: machine?.status === 'ready' };
}
