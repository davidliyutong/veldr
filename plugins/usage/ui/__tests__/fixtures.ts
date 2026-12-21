import { pointer } from '@workspace/ui/testing';
import { act } from 'react';
import { vi } from 'vitest';
import { HOVER_OPEN_MS } from '@workspace/ui/HoverCard';
import { dayOf, type UsageAccount, type UsageSnapshot, type UsageWindow, type CostReport, type CostRow, type CostSlot } from '../model';

export const now = Math.floor(Date.now() / 1000);

export function account(key: string, pcts: number[], extra: Partial<UsageAccount> = {}): UsageAccount {
  return {
    key,
    provider: key.split(':')[0],
    status: 'ok',
    machines: ['local'],
    seenAt: now,
    windows: pcts.map((p, i) => ({ kind: i ? 'weekly' : 'session', usedPct: p, resetsAt: now + 3600 * (i + 1), windowSec: 18000 })),
    ...extra,
  };
}

export function snapshot(accounts: UsageAccount[], updatedAt = now - 60): UsageSnapshot {
  return { updatedAt, refresh: 'adaptive', interval: 1800, polling: false, accounts, machines: {}, status: {} };
}

export function session(usedPct: number, label?: string, resetsAt = now + 3600): UsageWindow {
  return { kind: 'session', usedPct, label, resetsAt, windowSec: 18000 };
}
export function weekly(usedPct: number, label?: string, resetsAt = now + 86400): UsageWindow {
  return { kind: 'weekly', usedPct, label, resetsAt, windowSec: 604800 };
}

export function costRow(provider: string, model: string, cost: number, extra: Partial<CostRow> = {}): CostRow {
  return {
    day: dayOf(new Date(now * 1000)),
    provider,
    model,
    machine: 'local',
    input: 1,
    cached: 0,
    cacheWrite: 0,
    output: 1,
    requests: 1,
    cost,
    priced: true,
    ...extra,
  };
}

export function slot(provider: string, machine: string, at: number, cost: number, extra: Partial<CostSlot> = {}): CostSlot {
  return { at, provider, machine, tokens: 1000, requests: 1, cost, priced: true, ...extra };
}

export function costReport(over: Partial<CostReport> = {}): CostReport {
  return {
    generatedAt: now,
    days: 90,
    weekHours: 168,
    monthHours: 750,
    machines: {},
    rows: [],
    ...(over.recent ? { recentSince: now - 8 * 86400 } : {}),
    ...over,
  };
}

export function cycleCost(recent: CostSlot[], rows: CostRow[] = []) {
  return costReport({ recent, rows });
}

export async function hover(anchor: HTMLElement) {
  await pointer(anchor, 'pointerover');
  await act(async () => void (await vi.advanceTimersByTimeAsync(HOVER_OPEN_MS)));
}
