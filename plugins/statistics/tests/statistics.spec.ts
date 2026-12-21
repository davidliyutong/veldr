import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, expect } from '../../../e2e/harness/fixtures';
import { showPanel } from '../../../e2e/harness/ui';

test('the statistics panel counts saved files on demand and clears the previous folder', async ({ app, instance }) => {
  const dir = join(instance.work, 'project');
  mkdirSync(join(dir, 'empty'), { recursive: true });
  writeFileSync(join(dir, 'app.ts'), '// message\nconst msg = "private test content";\n\n');
  // An environment assignment ending in a known interpreter is data.
  // The saved script has no extension and uses bare CR line breaks.
  writeFileSync(join(dir, 'runner'), '\ufeff#!/usr/bin/env -S PATH=/opt/node python3.12 -u\rprint(1)\r');
  const panel = await showPanel(app, 'Project statistics');
  const path = panel.getByRole('combobox', { name: 'Absolute folder path' });
  await path.fill(dir);
  const scan = panel.getByRole('button', { name: 'Scan folder' });
  await expect(panel.locator('.statistics-rows')).toHaveCount(0);
  await scan.click();
  await expect(panel).toContainText('Scan complete');
  await expect(panel).toContainText('2 files · 5 lines');
  await expect(panel).not.toContainText('private test content');
  const bars = panel.getByRole('slider');
  await bars.press('End');
  await expect(bars).toHaveAttribute('aria-valuetext', /python/);
  await path.fill(join(dir, 'empty'));
  await expect(panel.locator('.statistics-rows')).toHaveCount(0);
  await scan.click();
  await expect(panel).toContainText('No matching text files.');
  await app.getByRole('navigation', { name: 'Panels' }).getByRole('button', { name: 'Output', exact: true }).click();
  await app.getByRole('button', { name: 'Review Diagnostics…' }).click();
  const preview = app.locator('.output-preview pre');
  await expect(preview).toContainText('"scanMs":');
  const text = await preview.innerText();
  expect(text).not.toContain(dir);
  expect(text).not.toMatch(/app\.ts|\/opt\/node|python3\.12|private test content/);
  const report = JSON.parse(text) as { timeline: { steps: { scenario: string; execution?: unknown }[] } };
  const scans = report.timeline.steps.filter((s) => s.scenario === 'project-scan' && s.execution);
  expect(scans).toMatchObject([
    { execution: { outcome: 'complete', node: { directories: 2, visited: 3, resources: { capacity: 2, completed: 1, running: 0 } } } },
    { execution: { outcome: 'complete', node: { directories: 1, visited: 0, resources: { capacity: 2, completed: 2, running: 0 } } } },
  ]);
});
