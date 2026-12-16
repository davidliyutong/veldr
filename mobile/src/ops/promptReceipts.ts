import type { UncertainActionRecord } from '../storage/idb';
import type { MobileOpEvent } from './hubTypes';

type Fields = Readonly<Record<string, unknown>>;
const object = (value: unknown): value is Fields => !!value && typeof value === 'object' && !Array.isArray(value);

function key(target: Fields, clientId: unknown) {
  const { machineId, chatId } = target;
  if (
    typeof machineId !== 'string' ||
    !machineId ||
    typeof chatId !== 'string' ||
    !chatId ||
    typeof clientId !== 'string' ||
    !clientId ||
    clientId.length > 256
  )
    return;
  return JSON.stringify([machineId, chatId, clientId]);
}

// Only positive evidence of prompt acceptance. Absence from a page or a
// queue says nothing about delivery. Keep just identifiers while a delayed
// review read, local Undo or disconnect can still race a receipt.
export class PromptReceipts {
  private readonly recent = new Set<string>();

  private remember(target: Fields, clientId: unknown) {
    const id = key(target, clientId);
    if (!id) return false;
    this.recent.delete(id);
    this.recent.add(id);
    if (this.recent.size > 256) this.recent.delete(this.recent.values().next().value!);
    return true;
  }

  private event(target: Fields, ev: unknown, queuedSnapshot = false) {
    if (!object(ev) || ev.live === true) return false;
    if (!queuedSnapshot && (!Number.isSafeInteger(ev.seq) || Number(ev.seq) <= 0)) return false;
    if (ev.t === 'queued') {
      if (typeof ev.message !== 'string' || !ev.message || (ev.state !== 'queued' && ev.state !== 'taken')) return false;
    } else if (queuedSnapshot || ev.t !== 'user') return false;
    return this.remember(target, ev.clientId);
  }

  private page(target: Fields, items: unknown, queuedSnapshot = false) {
    if (!Array.isArray(items)) return false;
    let found = false;
    for (const item of items) if (this.event(target, item, queuedSnapshot)) found = true;
    return found;
  }

  observe({ event, data }: MobileOpEvent) {
    if (event === 'chat.event') return this.event(data, data.ev);
    if (event === 'chat.attached') return this.page(data, data.queued, true);
    return false;
  }

  acknowledged(op: string, params: Fields, result: unknown) {
    if (op === 'chat.send') return this.remember(params, params.clientId);
    if (op === 'chat.read' && object(result)) return this.page(params, result.events);
    return false;
  }

  has(params: Fields) {
    const id = key(params, params.clientId);
    return !!id && this.recent.has(id);
  }

  resolves(item: UncertainActionRecord) {
    return item.kind === 'chat' && !item.reviewOnly && !!item.payload && this.has(item.payload);
  }
}
