// Compatibility of the Codex adapter's wire and config assumptions against
// both the pinned app-server schema (spec/codex-app-server) and, in extended
// tests, the locally installed `codex` binary (`codex app-server generate-ts`
// and `generate-json-schema`).
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from '../../../../../backend/shared/vendor/zod.ts';
import { NAME, SLUG } from '../../../../../backend/shared/lib/brand.ts';
import { MODES } from '../../../../../backend/shared/proto/chatproto/index.ts';
import { extended } from '../../../../../backend/shared/testdata/extended.ts';
import { tempDir } from '../../../../../backend/shared/testdata/tempdir.ts';
import type { McpServer } from '../../adapter.ts';
import type { ClientNotificationMethod, ClientRequests, ServerNotificationMethod, ServerRequests } from '../../codex/appserver.gen.ts';
import {
  forkParams,
  mcpConfig,
  mcpOffConfig,
  modelListParams,
  policy,
  threadParams,
  turnParams,
  userMcpNames,
} from '../../codex/config.ts';
import { toUserInput } from '../../codex/mapping.ts';
import { M, QUIET, initialize, refuse } from '../../codex/protocol.ts';
import { ServerRequest, type Conn } from '../../codex/rpc.ts';
import { SCHEMA_FILE, SPEC } from './testing.ts';

const REQUIRED_CLIENT_REQUESTS = [
  'initialize',
  'model/list',
  'account/read',
  'config/read',
  'thread/start',
  'thread/resume',
  'thread/fork',
  'thread/revert',
  'thread/list',
  'thread/turns/list',
  'thread/compact/start',
  'thread/backgroundTerminals/list',
  'thread/backgroundTerminals/terminate',
  'thread/backgroundTerminals/clean',
  'thread/inject_items',
  'turn/start',
  'turn/steer',
  'turn/interrupt',
] as const satisfies readonly (keyof ClientRequests)[];

const REQUIRED_CLIENT_NOTIFICATIONS = ['initialized'] as const satisfies readonly ClientNotificationMethod[];

const REQUIRED_SERVER_NOTIFICATIONS = [
  'turn/started',
  'turn/completed',
  'item/started',
  'item/completed',
  'item/agentMessage/delta',
  'item/plan/delta',
  'item/reasoning/summaryTextDelta',
  'item/reasoning/summaryPartAdded',
  'item/commandExecution/outputDelta',
  'item/commandExecution/terminalInteraction',
  'process/exited',
  'thread/reverted',
  'thread/tokenUsage/updated',
  'account/rateLimits/updated',
  'thread/name/updated',
  'error',
  'serverRequest/resolved',
] as const satisfies readonly ServerNotificationMethod[];

const REQUIRED_SERVER_REQUESTS = Object.values(M) as readonly (keyof ServerRequests)[];

type Definitions = Record<string, Record<string, unknown>>;

/** Normalizes JSON Schema Draft-07 nodes that declare `required` without an
 * explicit `type: "object"` / `properties` entry (e.g. `oneOf` discriminators
 * in Codex 0.175.0's DynamicToolCallResponse), which zod's fromJSONSchema
 * otherwise treats as unconstrained `any`. */
function normalizeRequiredNodes(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(normalizeRequiredNodes);
  if (typeof node !== 'object' || node === null) return node;
  const obj = node as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) out[k] = normalizeRequiredNodes(v);
  if (Array.isArray(out.required) && out.required.length > 0 && out.type === undefined) {
    out.type = 'object';
    const props = typeof out.properties === 'object' && out.properties !== null ? { ...(out.properties as Record<string, unknown>) } : {};
    for (const req of out.required) {
      if (typeof req === 'string' && !(req in props)) props[req] = {};
    }
    out.properties = props;
  }
  return out;
}

/** Flattens a Codex JSON schema bundle into one definitions namespace and
 * builds on-demand zod validators (same convention as testing.ts). */
function loadSchemaBundle(schemaPath: string) {
  const root = JSON.parse(readFileSync(schemaPath, 'utf8')) as { definitions: Definitions & { v2: Definitions } };
  const flat: Definitions = { ...root.definitions.v2 };
  for (const [k, v] of Object.entries(root.definitions)) if (k !== 'v2' && !(k in flat)) flat[k] = v;
  const defs = normalizeRequiredNodes(JSON.parse(JSON.stringify(flat).replaceAll('"#/definitions/v2/', '"#/definitions/'))) as Definitions;
  const cache = new Map<string, z.ZodType>();

  const validator = (name: string): z.ZodType => {
    let v = cache.get(name);
    if (!v) {
      if (!defs[name]) throw new Error(`schema has no definition ${name}`);
      v = z.fromJSONSchema({
        $schema: 'http://json-schema.org/draft-07/schema#',
        definitions: defs,
        ...defs[name],
      } as z.core.JSONSchema.JSONSchema);
      cache.set(name, v);
    }
    return v;
  };

  const invalid = (name: string, value: unknown): string => {
    const r = validator(name).safeParse(value);
    return r.success ? '' : `${name}: ${JSON.stringify(r.error.issues).slice(0, 1200)}`;
  };

  type Ref = { $ref?: string; anyOf?: Ref[] };
  type Union = { oneOf: Array<{ properties: { method: { enum: string[] }; params?: Ref } }> };

  const methodsOf = (union: string): Set<string> => {
    const u = defs[union] as Union | undefined;
    if (!u || !Array.isArray(u.oneOf)) throw new Error(`${union} is not a oneOf union`);
    return new Set(u.oneOf.map((v) => v.properties.method.enum[0]!));
  };

  const paramsOf = (union: string, method: string): string => {
    const u = defs[union] as Union;
    const v = u.oneOf.find((x) => x.properties.method.enum[0] === method);
    if (!v) throw new Error(`${union} has no ${method}`);
    const p = v.properties.params;
    const ref = p?.$ref ?? p?.anyOf?.find((a) => a.$ref)?.$ref;
    if (!ref) throw new Error(`${union}: ${method} has no params`);
    return ref.replace('#/definitions/', '');
  };

  const resultOf = (union: string, method: string): string => paramsOf(union, method).replace(/Params$/, 'Response');

  return { defs, invalid, methodsOf, paramsOf, resultOf };
}

/** Validates every request, notification, config override, and server-request
 * answer the Codex adapter sends against the given schema bundle. */
async function assertAdapterPayloadsValid(bundle: ReturnType<typeof loadSchemaBundle>): Promise<void> {
  const { invalid, methodsOf, paramsOf, resultOf } = bundle;
  const reqMethods = methodsOf('ClientRequest');
  const clientNotifs = methodsOf('ClientNotification');
  const serverNotifs = methodsOf('ServerNotification');
  const serverReqs = methodsOf('ServerRequest');

  for (const m of REQUIRED_CLIENT_REQUESTS) {
    expect(reqMethods.has(m), `ClientRequest missing ${m}`).toBe(true);
    expect(bundle.defs[paramsOf('ClientRequest', m)], `${m} params definition`).toBeDefined();
    expect(bundle.defs[resultOf('ClientRequest', m)], `${m} response definition`).toBeDefined();
  }
  for (const m of REQUIRED_CLIENT_NOTIFICATIONS) {
    expect(clientNotifs.has(m), `ClientNotification missing ${m}`).toBe(true);
  }
  for (const m of REQUIRED_SERVER_NOTIFICATIONS) {
    expect(serverNotifs.has(m), `ServerNotification missing ${m}`).toBe(true);
    expect(bundle.defs[paramsOf('ServerNotification', m)], `${m} notification params`).toBeDefined();
  }
  for (const m of REQUIRED_SERVER_REQUESTS) {
    expect(serverReqs.has(m), `ServerRequest missing ${m}`).toBe(true);
    expect(bundle.defs[resultOf('ServerRequest', m)], `${m} server-request response`).toBeDefined();
  }

  const request = (method: string, params: unknown) => invalid('ClientRequest', { id: 1, method, params });

  // Handshake (`initialize` + `initialized`).
  const sent: Array<{ method: string; params?: unknown }> = [];
  const fakeConn = {
    call: (method: string, params: unknown) => {
      sent.push({ method, params });
      return Promise.resolve({ userAgent: 'codex/0.175.0' });
    },
    notify: (method: string) => sent.push({ method }),
  } as unknown as Conn;
  await initialize(fakeConn, { name: NAME, version: '1.0.0' }, new AbortController().signal);
  expect(request('initialize', sent[0]!.params)).toBe('');
  expect(invalid('ClientNotification', sent[1])).toBe('');

  // Side chat (`/btw`) user-MCP disable overrides combined with collab MCP.
  const collabMcp: McpServer[] = [
    {
      name: `${SLUG}-collab`,
      command: '/opt/app/bin',
      args: ['collab-mcp', '--session', 'chat-1', '--socket', '/run/u/collab.sock'],
      env: { EXTRA: '1' },
      toolTimeoutSec: 900,
      startupTimeoutSec: 30,
    },
  ];
  const configReadRes = {
    config: {
      model: null,
      review_model: null,
      model_context_window: null,
      model_auto_compact_token_limit: null,
      model_auto_compact_token_limit_scope: null,
      model_provider: null,
      approval_policy: null,
      approvals_reviewer: null,
      sandbox_mode: null,
      sandbox_workspace_write: null,
      forced_chatgpt_workspace_id: null,
      forced_login_method: null,
      web_search: null,
      tools: null,
      instructions: null,
      developer_instructions: null,
      compact_prompt: null,
      model_reasoning_effort: null,
      model_reasoning_summary: null,
      model_verbosity: null,
      service_tier: null,
      analytics: null,
      apps: null,
      browser_use: null,
      computer_use: null,
      desktop: null,
      mcp_servers: {
        user_canary_mcp: { command: '/usr/bin/env', args: ['node', 'canary.js'] },
        other_tool: { url: 'https://example.invalid/mcp' },
        [`${SLUG}-collab`]: { command: '/opt/app/bin', args: ['collab-mcp'] },
      },
    },
    origins: {},
    layers: null,
  };
  expect(request('config/read', { cwd: '/w' })).toBe('');
  // `config` carries additionalProperties so `mcp_servers` parses cleanly under Config.
  expect(invalid('Config', configReadRes.config)).toBe('');
  expect(invalid(resultOf('ClientRequest', 'config/read'), configReadRes)).toBe('');

  const off = userMcpNames(configReadRes, collabMcp);
  expect(off).toEqual(['user_canary_mcp', 'other_tool']);
  expect(request('thread/start', threadParams('', '/w', 'm', collabMcp, off))).toBe('');
  expect(request('thread/resume', threadParams('t', '/w', 'm', collabMcp, off))).toBe('');
  expect(request('thread/resume', threadParams('t', '/w', '', [], off))).toBe('');

  // Fork (full, beforeTurnId, lastTurnId), revert, list, turns, compact, bg terminals, handoff inject.
  expect(request('thread/fork', forkParams('t', '/w'))).toBe('');
  expect(request('thread/fork', forkParams('t', '/w', { model: 'm', beforeTurnId: 'u1' }))).toBe('');
  expect(request('thread/fork', forkParams('t', '/w', { lastTurnId: 'u2' }))).toBe('');
  expect(request('thread/revert', { threadId: 't', beforeTurnId: 'u1' })).toBe('');
  expect(request('thread/list', { cwd: '/w', limit: 50, cursor: 'c' })).toBe('');
  expect(request('thread/list', { includedThreadIds: ['t'], limit: 1 })).toBe('');
  expect(request('thread/turns/list', { threadId: 't', limit: 20, sortDirection: 'asc', itemsView: 'full' })).toBe('');
  expect(request('thread/compact/start', { threadId: 't' })).toBe('');
  expect(request('thread/backgroundTerminals/list', { threadId: 't', limit: 50 })).toBe('');
  expect(request('thread/backgroundTerminals/terminate', { threadId: 't', processId: 'p1' })).toBe('');
  expect(request('thread/backgroundTerminals/clean', { threadId: 't' })).toBe('');
  expect(
    request('thread/inject_items', {
      threadId: 't',
      items: [
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] },
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'world' }] },
      ],
    }),
  ).toBe('');
  expect(request('model/list', modelListParams(''))).toBe('');
  expect(request('account/read', { refreshToken: false })).toBe('');

  // Turn payloads across every mode.
  const input = toUserInput([
    { type: 'text', text: 'hi' },
    { type: 'image', mimeType: 'image/png', data: 'AAAA' },
    { type: 'resource_link', uri: 'file:///w/a.ts', name: 'a.ts' },
  ]);
  for (const mode of MODES) {
    expect(request('turn/start', turnParams('t', '/w', 'm1', input, { model: 'm', effort: 'medium', mode }))).toBe('');
    const pol = policy(mode, '/w');
    expect(invalid('AskForApproval', pol.approval)).toBe('');
    expect(invalid('SandboxPolicy', pol.sandbox)).toBe('');
  }
  expect(request('turn/steer', { threadId: 't', expectedTurnId: 'u1', clientUserMessageId: 'm2', input })).toBe('');
  expect(request('turn/interrupt', { threadId: 't', turnId: 'u1' })).toBe('');

  // ServerRequest refusal and approval answers.
  for (const method of REQUIRED_SERVER_REQUESTS) {
    const written: Array<{ result?: unknown }> = [];
    refuse(new ServerRequest({ write: (v: unknown) => written.push(v as { result?: unknown }) } as unknown as Conn, 1, method, {}));
    expect(invalid(resultOf('ServerRequest', method), written[0]?.result)).toBe('');
  }
  for (const decision of ['accept', 'acceptForSession', 'decline', 'cancel']) {
    expect(invalid(resultOf('ServerRequest', M.CommandApproval), { decision })).toBe('');
    expect(invalid(resultOf('ServerRequest', M.FileChangeApproval), { decision })).toBe('');
  }
}

/** Extracts `"method": "<name>"` union members from a ts-rs generated union file. */
function extractTsUnionMethods(tsSource: string): Set<string> {
  const methods = new Set<string>();
  for (const m of tsSource.matchAll(/"method"\s*:\s*"([^"]+)"/g)) methods.add(m[1]!);
  return methods;
}

describe('Codex app-server schema and config compatibility', () => {
  test('pinned schema matches all client requests, notifications, server requests, and /btw MCP overrides', async () => {
    const bundle = loadSchemaBundle(join(SPEC, SCHEMA_FILE));
    await assertAdapterPayloadsValid(bundle);

    // Every QUIET notification the adapter intentionally ignores is in the pinned schema.
    const serverNotifs = bundle.methodsOf('ServerNotification');
    for (const m of QUIET) expect(serverNotifs.has(m), `QUIET notification ${m} not in pinned schema`).toBe(true);
  });

  test('mcpOffConfig, mcpConfig, userMcpNames, threadParams, and forkParams maintain /btw and read-only invariants', () => {
    expect(mcpOffConfig([])).toBeUndefined();
    expect(mcpOffConfig(['alpha', 'beta-1'])).toEqual({
      'mcp_servers.alpha.enabled': false,
      'mcp_servers.beta-1.enabled': false,
    });
    expect(mcpConfig([])).toBeUndefined();

    const own: McpServer[] = [{ name: `${SLUG}-collab`, command: '/bin/x', args: ['collab-mcp'], env: {} }];
    const extracted = userMcpNames(
      {
        config: {
          mcp_servers: {
            good_server: { command: '/bin/a' },
            'also-good': { url: 'https://example.invalid' },
            [`${SLUG}-collab`]: { command: '/bin/x' },
            'has space': { command: '/bin/b' },
            'has.dot': { command: '/bin/c' },
            '': { command: '/bin/d' },
            ['a'.repeat(65)]: { command: '/bin/e' },
          },
        },
      },
      own,
    );
    expect(extracted).toEqual(['good_server', 'also-good']);

    // Side chat resume disables user MCPs without disabling the session's own collab server.
    const resume = threadParams('th-1', '/repo', 'gpt-test', own, extracted);
    expect(resume).toMatchObject({
      threadId: 'th-1',
      cwd: '/repo',
      model: 'gpt-test',
      sandbox: 'read-only',
      approvalPolicy: 'on-request',
      approvalsReviewer: 'user',
      excludeTurns: true,
    });
    expect(resume.config).toEqual({
      'mcp_servers.good_server.enabled': false,
      'mcp_servers.also-good.enabled': false,
      [`mcp_servers.${SLUG}-collab`]: { command: '/bin/x', args: ['collab-mcp'] },
    });

    // Side chat without collab MCP still disables user MCPs.
    const sideOnly = threadParams('th-1', '/repo', '', [], ['user_canary']);
    expect(sideOnly.config).toEqual({ 'mcp_servers.user_canary.enabled': false });

    // Fork always stays read-only with excludeTurns and prefers beforeTurnId over lastTurnId.
    const fpBoth = forkParams('th-1', '/repo', { beforeTurnId: 'turn-2', lastTurnId: 'turn-1' });
    expect(fpBoth).toEqual({
      threadId: 'th-1',
      cwd: '/repo',
      approvalPolicy: 'on-request',
      approvalsReviewer: 'user',
      sandbox: 'read-only',
      excludeTurns: true,
      beforeTurnId: 'turn-2',
    });
    const fpLast = forkParams('th-1', '/repo', { lastTurnId: 'turn-1' });
    expect(fpLast.lastTurnId).toBe('turn-1');
    expect(fpLast.beforeTurnId).toBeUndefined();
  });

  extended('local codex binary generate-ts and generate-json-schema remain compatible with every adapter method and payload', async () => {
    const codexBin = Bun.which('codex');
    if (!codexBin) {
      // Skip gracefully when codex CLI is not installed on the test host.
      return;
    }

    const tsDir = tempDir('codex-gen-ts-');
    const tsProc = Bun.spawnSync([codexBin, 'app-server', 'generate-ts', '--experimental', '--out', tsDir], {
      stdout: 'pipe',
      stderr: 'pipe',
    });
    expect(tsProc.exitCode, tsProc.stderr.toString()).toBe(0);

    const clientReqMethods = extractTsUnionMethods(readFileSync(join(tsDir, 'ClientRequest.ts'), 'utf8'));
    const clientNotifMethods = extractTsUnionMethods(readFileSync(join(tsDir, 'ClientNotification.ts'), 'utf8'));
    const serverNotifMethods = extractTsUnionMethods(readFileSync(join(tsDir, 'ServerNotification.ts'), 'utf8'));
    const serverReqMethods = extractTsUnionMethods(readFileSync(join(tsDir, 'ServerRequest.ts'), 'utf8'));

    for (const m of REQUIRED_CLIENT_REQUESTS) expect(clientReqMethods.has(m), `generate-ts ClientRequest missing ${m}`).toBe(true);
    for (const m of REQUIRED_CLIENT_NOTIFICATIONS)
      expect(clientNotifMethods.has(m), `generate-ts ClientNotification missing ${m}`).toBe(true);
    for (const m of REQUIRED_SERVER_NOTIFICATIONS)
      expect(serverNotifMethods.has(m), `generate-ts ServerNotification missing ${m}`).toBe(true);
    for (const m of REQUIRED_SERVER_REQUESTS) expect(serverReqMethods.has(m), `generate-ts ServerRequest missing ${m}`).toBe(true);

    // Key fields the adapter writes/reads in the generated TypeScript definitions.
    const initCaps = readFileSync(join(tsDir, 'InitializeCapabilities.ts'), 'utf8');
    expect(initCaps).toContain('experimentalApi');
    expect(initCaps).toContain('requestAttestation');

    const startTs = readFileSync(join(tsDir, 'v2', 'ThreadStartParams.ts'), 'utf8');
    for (const field of ['cwd?:', 'approvalPolicy?:', 'approvalsReviewer?:', 'sandbox?:', 'config?:']) expect(startTs).toContain(field);

    const resumeTs = readFileSync(join(tsDir, 'v2', 'ThreadResumeParams.ts'), 'utf8');
    for (const field of ['threadId:', 'cwd?:', 'approvalPolicy?:', 'approvalsReviewer?:', 'sandbox?:', 'config?:', 'excludeTurns?:'])
      expect(resumeTs).toContain(field);

    const forkTs = readFileSync(join(tsDir, 'v2', 'ThreadForkParams.ts'), 'utf8');
    for (const field of [
      'threadId:',
      'cwd?:',
      'approvalPolicy?:',
      'approvalsReviewer?:',
      'sandbox?:',
      'excludeTurns?:',
      'beforeTurnId?:',
      'lastTurnId?:',
    ])
      expect(forkTs).toContain(field);

    const turnTs = readFileSync(join(tsDir, 'v2', 'TurnStartParams.ts'), 'utf8');
    for (const field of [
      'threadId:',
      'input:',
      'approvalPolicy?:',
      'approvalsReviewer?:',
      'sandboxPolicy?:',
      'collaborationMode?:',
      'model?:',
      'effort?:',
    ])
      expect(turnTs).toContain(field);

    const cfgReadParamsTs = readFileSync(join(tsDir, 'v2', 'ConfigReadParams.ts'), 'utf8');
    expect(cfgReadParamsTs).toContain('cwd?:');
    const cfgReadRespTs = readFileSync(join(tsDir, 'v2', 'ConfigReadResponse.ts'), 'utf8');
    expect(cfgReadRespTs).toContain('config: Config');
    const cfgTs = readFileSync(join(tsDir, 'v2', 'Config.ts'), 'utf8');
    // `Config` must allow `mcp_servers` either explicitly or via an open string index signature.
    expect(cfgTs.includes('mcp_servers') || cfgTs.includes('[key in string]')).toBe(true);

    // Also validate every actual adapter payload against the local binary's JSON Schema.
    const jsonDir = tempDir('codex-gen-json-');
    const jsonProc = Bun.spawnSync([codexBin, 'app-server', 'generate-json-schema', '--experimental', '--out', jsonDir], {
      stdout: 'pipe',
      stderr: 'pipe',
    });
    expect(jsonProc.exitCode, jsonProc.stderr.toString()).toBe(0);
    const liveBundle = loadSchemaBundle(join(jsonDir, SCHEMA_FILE));
    await assertAdapterPayloadsValid(liveBundle);
  });
});
