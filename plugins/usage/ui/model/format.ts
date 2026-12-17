// Formatting helpers for durations, labels, alerts, thresholds, currency and tokens.
import { AGENT_KINDS } from '@workspace/client-core/agents';
import { hasMessage, t, type MessageKey } from '@host/i18n';
import type { MergedUsageAccount, UsageAlert, UsageWindow } from './types';

/** Formatted monetary value summary for a merged multi-account provider
 * (used in tiles, overview row, provider detail bar, and status bar hover). */
export function mergedValueText(a: MergedUsageAccount, remaining: boolean): string | undefined {
  const { summary } = a;
  if (summary.capacityUsd !== undefined && summary.availableUsd !== undefined) {
    return remaining
      ? t('usage.merged.valueLeft', { avail: money(summary.availableUsd), total: money(summary.capacityUsd) })
      : t('usage.merged.valueUsed', { used: money(summary.usedUsd ?? 0), total: money(summary.capacityUsd) });
  }
  if (summary.usedUsd !== undefined && summary.usedUsd > 0) {
    return t('usage.merged.spentSoFar', { used: money(summary.usedUsd) });
  }
  if (summary.availableUsd !== undefined) return t('usage.merged.balance', { avail: money(summary.availableUsd) });
  return undefined;
}

/** A duration in days and hours, hours and minutes, or minutes. */
export function duration(sec: number): string {
  const s = Math.max(0, Math.round(sec));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d > 0) return t('usage.dur.dh', { d, h });
  if (h > 0) return t('usage.dur.hm', { h, m });
  return t('usage.dur.m', { m: Math.max(m, s > 0 ? 1 : 0) });
}

/** A window's name: its label, else its kind's. */
export function windowName(w: UsageWindow): string {
  const kind = t(`usage.kind.${w.kind}` as 'usage.kind.session');
  // A labelled session or weekly window (a group of models) says which it is.
  if (w.label) return w.kind === 'model' ? w.label : `${w.label} · ${kind}`;
  return kind;
}

/** A window's human cycle/row label ("5 hours", "Weekly", "Monthly", or model
 * name), shared by UsagePanel and StatusItem hover summaries. */
export function cycleWindowLabel(w: UsageWindow, grouped = false): string {
  if (w.kind === 'model') return w.label ?? t('usage.kind.model');
  const hours = w.kind === 'session' && w.windowSec && w.windowSec % 3600 === 0 ? w.windowSec / 3600 : 0;
  const kind = hours ? t('usage.kind.hours', { n: hours }) : t(`usage.kind.${w.kind}` as 'usage.kind.session');
  return w.label && !grouped ? `${w.label} · ${kind}` : kind;
}

/** A provider's name: its own word, else the name of the coding agent
 * whose provider it is (a kind's usageProvider), else its id. */
export function providerName(p: string): string {
  const own = `usage.provider.${p}`;
  if (hasMessage(own)) return t(own as MessageKey);
  return AGENT_KINDS.find((k) => k.usageProvider === p)?.title ?? p;
}

/** The thresholds setting as numbers, ascending. */
export function parseThresholds(v: unknown): number[] {
  const list = Array.isArray(v) ? v : ['80', '95'];
  return list
    .map((x) => Number(x))
    .filter((n) => Number.isFinite(n) && n > 0 && n <= 100)
    .sort((a, b) => a - b);
}

/** The text of an alert. */
export function alertText(a: UsageAlert): string {
  const who = [providerName(a.provider), a.email].filter(Boolean).join(' · ');
  const name = windowName(a.window);
  const now = Date.now() / 1000;
  switch (a.kind) {
    case 'threshold':
      return t('usage.alert.threshold', {
        who,
        window: name,
        pct: Math.round(a.window.usedPct),
        reset: a.window.resetsAt ? duration(a.window.resetsAt - now) : '–',
      });
    case 'reset':
      return t('usage.alert.reset', { who, window: name });
    case 'pace':
      return t('usage.alert.pace', { who, window: name, in: duration((a.window.pace?.exhaustsAt ?? now) - now) });
  }
}

/** A model's name for the status bar: without the vendor's prefix and a
 * date at the end (claude-opus-4-6-20260101: opus-4-6). */
export function shortModel(model: string): string {
  return model.replace(/^(claude|anthropic)[-/]/, '').replace(/-\d{8}$/, '');
}

export function money(v: number): string {
  return v >= 100 ? `$${v.toFixed(0)}` : `$${v.toFixed(2)}`;
}

export function spendText(value: number, partial: boolean) {
  return partial ? (value > 0 ? '≥' + money(value) : t('usage.cost.unknown')) : money(value);
}

export function tokens(n: number): string {
  if (n >= 1e9) return `${(n / 1e9).toFixed(1)}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}k`;
  return String(n);
}

/** A token count for the status bar: whole thousands ("84k"), millions
 * with a decimal below ten ("1.2M"). */
export function tokensShort(n: number): string {
  const k = Math.round(n / 1e3);
  if (k >= 1000) return n >= 1e7 ? `${Math.round(n / 1e6)}M` : `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `${k}k`;
  return String(Math.max(0, Math.round(n)));
}
