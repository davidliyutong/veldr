import { describe, expect, test } from 'bun:test';
import { resolve } from 'node:path';
import {
  MANUAL_REVIEW_BOUNDARIES,
  checkExternalSources,
  checkWorkflows,
  checkWranglerTemplates,
  collectAstFiles,
  extractUrlsFromText,
  isExternalSourcesNonTsInput,
} from './external-sources.ts';
import { makeTestRepo } from './test-repo.ts';

const REPO_ROOT = resolve(import.meta.dir, '../..');

describe('external-sources scanner', () => {
  test('repository passes external endpoint, embedded pin, Wrangler, and workflow checks', () => {
    const report = checkExternalSources(REPO_ROOT);
    expect(report.undeclaredEndpoints).toEqual([]);
    expect(report.insecureEndpoints).toEqual([]);
    expect(report.userinfoEndpoints).toEqual([]);
    expect(report.duplicateDeclarations).toEqual([]);
    expect(report.staleDeclarations).toEqual([]);
    expect(report.pinErrors).toEqual([]);
    expect(report.wranglerErrors).toEqual([]);
    expect(report.workflowErrors).toEqual([]);
    expect(report.filesScanned).toBeGreaterThan(100);
    expect(MANUAL_REVIEW_BOUNDARIES.length).toBeGreaterThan(0);
  });

  test('extractUrlsFromText ignores loopback, RFC examples, internal hosts, and dynamic placeholders, and flags userinfo without echoing secrets', () => {
    expect(
      extractUrlsFromText(
        'http://127.0.0.1:8080 https://localhost/api https://app.localhost https://hub.internal https://example.com/a https://push.example.invalid/send https://www.w3.org/2000/svg https://*/x',
        'f.ts',
        1,
      ),
    ).toEqual([]);
    expect(extractUrlsFromText('GITHUB_URL="${VELDR_GITHUB_URL:-https://github.com}"', 'scripts/install.sh', 10)).toEqual([
      { file: 'scripts/install.sh', line: 10, scheme: 'https', host: 'github.com', hasUserinfo: false },
    ]);
    expect(extractUrlsFromText('https://auth.x.ai::', 'plugins/usage/machine/limits.ts', 5)).toEqual([
      { file: 'plugins/usage/machine/limits.ts', line: 5, scheme: 'https', host: 'auth.x.ai', hasUserinfo: false },
    ]);
    const withCreds = extractUrlsFromText('https://alice:topsecret@api.vendor.test/v1/items?token=leak123', 'backend/shared/client.ts', 9);
    expect(withCreds).toEqual([{ file: 'backend/shared/client.ts', line: 9, scheme: 'https', host: 'api.vendor.test', hasUserinfo: true }]);
    expect(JSON.stringify(withCreds)).not.toContain('topsecret');
    expect(JSON.stringify(withCreds)).not.toContain('leak123');
    expect(JSON.stringify(withCreds)).not.toContain('/v1/items');

    // Userinfo containing punctuation or quotes must still be caught without echoing credentials as host.
    for (const raw of [
      'https://secret.token,abc@unlisted.dev/path',
      'https://user:abc;xyz@unlisted.dev',
      'https://user:pa)ss@unlisted.dev/x',
      "https://secret.token'abc@unlisted.dev/path",
      "curl 'https://u:p@unlisted.dev/x'",
    ]) {
      const eps = extractUrlsFromText(raw, 'backend/shared/client.ts', 12);
      expect(eps, raw).toEqual([{ file: 'backend/shared/client.ts', line: 12, scheme: 'https', host: 'unlisted.dev', hasUserinfo: true }]);
      expect(JSON.stringify(eps), raw).not.toContain('secret');
    }
    expect(extractUrlsFromText('https://a"b@host.dev', 'backend/shared/client.ts', 12)).toEqual([
      { file: 'backend/shared/client.ts', line: 12, scheme: 'https', host: 'host.dev', hasUserinfo: true },
    ]);
    // Quoted URL inside HTML tag followed by an email address must not be flagged as userinfo.
    expect(extractUrlsFromText('<a href="https://example.org">contact@example.org</a>', 'f.ts', 3)).toEqual([]);
    // Deliberate trade-off: a URL followed on the same line by a string with '@' reads as userinfo,
    // so the check fails on the later host instead of passing the line (USERINFO_HINT says what to do).
    expect(extractUrlsFromText('"https://a.vendor.test","ops@b.vendor.test"', 'scripts/deploy.sh', 4)).toEqual([
      { file: 'scripts/deploy.sh', line: 4, scheme: 'https', host: 'b.vendor.test', hasUserinfo: true },
    ]);
    // The remedy the hint gives: a space between the values ends the authority.
    expect(extractUrlsFromText('"https://a.vendor.test", "ops@b.vendor.test"', 'scripts/deploy.sh', 4)).toEqual([
      { file: 'scripts/deploy.sh', line: 4, scheme: 'https', host: 'a.vendor.test', hasUserinfo: false },
    ]);
    // Comma-separated URLs without userinfo still split into separate hosts.
    expect(extractUrlsFromText('"https://a.vendor.test,https://b.vendor.test"', 'f.ts', 2)).toEqual([
      { file: 'f.ts', line: 2, scheme: 'https', host: 'a.vendor.test', hasUserinfo: false },
      { file: 'f.ts', line: 2, scheme: 'https', host: 'b.vendor.test', hasUserinfo: false },
    ]);
    // Userinfo whose host fails normalization still reports a userinfo violation with empty host (never echoing userinfo).
    const badHostCreds = extractUrlsFromText('https://secret.token,abc@not_a_host/path', 'f.ts', 7);
    expect(badHostCreds).toEqual([{ file: 'f.ts', line: 7, scheme: 'https', host: '', hasUserinfo: true }]);
    expect(JSON.stringify(badHostCreds)).not.toContain('secret');
    expect(JSON.stringify(badHostCreds)).not.toContain('not_a_host');
  });

  test('detects undeclared TS/JS/MJS/CJS/shell/non-TS endpoints, plaintext http, userinfo, duplicate and stale declarations', () => {
    const root = makeTestRepo('ext-src-', {
      'backend/shared/lib/brand.ts': "export const SLUG = 'sample';\n",
      'backend/shared/client.ts': [
        '// https://comment-only.invalid.tld/ignored',
        "export const OK = 'https://declared.vendor.test/v1';",
        "export const CREDS = 'https://user:pw@declared.vendor.test/private?k=secret';",
        "export const COMMA_CREDS = 'https://secret.token,abc@unlisted.dev/path';",
        "export const BAD = 'https://rogue.vendor.test/api';",
        "export const INSECURE = 'http://plain.vendor.test/api';",
        'export const TMPL = `https://releases.${env}.vendor.test/manifest.json`;',
      ].join('\n'),
      'backend/shared/quote-creds.ts': 'export const QUOTE_CREDS = "https://secret.token\'abc@unlisted.dev/path";\n',
      'scripts/helper.ts': "export const U = 'https://script-ts.vendor.test/x';\n",
      'scripts/run.sh': '# https://comment-sh.vendor.test/ignored\ncurl https://script-sh.vendor.test/x\n',
      'desktop/build.cjs': "module.exports = 'https://desktop-cjs.vendor.test/x';\n",
      'renderer/scripts/tool.mjs': "export const R = 'https://renderer-mjs.vendor.test/x';\n",
      'cloud/local/dev.ts': "export const L = 'https://mock.example.invalid/ok';\n",
      'native/scripts/toolchains.env': '# https://comment-in-env.vendor.test/ignored\nTOOL_URL=https://downloads.vendor.test/tool.tar.gz\n',
      'spec/extra.json': JSON.stringify({ url: 'https://spec-host.vendor.test/data.json' }),
    });

    const report = checkExternalSources(root, {
      includePins: false,
      includeWrangler: false,
      includeWorkflows: false,
      declared: [
        { file: 'backend/shared/client.ts', host: 'declared.vendor.test', category: 'provider-api', purpose: 'ok' },
        { file: 'backend/shared/client.ts', host: 'declared.vendor.test', category: 'provider-api', purpose: 'dup' },
        { file: 'backend/shared/client.ts', host: 'releases.*.vendor.test', category: 'artifact-pin', purpose: 'tmpl' },
        { file: 'backend/shared/client.ts', host: 'stale.vendor.test', category: 'provider-api', purpose: 'removed' },
      ],
    });

    expect(report.undeclaredEndpoints.map((e) => `${e.file} -> ${e.host}`).sort()).toEqual([
      'backend/shared/client.ts -> plain.vendor.test',
      'backend/shared/client.ts -> rogue.vendor.test',
      'backend/shared/client.ts -> unlisted.dev',
      'backend/shared/quote-creds.ts -> unlisted.dev',
      'desktop/build.cjs -> desktop-cjs.vendor.test',
      'native/scripts/toolchains.env -> downloads.vendor.test',
      'renderer/scripts/tool.mjs -> renderer-mjs.vendor.test',
      'scripts/helper.ts -> script-ts.vendor.test',
      'scripts/run.sh -> script-sh.vendor.test',
      'spec/extra.json -> spec-host.vendor.test',
    ]);
    expect(report.insecureEndpoints.map((e) => `${e.file} -> ${e.host}`)).toEqual(['backend/shared/client.ts -> plain.vendor.test']);
    expect(report.userinfoEndpoints.map((e) => `${e.file}:${e.line} -> ${e.host}`)).toEqual([
      'backend/shared/client.ts:3 -> declared.vendor.test',
      'backend/shared/client.ts:4 -> unlisted.dev',
      'backend/shared/quote-creds.ts:1 -> unlisted.dev',
    ]);
    expect(JSON.stringify(report)).not.toContain('secret');
    expect(report.duplicateDeclarations).toEqual(['backend/shared/client.ts -> declared.vendor.test']);
    expect(report.staleDeclarations).toEqual(['backend/shared/client.ts -> stale.vendor.test']);
  });

  test('checkWranglerTemplates catches account_id, real database_id, routes, and root or named-env secret vars', () => {
    const root = makeTestRepo('ext-wrangler-', {
      'cloud/wrangler.toml': [
        'name = "demo"',
        'account_id = "123456"',
        '[[d1_databases]]',
        'database_id = "11111111-1111-1111-1111-111111111111"',
        '[vars]',
        'APP_SECRET = "leaked"',
        '[env.production.vars]',
        'BOOTSTRAP_SECRET = "leaked-prod"',
        '[env."prod.eu".vars]',
        'APP_SECRET = "leaked-dotted-env"',
      ].join('\n'),
      'mobile/wrangler.toml': 'name = "mobile"\nroutes = [{ pattern = "m.example.org", custom_domain = true }]\n',
      'site/wrangler.jsonc':
        '{ "name": "site", "vars": { "GITHUB_REPO": "org/repo" }, "env": { "staging": { "vars": { "PUBLIC_URL": "https://s.example.org" } } } }\n',
    });

    const errs = checkWranglerTemplates(root);
    expect(errs.some((e) => e.includes('account_id'))).toBe(true);
    expect(errs.some((e) => e.includes('database_id'))).toBe(true);
    expect(errs.some((e) => e.includes('vars.APP_SECRET'))).toBe(true);
    expect(errs.some((e) => e.includes('env.production.vars.BOOTSTRAP_SECRET'))).toBe(true);
    expect(errs.some((e) => e.includes('env.prod.eu.vars.APP_SECRET'))).toBe(true);
    expect(errs.some((e) => e.includes('env.staging.vars.PUBLIC_URL'))).toBe(true);
    expect(errs.some((e) => e.includes('routes'))).toBe(true);
  });

  test('checkWorkflows parses YAML for job/step uses (flow and block scalar) and checks run script paths without false positives', () => {
    const root = makeTestRepo('ext-wf-', {
      'scripts/present.sh': '#!/bin/sh\n',
      '.github/workflows/ci.yml': [
        'jobs:',
        '  reusable:',
        '    uses: org/repo/.github/workflows/build.yml@v2',
        '  test:',
        '    steps:',
        '      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # pinned',
        '      - uses: >-',
        '          actions/cache@55cc8345863c7cc4c66a329aec7e433d2d1c52a9',
        '      - { uses: actions/setup-node@v4 }',
        '      - name: mention scripts/not-a-run.sh outside run',
        '        with:',
        '          path: scripts/also-not-a-run.sh',
        '        run: |',
        '          bash scripts/present.sh',
        '          bash /opt/dir/scripts/x.sh',
        '          bash custom-dir/scripts/x.sh',
        '          bun backend/scripts/missing.ts',
      ].join('\n'),
    });

    const errs = checkWorkflows(root);
    expect(errs).toEqual([
      ".github/workflows/ci.yml: jobs.reusable.uses: GitHub Action 'org/repo/.github/workflows/build.yml@v2' must be pinned to a 40-char commit SHA",
      ".github/workflows/ci.yml: jobs.test.steps[2].uses: GitHub Action 'actions/setup-node@v4' must be pinned to a 40-char commit SHA",
      ".github/workflows/ci.yml: jobs.test.steps[3].run: referenced script 'backend/scripts/missing.ts' does not exist",
    ]);
  });

  test('isExternalSourcesNonTsInput matches all non-TS scanner inputs including spec/*.json and shell/JS build scripts', () => {
    for (const file of [
      '.github/workflows/ci.yml',
      'cloud/wrangler.toml',
      'mobile/wrangler.toml',
      'site/wrangler.jsonc',
      'native/scripts/toolchains.env',
      'scripts/install.sh',
      'native/build.sh',
      'spec/languages.json',
      'desktop/electron-builder.cjs',
      'plugins/git/ui/a.mjs',
      'packages/ui/src/a.js',
    ]) {
      expect(isExternalSourcesNonTsInput(file), file).toBe(true);
    }
    for (const file of ['README.md', 'spec/vectors/keys/events.json', 'e2e/sshd/start.sh', 'renderer/src/app.ts']) {
      expect(isExternalSourcesNonTsInput(file), file).toBe(false);
    }

    const root = makeTestRepo('ext-ast-match-', {
      'plugins/git/ui/a.mjs': 'export const a = 1;\n',
      'packages/ui/src/a.js': 'export const b = 2;\n',
      'renderer/src/a.cjs': 'module.exports = 3;\n',
      'mobile/src/a.jsx': 'export const c = 4;\n',
      'desktop/build.mjs': 'export const d = 5;\n',
      'scripts/helper.ts': 'export const e = 6;\n',
    });
    const nonTsAstFiles = collectAstFiles(root).filter((f) => !/\.(?:[cm]?ts|tsx)$/.test(f));
    expect(nonTsAstFiles.length).toBeGreaterThanOrEqual(5);
    for (const file of nonTsAstFiles) {
      expect(isExternalSourcesNonTsInput(file), file).toBe(true);
    }
  });
});
