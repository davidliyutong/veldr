import { fillInput } from '@workspace/ui/testing/input';
import { act, createElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect } from 'vitest';
import type { SourceEvent } from '@workspace/conversation/model';
import { Conversation, type ConversationProps } from '@workspace/session-views/conversation/Conversation';
import { FakeSource } from '@workspace/conversation/testing/fakeSource';

export let host: HTMLDivElement;
let root: Root | undefined;
let scope: ParentNode;

/** A fresh pane per test. Composer popovers and menus live outside the pane. */
export function useConversation({ portals = false } = {}) {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  beforeEach(() => {
    host = document.createElement('div');
    document.body.append(host);
    scope = portals ? document.body : host;
  });
  afterEach(async () => {
    try {
      await unmount();
    } finally {
      host.remove();
    }
  });
}

export async function unmount() {
  const current = root;
  root = undefined;
  if (current) await act(async () => current.unmount());
}

/** Does not advance the clock. Streaming tests drive their own animation frames. */
export function render(node: ReactNode) {
  return act(async () => {
    root ??= createRoot(host);
    root.render(node);
  });
}

export const q = <E extends Element = HTMLElement>(sel: string, from = scope) => from.querySelector<E>(sel);
export const qa = <E extends Element = HTMLElement>(sel: string, from = scope) => Array.from(from.querySelectorAll<E>(sel));

export const settle = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

/** Keep lazy Markdown, math and image updates inside act between attempts. */
export async function until(ready: () => unknown) {
  const deadline = Date.now() + 5000;
  while (!ready() && Date.now() < deadline) await settle();
  expect(ready()).toBeTruthy();
}

export async function show(source: ConversationProps['source'], extra: Partial<Omit<ConversationProps, 'source'>> = {}) {
  const props = { source, kind: 'claude', ...extra };
  await render(createElement(Conversation, props));
  await settle();
  return props;
}

/** Replay before subscribing. emit() below delivers events to a mounted pane. */
export async function showEvents(...history: SourceEvent[]) {
  const source = new FakeSource();
  source.emit(...history);
  await show(source);
  return source;
}

export async function emit(source: FakeSource, ...events: SourceEvent[]) {
  await act(async () => source.emit(...events));
  await settle();
}

export const click = (el: Element | null | undefined) => act(async () => void (el as HTMLElement).click());
export const field = () => q<HTMLTextAreaElement>('textarea')!;

export function type(value: string, el: HTMLTextAreaElement | HTMLInputElement = field()) {
  return fillInput(el, value);
}

export async function key(init: KeyboardEventInit = {}, el: Element = field()) {
  const ev = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...init });
  await act(async () => void el.dispatchEvent(ev));
  await settle();
  return ev;
}
