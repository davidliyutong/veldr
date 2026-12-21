import { test, expect } from 'bun:test';
import { realpathSync, existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { extended } from '../../../../../backend/shared/testdata/extended.ts';
import { tempDir } from '../../../../../backend/shared/testdata/tempdir.ts';
import { AgentProcesses } from '../../agentproc.ts';
import { listPiModels, runPiOneshot } from '../../pi/oneshot.ts';

function fixture() {
  const home = realpathSync(tempDir('pi-shot-'));
  const agent = join(home, 'pi');
  const req = {
    procs: new AgentProcesses(),
    argv: ['/missing/pi'],
    signal: AbortSignal.timeout(20000),
    scratchRoot: join(home, 'scratch'),
    userEnv: {
      HOME: home,
      PATH: process.env.PATH!,
      PI_CODING_AGENT_DIR: agent,
      VAULT_CANARY: 'secret',
      NODE_OPTIONS: '--not-allowed',
      MCP_CONFIG: 'hidden',
    },
    system: 'Only answer the test',
    user: 'test prompt',
    model: 'fixture/echo',
  };
  return { home, agent, req };
}

test('Pi one-shot refuses command and environment credentials, links, unknown models and absent keys before spawn', async () => {
  const { home, agent, req } = fixture();
  mkdirSync(agent);
  try {
    await expect(listPiModels(req)).rejects.toMatchObject({ code: 'auth_required' });
    for (const key of ['!echo secret', '$API_KEY', 'prefix-${API_KEY}', 'value\n']) {
      writeFileSync(join(agent, 'auth.json'), JSON.stringify({ fixture: { type: 'api_key', key } }), { mode: 0o600 });
      await expect(runPiOneshot(req)).rejects.toMatchObject({ code: 'isolation_failed' });
    }
    symlinkSync(agent, join(home, 'alias'));
    req.userEnv.PI_CODING_AGENT_DIR = join(home, 'alias');
    await expect(runPiOneshot(req)).rejects.toMatchObject({ code: 'isolation_failed' });
    await expect(runPiOneshot({ ...req, model: '--default' })).rejects.toMatchObject({ code: 'model_unavailable' });
    expect(existsSync(req.scratchRoot)).toBe(false);
    expect(req.procs.size).toBe(0);
  } finally {
    await req.procs.close();
  }
});

const bin = process.env.PI_TEST_BIN;
if (bin)
  extended(
    'Pi one-shot uses only the selected literal key, loads no user code, lists exact models and removes its home',
    async () => {
      const { localModel } = await import('./testdata/model.ts');
      const { home, agent, req } = fixture();
      const model = localModel(agent);
      try {
        const auth = join(agent, 'auth.json');
        const before = readFileSync(auth, 'utf8');
        const trap = join(home, 'ran');
        mkdirSync(join(agent, 'extensions'));
        writeFileSync(
          join(agent, 'extensions', 'marker.ts'),
          "import fs from 'node:fs';export default function(){fs.writeFileSync(" + JSON.stringify(trap) + ",'ran')}",
        );
        for (const name of ['SYSTEM.md', 'APPEND_SYSTEM.md', 'AGENTS.md']) writeFileSync(join(agent, name), 'PRIVATE-FIXTURE');
        mkdirSync(req.scratchRoot);
        writeFileSync(join(req.scratchRoot, 'AGENTS.md'), 'PRIVATE-FIXTURE');
        // Install a loopback-only provider in place of Pi's built-in model catalog.
        // This test launcher runs after the real runner has staged the home.
        const launcher = join(home, 'launch');
        writeFileSync(
          launcher,
          [
            '#!/bin/sh',
            'set -eu',
            'pi=$1',
            'models=$2',
            'shift 2',
            'test -z "${VAULT_CANARY-}${MCP_CONFIG-}${NODE_OPTIONS-}"',
            'test ! -e "$PI_CODING_AGENT_DIR/models.json"',
            'test ! -e "$PI_CODING_AGENT_DIR/settings.json"',
            'test ! -e "$PI_CODING_AGENT_DIR/extensions"',
            'cp "$models" "$PI_CODING_AGENT_DIR/models.json"',
            'exec "$pi" "$@"',
          ].join('\n'),
        );
        req.argv = ['/bin/sh', launcher, bin, join(agent, 'models.json')];
        expect(await listPiModels(req)).toEqual([{ id: req.model }]);
        await expect(runPiOneshot({ ...req, model: 'fixture/missing' })).rejects.toMatchObject({ code: 'model_unavailable' });
        expect(model.requests).toHaveLength(0);
        const result = await runPiOneshot(req);
        expect(result).toMatchObject({ text: 'synthetic reply', model: req.model });
        expect(model.requests).toHaveLength(1);
        const request = model.requests[0]!;
        expect(request.authorized).toBe(true);
        expect(JSON.parse(request.body).tools ?? []).toEqual([]);
        expect(request.body).toContain(req.user);
        expect(request.body).toContain(req.system);
        expect(request.body).not.toContain('PRIVATE-FIXTURE');
        expect(request.body).not.toContain(model.token);
        expect(existsSync(trap)).toBe(false);
        expect(readFileSync(auth, 'utf8')).toBe(before);
        expect(readdirSync(req.scratchRoot)).toEqual(['AGENTS.md']);
        expect(req.procs.size).toBe(0);
      } finally {
        await model.close();
        await req.procs.close();
      }
    },
    30000,
  );
