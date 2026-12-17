import { describe, expect, test } from 'bun:test';
import { resolve } from 'node:path';
import {
  MANUAL_REVIEW_BOUNDARIES,
  checkExternalSources,
  checkWorkflows,
  checkWranglerTemplates,
  extractUrlsFromText,
} from './external-sources.ts';
import { makeTestRepo } from './test-repo.ts';

const REPO_ROOT = resolve(import.meta.dir, '../..');

describe('external-sources scanner', () => {
  test('repository passes external endpoint, embedded pin, Wrangler, and workflow checks', () => {
    const report = checkExternalSources(REPO_ROOT);
    expect(report.undeclaredEndpoints).toEqual([]);
    expect(report.insecureEndpoints).toEqual([]);
    expect(report.duplicateDeclarations).toEqual([]);
    expect(report.staleDeclarations).toEqual([]);
    expect(report.pinErrors).toEqual([]);
    expect(report.wranglerErrors).toEqual([]);
    expect(report.workflowErrors).toEqual([]);
    expect(report.filesScanned).toBeGreaterThan(100);
    expect(MANUAL_REVIEW_BOUNDARIES.length).toBeGreaterThan(0);
  });

  test('extractUrlsFromText ignores loopback, RFC examples, internal hosts, and dynamic placeholders', () => {
    expect(
      extractUrlsFromText(
        'http://127.0.0.1:8080 https://localhost/api https://app.localhost https://hub.internal https://example.com/a https://www.w3.org/2000/svg https://*/x',
        'f.ts',
        1,
      ),
    ).toEqual([]);
    expect(extractUrlsFromText('GITHUB_URL="${VELDR_GITHUB_URL:-https://github.com}"', 'scripts/install.sh', 10)).toEqual([
      { file: 'scripts/install.sh', line: 10, scheme: 'https', host: 'github.com', sample: 'https://github.com' },
    ]);
    expect(extractUrlsFromText('https://auth.x.ai::', 'plugins/usage/machine/limits.ts', 5)).toEqual([
      { file: 'plugins/usage/machine/limits.ts', line: 5, scheme: 'https', host: 'auth.x.ai', sample: 'https://auth.x.ai::' },
    ]);
  });

  test('detects undeclared TS/non-TS endpoints, plaintext http, duplicate and stale declarations', () => {
    const root = makeTestRepo('ext-src-', {
      'backend/shared/lib/brand.ts': "export const SLUG = 'sample';\n",
      'backend/shared/client.ts': [
        '// https://comment-only.invalid.tld/ignored',
        "export const OK = 'https://declared.vendor.test/v1';",
        "export const BAD = 'https://rogue.vendor.test/api';",
        "export const INSECURE = 'http://plain.vendor.test/api';",
        'export const TMPL = `https://releases.${env}.vendor.test/manifest.json`;',
      ].join('\n'),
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
      'native/scripts/toolchains.env -> downloads.vendor.test',
      'spec/extra.json -> spec-host.vendor.test',
    ]);
    expect(report.insecureEndpoints.map((e) => `${e.file} -> ${e.host}`)).toEqual(['backend/shared/client.ts -> plain.vendor.test']);
    expect(report.duplicateDeclarations).toEqual(['backend/shared/client.ts -> declared.vendor.test']);
    expect(report.staleDeclarations).toEqual(['backend/shared/client.ts -> stale.vendor.test']);
  });

  test('checkWranglerTemplates catches account_id, real database_id, routes, and secret/personal vars', () => {
    const root = makeTestRepo('ext-wrangler-', {
      'cloud/wrangler.toml': [
        'name = "demo"',
        'account_id = "123456"',
        '[[d1_databases]]',
        'database_id = "11111111-1111-1111-1111-111111111111"',
        '[vars]',
        'APP_SECRET = "leaked"',
      ].join('\n'),
      'mobile/wrangler.toml': 'name = "mobile"\nroutes = [{ pattern = "m.example.org", custom_domain = true }]\n',
      'site/wrangler.jsonc': '{ "name": "site", "vars": { "GITHUB_REPO": "org/repo" } }\n',
    });

    const errs = checkWranglerTemplates(root);
    expect(errs.some((e) => e.includes('account_id'))).toBe(true);
    expect(errs.some((e) => e.includes('database_id'))).toBe(true);
    expect(errs.some((e) => e.includes('vars.APP_SECRET'))).toBe(true);
    expect(errs.some((e) => e.includes('routes'))).toBe(true);
  });

  test('checkWorkflows rejects unpinned actions and missing local script paths', () => {
    const root = makeTestRepo('ext-wf-', {
      'scripts/present.sh': '#!/bin/sh\n',
      '.github/workflows/ci.yml': [
        'jobs:',
        '  test:',
        '    steps:',
        '      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # pinned',
        '      - uses: actions/setup-node@v4',
        '      - run: bash scripts/present.sh',
        '      - run: bun backend/scripts/missing.ts',
      ].join('\n'),
    });

    const errs = checkWorkflows(root);
    expect(errs).toEqual([
      ".github/workflows/ci.yml:5: GitHub Action 'actions/setup-node@v4' must be pinned to a 40-char commit SHA",
      ".github/workflows/ci.yml:7: referenced script 'backend/scripts/missing.ts' does not exist",
    ]);
  });
});
