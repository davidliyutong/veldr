// Lazy entry point for the chat plugin: keeps the chat plugin out of the
// initial app startup chunk while keeping heavy UI surfaces (ChatPane,
// ChatsPanel, SettingsPage, SettingsExtra, ChatUsageItem) in their own
// secondary chunks until opened.
import { createElement, lazy } from 'react';
import { makeChatPlugin } from './plugin';
import { useChats } from './state';

const LazyChatUsageItem = lazy(() => import('./UsageItem').then((m) => ({ default: m.ChatUsageItem })));

function ChatUsageGate() {
  const hasLive = useChats((s) => Object.keys(s.live).length > 0);
  return hasLive ? createElement(LazyChatUsageItem) : null;
}

export const chatPlugin = makeChatPlugin({
  ChatPane: lazy(() => import('./ChatPane').then((m) => ({ default: m.ChatPane }))),
  ChatsPanel: lazy(() => import('./ChatsPanel').then((m) => ({ default: m.ChatsPanel }))),
  ChatSettingsLayout: lazy(() => import('./SettingsPage').then((m) => ({ default: m.ChatSettingsPage }))),
  ChatSettingsExtra: lazy(() => import('./SettingsExtra').then((m) => ({ default: m.ChatSettingsExtra }))),
  ChatUsageItem: ChatUsageGate,
});
