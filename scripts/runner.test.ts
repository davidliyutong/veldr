import { afterAll, describe, expect, test } from 'bun:test';
import { writeRepoFiles } from '../backend/scripts/test-repo.ts';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  REPO_ROOT,
  buildAnnotatedJUnitXml,
  buildTestEnv,
  decodeXmlEntities,
  desktopNameFromFile,
  disambiguateTestCaseKeys,
  emitFailureDigest,
  escapeXml,
  formatDuration,
  formatMarkdownDetails,
  parseCsvList,
  parseIntFlag,
  parseJUnitXml,
  readBrandSlug,
  renderTable,
  resolveBackendParallel,
  toRepoRelPath,
  writeJsonFile,
  type FlakyRecord,
} from './lib/runner-utils.ts';
import { clientBoundaries, rendererBoundaries } from './client-boundaries.mts';
import { PRESETS, SUITES, runSuiteOnce, runSuiteRepeated } from './test-all.ts';
import { executionEvidence, detectChangedFiles, createTestPlanner, planChangedE2E } from './test-changed.ts';
import { isKnownRuntimeWarning } from '../desktop/src/testConsoleGuard.ts';
import { formattedConsole, plainConsole, scoped } from './__tests__/consoleGuard.ts';

function validateGraph(check: ReturnType<typeof rendererBoundaries>) {
  return (owner: string, eager: string[], lazy: string[]) => {
    const path = (file: string) => join(REPO_ROOT, file);
    const importedIds = eager.map(path);
    const dynamicallyImportedIds = lazy.map(path);
    check.generateBundle.call({
      getModuleIds: () => [path(owner), ...importedIds, ...dynamicallyImportedIds],
      getModuleInfo: (id) => (id === path(owner) ? { importedIds, dynamicallyImportedIds } : null),
    });
  };
}

test('browser builds check private entries, direct roots and transitive edges even after alias resolution', () => {
  const mobile = validateGraph(clientBoundaries(REPO_ROOT, 'mobile'));
  const worker = validateGraph(clientBoundaries(REPO_ROOT, 'mobile-worker'));
  const portal = validateGraph(clientBoundaries(REPO_ROOT, 'cloud/web'));
  const page = 'mobile/src/main.tsx';
  const card = 'packages/ui/src/ui/Card.tsx';
  const keys = 'packages/input/src/keys.ts';
  const api = 'backend/shared/proto/hublink/bridge.ts';
  mobile(page, [api, card], []);
  portal(card, [keys], []);
  const cloudRequest = 'packages/client-core/src/cloudRequest.ts';
  worker('mobile/src/sw.ts', ['backend/shared/push/hpke.ts', cloudRequest], []);
  portal('cloud/web/src/api/client.ts', [cloudRequest], []);
  const preferences = 'packages/client-core/src/preferences.ts';
  portal('cloud/web/src/brand.ts', [preferences], []);
  expect(() => worker('mobile/src/sw.ts', [preferences], [])).toThrow(preferences);
  const scope = 'packages/client-core/src/clientScope.ts';
  expect(() => worker(cloudRequest, [scope], [])).toThrow(scope);
  expect(() => portal('cloud/web/src/api/client.ts', [scope], [])).toThrow(scope);
  expect(() => worker('mobile/src/sw.ts', [], [card])).toThrow(card);
  expect(() => portal('cloud/web/src/main.tsx', [keys], [])).toThrow('main.tsx -> ' + keys);
  expect(() => portal('cloud/web/src/main.tsx', [], [api])).toThrow(api);
  expect(() => mobile(page, [], ['backend/kernel/hublink/server.ts?import'])).toThrow('backend/kernel/hublink/server.ts');
  expect(() => mobile(page, ['packages/ui/src/internal.ts'], [])).toThrow('main.tsx -> packages/ui/src/internal.ts');
  expect(() => mobile(keys, [], [card])).toThrow(keys + ' -> ' + card);
});

test('resolved renderer edges retain plugin ownership and layer order after transforms', () => {
  const catalog = 'renderer/src/plugin-host/builtins.ts';
  const plugin = 'plugins/sample/ui/index.ts';
  const manifest = 'plugins/sample/ui/manifest.ts';
  const boundary = rendererBoundaries(REPO_ROOT, { [catalog]: { eager: [manifest], lazy: [plugin] } });
  const validate = validateGraph(boundary);
  const ids = [catalog, manifest, plugin].map((path) => join(REPO_ROOT, path));
  expect(() =>
    boundary.generateBundle.call({
      getModuleIds: () => ids,
      getModuleInfo: (id) => ({ importedIds: id === ids[0] ? [ids[1]!] : id === ids[1] ? [ids[2]!] : [], dynamicallyImportedIds: [] }),
    }),
  ).toThrow('eager import of lazy plugin: ' + catalog + ' -> ' + manifest + ' -> ' + plugin);
  const contracts = 'renderer/src/plugin-host/platform/contracts.ts';
  validate(contracts, ['renderer/src/core/workingCopy.ts'], []);
  const state = 'renderer/src/state/terms.ts';
  validate(state, ['renderer/src/core/layout.ts'], []);
  expect(() => validate(state, [], [contracts])).toThrow(state + ' -> ' + contracts);
  expect(() => validate('renderer/src/actions/context.ts', ['renderer/src/components/Workspace.tsx'], [])).toThrow('Workspace.tsx');
  expect(() => validate(contracts, ['renderer/src/editor/workingCopy.ts'], [])).toThrow('renderer/src/editor/workingCopy.ts');
  const owned = 'renderer/src/ai/providers.ts';
  validate('plugins/providers/ui/index.ts', [owned], []);
  validate(plugin, ['renderer/src/plugin-host/providers.ts'], []);
  expect(() => validate(plugin, [], [owned])).toThrow(plugin + ' -> ' + owned);
  validate(catalog, [], [plugin]);
  expect(() => validate(catalog, [plugin], [])).toThrow(catalog + ' -> ' + plugin);
  expect(() => validate(catalog, [], ['plugins/other/ui/index.ts'])).toThrow('plugins/other/ui/index.ts');
  validate(plugin, ['renderer/src/plugin-host/access.ts', 'packages/ui/src/ui/Card.tsx'], ['plugins/sample/ui/view.tsx']);
  expect(() => validate('renderer/src/core/options.ts', [], ['renderer/src/app/main.tsx?import'])).toThrow(
    'renderer/src/core/options.ts -> renderer/src/app/main.tsx',
  );
  expect(() => validate(plugin, ['plugins/other/ui/view.tsx'], ['renderer/src/app/main.tsx'])).toThrow(
    /plugins\/other\/ui\/view\.tsx[\s\S]*renderer\/src\/app\/main\.tsx/,
  );
  expect(() => validate('packages/ui/src/ui/Card.tsx', [], [plugin])).toThrow(plugin);
  expect(() => validate(plugin, [], ['packages/terminal/vite.ts?import'])).toThrow('packages/terminal/vite.ts');
  expect(() => validate('packages/ui/src/ui/Card.tsx', ['packages/ui/vite.mjs'], [])).toThrow('packages/ui/vite.mjs');
});

describe('runner-utils', () => {
  test('reads product slug dynamically from brand.ts', () => {
    const slug = readBrandSlug(REPO_ROOT);
    expect(slug.length).toBeGreaterThan(0);
    expect(slug).toMatch(/^[a-z0-9-]+$/);
  });

  test('formats durations across ms, s, and m ranges', () => {
    expect(formatDuration(0)).toBe('0ms');
    expect(formatDuration(452)).toBe('452ms');
    expect(formatDuration(1250)).toBe('1.3s');
    expect(formatDuration(65000)).toBe('1m 5s');
    expect(formatDuration(119600)).toBe('2m 0s');
  });

  test('normalizes desktop temp esbuild test paths back to repo-relative sources', () => {
    const pkgDir = join(REPO_ROOT, 'desktop');
    expect(toRepoRelPath('/var/folders/xx/desktop-tests-abc123/hubPairing.test.cjs', pkgDir, REPO_ROOT)).toBe(
      'desktop/src/hubPairing.test.ts',
    );
    expect(toRepoRelPath('C:\\Temp\\desktop-tests-abc123\\hub.test.cjs', pkgDir, REPO_ROOT)).toBe('desktop/src/hub.test.ts');
    for (const file of ['browser/controls.test.ts', 'window/controls.test.tsx']) {
      const rel = toRepoRelPath('/tmp/desktop-tests-abc/' + file + '.cjs', pkgDir, REPO_ROOT);
      expect(rel).toBe('desktop/src/' + file);
      expect(desktopNameFromFile(rel)).toBe(file.split('.')[0]!);
      expect(desktopNameFromFile(rel.replaceAll('/', '\\'))).toBe(file.split('.')[0]!);
    }
    // Already repo-relative paths emitted by desktop/junit-reporter.mjs must not double-prefix desktop/.
    expect(toRepoRelPath('desktop/src/hub.test.ts', pkgDir, REPO_ROOT)).toBe('desktop/src/hub.test.ts');
  });

  test('disambiguates duplicate same-file JUnit testcases across suites, lines, and loops', () => {
    const backendDir = join(REPO_ROOT, 'backend');
    const desktopDir = join(REPO_ROOT, 'desktop');
    const bunXml = `<?xml version="1.0" encoding="UTF-8"?>
<testsuites name="bun test" tests="6" failures="1" skipped="2" time="0.1">
  <testsuite name="shared/sample.test.ts" file="shared/sample.test.ts" tests="6" failures="1" skipped="2" time="0.1">
    <testsuite name="groupA" file="shared/sample.test.ts" line="1" tests="2">
      <testcase name="same" classname="groupA" time="0.01" file="shared/sample.test.ts" line="10" />
      <testcase name="same" classname="groupA" time="0.01" file="shared/sample.test.ts" line="20">
        <failure message="boom">boom</failure>
      </testcase>
    </testsuite>
    <testsuite name="groupB" file="shared/sample.test.ts" line="30" tests="2">
      <testcase name="loop" classname="groupB" time="0.01" file="shared/sample.test.ts" line="35" />
      <testcase name="loop" classname="groupB" time="0.01" file="shared/sample.test.ts" line="35" />
    </testsuite>
    <testsuite name="gated" file="shared/sample.test.ts" line="40" tests="2">
      <testcase name="(unnamed)" classname="gated" time="0" file="shared/sample.test.ts"><skipped /></testcase>
      <testcase name="(unnamed)" classname="gated" time="0" file="shared/sample.test.ts"><skipped /></testcase>
    </testsuite>
  </testsuite>
</testsuites>`;
    const parsedBun = parseJUnitXml(bunXml, backendDir, REPO_ROOT);
    expect(parsedBun.total).toBe(6);
    expect(parsedBun.passed).toBe(3);
    expect(parsedBun.failed).toBe(1);
    expect(parsedBun.skipped).toBe(2);
    expect(new Set(parsedBun.cases.map((c) => c.key)).size).toBe(6);
    expect(parsedBun.cases[0]!.key).toBe('backend/shared/sample.test.ts::groupA > same@L10');
    expect(parsedBun.cases[1]!.key).toBe('backend/shared/sample.test.ts::groupA > same@L20');
    expect(parsedBun.cases[2]!.key).toBe('backend/shared/sample.test.ts::groupB > loop@L35#1');
    expect(parsedBun.cases[3]!.key).toBe('backend/shared/sample.test.ts::groupB > loop@L35#2');
    expect(parsedBun.cases[4]!.key).toBe('backend/shared/sample.test.ts::gated > (unnamed)#1');
    expect(parsedBun.cases[5]!.key).toBe('backend/shared/sample.test.ts::gated > (unnamed)#2');

    // Node --test nested describes keep classname="test" on leaves; suiteStack separates them.
    const nodeXml = `<?xml version="1.0" encoding="utf-8"?>
<testsuites>
  <testsuite name="alpha" file="desktop/src/hub.test.ts">
    <testcase name="works" classname="test" time="0.001" file="desktop/src/hub.test.ts" />
  </testsuite>
  <testsuite name="beta" file="desktop/src/hub.test.ts">
    <testcase name="works" classname="test" time="0.001" file="desktop/src/hub.test.ts" />
  </testsuite>
</testsuites>`;
    const parsedNode = parseJUnitXml(nodeXml, desktopDir, REPO_ROOT);
    expect(parsedNode.total).toBe(2);
    expect(new Set(parsedNode.cases.map((c) => c.key)).size).toBe(2);
    expect(parsedNode.cases[0]!.key).not.toBe(parsedNode.cases[1]!.key);

    // Direct helper check for Vitest-style cases without line numbers.
    const raw = [
      {
        key: 'web/a.test.ts::dup',
        file: 'web/a.test.ts',
        name: 'dup',
        classname: 'web/a.test.ts',
        timeSec: 0,
        status: 'passed' as const,
      },
      {
        key: 'web/a.test.ts::dup',
        file: 'web/a.test.ts',
        name: 'dup',
        classname: 'web/a.test.ts',
        timeSec: 0,
        status: 'failed' as const,
      },
    ];
    disambiguateTestCaseKeys(raw);
    expect(raw.map((c) => c.key)).toEqual(['web/a.test.ts::dup#1', 'web/a.test.ts::dup#2']);
  });

  test('resolveBackendParallel defaults to 2 locally for standard runs and 1 in CI or extended', () => {
    expect(resolveBackendParallel({ extended: false, env: {} })).toBe(2);
    expect(resolveBackendParallel({ extended: true, env: {} })).toBe(1);
    expect(resolveBackendParallel({ extended: false, env: { CI: 'true' } })).toBe(1);
    expect(resolveBackendParallel({ extended: false, env: { CI: '1' } })).toBe(1);
    expect(
      resolveBackendParallel({
        extended: false,
        env: { CI: 'true', TEST_BACKEND_PARALLEL: '3' },
      }),
    ).toBe(3);
    expect(
      resolveBackendParallel({
        explicit: '4',
        extended: true,
        env: { CI: 'true' },
      }),
    ).toBe(4);
    expect(resolveBackendParallel({ explicit: '1', extended: false, env: {} })).toBe(1);
  });

  test('parses Bun JUnit XML including failures, skipped tests, and XML entities', () => {
    const backendDir = join(REPO_ROOT, 'backend');
    const samplePath = join(backendDir, 'shared/lib/sample.test.ts');
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<testsuites name="bun test" tests="3" failures="1" skipped="1" time="0.25">
  <testsuite name="${samplePath}" file="${samplePath}" tests="3" failures="1" skipped="1" time="0.20">
    <testcase name="passes cleanly" classname="" time="0.01" file="${samplePath}" line="10" />
    <testcase name="flaky &amp; broken" classname="suite" time="0.02" file="${samplePath}" line="20">
      <failure type="AssertionError" message="Expected &lt;2&gt;&#10;Received &lt;1&gt;">AssertionError: mismatch</failure>
    </testcase>
    <testcase name="skipped case" classname="" time="0" file="${samplePath}" line="30">
      <skipped />
    </testcase>
  </testsuite>
</testsuites>`;
    const parsed = parseJUnitXml(xml, backendDir, REPO_ROOT);
    expect(parsed.total).toBe(3);
    expect(parsed.passed).toBe(1);
    expect(parsed.failed).toBe(1);
    expect(parsed.skipped).toBe(1);
    const failed = parsed.cases.find((c) => c.status === 'failed')!;
    expect(failed.file).toBe('backend/shared/lib/sample.test.ts');
    expect(failed.line).toBe(20);
    expect(failed.name).toBe('suite > flaky & broken');
    expect(failed.failureMessage).toContain('Expected <2>');
  });

  test('parses Node --test JUnit XML and maps temp desktop bundle paths', () => {
    const desktopDir = join(REPO_ROOT, 'desktop');
    const xml = `<?xml version="1.0" encoding="utf-8"?>
<testsuites>
  <testcase name="node pass" time="0.001" classname="test" file="/tmp/desktop-tests-999/hub.test.cjs"/>
  <testcase name="node fail" time="0.002" classname="test" file="/tmp/desktop-tests-999/hub.test.cjs" failure="1 !== 2">
    <failure type="testCodeFailure" message="1 !== 2">AssertionError: 1 !== 2</failure>
  </testcase>
</testsuites>`;
    const parsed = parseJUnitXml(xml, desktopDir, REPO_ROOT);
    expect(parsed.passed).toBe(1);
    expect(parsed.failed).toBe(1);
    expect(parsed.cases[0]!.file).toBe('desktop/src/hub.test.ts');
    expect(parsed.cases[1]!.file).toBe('desktop/src/hub.test.ts');
    expect(parsed.cases[1]!.failureMessage).toBe('1 !== 2');
  });

  test('parses JUnit XML with unescaped > (arrows, >=, >1024) inside quoted attributes', () => {
    const desktopDir = join(REPO_ROOT, 'desktop');
    const xml = `<?xml version="1.0" encoding="utf-8"?>
<testsuites>
  <testsuite name="suite -> nested >= 1" file="/tmp/desktop-tests-999/hub.test.cjs">
    <testcase name="resolveRtcBin follows ENV -> bin" time="0.001" classname="test" file="/tmp/desktop-tests-999/hub.test.cjs"/>
    <testcase name="hubSpawnSpec closes inherited fds >= 3" time="0.002" classname="test" file="/tmp/desktop-tests-999/hub.test.cjs">
      <skipped type="skipped" message="linux only -> skipped" />
    </testcase>
    <testcase name="HublinkStreamPort handles >1024 requests" time="0.003" classname="test" file="/tmp/desktop-tests-999/hubs.test.cjs">
      <failure type="testCodeFailure" message="expected a -> b where n >= 3">AssertionError: n > 1024</failure>
    </testcase>
  </testsuite>
</testsuites>`;
    const parsed = parseJUnitXml(xml, desktopDir, REPO_ROOT);
    expect(parsed.total).toBe(3);
    expect(parsed.passed).toBe(1);
    expect(parsed.skipped).toBe(1);
    expect(parsed.failed).toBe(1);
    expect(parsed.cases[0]!.name).toBe('resolveRtcBin follows ENV -> bin');
    expect(parsed.cases[0]!.file).toBe('desktop/src/hub.test.ts');
    expect(parsed.cases[1]!.name).toBe('hubSpawnSpec closes inherited fds >= 3');
    expect(parsed.cases[1]!.status).toBe('skipped');
    expect(parsed.cases[2]!.name).toBe('HublinkStreamPort handles >1024 requests');
    expect(parsed.cases[2]!.file).toBe('desktop/src/hubs.test.ts');
    expect(parsed.cases[2]!.failureMessage).toBe('expected a -> b where n >= 3');
    expect(new Set(parsed.cases.map((c) => c.key)).size).toBe(3);
  });

  test('annotates flaky tests explicitly in JUnit XML output', () => {
    const flakyKey = 'renderer/src/__tests__/sample.test.ts::recovers on retry';
    const flakyMap = new Map<string, FlakyRecord>([
      [
        flakyKey,
        {
          suite: 'web',
          file: 'renderer/src/__tests__/sample.test.ts',
          name: 'recovers on retry',
          firstFailure: 'Timed out waiting for element',
          firstDetail: 'Error: Timed out waiting for element\n  at sample.test.ts:42',
        },
      ],
    ]);
    const xml = buildAnnotatedJUnitXml(
      'web',
      [
        {
          key: flakyKey,
          file: 'renderer/src/__tests__/sample.test.ts',
          name: 'recovers on retry',
          classname: 'renderer/src/__tests__/sample.test.ts',
          timeSec: 0.12,
          status: 'passed',
        },
      ],
      flakyMap,
      0.12,
    );
    expect(xml).toContain('<property name="flaky" value="true" />');
    expect(xml).toContain('<flakyFailure message="Timed out waiting for element">');
  });

  test('escapeXml strips illegal XML 1.0 control chars and decodeXmlEntities guards out-of-range codepoints', () => {
    expect(escapeXml('a\x00b\x07c\x08\x0b\x0c\x0e\x1b\x1f\x7fd & <tag> "\' \t\r\n')).toBe('abcd &amp; &lt;tag&gt; &quot;&apos; \t\r\n');

    const annotated = buildAnnotatedJUnitXml(
      'backend',
      [
        {
          key: 'backend/a.test.ts::ctrl',
          file: 'backend/a.test.ts',
          name: 'ctrl\x00case',
          classname: 'backend/a.test.ts',
          timeSec: 0.01,
          status: 'failed',
          failureMessage: 'bad\x07msg\x1b[31m',
          failureDetail: 'line1\nline2\x00\x7f\tend',
        },
      ],
      new Map(),
      0.01,
    );
    // eslint-disable-next-line no-control-regex
    expect(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/.test(annotated)).toBe(false);
    expect(annotated).toContain('name="ctrlcase"');
    expect(annotated).toContain('line1\nline2\tend');

    expect(decodeXmlEntities('&lt;&gt;&amp;&quot;&apos; &#10; &#x41; &#128512; &#x1F600;')).toBe('<>&"\' \n A 😀 😀');
    expect(decodeXmlEntities('keep &#99999999; and &#x110000; and &#xFFFFFFFF; intact')).toBe(
      'keep &#99999999; and &#x110000; and &#xFFFFFFFF; intact',
    );

    const xmlWithBadEntities = `<?xml version="1.0" encoding="utf-8"?>
<testsuites>
  <testcase name="entity &#99999999;" classname="suite" time="0.001" file="shared/x.test.ts">
    <failure message="bad &#x110000; codepoint">detail &#99999999; &#x10FFFF;</failure>
  </testcase>
</testsuites>`;
    const parsed = parseJUnitXml(xmlWithBadEntities, join(REPO_ROOT, 'backend'), REPO_ROOT);
    expect(parsed.failed).toBe(1);
    expect(parsed.cases[0]!.name).toBe('suite > entity &#99999999;');
    expect(parsed.cases[0]!.failureMessage).toBe('bad &#x110000; codepoint');
    expect(parsed.cases[0]!.failureDetail).toContain('detail &#99999999;');
  });

  test('renders aligned ASCII table with separator rows', () => {
    const table = renderTable(
      ['suite', 'status', 'duration'],
      [['backend', 'PASS', '1.2s'], ['---'], ['TOTAL', 'PASS', '1.2s']],
      [false, false, true],
    );
    expect(table).toContain('backend');
    expect(table).toContain('TOTAL');
  });

  test('parseCsvList, parseIntFlag, buildTestEnv, formatMarkdownDetails, writeJsonFile, and emitFailureDigest', () => {
    expect(parseCsvList(undefined)).toEqual([]);
    expect(parseCsvList(' a , , b,c ')).toEqual(['a', 'b', 'c']);
    expect(parseIntFlag(undefined, { defaultValue: 4, min: 1 })).toBe(4);
    expect(parseIntFlag('abc', { defaultValue: 15, min: 1 })).toBe(15);
    expect(parseIntFlag('0', { defaultValue: 4, min: 1 })).toBe(1);
    expect(parseIntFlag('0', { defaultValue: 1, min: 0 })).toBe(0);
    expect(parseIntFlag('7', { defaultValue: 1, min: 1 })).toBe(7);

    expect(buildTestEnv(true, { FOO: '1', EXTENDED_TESTS: undefined }).EXTENDED_TESTS).toBe('1');
    expect(buildTestEnv(false, { FOO: '1', EXTENDED_TESTS: '1' }).EXTENDED_TESTS).toBeUndefined();

    const details = formatMarkdownDetails('<code>suite</code>', 'line1\nline2', { maxLines: 1, maxChars: 100 });
    expect(details[0]).toBe('<details><summary><code>suite</code></summary>');
    expect(details).toContain('line1\n... (1 more lines)');

    const dir = mkdtempSync(join(tmpdir(), 'runner-json-'));
    try {
      const out = join(dir, 'nested', 'report.json');
      writeJsonFile(out, { ok: true });
      expect(readFileSync(out, 'utf8')).toBe('{\n  "ok": true\n}\n');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    const errs: string[] = [];
    const origError = console.error;
    console.error = (...args: unknown[]) => errs.push(args.map(String).join(' '));
    try {
      emitFailureDigest(
        [
          { header: 'step-a (exit 1)', body: 'boom', annotationTitle: 'Check failed: step-a' },
          { header: 'step-b (exit 2)', body: 'kaboom', annotationTitle: 'Check failed: step-b' },
        ],
        { heading: 'Failure Digest (2):', maxItems: 1 },
      );
    } finally {
      console.error = origError;
    }
    expect(errs.join('\n')).toContain('Failure Digest (2):');
    expect(errs.join('\n')).toContain('--- step-a (exit 1) ---');
    expect(errs.join('\n')).not.toContain('step-b');
    expect(errs.join('\n')).toContain('...and 1 more failure(s).');
  });
});

describe('test-changed selection', () => {
  const root = mkdtempSync(join(tmpdir(), 'changed-plan-'));
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  // The selected consumers follow the imports here, independent of application changes.
  const files: Record<string, string> = {
    'scripts/__tests__/consoleGuard.ts': '',
    'scripts/runner.test.ts': '',
    'scripts/dev.test.ts': '',
    'backend/shared/testdata/preload.ts': "import '../../../scripts/__tests__/consoleGuard';",
    'renderer/src/__tests__/setup.ts': "import './envShim'; import './consoleGuard';",
    'renderer/src/__tests__/envShim.ts': '',
    'renderer/src/__tests__/consoleGuard.ts': "import '../../../scripts/__tests__/consoleGuard';",
    'mobile/src/__tests__/setup.ts': "import './testRun';",
    'mobile/src/__tests__/testRun.ts': "import '../../../scripts/__tests__/consoleGuard';",
    'cloud/web/src/__tests__/setup.ts': "import './console-guard';",
    'cloud/web/src/__tests__/console-guard.ts': "import '../../../../scripts/__tests__/consoleGuard';",
    'cloud/test/console-guard.ts': "import '../../scripts/__tests__/consoleGuard';",
    'desktop/src/testConsoleGuard.ts': "import '../../scripts/__tests__/consoleGuard';",
    'packages/test-setup.ts': "import '../scripts/__tests__/consoleGuard';",
    'backend/scripts/hub-boundaries.test.ts': '',
    'backend/scripts/external-sources.test.ts': '',
    'backend/scripts/hub-api.test.ts': '',
    'backend/shared/sample.ts': '',
    'backend/machine/guard.ts': "import '#shared/sample.ts';",
    'backend/machine/example.test.ts': "import './guard';",
    'backend/machine/integration.test.ts': "import './guard';",
    'backend/machine/vector.test.ts': "read('terminal-screen.json');",
    'renderer/src/__tests__/api.test.ts': '',
    'renderer/src/__tests__/cssOwnership.test.ts': '',
    'renderer/src/lib/docViewState.ts': '',
    'renderer/src/__tests__/keys.test.ts': "import '@workspace/input/keys';",
    'desktop/src/menu.test.ts': "import '@workspace/input/keys';",
    'plugins/sample/build.ts': '',
    'plugins/sample/manifest.json': '{}',
    'plugins/sample/ui/__tests__/view.test.tsx': "import '../../shared/contract';",
    'plugins/sample/machine/__tests__/machine.test.ts': '',
    'plugins/sample/shared/contract.ts': '',
    'plugins/sample/tests/integration/integration.test.ts': '',
    'plugins/sample/tests/example.spec.ts': '',
    'plugins/other/ui/opener.ts': '',
    'plugins/other/hub/__tests__/routes.test.ts': '',
    'plugins/other/ui/i18n/en.ts': '',
    'plugins/other/tests/other.spec.ts': '',
    'e2e/tests/shared.spec.ts': '// @covers-plugin other',
    'desktop/src/catalog.test.ts': "import '../../plugins/sample/shared/contract';",
    'packages/session-views/__tests__/highlight.test.ts': '',
    'packages/session-views/src/highlight/highlighter.ts': '',
    'packages/session-views/package.json': JSON.stringify({ name: '@workspace/session-views', exports: {} }),
    'packages/ui/src/ui/overlay.ts': '',
    'packages/ui/src/ui/Dialog.tsx': "import './overlay';",
    'packages/ui/__tests__/actionBar.test.tsx': '',
    'packages/ui/__tests__/ui.test.tsx': "import '@workspace/ui/dialog';",
    'packages/terminal/__tests__/vt.test.ts': "read('terminal-screen.json');",
    'renderer/src/__tests__/view.test.ts': "import '@workspace/ui/testing'; import '@workspace/ui/dialog';",
    'mobile/src/__tests__/view.test.ts': "import '@workspace/ui/testing';",
    'mobile/src/config.ts': '',
    'mobile/src/__tests__/csp.test.ts': '',
    'mobile/src/__tests__/vector.test.ts': "read('vectors/hublink');",
    'mobile/src/ui/screen.ts': "import '@workspace/terminal/panes';",
    'packages/conversation/src/wire.ts': "export * from '@workspace/hub-contract/wire';",
    'plugins/sample/hub/__tests__/wire.test.ts': "import '@workspace/hub-contract/wire';",
    'plugins/sample/ui/__tests__/wire.test.ts': "import '@workspace/conversation/wire';",
    'mobile/src/app/client.ts': "import '@workspace/conversation/wire';",
    'mobile/src/__tests__/client.test.ts': "import '../app/client';",
    'backend/shared/lib/filter.ts': '',
    'backend/shared/lib/brand.ts': '',
    'cloud/src/app.ts': "import '../../backend/shared/lib/filter'; import '../../backend/shared/lib/brand';",
    'cloud/test/consumer.test.ts': "import '../src/app'; read('ip-hosts.json');",
    'cloud/web/src/brand.ts': "import '../../../backend/shared/lib/brand';",
    'cloud/web/src/i18n/en.ts': '',
    'cloud/web/src/__tests__/i18n.test.ts': "import '../brand';",
    'cloud/web/src/components/dialogs.tsx': "import '@workspace/ui/dialog';",
    'cloud/web/src/__tests__/layouts.test.tsx': "import '../components/dialogs';",
    'site/src/worker.test.ts': "import '../../backend/shared/lib/brand'; import '../../scripts/__tests__/consoleGuard';",
  };
  for (const [name, entries] of Object.entries({
    ui: { './dialog': './src/ui/Dialog.tsx', './testing': './__tests__/testing.ts' },
    terminal: { './panes': './src/panes.ts' },
    input: { './keys': './src/keys.ts' },
    'hub-contract': { './wire': './src/wire.ts' },
    conversation: { './wire': './src/wire.ts' },
  })) {
    const base = 'packages/' + name + '/';
    files[base + 'package.json'] = JSON.stringify({ name: '@workspace/' + name, exports: entries });
    for (const path of Object.values(entries)) files[base + path.slice(2)] ??= '';
  }
  writeRepoFiles(root, files);
  const planChangedTests = createTestPlanner(root);

  test('returns no selections for docs-only changes', () => {
    const plan = planChangedTests(['README.md', 'docs/architecture.md']);
    expect(plan.selections).toEqual([]);
  });

  test('traces aliases and transitive imports, excluding integration tests', () => {
    const plan = planChangedTests(['backend/shared/sample.ts']);
    expect(plan.selections.find((s) => s.suite === 'backend')).toMatchObject({
      mode: 'targeted',
      tests: ['backend/machine/example.test.ts'],
    });
  });

  test('falls back to full suite when test harness setup helpers change', () => {
    for (const [file, suite] of [
      ['backend/bunfig.toml', 'backend'],
      ['packages/test-setup.ts', 'packages'],
      ['renderer/vitest.packages.config.ts', 'packages'],
      ['renderer/tsconfig.packages-tests.json', 'packages'],
      ['renderer/src/__tests__/envShim.ts', 'web'],
      ['renderer/src/__tests__/consoleGuard.ts', 'web'],
      ['mobile/src/__tests__/testRun.ts', 'mobile'],
      ['desktop/src/testConsoleGuard.ts', 'desktop'],
      ['cloud/test/console-guard.ts', 'cloud'],
    ] as const) {
      expect(planChangedTests([file]).selections.find((s) => s.suite === suite)?.mode, file).toBe('full');
    }
    expect(planChangedTests(['renderer/tsconfig.packages-tests.json']).selections.find((s) => s.suite === 'web')).toBeUndefined();
    const plan = planChangedTests(['scripts/__tests__/consoleGuard.ts']);
    expect(
      plan.selections
        .filter((s) => s.mode === 'full')
        .map((s) => s.suite)
        .sort(),
    ).toEqual(['backend', 'cloud', 'cloud-web', 'desktop', 'mobile', 'packages', 'web']);
    expect(plan.selections.find((s) => s.suite === 'site')?.tests).toContain('site/src/worker.test.ts');
    expect(plan.selections.find((s) => s.suite === 'scripts')?.tests).toContain('scripts/runner.test.ts');
  });

  test('maps web source changes to vitest-related and CSS changes to cssOwnership', () => {
    const plan = planChangedTests(['renderer/src/lib/docViewState.ts', 'renderer/src/styles/app.css']);
    const web = plan.selections.find((s) => s.suite === 'web');
    expect(web).toBeDefined();
    expect(web!.mode).toBe('vitest-related');
    expect(web!.relatedInputs).toContain('renderer/src/lib/docViewState.ts');
    expect(web!.extraTests).toContain('renderer/src/__tests__/cssOwnership.test.ts');
  });

  test('a plugin build hook selects its own renderer suite without server integration', () => {
    const plan = planChangedTests(['plugins/sample/build.ts']);
    expect(plan.selections.find((s) => s.suite === 'web')?.tests).toContain('plugins/sample/ui/__tests__/view.test.tsx');
    expect(plan.checks.some((c) => c.command === 'make it')).toBe(false);
    expect(plan.checks.some((c) => c.command === 'pnpm -C renderer run build')).toBe(true);
  });

  test('keeps feature integration obligations separate from unit tests across a mixed plugin diff', () => {
    const plan = planChangedTests(['plugins/sample/manifest.json', 'plugins/other/ui/opener.ts', 'plugins/other/ui/i18n/en.ts']);
    const tests = plan.selections.find((s) => s.suite === 'backend')!.tests;
    expect(tests).toContain('plugins/sample/machine/__tests__/machine.test.ts');
    expect(tests).not.toContain('plugins/sample/tests/integration/integration.test.ts');
    expect(tests.some((p) => p.startsWith('plugins/other/') || p.startsWith('plugins/statistics/'))).toBe(false);
    expect(plan.plugins.find((p) => p.id === 'other')?.scenarios).toEqual(
      expect.arrayContaining(['plugins/other/tests/other.spec.ts', 'e2e/tests/shared.spec.ts']),
    );
    expect(plan.checks).toContainEqual(
      expect.objectContaining({
        path: 'plugins/sample/manifest.json',
        command: 'make it',
        status: 'not-run',
      }),
    );
    expect(plan.checks.some((c) => c.command.includes('plugins/sample/tests/example.spec.ts'))).toBe(true);
  });

  test('retains non-unit work even when no suite was selected', () => {
    const scenario = 'plugins/sample/tests/example.spec.ts';
    const plan = planChangedTests(['native/veldr-holder/protocol.h', scenario]);
    expect(plan.selections).toEqual([]);
    expect(plan.checks.map((c) => c.path)).toEqual(plan.changedFiles);
    expect(plan.checks[1]?.command).toBe("make e2e E2E_ARGS='" + scenario + "'");
    expect(plan.checks.every((c) => c.status === 'not-run')).toBe(true);
  });

  test('package configuration follows client dependencies, including indirect UI dependencies', () => {
    const full = (file: string) =>
      planChangedTests([file])
        .selections.filter((s) => s.mode === 'full')
        .map((s) => s.suite);
    expect(full('packages/terminal/vite.ts')).toEqual(['packages', 'web', 'mobile']);
    expect(full('packages/desktop-contract/package.json')).toEqual(['packages', 'web', 'desktop']);
    expect(full('packages/input/pnpm-lock.yaml')).toEqual(['packages', 'web', 'desktop', 'mobile', 'cloud-web']);
  });

  test('isolates shared package test edits to the packages suite while propagating package source and shared helper edits', () => {
    expect(SUITES.packages.vitestConfig).toBe('vitest.packages.config.ts');
    expect(PRESETS.default).toContain('packages');
    expect(PRESETS.all).toContain('packages');

    const testOnly = planChangedTests(['packages/ui/__tests__/actionBar.test.tsx']);
    expect(testOnly.selections.map((s) => s.suite)).toEqual(['packages']);
    expect(testOnly.selections[0]?.tests).toContain('packages/ui/__tests__/actionBar.test.tsx');

    const sharedHelper = planChangedTests(['packages/ui/__tests__/testing.ts']);
    expect(sharedHelper.selections.map((s) => s.suite)).toEqual(expect.arrayContaining(['packages', 'web', 'mobile']));

    const srcChange = planChangedTests(['packages/ui/src/ui/Dialog.tsx']);
    expect(srcChange.selections.map((s) => s.suite)).toEqual(expect.arrayContaining(['packages', 'web', 'cloud-web']));
    expect(srcChange.selections.find((s) => s.suite === 'packages')?.tests).toContain('packages/ui/__tests__/ui.test.tsx');
    expect(srcChange.selections.find((s) => s.suite === 'web')?.tests.every((t) => !t.startsWith('packages/'))).toBe(true);
  });

  test('selects the mounted pane consumers in both clients by package export', () => {
    const plan = planChangedTests(['packages/terminal/src/panes.ts']);
    expect(plan.selections.map((s) => s.suite)).toEqual(expect.arrayContaining(['web', 'mobile']));
    expect(plan.selections.find((s) => s.suite === 'mobile')?.relatedInputs).toContain('mobile/src/ui/screen.ts');
  });

  test('resolves package exports for desktop and renderer consumers', () => {
    const plan = planChangedTests(['packages/input/src/keys.ts']);
    expect(plan.selections.flatMap((s) => s.tests)).toEqual(
      expect.arrayContaining(['desktop/src/menu.test.ts', 'renderer/src/__tests__/keys.test.ts']),
    );
  });

  test('traces a plugin contract to both the shell and the renderer', () => {
    const plan = planChangedTests(['plugins/sample/shared/contract.ts']);
    expect(plan.selections.flatMap((s) => s.tests)).toEqual(
      expect.arrayContaining(['desktop/src/catalog.test.ts', 'plugins/sample/ui/__tests__/view.test.tsx']),
    );
  });

  test('shared contracts reach both clients and the hub, client adapters reach only clients', () => {
    for (const source of ['packages/hub-contract/src/wire.ts', 'packages/conversation/src/wire.ts']) {
      const { selections } = planChangedTests([source]);
      expect(selections.find((s) => s.suite === 'web')?.tests).toContain('plugins/sample/ui/__tests__/wire.test.ts');
      const mobile = selections.find((s) => s.suite === 'mobile');
      expect(mobile?.relatedInputs).toContain('mobile/src/app/client.ts');
      expect(mobile?.tests).toContain('mobile/src/__tests__/client.test.ts');
      const backend = selections.find((s) => s.suite === 'backend');
      if (source.startsWith('packages/hub-contract')) expect(backend?.tests).toContain('plugins/sample/hub/__tests__/wire.test.ts');
      else expect(backend).toBeUndefined();
    }
  });

  test('maps scripts/install.sh to site tests and cloud source to cloud tests', () => {
    const plan = planChangedTests(['scripts/install.sh', 'cloud/src/app.ts', 'cloud/web/src/i18n/en.ts']);
    expect(plan.selections.find((s) => s.suite === 'site')?.tests).toContain('site/src/worker.test.ts');
    const cloud = plan.selections.find((s) => s.suite === 'cloud');
    expect(cloud?.mode).toBe('targeted');
    expect(cloud!.tests.length).toBeGreaterThan(0);
    expect(plan.selections.find((s) => s.suite === 'cloud-web')?.mode).toBe('vitest-related');
  });

  test('selects the guide and inventory tests for changes to the development CLI', () => {
    for (const path of [
      'scripts/dev.ts',
      'scripts/dev-inventory.ts',
      'backend/scripts/state-references.ts',
      'backend/scripts/datasets.ts',
      'scripts/dev-replay.ts',
      'scripts/dev.test.ts',
      'scripts/layout-client.ts',
      'renderer/scripts/playground.mjs',
      'renderer/scripts/playgroundEvidence.mjs',
      'scripts/lib/playgroundSample.mjs',
      'renderer/src/pages/playgroundFixtures.json',
      'e2e/harness/playgroundProtocol.ts',
      'packages/desktop-contract/src/contract/inspectionRpc.ts',
    ]) {
      const suite = planChangedTests([path]).selections.find((s) => s.suite === 'scripts');
      expect(suite?.tests).toContain('scripts/dev.test.ts');
    }
    expect(planChangedTests(['scripts/test-changed.ts']).selections.find((s) => s.suite === 'scripts')?.tests).toEqual([
      'scripts/runner.test.ts',
      'scripts/dev.test.ts',
    ]);
  });

  test('preserves non-ASCII untracked paths and refuses an invalid baseline', () => {
    const root = mkdtempSync(join(tmpdir(), 'guide-'));
    try {
      expect(Bun.spawnSync(['git', 'init', '-q'], { cwd: root }).exitCode).toBe(0);
      writeFileSync(join(root, '新 file.ts'), '');
      expect(detectChangedFiles(root).files).toEqual(['新 file.ts']);
      expect(() => detectChangedFiles(root, { base: '--invalid' })).toThrow();
      expect(() => detectChangedFiles(root, { explicitFiles: ['../sibling.ts'] })).toThrow();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('evidence never counts predictions, skipped suites or unseen tests as passed', () => {
    const plan = planChangedTests(['scripts/test-changed.ts', 'backend/scripts/hub-boundaries.test.ts']);
    const evidence = (counts?: { passed: number; skipped: number; failed: number }) =>
      executionEvidence(plan, [
        {
          suite: 'scripts',
          mode: 'targeted',
          counts,
          exitCode: 0,
          ok: true,
          cancelled: false,
          durationMs: 1,
        },
      ]);
    expect(evidence()).toContainEqual(expect.objectContaining({ suite: 'scripts', status: 'unverified' }));
    expect(evidence()).toContainEqual(expect.objectContaining({ suite: 'backend', status: 'not-run' }));
    expect(evidence()).toContainEqual(expect.objectContaining({ suite: 'desktop', status: 'not-selected' }));
    for (const [passed, skipped, status] of [
      [1, 1, 'passed'],
      [0, 1, 'skipped'],
      [0, 0, 'no-tests'],
    ] as const)
      expect(evidence({ passed, skipped, failed: 0 })).toContainEqual(expect.objectContaining({ suite: 'scripts', status }));
  });

  test('maps orchestration script edits to scripts/runner.test.ts', () => {
    const plan = planChangedTests(['scripts/test-all.ts']);
    expect(plan.selections.find((s) => s.suite === 'scripts')?.tests).toEqual(['scripts/runner.test.ts']);
  });

  test('maps workflow, wrangler template, spec JSON, non-TS JS, and toolchain pin edits to external-sources.test.ts', () => {
    for (const file of [
      '.github/workflows/ci.yml',
      'cloud/wrangler.toml',
      'native/scripts/toolchains.env',
      'spec/languages.json',
      'plugins/git/ui/a.mjs',
      'packages/ui/src/a.js',
    ]) {
      const plan = planChangedTests([file]);
      expect(plan.selections.find((s) => s.suite === 'backend')?.tests, file).toContain('backend/scripts/external-sources.test.ts');
    }
  });

  test('maps mobile/public/_headers to mobile CSP test (standalone and alongside mobile/src changes)', () => {
    const onlyHeaders = planChangedTests(['mobile/public/_headers']);
    const mOnly = onlyHeaders.selections.find((s) => s.suite === 'mobile');
    expect(mOnly).toBeDefined();
    expect(mOnly!.mode).toBe('targeted');
    expect(mOnly!.tests).toEqual(['mobile/src/__tests__/csp.test.ts']);
    expect(mOnly!.extraTests).toEqual(['mobile/src/__tests__/csp.test.ts']);

    const withSrc = planChangedTests(['mobile/public/_headers', 'mobile/src/config.ts']);
    const mWithSrc = withSrc.selections.find((s) => s.suite === 'mobile');
    expect(mWithSrc?.mode).toBe('vitest-related');
    expect(mWithSrc?.relatedInputs).toContain('mobile/src/config.ts');
    expect(mWithSrc?.extraTests).toContain('mobile/src/__tests__/csp.test.ts');
    expect(mWithSrc?.tests).toContain('mobile/src/__tests__/csp.test.ts');
  });

  test('expensive checks follow the inputs of each feature', () => {
    for (const path of [
      'spec/languages.json',
      'packages/session-views/src/highlight/highlighter.ts',
      'packages/session-views/pnpm-lock.yaml',
    ]) {
      const plan = planChangedTests([path]);
      const packages = plan.selections.find((s) => s.suite === 'packages')!;
      expect(packages.allGrammars, path).toBe(true);
      if (packages.mode !== 'full') expect(packages.tests).toContain('packages/session-views/__tests__/highlight.test.ts');
      expect(plan.checks.some((c) => c.command === 'make test-grammars')).toBe(true);
    }
    for (const path of ['plugins/databases/hub/drivers/mysql.ts', 'backend/shared/vendor/pg.ts', 'backend/pnpm-lock.yaml'])
      expect(planChangedTests([path]).checks.some((c) => c.command === 'make test-databases')).toBe(true);
    const display = planChangedTests(['plugins/gui/hub/__tests__/latency.test.ts']);
    expect(display.checks.some((c) => c.command === 'make test-gui-latency')).toBe(true);
    const unrelated = planChangedTests(['packages/ui/src/ui/Dialog.tsx']);
    expect(unrelated.selections.some((s) => s.allGrammars)).toBe(false);
    expect(unrelated.checks.some((c) => c.command === 'make test-databases')).toBe(false);
  });

  test('a shared vector alone selects each package reading the fixture', () => {
    const cases = [
      ['terminal-screen.json', 'backend', 'backend/machine/vector.test.ts'],
      ['terminal-screen.json', 'packages', 'packages/terminal/__tests__/vt.test.ts'],
      ['hublink/noise-ik.json', 'mobile', 'mobile/src/__tests__/vector.test.ts'],
      ['ip-hosts.json', 'cloud', 'cloud/test/consumer.test.ts'],
    ] as const;
    for (const [path, suite, testFile] of cases) {
      const run = planChangedTests(['spec/vectors/' + path]).selections.find((s) => s.suite === suite);
      expect(run?.mode).toBe('targeted');
      expect(run?.tests).toContain(testFile);
      expect(run?.reason).toContain('shared vector');
    }
    const mixed = planChangedTests(['spec/vectors/hublink/noise-ik.json', 'mobile/src/config.ts']);
    expect(mixed.selections.find((s) => s.suite === 'mobile')?.extraTests).toContain('mobile/src/__tests__/vector.test.ts');
  });

  test('maps spec/hub-api/snapshot.json to targeted backend hub-api and web api tests (not full backend)', () => {
    const plan = planChangedTests(['spec/hub-api/snapshot.json']);
    const be = plan.selections.find((s) => s.suite === 'backend');
    expect(be).toBeDefined();
    expect(be!.mode).toBe('targeted');
    expect(be!.tests).toEqual(['backend/scripts/hub-api.test.ts']);

    const web = plan.selections.find((s) => s.suite === 'web');
    expect(web).toBeDefined();
    expect(web!.mode).toBe('targeted');
    expect(web!.tests).toEqual(['renderer/src/__tests__/api.test.ts']);
    expect(web!.extraTests).toEqual(['renderer/src/__tests__/api.test.ts']);

    const combined = planChangedTests(['spec/hub-api/snapshot.json', 'renderer/src/lib/docViewState.ts']);
    const webCombined = combined.selections.find((s) => s.suite === 'web');
    expect(webCombined?.mode).toBe('vitest-related');
    expect(webCombined?.extraTests).toContain('renderer/src/__tests__/api.test.ts');
    expect(webCombined?.tests).toContain('renderer/src/__tests__/api.test.ts');
  });

  test('a shared module used only by the worker keeps the site and portal out', () => {
    const plan = planChangedTests(['backend/shared/lib/filter.ts']);
    expect(plan.selections).toMatchObject([{ suite: 'cloud', mode: 'targeted', tests: ['cloud/test/consumer.test.ts'] }]);
  });

  test('traces cross-package backend/shared/lib/brand.ts changes to cloud, site, and cloud-web', () => {
    const plan = planChangedTests(['backend/shared/lib/brand.ts']);
    const site = plan.selections.find((s) => s.suite === 'site');
    expect(site).toBeDefined();
    expect(site!.mode).toBe('targeted');
    expect(site!.tests).toContain('site/src/worker.test.ts');

    const cloud = plan.selections.find((s) => s.suite === 'cloud');
    expect(cloud).toBeDefined();
    expect(cloud!.mode).toBe('targeted');
    expect(cloud!.tests.length).toBeGreaterThan(0);
    expect(cloud!.tests.every((t) => t.startsWith('cloud/') && !t.startsWith('cloud/web/'))).toBe(true);

    const cloudWeb = plan.selections.find((s) => s.suite === 'cloud-web');
    expect(cloudWeb).toBeDefined();
    expect(cloudWeb!.mode).toBe('vitest-related');
    expect(cloudWeb!.relatedInputs).toContain('cloud/web/src/brand.ts');
    expect(cloudWeb!.tests).toContain('cloud/web/src/__tests__/i18n.test.ts');
  });

  test('traces web UI kit changes (packages/ui/src/ui) to the Cloud Portal tests that draw with it', () => {
    const plan = planChangedTests(['packages/ui/src/ui/Dialog.tsx']);
    const cloudWeb = plan.selections.find((s) => s.suite === 'cloud-web');
    expect(cloudWeb).toBeDefined();
    expect(cloudWeb!.mode).toBe('vitest-related');
    expect(cloudWeb!.relatedInputs).toContain('cloud/web/src/components/dialogs.tsx');
    expect(cloudWeb!.tests).toContain('cloud/web/src/__tests__/layouts.test.tsx');
    // A kit module the portal reaches only through another kit module.
    const deep = planChangedTests(['packages/ui/src/ui/overlay.ts']).selections.find((s) => s.suite === 'cloud-web');
    expect(deep?.relatedInputs).toContain('cloud/web/src/components/dialogs.tsx');
  });

  test('maps desktop/junit-reporter.mjs to full desktop suite and scripts/runner.test.ts', () => {
    const plan = planChangedTests(['desktop/junit-reporter.mjs']);
    expect(plan.selections.find((s) => s.suite === 'desktop')?.mode).toBe('full');
    expect(plan.selections.find((s) => s.suite === 'scripts')?.tests).toEqual(['scripts/runner.test.ts']);
  });
});

describe('console expectations', () => {
  test('retains runner-specific nesting and restores the original console even across nested failures', async () => {
    const original = console.warn;
    for (const precedence of ['inner', 'outer'] as const) {
      const guard = formattedConsole(precedence);
      guard.begin();
      try {
        const outer = guard.expectConsole(['warn']);
        const inner = guard.expectConsole(/duplicate/g);
        console.warn('%s %o', 'duplicate', { key: 1 });
        expect(outer.calls.length).toBe(precedence === 'outer' ? 1 : 0);
        expect([...outer.calls, ...inner.calls].map((c) => c.text)).toEqual(['duplicate {"key":1}']);
        outer.restore();
        inner.restore();
        await expect(
          scoped(async () => {
            throw Error('failed');
          }, guard.expectConsole().restore),
        ).rejects.toThrow('failed');
        console.warn('outside');
        expect(() => guard.check()).toThrow('console.warn: outside');
        expect(guard.drain()).toEqual([]);
      } finally {
        guard.restore();
      }
      expect(console.warn).toBe(original);
    }
  });

  test('checks every expected worker pattern and keeps raw arguments', async () => {
    const guard = plainConsole();
    guard.begin();
    try {
      const pattern = /raw %s value/g;
      const { calls } = await guard.withExpectedConsole({ warn: [pattern] }, () => console.warn('raw %s', 'value'));
      expect(calls).toEqual([{ method: 'warn', text: 'raw %s value' }]);
      expect(pattern.lastIndex).toBe(0);
      await expect(guard.withExpectedConsole({ warn: [pattern, /missing/] }, () => console.warn('raw %s', 'value'))).rejects.toThrow(
        '/missing/',
      );
      guard.check();
    } finally {
      guard.restore();
    }
  });
});

describe('desktop runtime warning filter and JUnit reporter', () => {
  test('isKnownRuntimeWarning ignores only Node 22 MockTimers and SQLite ExperimentalWarnings', () => {
    expect(
      isKnownRuntimeWarning('error', [
        '(node:12345) ExperimentalWarning: MockTimers is an experimental feature and might change at any time\n(Use `node --trace-warnings ...` to show where the warning was created)',
      ]),
    ).toBe(true);
    expect(
      isKnownRuntimeWarning('error', ['(node:99) ExperimentalWarning: SQLite is an experimental feature and might change at any time']),
    ).toBe(true);
    expect(
      isKnownRuntimeWarning('error', [
        '(node:99) ExperimentalWarning: SQLite is an experimental feature and might change at any time\r\n    at node:sqlite:1:1',
      ]),
    ).toBe(true);

    // Other warnings, methods, or plain console errors must still fail tests.
    expect(isKnownRuntimeWarning('error', ['(node:99) DeprecationWarning: Buffer() is deprecated'])).toBe(false);
    expect(
      isKnownRuntimeWarning('error', [
        '(node:99) ExperimentalWarning: CommonJS module loading is an experimental feature and might change at any time',
      ]),
    ).toBe(false);
    expect(
      isKnownRuntimeWarning('warn', ['(node:99) ExperimentalWarning: SQLite is an experimental feature and might change at any time']),
    ).toBe(false);
    expect(isKnownRuntimeWarning('error', ['SQLite is an experimental feature and might change at any time'])).toBe(false);
    expect(
      isKnownRuntimeWarning('error', [
        '(node:99) ExperimentalWarning: SQLite is an experimental feature and might change at any time',
        'extra arg',
      ]),
    ).toBe(false);
  });

  test('desktop/junit-reporter.mjs emits repo source paths on passes, hook failures, and allows known Node 22 warnings', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'desktop-tests-reporter-'));
    const junitOut = join(tmp, 'desktop.junit.xml');
    try {
      // Bundle a synthetic test using desktop/src/testConsoleGuard.ts via esbuild just like desktop/test.mjs,
      // and execute it under node --test with desktop/junit-reporter.mjs.
      const passSrc = join(tmp, 'okWarn.test.ts');
      const failSrc = join(tmp, 'badWarn.test.ts');
      const afterSrc = join(tmp, 'afterHook.test.ts');
      writeFileSync(
        passSrc,
        `import { test } from 'node:test';
test('ignores Node 22 MockTimers and SQLite ExperimentalWarnings', async () => {
  process.emitWarning('MockTimers is an experimental feature and might change at any time', 'ExperimentalWarning');
  process.emitWarning('SQLite is an experimental feature and might change at any time', 'ExperimentalWarning');
  await new Promise((r) => setTimeout(r, 0));
});
`,
      );
      writeFileSync(
        failSrc,
        `import { test } from 'node:test';
test('still fails on unexpected DeprecationWarning', async () => {
  process.emitWarning('unexpected deprecation', 'DeprecationWarning');
  await new Promise((r) => setTimeout(r, 0));
});
`,
      );
      writeFileSync(
        afterSrc,
        `import { after, test } from 'node:test';
after(() => { throw new Error('after hook boom'); });
test('passes before after fails', () => {});
`,
      );

      const { build } = await import('../desktop/node_modules/esbuild/lib/main.js');
      await build({
        entryPoints: [passSrc, failSrc, afterSrc],
        inject: [join(REPO_ROOT, 'desktop/src/testConsoleGuard.ts')],
        outdir: tmp,
        bundle: true,
        platform: 'node',
        format: 'cjs',
        outExtension: { '.js': '.cjs' },
      });

      const reporterUrl = new URL('../desktop/junit-reporter.mjs', import.meta.url).href;
      const nodeExe = Bun.which('node') ?? 'node';
      const proc = Bun.spawnSync(
        [
          nodeExe,
          '--test',
          `--test-reporter=${reporterUrl}`,
          `--test-reporter-destination=${junitOut}`,
          join(tmp, 'okWarn.test.cjs'),
          join(tmp, 'badWarn.test.cjs'),
          join(tmp, 'afterHook.test.cjs'),
        ],
        { cwd: join(REPO_ROOT, 'desktop'), stdout: 'pipe', stderr: 'pipe' },
      );

      expect(proc.exitCode).toBe(1);
      const xml = readFileSync(junitOut, 'utf8');
      expect(xml).not.toContain('<undefined');
      expect(xml).toContain('file="desktop/src/okWarn.test.ts"');
      expect(xml).toContain('file="desktop/src/badWarn.test.ts"');
      expect(xml).toContain('file="desktop/src/afterHook.test.ts"');

      const parsed = parseJUnitXml(xml, join(REPO_ROOT, 'desktop'), REPO_ROOT);
      const okCase = parsed.cases.find((c) => c.file === 'desktop/src/okWarn.test.ts');
      expect(okCase?.status).toBe('passed');
      const badCase = parsed.cases.find((c) => c.file === 'desktop/src/badWarn.test.ts');
      expect(badCase?.status).toBe('failed');
      expect(badCase?.failureDetail).toContain('DeprecationWarning');
      const afterFail = parsed.cases.find((c) => c.file === 'desktop/src/afterHook.test.ts' && c.status === 'failed');
      expect(afterFail).toBeDefined();
      expect(afterFail!.failureMessage).toContain('after hook boom');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('desktop/junit-reporter.mjs emits throwing todo tests as skipped rather than failure', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'desktop-tests-todo-'));
    const junitOut = join(tmp, 'todo.junit.xml');
    try {
      const todoCjs = join(tmp, 'todoCase.test.cjs');
      writeFileSync(
        todoCjs,
        `const { test } = require('node:test');
test('passing case', () => {});
test('todo throwing bool', { todo: true }, () => { throw new Error('not implemented'); });
test('todo throwing reason', { todo: 'pending impl' }, () => { throw new Error('still wip'); });
`,
      );
      const reporterUrl = new URL('../desktop/junit-reporter.mjs', import.meta.url).href;
      const nodeExe = Bun.which('node') ?? 'node';
      const proc = Bun.spawnSync(
        [nodeExe, '--test', `--test-reporter=${reporterUrl}`, `--test-reporter-destination=${junitOut}`, todoCjs],
        { cwd: join(REPO_ROOT, 'desktop'), stdout: 'pipe', stderr: 'pipe' },
      );
      expect(proc.exitCode).toBe(0);
      const xml = readFileSync(junitOut, 'utf8');
      expect(xml).not.toContain('<failure');
      expect(xml).toContain('<skipped type="todo" />');
      expect(xml).toContain('<skipped type="todo" message="pending impl" />');

      const parsed = parseJUnitXml(xml, join(REPO_ROOT, 'desktop'), REPO_ROOT);
      expect(parsed.total).toBe(3);
      expect(parsed.passed).toBe(1);
      expect(parsed.failed).toBe(0);
      expect(parsed.skipped).toBe(2);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('desktop/junit-reporter.mjs omits file-level root suite name from nested describe classname', async () => {
    const reporterHref = new URL('../desktop/junit-reporter.mjs', import.meta.url).href;
    const mod = (await import(reporterHref)) as {
      default: (src: AsyncIterable<unknown>) => AsyncGenerator<string>;
    };
    const bundleFile = '/tmp/desktop-tests-nested/hub.test.cjs';
    async function* events() {
      yield { type: 'test:start', data: { name: bundleFile, file: bundleFile, nesting: 0 } };
      yield { type: 'test:start', data: { name: 'top', file: bundleFile, nesting: 1 } };
      yield { type: 'test:pass', data: { name: 'top', file: bundleFile, nesting: 1, details: { duration_ms: 1 } } };
      yield { type: 'test:start', data: { name: 'alpha', file: bundleFile, nesting: 1 } };
      yield { type: 'test:start', data: { name: 'works', file: bundleFile, nesting: 2 } };
      yield { type: 'test:pass', data: { name: 'works', file: bundleFile, nesting: 2, details: { duration_ms: 2 } } };
      yield { type: 'test:start', data: { name: 'beta', file: bundleFile, nesting: 2 } };
      yield { type: 'test:start', data: { name: 'deep', file: bundleFile, nesting: 3 } };
      yield { type: 'test:pass', data: { name: 'deep', file: bundleFile, nesting: 3, details: { duration_ms: 3 } } };
      yield { type: 'test:pass', data: { name: 'beta', file: bundleFile, nesting: 2, details: { duration_ms: 3 } } };
      yield { type: 'test:pass', data: { name: 'alpha', file: bundleFile, nesting: 1, details: { duration_ms: 5 } } };
      yield { type: 'test:pass', data: { name: bundleFile, file: bundleFile, nesting: 0, details: { duration_ms: 6 } } };
    }

    let xml = '';
    for await (const chunk of mod.default(events())) xml += chunk;

    expect(xml).toContain('classname="alpha"');
    expect(xml).toContain('classname="alpha &gt; beta"');
    expect(xml).not.toContain('desktop/src/hub.test.ts &gt; alpha');

    const parsed = parseJUnitXml(xml, join(REPO_ROOT, 'desktop'), REPO_ROOT);
    expect(parsed.total).toBe(3);
    expect(parsed.passed).toBe(3);
    expect(parsed.failed).toBe(0);
    expect(parsed.cases.map((c) => ({ file: c.file, classname: c.classname, name: c.name, key: c.key }))).toEqual([
      {
        file: 'desktop/src/hub.test.ts',
        classname: 'test',
        name: 'top',
        key: 'desktop/src/hub.test.ts::top',
      },
      {
        file: 'desktop/src/hub.test.ts',
        classname: 'alpha',
        name: 'alpha > works',
        key: 'desktop/src/hub.test.ts::alpha > works',
      },
      {
        file: 'desktop/src/hub.test.ts',
        classname: 'alpha > beta',
        name: 'alpha > beta > deep',
        key: 'desktop/src/hub.test.ts::alpha > beta > deep',
      },
    ]);
  });
});

describe('test-all flaky retry harness', () => {
  test('classifies pass-on-retry as FLAKY with JUnit annotation, and persistent failure as FAIL', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'test-all-harness-'));
    const pkgDir = join(tmp, 'pkg');
    const workDir = join(tmp, 'work');
    const reportDir = join(tmp, 'reports');
    const markerFile = join(tmp, 'attempt-marker');
    try {
      const { mkdirSync } = await import('node:fs');
      mkdirSync(pkgDir, { recursive: true });
      mkdirSync(workDir, { recursive: true });
      mkdirSync(reportDir, { recursive: true });

      // Synthetic Bun test suite: one passing test, one test that fails once then passes.
      writeFileSync(
        join(pkgDir, 'flaky.test.ts'),
        `import { test, expect } from 'bun:test';
import { existsSync, writeFileSync } from 'node:fs';
const marker = ${JSON.stringify(markerFile)};
test('always passes', () => { expect(1).toBe(1); });
test('passes on second try', () => {
  if (!existsSync(marker)) {
    writeFileSync(marker, 'seen');
    expect('attempt1').toBe('attempt2');
  }
  expect(1).toBe(1);
});
`,
      );

      const flakyRes = await runSuiteOnce({
        spec: { id: 'site', kind: 'bun', dir: 'pkg', supportsExtended: false },
        root: tmp,
        workDir,
        reportDir,
        extended: false,
        retry: 1,
        maxRetryFiles: 15,
        verbose: false,
        tagSuffix: '-flaky',
      });

      expect(flakyRes.status).toBe('flaky');
      expect(flakyRes.attempts).toBe(2);
      expect(flakyRes.passed).toBe(2);
      expect(flakyRes.failed).toBe(0);
      expect(flakyRes.flaky).toBe(1);
      expect(flakyRes.flakyTests[0]!.name).toBe('passes on second try');
      expect(flakyRes.flakyTests[0]!.file).toBe('pkg/flaky.test.ts');
      expect(flakyRes.flakyTests[0]!.firstFailure).toContain('Expected');
      expect(flakyRes.junitFile && existsSync(flakyRes.junitFile)).toBe(true);
      const xml = readFileSync(flakyRes.junitFile!, 'utf8');
      expect(xml).toContain('<property name="flaky" value="true" />');
      expect(xml).toContain('<flakyFailure');

      // Now add a genuinely failing test and verify retry still yields FAIL (never hidden).
      writeFileSync(
        join(pkgDir, 'hardfail.test.ts'),
        `import { test, expect } from 'bun:test';
test('always fails', () => { expect(1).toBe(999); });
`,
      );
      rmSync(markerFile, { force: true });

      const failRes = await runSuiteOnce({
        spec: { id: 'site', kind: 'bun', dir: 'pkg', supportsExtended: false },
        root: tmp,
        workDir,
        reportDir,
        extended: false,
        retry: 1,
        maxRetryFiles: 15,
        verbose: false,
        tagSuffix: '-hardfail',
      });

      expect(failRes.status).toBe('fail');
      expect(failRes.attempts).toBe(2);
      expect(failRes.failed).toBe(1);
      expect(failRes.flaky).toBe(1);
      expect(failRes.failures[0]!.name).toBe('always fails');
      expect(failRes.flakyTests[0]!.name).toBe('passes on second try');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('runSuiteRepeated flags intermittent failure across N repetitions as FLAKY', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'test-all-repeat-'));
    const pkgDir = join(tmp, 'pkg');
    const workDir = join(tmp, 'work');
    const reportDir = join(tmp, 'reports');
    const countFile = join(tmp, 'count.txt');
    try {
      const { mkdirSync } = await import('node:fs');
      mkdirSync(pkgDir, { recursive: true });
      mkdirSync(workDir, { recursive: true });
      mkdirSync(reportDir, { recursive: true });

      writeFileSync(
        join(pkgDir, 'intermittent.test.ts'),
        `import { test, expect } from 'bun:test';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
const f = ${JSON.stringify(countFile)};
test('fails on run 2 of 3', () => {
  const n = existsSync(f) ? Number(readFileSync(f, 'utf8')) + 1 : 1;
  writeFileSync(f, String(n));
  expect(n).not.toBe(2);
});
`,
      );

      const res = await runSuiteRepeated({
        spec: { id: 'site', kind: 'bun', dir: 'pkg', supportsExtended: false },
        root: tmp,
        workDir,
        reportDir,
        extended: false,
        repeat: 3,
        verbose: false,
      });

      expect(res.status).toBe('flaky');
      expect(res.attempts).toBe(3);
      expect(res.flaky).toBe(1);
      expect(res.failed).toBe(0);
      expect(res.flakyTests[0]!.firstFailure).toContain('Failed 1/3 runs');
      const xml = readFileSync(res.junitFile!, 'utf8');
      expect(xml).toContain('<flakyFailure');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('preserves duplicate same-file same-name tests across parallel runs, retries, and repeats without folding', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'test-all-dup-'));
    const pkgDir = join(tmp, 'pkg');
    const workDir = join(tmp, 'work');
    const reportDir = join(tmp, 'reports');
    const markerFile = join(tmp, 'dup-marker');
    try {
      const { mkdirSync } = await import('node:fs');
      mkdirSync(pkgDir, { recursive: true });
      mkdirSync(workDir, { recursive: true });
      mkdirSync(reportDir, { recursive: true });

      // File 1: two passing tests sharing the exact same name and describe block, plus a flaky duplicate pair.
      writeFileSync(
        join(pkgDir, 'dup1.test.ts'),
        `import { describe, expect, test } from 'bun:test';
import { existsSync, writeFileSync } from 'node:fs';
const marker = ${JSON.stringify(markerFile)};
describe('same', () => {
  test('case', () => { expect(1).toBe(1); });
  test('case', () => {
    if (!existsSync(marker)) {
      writeFileSync(marker, '1');
      expect('a').toBe('b');
    }
    expect(1).toBe(1);
  });
});
`,
      );
      // File 2: second file so backendParallel=2 exercises bun test --parallel=2.
      writeFileSync(
        join(pkgDir, 'dup2.test.ts'),
        `import { describe, expect, test } from 'bun:test';
describe('same', () => {
  test('case', () => { expect(2).toBe(2); });
  test('case', () => { expect(3).toBe(3); });
});
`,
      );

      const res = await runSuiteOnce({
        spec: {
          id: 'backend',
          kind: 'bun',
          dir: 'pkg',
          supportsExtended: false,
        },
        root: tmp,
        workDir,
        reportDir,
        extended: false,
        retry: 1,
        maxRetryFiles: 15,
        backendParallel: 2,
        verbose: false,
        tagSuffix: '-dup',
      });

      expect(res.status).toBe('flaky');
      expect(res.attempts).toBe(2);
      expect(res.total).toBe(4);
      expect(res.passed).toBe(4);
      expect(res.failed).toBe(0);
      expect(res.flaky).toBe(1);
      expect(res.retriedFiles).toEqual(['pkg/dup1.test.ts']);

      // Deterministic 1-pass + 1-fail duplicate pair in runSuiteRepeated must report 1 pass + 1 fail (0 flaky).
      writeFileSync(
        join(pkgDir, 'dup1.test.ts'),
        `import { describe, expect, test } from 'bun:test';
describe('same', () => {
  test('case', () => { expect(1).toBe(1); });
  test('case', () => { expect(1).toBe(2); });
});
`,
      );
      const rep = await runSuiteRepeated({
        spec: {
          id: 'backend',
          kind: 'bun',
          dir: 'pkg',
          supportsExtended: false,
        },
        root: tmp,
        workDir,
        reportDir,
        extended: false,
        repeat: 2,
        files: ['pkg/dup1.test.ts'],
        verbose: false,
      });
      expect(rep.status).toBe('fail');
      expect(rep.passed).toBe(1);
      expect(rep.failed).toBe(1);
      expect(rep.flaky).toBe(0);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('planChangedE2E', () => {
  test('selects plugin specs and @covers-plugin scenarios without triggering full suite', () => {
    const gitPlan = planChangedE2E(['plugins/git/ui/state.ts'], REPO_ROOT);
    expect(gitPlan.mode).toBe('targeted');
    expect(gitPlan.specs).toContain('plugins/git/tests/git.spec.ts');
    expect(gitPlan.specs).toContain('e2e/tests/paired-mobile.spec.ts');
    expect(gitPlan.headless).toEqual([]);

    const statsPlan = planChangedE2E(['plugins/statistics/machine/index.ts'], REPO_ROOT);
    expect(statsPlan.mode).toBe('targeted');
    expect(statsPlan.headless).toContain('e2e/headless/statistics-sync.test.ts');

    const machinesPlan = planChangedE2E(['plugins/machines/hub/index.ts'], REPO_ROOT);
    expect(machinesPlan.mode).toBe('targeted');
    expect(machinesPlan.specs).toContain('plugins/machines/tests/ssh.spec.ts');
    expect(machinesPlan.specs).toContain('e2e/tests/forwards-lifecycle.spec.ts');
    expect(machinesPlan.headless).toContain('e2e/headless/nodes.test.ts');
    expect(machinesPlan.headless).toContain('e2e/headless/quic.test.ts');

    const infraPlan = planChangedE2E(['scripts/e2e.sh'], REPO_ROOT);
    expect(infraPlan.mode).toBe('full');
    expect(infraPlan.headless).toContain('e2e/headless/nodes.test.ts');

    for (const path of ['backend/shared/proto/hublink/hello.ts', 'renderer/src/editor/workingCopy.ts', 'packages/redaction/src/index.ts']) {
      expect(planChangedE2E([path, 'plugins/git/ui/state.ts'], REPO_ROOT).mode).toBe('full');
    }
    const docPlan = planChangedE2E(['README.md'], REPO_ROOT);
    expect(docPlan.mode).toBe('none');
    expect(docPlan.specs).toEqual([]);
    expect(docPlan.headless).toEqual([]);
  });
});
