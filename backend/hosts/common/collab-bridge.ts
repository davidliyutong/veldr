// Host-level composition bridges connecting collabFeature to terminalsFeature
// and chatFeature without features importing each other directly.
import { Fail } from '#kernel/fail.ts';
import { HIDDEN_LABEL, hidden } from '#shared/proto/agentproto/index.ts';
import * as chat from '#shared/proto/chatproto/index.ts';
import type { ChatFeature } from '#features/chat/hub.ts';
import type { TerminalsFeature } from '#features/terminals/hub.ts';
import type { ChatBridge, TerminalBridge, TerminalInfo } from '#features/collab/types.ts';

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isHiddenTermRecord(rec: unknown): boolean {
  if (!isObject(rec)) return false;
  const name = typeof rec.name === 'string' ? rec.name : '';
  const labels = isObject(rec.labels) ? rec.labels : {};
  const labelVal = labels[HIDDEN_LABEL];
  return hidden(name, typeof labelVal === 'string' ? labelVal : '');
}

/** Connects collab's terminal tools to terminalsFeature.
 * Always skips hidden terminals (chat-host) and ALWAYS passes `lines: 0`
 * to herdr-core's `terminal.read` so background reads never scroll programs. */
export function buildCollabTerminalBridge(terminals: TerminalsFeature): TerminalBridge {
  return {
    async list(nodeId) {
      const b = terminals.existing(nodeId);
      if (!b) return [];
      const out: TerminalInfo[] = [];
      for (const addr of b.live()) {
        if (b.isHidden(addr)) continue;
        const rec = b.record(addr);
        if (!rec || isHiddenTermRecord(rec)) continue;
        const labels = isObject(rec.labels) ? rec.labels : {};
        out.push({
          terminalId: addr,
          nodeId,
          workspaceId: typeof labels.workspace === 'string' ? labels.workspace : undefined,
          title: typeof rec.title === 'string' ? rec.title : typeof rec.name === 'string' ? rec.name : addr,
          state: typeof rec.state === 'string' ? rec.state : 'live',
          cwd: typeof rec.cwd === 'string' ? rec.cwd : undefined,
          cols: typeof rec.cols === 'number' ? rec.cols : undefined,
          rows: typeof rec.rows === 'number' ? rec.rows : undefined,
          protected: labels.protected === '1' || labels.protected === 'true',
        });
      }
      return out;
    },

    async readScreen(nodeId, terminalId, opts) {
      const b = terminals.existing(nodeId);
      const conn = b?.connection();
      if (!b || !conn) throw new Fail('terminals_unavailable', 503, 'terminal core is not connected');
      const local = b.localTarget(terminalId);
      if (local === null || b.isHidden(local)) throw new Fail('not_found', 404, 'terminal not found');
      const rec = await conn.call<unknown>('terminal.get', { terminal: local }, { signal: opts.signal });
      if (!isObject(rec) || typeof rec.address !== 'string' || isHiddenTermRecord(rec) || b.isHidden(rec.address)) {
        throw new Fail('not_found', 404, 'terminal not found');
      }
      // Explicitly enforce lines: 0 per AGENTS.md & PLAN.md §9.3.
      const res = await conn.call<{ text?: string }>('terminal.read', { terminal: rec.address, lines: 0 }, { signal: opts.signal });
      return { text: typeof res?.text === 'string' ? res.text : '' };
    },

    async sendText(nodeId, terminalId, text, signal) {
      const sh = terminals.shells(nodeId);
      if (!sh) throw new Fail('terminals_unavailable', 503, 'terminal core is not connected');
      await sh.send(terminalId, text, signal);
    },

    async sendKeys(nodeId, terminalId, data, signal) {
      const sh = terminals.shells(nodeId);
      if (!sh) throw new Fail('terminals_unavailable', 503, 'terminal core is not connected');
      await sh.send(terminalId, data, signal);
    },

    async spawn(nodeId, opts) {
      const b = terminals.existing(nodeId);
      const conn = b?.connection();
      if (!b || !conn) throw new Fail('terminals_unavailable', 503, 'terminal core is not connected');
      const labels: Record<string, string> = { workspace: opts.workspaceId };
      if (opts.label) labels.label = opts.label;
      const res = await conn.call<Record<string, unknown>>(
        'terminal.run',
        {
          ...(opts.command ? { argv: ['/bin/sh', '-c', opts.command] } : {}),
          ...(opts.cwd ? { cwd: opts.cwd } : {}),
          keep: true,
          labels,
        },
        { signal: opts.signal },
      );
      const id =
        typeof res?.address === 'string'
          ? res.address
          : isObject(res?.terminal) && typeof res.terminal.address === 'string'
            ? res.terminal.address
            : '';
      if (!id) throw new Fail('spawn_failed', 502, 'terminal core returned no terminal address');
      return { terminalId: id };
    },

    async close(nodeId, terminalId, signal) {
      const b = terminals.existing(nodeId);
      const conn = b?.connection();
      if (!b || !conn) throw new Fail('terminals_unavailable', 503, 'terminal core is not connected');
      const local = b.localTarget(terminalId);
      if (local === null || b.isHidden(local)) throw new Fail('not_found', 404, 'terminal not found');
      const rec = await conn.call<unknown>('terminal.get', { terminal: local }, { signal });
      if (!isObject(rec) || typeof rec.address !== 'string' || isHiddenTermRecord(rec) || b.isHidden(rec.address)) {
        throw new Fail('not_found', 404, 'terminal not found');
      }
      await conn.call('terminal.kill', { terminal: rec.address }, { signal });
    },
  };
}

/** Connects collab's start_agent / wake / handoff tools to chatFeature. */
export function buildCollabChatBridge(chatFeat: ChatFeature): ChatBridge {
  return {
    async startAgent(opts) {
      const board = chatFeat.switchboard();
      if (!board) throw new Fail('chat_unavailable', 503, 'chat switchboard unavailable');
      const res = await board.request(
        opts.nodeId,
        {
          op: chat.Op.New,
          kind: opts.agentKind,
          cwd: opts.cwd,
        },
        { start: true, agent: true, signal: opts.signal ?? AbortSignal.timeout(30_000) },
      );
      const created = isObject(res.chat) && typeof res.chat.id === 'string' ? res.chat.id : '';
      if (!created) throw new Fail('start_agent_failed', 502, 'chat host returned no chat id');
      return { sessionId: created };
    },

    async wakeAgent(opts) {
      const board = chatFeat.switchboard();
      if (!board) throw new Fail('chat_unavailable', 503, 'chat switchboard unavailable');
      const c = await board.connect(opts.nodeId, {
        start: true,
        agent: true,
        signal: opts.signal ?? AbortSignal.timeout(30_000),
      });
      try {
        await c.sendLine(`{"op":${JSON.stringify(chat.Op.Attach)},"chat":${JSON.stringify(opts.sessionId)},"from":18446744073709551615}\n`);
        const promptText = `[collab message ${opts.messageId} from ${opts.fromSessionId} (chain ${opts.chainId})]${opts.subject ? ` ${opts.subject}:` : ''}\n${opts.body}`;
        await c.write(chat.line({ op: chat.CommandOp.Prompt, id: `wake-${opts.messageId}`, text: promptText }));
      } finally {
        c.close();
      }
    },
  };
}
