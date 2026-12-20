import { switchHot } from '../../../e2e/harness/settings.ts';
// End-to-end Agent Collaboration tests: real hub, real desktop Electron UI,
// real stdio `<slug> collab-mcp` processes spawned by the fake Codex and ACP
// (`kimi`) agents:
//   1. Two agents exchange messages & replies over stdio collab-mcp with zero
//      approval popups (flat per-user trust pool).
//   2. Sending `normal` vs `urgent` to a busy (`hold`) ACP agent: `normal`
//      returns `queued_until_idle` with an explicit `urgent` hint, while
//      `urgent` immediately interrupts the in-flight turn and preserves history.
//   3. Switch & Handover from Orchestrator A to A2 stops A, marks A read-only,
//      and transparently routes Worker B's reply to the old messageId straight
//      to takeover session A2 with the routing envelope note.

import { test, expect, type Locator, type Page } from '../../../e2e/harness/fixtures';
import { chatPane, chats } from '../../../e2e/harness/chat';
import type { Instance } from '../../../e2e/harness/instance';
import { waitFor } from '../../../e2e/harness/wait';

type AgentKind = 'kimi' | 'codex';
const LABEL: Record<AgentKind, string> = { kimi: 'Kimi Code', codex: 'Codex' };

async function enableCollab(instance: Instance, wsId: string) {
  await switchHot(instance, 'collab', true);
  await instance.api('PUT', `/api/p/collab/workspaces/local/${encodeURIComponent(wsId)}`, { mcpEnabled: true });
}

async function listChatsOrEmpty(instance: Instance) {
  try {
    return await chats(instance);
  } catch {
    return [];
  }
}

/** Opens a new chat tab of `kind` and returns its focused pane and created chat id. */
async function openAgentChat(page: Page, instance: Instance, kind: AgentKind): Promise<{ pane: Locator; chatId: string }> {
  const beforeIds = new Set((await listChatsOrEmpty(instance)).map((c) => c.id));
  const prevTabs = await page.getByRole('tablist', { name: 'Tabs' }).getByRole('tab').count();
  await page.locator('[data-new-tab-kinds]').first().click();
  await page.getByRole('menuitem', { name: `${LABEL[kind]} Chat`, exact: true }).click();
  await expect(page.getByRole('tablist', { name: 'Tabs' }).getByRole('tab')).toHaveCount(prevTabs + 1);
  const created = await waitFor(async () => (await listChatsOrEmpty(instance)).find((c) => !beforeIds.has(c.id)) ?? null, {
    what: `new ${kind} chat on host`,
    timeout: 15_000,
  });
  const pane = chatPane(page);
  await expect(pane.locator('.chat-state')).toHaveText('Ready', { timeout: 15_000 });
  return { pane, chatId: created.id };
}

async function sendTo(pane: Locator, kind: AgentKind, text: string) {
  const box = pane.getByRole('textbox', { name: `Message to ${LABEL[kind]}` });
  await box.fill(text);
  await box.press('Enter');
  await expect(box).toHaveValue('');
}

const logOf = (pane: Locator, kind: AgentKind) => pane.getByRole('log', { name: `Conversation with ${LABEL[kind]}` });

/** Waits until the chat's fake agent has completed the real stdio `collab-mcp` tools/list handshake. */
async function waitMcpConnected(pane: Locator) {
  await expect(pane.locator('[data-collab-mcp="injected"]')).toBeVisible({ timeout: 20_000 });
}

/** Activates the tab showing `chatId` (by matching its tab index via layout or chat title). */
async function focusTabByText(page: Page, text: string | RegExp): Promise<Locator> {
  const tab = page.getByRole('tablist', { name: 'Tabs' }).getByRole('tab', { name: text }).first();
  await expect(tab).toBeVisible({ timeout: 10_000 });
  await tab.click();
  return chatPane(page);
}

/** Triggers Switch & Handover from the active chat pane's header menu to `targetKind`. */
async function switchAndHandoverViaUi(page: Page, pane: Locator, targetKind: AgentKind) {
  const switchBtn = pane.locator('.pane-header button[aria-label="Switch Agent"]');
  if (await switchBtn.isVisible()) {
    await switchBtn.click();
  } else {
    await pane.locator('.pane-header [data-action-more]').click();
    const switchItem = page.getByRole('menuitem', { name: 'Switch Agent', exact: true });
    await expect(switchItem).toBeVisible();
    await switchItem.hover();
  }
  const handoverItem = page.getByRole('menuitem', { name: /Switch & Handover/ });
  await expect(handoverItem).toBeVisible();
  await handoverItem.hover();
  const targetItem = page.getByRole('menuitem', { name: LABEL[targetKind], exact: true }).last();
  await expect(targetItem).toBeVisible();
  await targetItem.click();
}

test('two fake agents exchange messages and replies via real stdio collab-mcp with zero approval popups', async ({
  app,
  instance,
  term,
}) => {
  const wsId = String((await term.layout()).workspaces?.[0]?.id ?? '');
  expect(wsId).not.toBe('');
  await enableCollab(instance, wsId);

  // Start Codex (Agent A) and Kimi Code (Agent B) in the same workspace.
  const a = await openAgentChat(app, instance, 'codex');
  await waitMcpConnected(a.pane);
  await sendTo(a.pane, 'codex', 'orch-ready');
  await expect(logOf(a.pane, 'codex')).toContainText('Echo #1: orch-ready');

  const b = await openAgentChat(app, instance, 'kimi');
  await waitMcpConnected(b.pane);
  await sendTo(b.pane, 'kimi', 'worker-ready');
  await expect(logOf(b.pane, 'kimi')).toContainText('Echo #1: worker-ready');

  // Switch back to Agent A and send a real MCP message_agent call to Agent B.
  const paneA = await focusTabByText(app, /orch-ready/);
  await sendTo(
    paneA,
    'codex',
    `[mcp:collab:message_agent:${JSON.stringify({ toSessionId: b.chatId, subject: 'ping', body: 'hello from codex' })}]`,
  );
  await expect(logOf(paneA, 'codex')).toContainText(`"deliveredToSessionId":"${b.chatId}"`, { timeout: 20_000 });
  await expect(logOf(paneA, 'codex')).toContainText('"effectiveDelivery":"immediate_idle"');

  // Zero approval popups anywhere on screen.
  await expect(app.locator('[data-approval]')).toHaveCount(0);

  // Agent B wakes automatically and receives the message envelope.
  const paneB = await focusTabByText(app, /worker-ready/);
  await expect(logOf(paneB, 'kimi')).toContainText('hello from codex', { timeout: 20_000 });
  await expect(paneB.locator('.chat-state')).toHaveText('Ready', { timeout: 15_000 });

  // Agent B replies via real stdio collab-mcp using $LAST_MSG_ID, again with zero approval popups.
  await sendTo(paneB, 'kimi', `[mcp:collab:reply:${JSON.stringify({ messageId: '$LAST_MSG_ID', body: 'pong from kimi' })}]`);
  await expect(logOf(paneB, 'kimi')).toContainText(`"deliveredToSessionId":"${a.chatId}"`, { timeout: 20_000 });
  await expect(app.locator('[data-approval]')).toHaveCount(0);

  // Agent A receives Agent B's reply automatically.
  const paneA2 = await focusTabByText(app, /orch-ready/);
  await expect(logOf(paneA2, 'codex')).toContainText('pong from kimi', { timeout: 20_000 });
});

test('urgent message interrupts an in-flight hold turn on a busy ACP agent while preserving prior history', async ({
  app,
  instance,
  term,
}) => {
  const wsId = String((await term.layout()).workspaces?.[0]?.id ?? '');
  expect(wsId).not.toBe('');
  await enableCollab(instance, wsId);

  const a = await openAgentChat(app, instance, 'codex');
  await waitMcpConnected(a.pane);
  await sendTo(a.pane, 'codex', 'driver-a');
  await expect(logOf(a.pane, 'codex')).toContainText('Echo #1: driver-a');

  const b = await openAgentChat(app, instance, 'kimi');
  await waitMcpConnected(b.pane);
  await sendTo(b.pane, 'kimi', 'history-before-hold');
  await expect(logOf(b.pane, 'kimi')).toContainText('Echo #1: history-before-hold');

  // Put ACP worker B into a blocking in-flight turn.
  await sendTo(b.pane, 'kimi', 'hold');
  await expect(b.pane.locator('.chat-state')).toHaveText('Working', { timeout: 10_000 });

  // Driver A sends a normal message first: must report queued_until_idle + urgent hint.
  const paneA = await focusTabByText(app, /driver-a/);
  await sendTo(
    paneA,
    'codex',
    `[mcp:collab:message_agent:${JSON.stringify({ toSessionId: b.chatId, subject: 'queued', body: 'waiting normal', priority: 'normal' })}]`,
  );
  await expect(logOf(paneA, 'codex')).toContainText('"effectiveDelivery":"queued_until_idle"', { timeout: 20_000 });
  await expect(logOf(paneA, 'codex')).toContainText("priority: 'urgent'");

  // Driver A sends an urgent message: must report interrupt_now and immediately interrupt B.
  await sendTo(
    paneA,
    'codex',
    `[mcp:collab:message_agent:${JSON.stringify({ toSessionId: b.chatId, subject: 'stop', body: 'urgent redirect now', priority: 'urgent' })}]`,
  );
  await expect(logOf(paneA, 'codex')).toContainText('"effectiveDelivery":"interrupt_now"', { timeout: 20_000 });

  // Worker B's hold turn was cancelled, urgent redirect ran immediately, and prior history is preserved.
  const paneB = await focusTabByText(app, /history-before-hold/);
  await expect(logOf(paneB, 'kimi')).toContainText('urgent redirect now', { timeout: 20_000 });
  await expect(paneB.locator('.chat-state')).toHaveText('Ready', { timeout: 15_000 });
  await expect(logOf(paneB, 'kimi')).toContainText('Echo #1: history-before-hold');
});

test('Switch & Handover marks source chat read-only and routes subsequent worker replies to the takeover agent', async ({
  app,
  instance,
  term,
}) => {
  const wsId = String((await term.layout()).workspaces?.[0]?.id ?? '');
  expect(wsId).not.toBe('');
  await enableCollab(instance, wsId);

  // Orchestrator A (Codex) and Worker B (Kimi Code).
  const a = await openAgentChat(app, instance, 'codex');
  await waitMcpConnected(a.pane);
  await sendTo(a.pane, 'codex', 'orch-codex');
  await expect(logOf(a.pane, 'codex')).toContainText('Echo #1: orch-codex');

  const b = await openAgentChat(app, instance, 'kimi');
  await waitMcpConnected(b.pane);
  await sendTo(b.pane, 'kimi', 'worker-kimi');
  await expect(logOf(b.pane, 'kimi')).toContainText('Echo #1: worker-kimi');

  // Orchestrator A delegates a task to Worker B.
  const paneA = await focusTabByText(app, /orch-codex/);
  await sendTo(
    paneA,
    'codex',
    `[mcp:collab:message_agent:${JSON.stringify({ toSessionId: b.chatId, subject: 'build', body: 'implement feature' })}]`,
  );
  await expect(logOf(paneA, 'codex')).toContainText(`"deliveredToSessionId":"${b.chatId}"`, { timeout: 20_000 });

  // Wait until Worker B received the task (so its session recorded lastCollabMsgId).
  const paneB = await focusTabByText(app, /worker-kimi/);
  await expect(logOf(paneB, 'kimi')).toContainText('implement feature', { timeout: 20_000 });
  await expect(paneB.locator('.chat-state')).toHaveText('Ready', { timeout: 15_000 });

  // Switch back to Orchestrator A and trigger Switch & Handover -> Kimi Code (A2).
  const paneAForHandover = await focusTabByText(app, /orch-codex/);
  const idsBeforeSwitch = new Set((await chats(instance)).map((c) => c.id));
  await switchAndHandoverViaUi(app, paneAForHandover, 'kimi');

  const a2 = await waitFor(async () => (await chats(instance)).find((c) => !idsBeforeSwitch.has(c.id)) ?? null, {
    what: 'takeover chat A2 created',
    timeout: 20_000,
  });
  const paneA2 = chatPane(app);
  await expect(paneA2.locator('.chat-state')).toHaveText('Ready', { timeout: 15_000 });
  await waitMcpConnected(paneA2);

  // Confirm source chat A is stopped and marked read-only with the handover banner.
  await waitFor(async () => (await chats(instance)).find((c) => c.id === a.chatId)?.state === 'closed', {
    what: 'source chat A stopped after handover',
    timeout: 15_000,
  });
  const paneAReadOnly = await focusTabByText(app, /orch-codex/);
  await expect(paneAReadOnly.locator('[data-chat-notice="handed-over"]')).toBeVisible({ timeout: 10_000 });

  // A fresh renderer has no in-memory read-only marker from the switch.
  await app.reload();
  const restored = await focusTabByText(app, /orch-codex/);
  await expect(restored.locator('[data-chat-notice="handed-over"]')).toBeVisible();
  const duplicate = await instance.fetch('POST', '/api/m/local/p/chat/switch', { chat: a.chatId, targetKind: 'kimi', handover: true });
  expect(duplicate.status).toBe(409);
  expect(await duplicate.json()).toMatchObject({ error: 'already_superseded' });
  expect((await chats(instance)).map((c) => c.id).sort()).toEqual([a.chatId, b.chatId, a2.id].sort());

  // Worker B replies to the ORIGINAL messageId sent by A — must transparently route to A2.
  const paneBForReply = await focusTabByText(app, /worker-kimi/);
  await sendTo(
    paneBForReply,
    'kimi',
    `[mcp:collab:reply:${JSON.stringify({ messageId: '$LAST_MSG_ID', body: 'feature done for takeover' })}]`,
  );
  await expect(logOf(paneBForReply, 'kimi')).toContainText(`"deliveredToSessionId":"${a2.id}"`, { timeout: 20_000 });
  await expect(logOf(paneBForReply, 'kimi')).toContainText(`"redirectedFrom":"${a.chatId}"`);

  // Open takeover chat A2 via the read-only banner's button on A and verify A2 received the routed reply!
  const paneAForJump = await focusTabByText(app, /orch-codex/);
  await paneAForJump.locator('[data-chat-notice="handed-over"]').getByRole('button', { name: 'Open Takeover Chat' }).click();
  const focusedA2 = chatPane(app);
  await expect(logOf(focusedA2, 'kimi')).toContainText(`addressed to ${a.chatId}, routed to your takeover session ${a2.id}`, {
    timeout: 20_000,
  });
  await expect(logOf(focusedA2, 'kimi')).toContainText('feature done for takeover');
});
