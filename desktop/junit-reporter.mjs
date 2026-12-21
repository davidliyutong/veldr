// Custom Node `node:test` JUnit reporter for desktop/test.mjs.
//
// Node 22's built-in `junit` reporter omits the `file` attribute on <testcase>
// and <testsuite> (added only in Node 24.11.1 / 25.0.0) and emits invalid
// `<undefined name="root">` wrappers when a file-level `after()` hook fails.
// This reporter reads `event.data.file` directly from Node's test event stream,
// maps temporary esbuild bundles (`desktop-tests-*/<name>.test.cjs`) back to
// their repo-relative source files (`desktop/src/<name>.test.ts`), and emits
// well-formed JUnit XML across Node 22+ on Linux, macOS, and Windows.
import { inspect } from 'node:util';

function stripIllegalXmlChars(text) {
  // eslint-disable-next-line no-control-regex
  return String(text).replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '');
}

function escapeXml(text) {
  return stripIllegalXmlChars(text)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

export function mapDesktopSourceFile(filePath) {
  if (!filePath) return '';
  const norm = String(filePath).replaceAll('\\', '/');
  const m = norm.match(/(?:^|\/)desktop-tests-[^/]+\/(.+)\.test(?:\.(tsx?))?\.cjs$/);
  if (m) return `desktop/src/${m[1]}.test.${m[2] ?? 'ts'}`;
  return norm;
}

function firstLine(text) {
  return (
    String(text ?? '')
      .split(/\r?\n/)
      .find((l) => l.trim().length > 0)
      ?.trim() ?? ''
  );
}

function formatNodeTestError(err) {
  if (!err || typeof err !== 'object') {
    const msg = firstLine(err) || 'Test failed';
    return { type: 'testCodeFailure', message: msg, detail: String(err ?? msg) };
  }
  const e = /** @type {Record<string, any>} */ (err);
  const cause = e.cause && typeof e.cause === 'object' ? e.cause : undefined;
  const type = String(e.failureType || e.code || cause?.name || e.name || 'testCodeFailure');
  const outerMsg = firstLine(e.message);
  const causeMsg = firstLine(cause?.message);
  let message;
  if (e.failureType === 'hookFailed' && outerMsg && causeMsg && !outerMsg.includes(causeMsg)) {
    message = `${outerMsg}: ${causeMsg}`;
  } else {
    message = causeMsg || outerMsg || 'Test failed';
  }
  let detail;
  if (cause?.stack) {
    detail = outerMsg && !String(cause.stack).includes(outerMsg) ? `${outerMsg}\n${cause.stack}` : String(cause.stack);
  } else if (e.stack) {
    detail = String(e.stack);
  } else {
    detail = inspect(err, { depth: 4, colors: false });
  }
  return { type, message, detail };
}

function countLeaves(node) {
  if (node.children.length === 0) {
    return {
      tests: 1,
      failures: node.status === 'failed' ? 1 : 0,
      skipped: node.status === 'skipped' ? 1 : 0,
    };
  }
  let tests = 0;
  let failures = 0;
  let skipped = 0;
  for (const ch of node.children) {
    const sub = countLeaves(ch);
    tests += sub.tests;
    failures += sub.failures;
    skipped += sub.skipped;
  }
  if (node.status === 'failed' && (node.error?.type === 'hookFailed' || failures === 0)) {
    tests += 1;
    failures += 1;
  }
  return { tests, failures, skipped };
}

function renderTestcase(lines, indent, node, ancestors) {
  const displayName = mapDesktopSourceFile(node.name);
  const classname = ancestors.length > 0 ? ancestors.join(' > ') : 'test';
  const attrs = [
    `name="${escapeXml(displayName)}"`,
    `time="${node.timeSec.toFixed(6)}"`,
    `classname="${escapeXml(classname)}"`,
    ...(node.file ? [`file="${escapeXml(node.file)}"`] : []),
  ].join(' ');
  if (node.status === 'passed') {
    lines.push(`${indent}<testcase ${attrs} />`);
    return;
  }
  lines.push(`${indent}<testcase ${attrs}>`);
  if (node.status === 'skipped') {
    const skipType = node.todo ? 'todo' : 'skipped';
    const msgAttr = node.skipReason ? ` message="${escapeXml(node.skipReason)}"` : '';
    lines.push(`${indent}  <skipped type="${skipType}"${msgAttr} />`);
  } else {
    const err = node.error ?? { type: 'testCodeFailure', message: 'Test failed', detail: 'Test failed' };
    lines.push(`${indent}  <failure type="${escapeXml(err.type)}" message="${escapeXml(err.message)}">${escapeXml(err.detail)}</failure>`);
  }
  lines.push(`${indent}</testcase>`);
}

function renderNode(lines, indent, node, ancestors) {
  if (node.children.length === 0) {
    renderTestcase(lines, indent, node, ancestors);
    return;
  }
  const counts = countLeaves(node);
  const suiteName = mapDesktopSourceFile(node.name);
  const attrs = [
    `name="${escapeXml(suiteName)}"`,
    `time="${node.timeSec.toFixed(6)}"`,
    `tests="${counts.tests}"`,
    `failures="${counts.failures}"`,
    `skipped="${counts.skipped}"`,
    ...(node.file ? [`file="${escapeXml(node.file)}"`] : []),
  ].join(' ');
  lines.push(`${indent}<testsuite ${attrs}>`);
  const nextAncestors = suiteName && suiteName !== node.file ? [...ancestors, suiteName] : ancestors;
  let childFailures = 0;
  for (const ch of node.children) {
    renderNode(lines, `${indent}  `, ch, nextAncestors);
    childFailures += countLeaves(ch).failures;
  }
  if (node.status === 'failed' && (node.error?.type === 'hookFailed' || childFailures === 0)) {
    renderTestcase(
      lines,
      `${indent}  `,
      {
        name: `${suiteName} (hook)`,
        file: node.file,
        timeSec: node.timeSec,
        status: 'failed',
        todo: false,
        skipReason: '',
        error: node.error,
        children: [],
      },
      ancestors,
    );
  }
  lines.push(`${indent}</testsuite>`);
}

export default async function* junitReporter(source) {
  const roots = [];
  const stack = [];

  const attach = (node) => {
    const parent = stack.at(-1);
    if (parent) parent.children.push(node);
    else roots.push(node);
  };

  for await (const ev of source) {
    const data = ev.data ?? {};
    if (ev.type === 'test:start') {
      const nesting = data.nesting ?? 0;
      while (stack.length > 0 && stack.at(-1).nesting >= nesting) {
        attach(stack.pop());
      }
      stack.push({
        name: data.name ?? '',
        nesting,
        file: mapDesktopSourceFile(data.file ?? ''),
        timeSec: 0,
        status: 'passed',
        todo: false,
        skipReason: '',
        error: undefined,
        children: [],
      });
    } else if (ev.type === 'test:pass' || ev.type === 'test:fail') {
      const nesting = data.nesting ?? 0;
      while (stack.length > 0 && stack.at(-1).nesting > nesting) {
        attach(stack.pop());
      }
      const frame = stack.length > 0 && stack.at(-1).nesting === nesting ? stack.pop() : undefined;
      const skipped = Boolean(data.skip);
      const todo = Boolean(data.todo);
      const node = frame ?? {
        name: data.name ?? '',
        nesting,
        file: '',
        timeSec: 0,
        status: 'passed',
        todo: false,
        skipReason: '',
        error: undefined,
        children: [],
      };
      if (data.name) node.name = data.name;
      const mappedFile = mapDesktopSourceFile(data.file ?? '');
      if (mappedFile) node.file = mappedFile;
      node.timeSec = (data.details?.duration_ms ?? 0) / 1000;
      node.todo = todo;
      node.skipReason = typeof data.skip === 'string' ? data.skip : typeof data.todo === 'string' ? data.todo : '';
      if (skipped || todo) {
        node.status = 'skipped';
      } else if (ev.type === 'test:fail') {
        node.status = 'failed';
        node.error = formatNodeTestError(data.details?.error);
      } else {
        node.status = 'passed';
      }
      attach(node);
    }
  }

  while (stack.length > 0) {
    attach(stack.pop());
  }

  let tests = 0;
  let failures = 0;
  let skipped = 0;
  let totalTime = 0;
  for (const r of roots) {
    const c = countLeaves(r);
    tests += c.tests;
    failures += c.failures;
    skipped += c.skipped;
    totalTime += r.timeSec;
  }

  const lines = [
    '<?xml version="1.0" encoding="utf-8"?>',
    `<testsuites tests="${tests}" failures="${failures}" skipped="${skipped}" time="${totalTime.toFixed(6)}">`,
  ];
  for (const r of roots) {
    renderNode(lines, '  ', r, []);
  }
  lines.push('</testsuites>');
  yield `${lines.join('\n')}\n`;
}
