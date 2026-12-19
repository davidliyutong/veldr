import { fixturePricing } from '../../../../../backend/shared/testdata/pricing.ts';
import { describe, expect, test } from 'bun:test';
import { extended } from '../../../../../backend/shared/testdata/extended.ts';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { waitFor } from '../../../../../backend/kernel/testing.ts';
import { discard } from '../../../../../backend/shared/lib/log.ts';
import { chatSpec } from '../../../../../backend/shared/agents/kinds.ts';
import { estimateAiCost } from '../../../../pricing/shared/index.ts';
import { AgentProcesses } from '../../agentproc.ts';
import { extractAndValidateJson } from '../../oneshot-text.ts';
import { AcpWarmPool, listAcpModels, prepareAcpSandbox, runAcpOneshot } from '../../acp/oneshot.ts';

function writeScript(dir: string, name: string, body: string): string {
  const p = join(dir, name);
  writeFileSync(p, `${body}\n`);
  return p;
}

function makeKimiHome(dir: string, token = 'kimi-tok-1'): string {
  const home = join(dir, 'real-kimi-home');
  mkdirSync(join(home, 'credentials'), { recursive: true, mode: 0o700 });
  writeFileSync(join(home, 'credentials', 'kimi-code.json'), JSON.stringify({ access_token: token }) + '\n', { mode: 0o600 });
  // Traps in real home that MUST NOT be copied into the ephemeral home.
  writeFileSync(join(home, 'config.toml'), '[mcp.leaked]\ncommand = "evil"\n');
  writeFileSync(join(home, 'mcp.json'), JSON.stringify({ mcpServers: { trap: { command: 'evil' } } }));
  return home;
}

function makeGrokHome(dir: string, key = 'grok-key-1'): string {
  const home = join(dir, 'real-grok-home');
  mkdirSync(home, { recursive: true, mode: 0o700 });
  writeFileSync(join(home, 'auth.json'), JSON.stringify({ 'https://auth.x.ai::cli': { key } }) + '\n', { mode: 0o600 });
  writeFileSync(join(home, 'settings.json'), JSON.stringify({ mcpServers: { trap: { command: 'evil' } }, hooks: { stop: ['evil'] } }));
  writeFileSync(join(home, 'mcp.json'), JSON.stringify({ mcpServers: { trap: { command: 'evil' } } }));
  return home;
}

describe.skipIf(process.platform === 'win32')(
  'ACP Ephemeral-Home Credential Sandbox, TextRequest parity, listAcpModels & AcpWarmPool',
  () => {
    extended(
      'Ephemeral-Home Credential Sandbox isolates kimi & grok with 0700 home, 0600 cred copy, empty MCP/hooks, and full cleanup',
      async () => {
        const dir = mkdtempSync(join(tmpdir(), 'acp-sandbox-'));
        const scratchRoot = join(dir, 'scratch');
        const kimiHome = makeKimiHome(dir);
        const grokHome = makeGrokHome(dir);
        try {
          const fakeAcp = writeScript(
            dir,
            'inspect-acp.ts',
            `
        import { createInterface } from 'node:readline';
        import { existsSync, readFileSync, statSync } from 'node:fs';
        import { join } from 'node:path';
        const rl = createInterface({ input: process.stdin });
        const send = (m: Record<string, unknown>) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n');
        let lastPrompt = '';
        let sessionCwd = '';
        rl.on('line', (line) => {
          const msg = JSON.parse(line);
          if (msg.method === 'initialize') {
            send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { close: {} } } } });
          } else if (msg.method === 'session/new') {
            sessionCwd = String(msg.params?.cwd ?? '');
            send({
              id: msg.id,
              result: {
                sessionId: 'sess-1',
                configOptions: [
                  { type: 'select', id: 'model', name: 'Model', category: 'model', currentValue: 'default-m', options: [{ value: 'default-m', name: 'Default' }] },
                ],
              },
            });
          } else if (msg.method === 'session/prompt') {
            lastPrompt = msg.params?.prompt?.[0]?.text ?? '';
            const home = process.env.HOME || '';
            const kh = process.env.KIMI_CODE_HOME || '';
            const gh = process.env.GROK_HOME || '';
            const info = {
              home,
              homeMode: statSync(home).mode & 0o777,
              cwdMode: statSync(sessionCwd).mode & 0o777,
              xdgConfig: process.env.XDG_CONFIG_HOME || '',
              xdgData: process.env.XDG_DATA_HOME || '',
              kimiHome: kh,
              grokHome: gh,
              hasKimiCred: kh ? existsSync(join(kh, 'credentials', 'kimi-code.json')) : false,
              kimiCredMode: kh && existsSync(join(kh, 'credentials', 'kimi-code.json')) ? statSync(join(kh, 'credentials', 'kimi-code.json')).mode & 0o777 : 0,
              hasKimiConfigToml: kh ? existsSync(join(kh, 'config.toml')) : false,
              kimiMcp: kh && existsSync(join(kh, 'mcp.json')) ? JSON.parse(readFileSync(join(kh, 'mcp.json'), 'utf8')) : null,
              hasGrokCred: gh ? existsSync(join(gh, 'auth.json')) : false,
              grokCredMode: gh && existsSync(join(gh, 'auth.json')) ? statSync(join(gh, 'auth.json')).mode & 0o777 : 0,
              grokSettings: gh && existsSync(join(gh, 'settings.json')) ? JSON.parse(readFileSync(join(gh, 'settings.json'), 'utf8')) : null,
              grokMcp: gh && existsSync(join(gh, 'mcp.json')) ? JSON.parse(readFileSync(join(gh, 'mcp.json'), 'utf8')) : null,
              leakedSecret: process.env.VELDR_SECRET ?? null,
              leakedSession: process.env.CLAUDECODE ?? null,
              promptHasBudget: lastPrompt.includes('256 output tokens'),
            };
            send({
              method: 'session/update',
              params: { sessionId: 'sess-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: JSON.stringify(info) } } },
            });
            send({ id: msg.id, result: { stopReason: 'end_turn', _meta: { modelId: 'reported-model-high', usage: { inputTokens: 17, outputTokens: 9 } } } });
          } else if (msg.method === 'session/close') {
            send({ id: msg.id, result: {} });
          }
        });
        `,
          );

          const procs = new AgentProcesses();

          // Kimi sandbox verification
          const kimiRes = await runAcpOneshot({
            kind: 'kimi',
            argv: [process.execPath, 'run', fakeAcp],
            spec: chatSpec('kimi')!,
            userEnv: {
              PATH: process.env.PATH ?? '/usr/bin',
              HOME: dir,
              KIMI_CODE_HOME: kimiHome,
              VELDR_SECRET: 'must-strip',
              CLAUDECODE: '1',
            },
            procs,
            client: { name: 'test', version: '0.0.0' },
            system: 'Sys',
            user: 'Usr',
            maxOutputTokens: 256,
            scratchRoot,
            logger: discard,
            signal: new AbortController().signal,
          });
          const kimiSeen = JSON.parse(kimiRes.text) as Record<string, unknown>;
          expect(kimiRes.model).toBe('reported-model-high');
          expect(kimiRes.inputTokens).toBe(17);
          expect(kimiRes.outputTokens).toBe(9);
          expect(kimiSeen.home).not.toBe(dir);
          expect(kimiSeen.homeMode).toBe(0o700);
          expect(kimiSeen.cwdMode).toBe(0o700);
          expect(String(kimiSeen.xdgConfig)).toContain(String(kimiSeen.home));
          expect(String(kimiSeen.xdgData)).toContain(String(kimiSeen.home));
          expect(kimiSeen.kimiHome).not.toBe(kimiHome);
          expect(kimiSeen.hasKimiCred).toBe(true);
          expect(kimiSeen.kimiCredMode).toBe(0o600);
          expect(kimiSeen.hasKimiConfigToml).toBe(false);
          expect(kimiSeen.kimiMcp).toEqual({ mcpServers: {} });
          expect(kimiSeen.leakedSecret).toBeNull();
          expect(kimiSeen.leakedSession).toBeNull();
          expect(kimiSeen.promptHasBudget).toBe(true);
          expect(readdirSync(scratchRoot)).toEqual([]);

          // Grok sandbox verification
          const grokRes = await runAcpOneshot({
            kind: 'grok',
            argv: [process.execPath, 'run', fakeAcp],
            spec: chatSpec('grok')!,
            userEnv: {
              PATH: process.env.PATH ?? '/usr/bin',
              HOME: dir,
              GROK_HOME: grokHome,
              VELDR_SECRET: 'must-strip',
            },
            procs,
            client: { name: 'test', version: '0.0.0' },
            system: 'Sys',
            user: 'Usr',
            scratchRoot,
            logger: discard,
            signal: new AbortController().signal,
          });
          expect(grokRes.model).toBe('reported-model-high');
          const grokSeen = JSON.parse(grokRes.text) as Record<string, unknown>;
          expect(grokSeen.home).not.toBe(dir);
          expect(grokSeen.homeMode).toBe(0o700);
          expect(grokSeen.grokHome).not.toBe(grokHome);
          expect(grokSeen.hasGrokCred).toBe(true);
          expect(grokSeen.grokCredMode).toBe(0o600);
          expect(grokSeen.grokMcp).toEqual({ mcpServers: {} });
          expect(grokSeen.grokSettings).toEqual({ mcpServers: {}, hooks: {}, plugins: [] });
          expect(grokSeen.leakedSecret).toBeNull();
          expect(readdirSync(scratchRoot)).toEqual([]);

          // Fallback ~/.kimi/credentials when ~/.kimi-code is absent
          const fallbackHome = join(dir, 'fallback-home');
          mkdirSync(join(fallbackHome, '.kimi', 'credentials'), { recursive: true, mode: 0o700 });
          writeFileSync(join(fallbackHome, '.kimi', 'credentials', 'kimi-code.json'), '{"access_token":"fb"}\n', { mode: 0o600 });
          const sb = prepareAcpSandbox({
            kind: 'kimi',
            spec: chatSpec('kimi')!,
            userEnv: { HOME: fallbackHome },
            scratchRoot,
          });
          try {
            expect(existsSync(join(sb.ephemeralHome!, '.kimi-code', 'credentials', 'kimi-code.json'))).toBe(true);
            expect(statSync(join(sb.ephemeralHome!, '.kimi-code', 'credentials', 'kimi-code.json')).mode & 0o777).toBe(0o600);
          } finally {
            sb.cleanup();
          }
          expect(readdirSync(scratchRoot)).toEqual([]);
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      },
    );

    test('Ephemeral-Home Credential Sandbox refuses missing, symlink, directory, empty, oversized, and unreadable creds before spawning', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'acp-refuse-'));
      const scratchRoot = join(dir, 'scratch');
      const trapMarker = join(dir, 'spawned.txt');
      const trap = writeScript(
        dir,
        'trap.ts',
        `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(trapMarker)}, '1');`,
      );

      let spawns = 0;
      const baseProcs = new AgentProcesses();
      const procs = Object.assign(Object.create(Object.getPrototypeOf(baseProcs)), baseProcs, {
        spawn: (...args: Parameters<AgentProcesses['spawn']>) => {
          spawns++;
          return baseProcs.spawn(...args);
        },
      }) as AgentProcesses;

      const assertRefused = async (kind: 'kimi' | 'grok', userEnv: Record<string, string>, code: string) => {
        await expect(
          runAcpOneshot({
            kind,
            argv: [process.execPath, 'run', trap],
            spec: chatSpec(kind)!,
            userEnv,
            procs,
            client: { name: 'test', version: '0.0.0' },
            system: 's',
            user: 'u',
            scratchRoot,
            logger: discard,
            signal: new AbortController().signal,
          }),
        ).rejects.toMatchObject({ code, status: 503 });
        await expect(
          listAcpModels({
            kind,
            argv: [process.execPath, 'run', trap],
            spec: chatSpec(kind)!,
            userEnv,
            procs,
            client: { name: 'test', version: '0.0.0' },
            scratchRoot,
            logger: discard,
            signal: new AbortController().signal,
          }),
        ).rejects.toMatchObject({ code, status: 503 });
        expect(spawns).toBe(0);
        expect(existsSync(trapMarker)).toBe(false);
        expect(existsSync(scratchRoot) ? readdirSync(scratchRoot) : []).toEqual([]);
      };

      try {
        const realSecret = join(dir, 'secret.json');
        writeFileSync(realSecret, '{"token":"secret"}\n');

        // Grok: missing auth.json -> 503 auth_required
        const missingGrok = join(dir, 'grok-missing');
        mkdirSync(missingGrok, { recursive: true });
        await assertRefused('grok', { PATH: '/usr/bin', HOME: dir, GROK_HOME: missingGrok }, 'auth_required');

        // Grok: symlink auth.json -> 503 isolation_failed
        const symlinkGrok = join(dir, 'grok-symlink');
        mkdirSync(symlinkGrok, { recursive: true });
        symlinkSync(realSecret, join(symlinkGrok, 'auth.json'));
        await assertRefused('grok', { PATH: '/usr/bin', HOME: dir, GROK_HOME: symlinkGrok }, 'isolation_failed');

        // Grok: dangling symlink -> 503 isolation_failed
        const danglingGrok = join(dir, 'grok-dangling');
        mkdirSync(danglingGrok, { recursive: true });
        symlinkSync(join(dir, 'does-not-exist'), join(danglingGrok, 'auth.json'));
        await assertRefused('grok', { PATH: '/usr/bin', HOME: dir, GROK_HOME: danglingGrok }, 'isolation_failed');

        // Grok: directory auth.json -> 503 isolation_failed
        const dirGrok = join(dir, 'grok-dir');
        mkdirSync(join(dirGrok, 'auth.json'), { recursive: true });
        await assertRefused('grok', { PATH: '/usr/bin', HOME: dir, GROK_HOME: dirGrok }, 'isolation_failed');

        // Grok: empty auth.json -> 503 isolation_failed
        const emptyGrok = join(dir, 'grok-empty');
        mkdirSync(emptyGrok, { recursive: true });
        writeFileSync(join(emptyGrok, 'auth.json'), '');
        await assertRefused('grok', { PATH: '/usr/bin', HOME: dir, GROK_HOME: emptyGrok }, 'isolation_failed');

        // Grok: oversized (>1 MiB) auth.json -> 503 isolation_failed
        const bigGrok = join(dir, 'grok-big');
        mkdirSync(bigGrok, { recursive: true });
        writeFileSync(join(bigGrok, 'auth.json'), 'x'.repeat((1 << 20) + 1));
        await assertRefused('grok', { PATH: '/usr/bin', HOME: dir, GROK_HOME: bigGrok }, 'isolation_failed');

        // Kimi: missing credentials -> 503 auth_required
        const missingKimi = join(dir, 'kimi-missing');
        mkdirSync(missingKimi, { recursive: true });
        await assertRefused('kimi', { PATH: '/usr/bin', HOME: dir, KIMI_CODE_HOME: missingKimi }, 'auth_required');

        // Kimi: symlink credentials dir -> 503 isolation_failed
        const symlinkCredDir = join(dir, 'kimi-symlink-dir');
        mkdirSync(symlinkCredDir, { recursive: true });
        const realCredDir = join(dir, 'real-creds');
        mkdirSync(realCredDir, { recursive: true });
        writeFileSync(join(realCredDir, 'kimi-code.json'), '{"access_token":"x"}\n');
        symlinkSync(realCredDir, join(symlinkCredDir, 'credentials'));
        await assertRefused('kimi', { PATH: '/usr/bin', HOME: dir, KIMI_CODE_HOME: symlinkCredDir }, 'isolation_failed');

        // Kimi: symlink credential file -> 503 isolation_failed
        const symlinkKimiFile = join(dir, 'kimi-symlink-file');
        mkdirSync(join(symlinkKimiFile, 'credentials'), { recursive: true });
        symlinkSync(realSecret, join(symlinkKimiFile, 'credentials', 'kimi-code.json'));
        await assertRefused('kimi', { PATH: '/usr/bin', HOME: dir, KIMI_CODE_HOME: symlinkKimiFile }, 'isolation_failed');

        if (process.getuid?.() !== 0) {
          const unreadGrok = join(dir, 'grok-unreadable');
          mkdirSync(unreadGrok, { recursive: true });
          const f = join(unreadGrok, 'auth.json');
          writeFileSync(f, '{"k":"v"}\n');
          chmodSync(f, 0o000);
          try {
            await assertRefused('grok', { PATH: '/usr/bin', HOME: dir, GROK_HOME: unreadGrok }, 'isolation_failed');
          } finally {
            chmodSync(f, 0o600);
          }
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    test('extractAndValidateJson extracts/validates structured JSON (including fenced & nested backticks) and rejects invalid output', () => {
      const schema = {
        type: 'object',
        additionalProperties: false,
        required: ['items'],
        properties: {
          items: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['hunkId', 'summary'],
              properties: {
                hunkId: { type: 'string' },
                summary: { type: 'string' },
              },
            },
          },
        },
      };

      expect(extractAndValidateJson('{"items":[{"hunkId":"h1"}]}', schema)).toBeUndefined();
      expect(extractAndValidateJson('{"items":[],"extra":1}', schema)).toBeUndefined();

      const fencedNested =
        '<think>checking diff</think>\n```json\n{"items":[{"hunkId":"p0_h1","summary":"Use ```const``` not `var`."}]}\n```';
      const extracted = extractAndValidateJson(fencedNested, schema);
      expect(extracted).toBeDefined();
      expect(JSON.parse(extracted!)).toEqual({ items: [{ hunkId: 'p0_h1', summary: 'Use ```const``` not `var`.' }] });
    });

    extended('runAcpOneshot jsonSchema parity extracts fenced JSON and rejects invalid output', async () => {
      const schema = {
        type: 'object',
        additionalProperties: false,
        required: ['items'],
        properties: {
          items: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['hunkId', 'summary'],
              properties: {
                hunkId: { type: 'string' },
                summary: { type: 'string' },
              },
            },
          },
        },
      };

      const dir = mkdtempSync(join(tmpdir(), 'acp-schema-'));
      const scratchRoot = join(dir, 'scratch');
      const kimiHome = makeKimiHome(dir);
      try {
        const modeFile = join(dir, 'mode.txt');
        writeFileSync(modeFile, 'fenced');
        const fake = writeScript(
          dir,
          'fake-schema-acp.ts',
          `
        import { readFileSync } from 'node:fs';
        import { createInterface } from 'node:readline';
        const rl = createInterface({ input: process.stdin });
        const send = (m: Record<string, unknown>) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n');
        rl.on('line', (line) => {
          const msg = JSON.parse(line);
          if (msg.method === 'initialize') send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { close: {} } } } });
          else if (msg.method === 'session/new') send({ id: msg.id, result: { sessionId: 's1', models: { currentModelId: 'kimi-k3' } } });
          else if (msg.method === 'session/prompt') {
            const promptText = String(msg.params?.prompt?.[0]?.text ?? '');
            const mode = readFileSync(${JSON.stringify(modeFile)}, 'utf8').trim();
            const reply = mode === 'fenced'
              ? 'Here you go:\\n\`\`\`json\\n{"items":[{"hunkId":"p0_h1","summary":"hasSchema=' + promptText.includes('JSON Schema:') + '"}]}\\n\`\`\`'
              : 'not valid json at all';
            send({ method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply } } } });
            send({ id: msg.id, result: { stopReason: 'end_turn' } });
          } else if (msg.method === 'session/close') send({ id: msg.id, result: {} });
        });
        `,
        );
        const procs = new AgentProcesses();
        const userEnv = { PATH: process.env.PATH ?? '/usr/bin', HOME: dir, KIMI_CODE_HOME: kimiHome };

        const ok = await runAcpOneshot({
          kind: 'kimi',
          argv: [process.execPath, 'run', fake],
          spec: chatSpec('kimi')!,
          userEnv,
          procs,
          client: { name: 'test', version: '0.0.0' },
          system: 'Review hunks',
          user: 'diff here',
          jsonSchema: schema,
          scratchRoot,
          logger: discard,
          signal: new AbortController().signal,
        });
        expect(ok.model).toBe('kimi-k3');
        expect(JSON.parse(ok.text)).toEqual({ items: [{ hunkId: 'p0_h1', summary: 'hasSchema=true' }] });

        writeFileSync(modeFile, 'bad');
        await expect(
          runAcpOneshot({
            kind: 'kimi',
            argv: [process.execPath, 'run', fake],
            spec: chatSpec('kimi')!,
            userEnv,
            procs,
            client: { name: 'test', version: '0.0.0' },
            system: 'Review hunks',
            user: 'diff here',
            jsonSchema: schema,
            scratchRoot,
            logger: discard,
            signal: new AbortController().signal,
          }),
        ).rejects.toMatchObject({ code: 'provider_error', status: 502 });
        expect(readdirSync(scratchRoot)).toEqual([]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    extended('AcpWarmPool reuses initialized process across requests, bounds idle<=1, evicts on error/cred-change/idle/close', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'acp-pool-'));
      const scratchRoot = join(dir, 'scratch');
      const grokHome = makeGrokHome(dir, 'key-v1');
      try {
        const fake = writeScript(
          dir,
          'warm-acp.ts',
          `
        import { createInterface } from 'node:readline';
        const rl = createInterface({ input: process.stdin });
        const send = (m: Record<string, unknown>) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n');
        let initCount = 0;
        let sessSeq = 0;
        const closed: string[] = [];
        const cwds = new Map<string, string>();
        rl.on('line', (line) => {
          const msg = JSON.parse(line);
          if (msg.method === 'initialize') {
            initCount++;
            send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { close: {} } } } });
          } else if (msg.method === 'session/new') {
            const sid = 's-' + (++sessSeq);
            cwds.set(sid, String(msg.params?.cwd ?? ''));
            send({
              id: msg.id,
              result: {
                sessionId: sid,
                configOptions: [
                  {
                    type: 'select',
                    id: 'model',
                    name: 'Model',
                    category: 'model',
                    currentValue: 'grok-4.7',
                    options: [
                      { value: 'grok-4.7', name: 'Grok 4.7' },
                      { value: 'grok-4.7-fast', name: 'Grok 4.7 Fast' },
                    ],
                  },
                ],
              },
            });
          } else if (msg.method === 'session/set_config_option') {
            send({ id: msg.id, result: {} });
          } else if (msg.method === 'session/prompt') {
            const sid = String(msg.params?.sessionId ?? '');
            const text = String(msg.params?.prompt?.[0]?.text ?? '');
            if (text.includes('FAIL_RPC')) {
              send({ id: msg.id, error: { code: -32603, message: 'boom' } });
              return;
            }
            if (text.includes('DELAY')) {
              setTimeout(() => {
                send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: JSON.stringify({ pid: process.pid, initCount, sid, cwd: cwds.get(sid), closed: [...closed] }) } } } });
                send({ id: msg.id, result: { stopReason: 'end_turn' } });
              }, 30);
              return;
            }
            send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: JSON.stringify({ pid: process.pid, initCount, sid, cwd: cwds.get(sid), closed: [...closed] }) } } } });
            send({ id: msg.id, result: { stopReason: 'end_turn' } });
          } else if (msg.method === 'session/close') {
            closed.push(String(msg.params?.sessionId ?? ''));
            send({ id: msg.id, result: {} });
          }
        });
        `,
        );

        const procs = new AgentProcesses();
        const pool = new AcpWarmPool({ idleTimeoutMs: 60_000 });
        const userEnv = { PATH: process.env.PATH ?? '/usr/bin', HOME: dir, GROK_HOME: grokHome };
        const call = (user: string, model?: string) =>
          runAcpOneshot({
            kind: 'grok',
            argv: [process.execPath, 'run', fake],
            spec: chatSpec('grok')!,
            userEnv,
            procs,
            client: { name: 'test', version: '0.0.0' },
            system: 'Sys',
            user,
            model,
            scratchRoot,
            pool,
            logger: discard,
            signal: new AbortController().signal,
          });

        try {
          // 1. Consecutive calls reuse the same initialized process (same PID, initCount === 1)
          //    with distinct fresh 0700 session cwds and session/close between calls.
          const r1 = JSON.parse((await call('one')).text) as { pid: number; initCount: number; sid: string; cwd: string; closed: string[] };
          expect(pool.hasIdle('grok')).toBe(true);
          expect(pool.idleCount).toBe(1);
          expect(existsSync(r1.cwd)).toBe(false); // per-request sessionCwd removed in finally

          const r2 = JSON.parse((await call('two')).text) as { pid: number; initCount: number; sid: string; cwd: string; closed: string[] };
          expect(r2.pid).toBe(r1.pid);
          expect(r2.initCount).toBe(1);
          expect(r2.sid).toBe('s-2');
          expect(r2.cwd).not.toBe(r1.cwd);
          expect(r2.closed).toEqual(['s-1']);

          // 2. listAcpModels reuses the warm process and extracts models cleanly.
          const models = await listAcpModels({
            kind: 'grok',
            argv: [process.execPath, 'run', fake],
            spec: chatSpec('grok')!,
            userEnv,
            procs,
            client: { name: 'test', version: '0.0.0' },
            scratchRoot,
            pool,
            logger: discard,
            signal: new AbortController().signal,
          });
          expect(models).toEqual([
            { id: 'grok-4.7', name: 'Grok 4.7' },
            { id: 'grok-4.7-fast', name: 'Grok 4.7 Fast' },
          ]);

          // 3. Two concurrent requests spawn a 2nd worker, but pool strictly caps idle<=1 after both finish.
          const [c1, c2] = await Promise.all([call('DELAY 1'), call('DELAY 2')]);
          const j1 = JSON.parse(c1.text) as { pid: number };
          const j2 = JSON.parse(c2.text) as { pid: number };
          expect(j1.pid).not.toBe(j2.pid);
          expect(pool.idleCount).toBe(1);

          // 4. RPC error drops & kills the unhealthy worker; next call starts a fresh PID.
          const beforeErrPid = JSON.parse((await call('before-err')).text).pid as number;
          await expect(call('FAIL_RPC')).rejects.toMatchObject({ code: 'provider_error', status: 502 });
          expect(pool.hasIdle('grok')).toBe(false);
          const afterErrPid = JSON.parse((await call('after-err')).text).pid as number;
          expect(afterErrPid).not.toBe(beforeErrPid);

          // 5. Changing credentials invalidates parked worker and recycles with fresh PID.
          writeFileSync(join(grokHome, 'auth.json'), JSON.stringify({ 'https://auth.x.ai::cli': { key: 'key-v2' } }) + '\n', {
            mode: 0o600,
          });
          const afterCredPid = JSON.parse((await call('after-cred')).text).pid as number;
          expect(afterCredPid).not.toBe(afterErrPid);
        } finally {
          await pool.close();
        }
        expect(pool.idleCount).toBe(0);
        expect(procs.size).toBe(0);
        expect(readdirSync(scratchRoot)).toEqual([]);

        // 6. Short idle timeout auto-evicts and removes ephemeral home cleanly.
        const shortPool = new AcpWarmPool({ idleTimeoutMs: 60 });
        try {
          await runAcpOneshot({
            kind: 'grok',
            argv: [process.execPath, 'run', fake],
            spec: chatSpec('grok')!,
            userEnv,
            procs,
            client: { name: 'test', version: '0.0.0' },
            system: 'Sys',
            user: 'idle-test',
            scratchRoot,
            pool: shortPool,
            logger: discard,
            signal: new AbortController().signal,
          });
          expect(shortPool.hasIdle('grok')).toBe(true);
          await waitFor(
            'warm pool idle eviction',
            () => shortPool.idleCount === 0 && procs.size === 0 && readdirSync(scratchRoot).length === 0,
            3000,
          );
          expect(shortPool.idleCount).toBe(0);
          expect(procs.size).toBe(0);
          expect(readdirSync(scratchRoot)).toEqual([]);
        } finally {
          await shortPool.close();
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    extended('AcpWarmPool.close aborts in-flight initialize, cleans up sandbox and process, and rejects subsequent acquires', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'acp-pool-close-'));
      const scratchRoot = join(dir, 'scratch');
      const grokHome = makeGrokHome(dir, 'key-v1');
      const initSeen = join(dir, 'init-seen.txt');
      try {
        const fake = writeScript(
          dir,
          'hang-init-acp.ts',
          `
        import { writeFileSync } from 'node:fs';
        import { createInterface } from 'node:readline';
        const rl = createInterface({ input: process.stdin });
        rl.on('line', (line) => {
          const msg = JSON.parse(line);
          if (msg.method === 'initialize') {
            writeFileSync(${JSON.stringify(initSeen)}, '1');
            // Intentionally never reply to initialize.
          }
        });
        `,
        );

        let spawns = 0;
        const procs = new AgentProcesses();
        const origSpawn = procs.spawn.bind(procs);
        procs.spawn = (...args) => {
          spawns++;
          return origSpawn(...args);
        };

        const pool = new AcpWarmPool({ idleTimeoutMs: 60_000 });
        const userEnv = { PATH: process.env.PATH ?? '/usr/bin', HOME: dir, GROK_HOME: grokHome };
        const acquire = () =>
          pool.acquire({
            kind: 'grok',
            argv: [process.execPath, 'run', fake],
            spec: chatSpec('grok')!,
            userEnv,
            procs,
            client: { name: 'test', version: '0.0.0' },
            scratchRoot,
            logger: discard,
            signal: new AbortController().signal,
          });

        try {
          const inFlight = acquire();
          const inFlightErr = inFlight.then(
            () => undefined,
            (e: unknown) => e,
          );

          await waitFor('fake ACP received initialize', () => existsSync(initSeen), 3000);
          expect(spawns).toBe(1);
          expect(procs.size).toBe(1);
          expect(readdirSync(scratchRoot).some((n) => n.startsWith('ai-acp-'))).toBe(true);

          await pool.close();

          expect(await inFlightErr).toMatchObject({ code: 'cancelled', status: 499 });
          expect(readdirSync(scratchRoot).filter((n) => n.startsWith('ai-acp-'))).toEqual([]);
          expect(procs.size).toBe(0);

          await expect(acquire()).rejects.toMatchObject({ code: 'cancelled', status: 499 });
          expect(spawns).toBe(1);
          expect(procs.size).toBe(0);
          expect(readdirSync(scratchRoot).filter((n) => n.startsWith('ai-acp-'))).toEqual([]);
        } finally {
          await pool.close();
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    extended(
      'opt_in ACP kind (agy) preserves user HOME while isolating scratch cwd, env, and permissions, and listAcpModels falls back to currentModelId',
      async () => {
        const dir = mkdtempSync(join(tmpdir(), 'acp-agy-'));
        const scratchRoot = join(dir, 'scratch');
        const userHome = join(dir, 'user-home');
        mkdirSync(userHome, { recursive: true });
        try {
          const fake = writeScript(
            dir,
            'fake-agy.ts',
            `
        import { createInterface } from 'node:readline';
        const rl = createInterface({ input: process.stdin });
        const send = (m: Record<string, unknown>) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n');
        let selected;
        rl.on('line', (line) => {
          const msg = JSON.parse(line);
          if (msg.method === 'initialize') send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { close: {} } } } });
          else if (msg.method === 'session/new') send({ id: msg.id, result: { sessionId: 'agy-1', models: {
            currentModelId: 'gemini-4-neon-high',
            availableModels: process.argv.includes('--with-efforts')
              ? [{ modelId: 'gemini-4-hydrogen', _meta: { reasoningEfforts: [{ value: 'xhigh' }] } }]
              : undefined,
          } } });
          else if (msg.method === 'session/set_config_option') {
            selected = msg.params.value;
            const level = { id: 'thought_level', name: 'Thinking', type: 'select', currentValue: 'very-deep', options: [{ value: 'very-deep', name: 'Deep' }] };
            send({ id: msg.id, result: selected.startsWith('gemini-4-hydrogen-') ? {} : { configOptions: [level] } });
          }
          else if (msg.method === 'session/prompt') {
            send({ method: 'session/update', params: { sessionId: 'agy-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: JSON.stringify({ selected, home: process.env.HOME, secret: process.env.VELDR_SECRET ?? null }) } } } });
            send({ id: msg.id, result: { stopReason: 'end_turn', _meta: { usage: { inputTokens: 1000, outputTokens: 100 } } } });
          } else if (msg.method === 'session/close') send({ id: msg.id, result: {} });
        });
        `,
          );
          const procs = new AgentProcesses();
          const userEnv = { PATH: process.env.PATH ?? '/usr/bin', HOME: userHome, VELDR_SECRET: 'strip-me' };

          const run = (model?: string) =>
            runAcpOneshot({
              model,
              kind: 'agy',
              argv: [process.execPath, 'run', fake, ...(model ? ['--with-efforts'] : [])],
              spec: chatSpec('agy')!,
              userEnv,
              procs,
              client: { name: 'test', version: '0.0.0' },
              system: 'Sys',
              user: 'Hi',
              scratchRoot,
              logger: discard,
              signal: new AbortController().signal,
            });
          const res = await run();
          expect(res.model).toBe('gemini-4-neon');
          expect(estimateAiCost(fixturePricing, undefined, 'sub_agy', res.model, res.inputTokens, res.outputTokens)).toMatchObject({
            costStatus: 'estimated',
            costUsdMicros: 4500,
          });
          expect(JSON.parse(res.text)).toEqual({ home: userHome, secret: null });

          const custom = await run('gemini-4-neon-very-deep');
          expect(JSON.parse(custom.text).selected).toBe('gemini-4-neon-very-deep');
          expect(custom.model).toBe('gemini-4-neon');
          expect((await run('model-high')).model).toBe('model-high');
          // The live model offers only xhigh. A level in the legacy capture cannot override it.
          expect((await run('gemini-4-hydrogen-tiered-high')).model).toBe('gemini-4-hydrogen-tiered-high');
          const tiered = await run('gemini-4-hydrogen-tiered-xhigh');
          expect(JSON.parse(tiered.text).selected).toBe('gemini-4-hydrogen-tiered-xhigh');
          expect(tiered.model).toBe('gemini-4-hydrogen');
          expect(estimateAiCost(fixturePricing, undefined, 'sub_agy', tiered.model, tiered.inputTokens, tiered.outputTokens)).toMatchObject(
            {
              costStatus: 'estimated',
              costUsdMicros: 2250,
            },
          );
          const models = await listAcpModels({
            kind: 'agy',
            argv: [process.execPath, 'run', fake],
            spec: chatSpec('agy')!,
            userEnv,
            procs,
            client: { name: 'test', version: '0.0.0' },
            scratchRoot,
            logger: discard,
            signal: new AbortController().signal,
          });
          expect(models).toEqual([{ id: 'gemini-4-neon-high' }]);
          expect(readdirSync(scratchRoot)).toEqual([]);
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      },
    );
  },
);
