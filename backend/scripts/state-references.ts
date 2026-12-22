// Semantic queries for state owners and shared readers. Keep compiler work out of
// ordinary inventory and guide runs. Do not evaluate the inspected sources.
import { readdirSync } from 'node:fs';
import { resolve, relative } from 'node:path';
import { backendSource, sourceProjects } from '../../scripts/lib/workspace.mts';
import { API, type Project } from 'typescript/async';
import * as ts from 'typescript/ast';

function isExecutableScope(node: ts.Node) {
  return (
    ts.isBlock(node) ||
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isConstructorDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node) ||
    ts.isForStatement(node) ||
    ts.isForInStatement(node) ||
    ts.isForOfStatement(node) ||
    ts.isCatchClause(node)
  );
}

// Skip declarations nested inside executable function/block bodies so local
// variables, loop bindings and callbacks never masquerade as state symbols.
function declarations(file: ts.SourceFile, name: string) {
  const matches: ts.Identifier[] = [];
  function visit(node: ts.Node) {
    if (
      (ts.isFunctionDeclaration(node) ||
        ts.isMethodDeclaration(node) ||
        ts.isMethodSignatureDeclaration(node) ||
        ts.isVariableDeclaration(node) ||
        ts.isPropertyDeclaration(node) ||
        ts.isPropertySignatureDeclaration(node) ||
        ts.isClassDeclaration(node) ||
        ts.isInterfaceDeclaration(node)) &&
      node.name &&
      ts.isIdentifier(node.name) &&
      node.name.text === name
    )
      matches.push(node.name);
    if (isExecutableScope(node)) return;
    node.forEachChild(visit);
  }
  visit(file);
  return matches;
}

function location(root: string, node: ts.Node) {
  const file = node.getSourceFile();
  const path = relative(root, file.fileName).replaceAll('\\', '/');
  const { line, character } = file.getLineAndCharacterOfPosition(node.getStart());
  return { path, line: line + 1, column: character + 1 };
}

function referenceTarget(node: ts.Node) {
  const p = node.parent;
  let target = ts.isPropertyAccessExpression(p) && p.name === node ? p : node;
  while (ts.isParenthesizedExpression(target.parent) || ts.isNonNullExpression(target.parent)) target = target.parent;
  return target;
}

function usage(node: ts.Node) {
  if (ts.isImportSpecifier(node.parent) || ts.isExportSpecifier(node.parent)) return 'binding';
  const target = referenceTarget(node);
  const parent = target.parent;
  if ((ts.isCallExpression(parent) || ts.isNewExpression(parent)) && parent.expression === target) return 'call';
  if (ts.isDeleteExpression(parent)) return 'delete';
  if (ts.isBinaryExpression(parent) && parent.left === target && ts.isAssignmentOperator(parent.operatorToken.kind))
    return parent.operatorToken.kind === ts.SyntaxKind.EqualsToken ? 'write' : 'read-write';
  if (
    ts.isPostfixUnaryExpression(parent) ||
    (ts.isPrefixUnaryExpression(parent) &&
      (parent.operator === ts.SyntaxKind.PlusPlusToken || parent.operator === ts.SyntaxKind.MinusMinusToken))
  )
    return 'read-write';
  return 'reference';
}

// Limit the report to the project's DB abstraction. A Map.get or an
// unrelated worker.run must not count as a SQLite access.
async function databaseCalls(root: string, project: Project, file: ts.SourceFile) {
  const calls: ts.PropertyAccessExpression[] = [];
  function visit(node: ts.Node) {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) calls.push(node.expression);
    node.forEachChild(visit);
  }
  visit(file);
  if (!calls.length) return [];
  const symbols = await project.checker.getSymbolAtLocation(calls.map((c) => c.name));
  const result = [];
  for (const [i, call] of calls.entries()) {
    const refs = symbols[i]?.declarations;
    if (refs?.length !== 1 || refs[0]!.kind !== ts.SyntaxKind.MethodDeclaration) continue;
    const method = await refs[0]!.resolve();
    if (
      !method ||
      !ts.isClassDeclaration(method.parent) ||
      method.parent.name?.text !== 'DB' ||
      location(root, method).path !== 'backend/shared/store/store.ts'
    )
      continue;
    const arg = ts.isCallExpression(call.parent) ? call.parent.arguments[0] : undefined;
    const sql =
      arg &&
      (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) &&
      ['run', 'get', 'all', 'exec', 'prepare'].includes(call.name.text)
        ? arg.text
        : '';
    const keyword = /^\s*(SELECT|INSERT|UPDATE|DELETE|REPLACE|CREATE|DROP|ALTER)\b/i.exec(sql)?.[1]?.toUpperCase();
    result.push({ ...location(root, call.name), method: call.name.text, keyword });
  }
  return result;
}

export async function storeReferences(root: string, owner: string, importers: string[], files: ReadonlySet<string>) {
  if (!files.has(owner) || !backendSource(owner)) throw Error('Use --store with a backend state owner');
  const paths = [owner, ...importers.filter((f) => files.has(f) && backendSource(f))];
  const projects = await inspectProjects(root, ['backend'], async (project, config) => {
    const sources = [];
    for (const path of paths) {
      const file = await project.program.getSourceFile(resolve(root, path));
      sources.push({ path, included: !!file, calls: file ? await databaseCalls(root, project, file) : [] });
    }
    return { config, sources };
  });
  return {
    scope:
      'Direct shared DB calls in this owner and its immediate backend importers. A leading SQL keyword describes only the start of a literal. Review table ownership, indirect calls and runtime choices separately.',
    projects,
  };
}

// Query each build separately. The same declaration may
// resolve differently in the browser, service worker and test programs.
async function inspectProjects<T>(root: string, bases: string[], visit: (project: Project, config: string) => Promise<T>) {
  const configs = bases
    .flatMap((base) =>
      readdirSync(resolve(root, base), { withFileTypes: true })
        .filter((f) => f.isFile() && /^tsconfig(?:\.(?:node|bun|sw|test))?\.json$/.test(f.name))
        .map((f) => base + '/' + f.name),
    )
    .sort();
  const projects = [];
  const api = new API({ cwd: root });
  try {
    const snapshot = await api.createSnapshot({ openProjects: configs.map((f) => resolve(root, f)) });
    for (const config of configs) {
      const project = snapshot.getConfiguredProject(resolve(root, config));
      if (!project) throw Error('Could not open ' + config);
      projects.push(await visit(project, config));
    }
    await snapshot.dispose();
  } finally {
    await api.close();
  }
  return projects;
}

async function referenceSites(root: string, project: Project, id: ts.Identifier, files?: ReadonlySet<string>, followConstants = false) {
  const definition = location(root, id);
  const queue = [id];
  const visited = new Set<string>();
  const sites = new Map<string, ReturnType<typeof location> & { kind: ReturnType<typeof usage> }>();
  let omitted = 0;
  for (const symbol of queue) {
    const here = location(root, symbol);
    const key = [here.path, here.line, here.column].join(':');
    if (visited.has(key)) continue;
    visited.add(key);
    const groups = await project.languageService.getReferencedSymbolsForNode(symbol, symbol.getStart());
    for (const group of groups)
      for (const ref of group.references) {
        const node = await ref.resolve();
        if (!node) {
          omitted++;
          continue;
        }
        const at = location(root, node);
        if (files && !files.has(at.path)) {
          omitted++;
          continue;
        }
        if (at.path === here.path && at.line === here.line && at.column === here.column) continue;
        if (followConstants) {
          const target = referenceTarget(node);
          const decl = target.parent;
          if (
            ts.isVariableDeclaration(decl) &&
            decl.initializer === target &&
            ts.isIdentifier(decl.name) &&
            ts.isVariableDeclarationList(decl.parent) &&
            decl.parent.flags & ts.NodeFlags.Const
          ) {
            queue.push(decl.name);
            continue;
          }
        }
        sites.set(at.path + ':' + at.line + ':' + at.column, { ...at, kind: usage(node) });
      }
  }
  const references = [...sites.values()].sort((a, b) =>
    a.path === b.path ? a.line - b.line || a.column - b.column : a.path < b.path ? -1 : 1,
  );
  return { definition, references, omitted };
}

// One project snapshot for all factories. TypeScript follows renamed
// imports, namespace properties and re-exports to the original declaration.
export async function readerReferences(root: string, entry: string, names: readonly string[]) {
  const projects = await inspectProjects(root, ['renderer'], async (project, config) => {
    const file = await project.program.getSourceFile(resolve(root, entry));
    if (!file) return { config, factories: [] };
    const factories = [];
    for (const name of names) {
      const ids = declarations(file, name).filter((id) => ts.isFunctionDeclaration(id.parent) && ts.isSourceFile(id.parent.parent));
      if (ids.length !== 1) throw Error('Expected one reader factory ' + name + ' in ' + entry);
      factories.push({ name, ...(await referenceSites(root, project, ids[0]!, undefined, true)) });
    }
    return { config, factories };
  });
  if (!projects.some((p) => p.config === 'renderer/tsconfig.json' && p.factories.length))
    throw Error('Missing renderer reader entry ' + entry);
  return projects;
}

export async function stateReferences(root: string, owner: string, name: string, files: ReadonlySet<string>, allProjects = false) {
  if (!files.has(owner) || !/^[$A-Za-z_][$A-Za-z_0-9]*$/.test(name)) throw Error('Expected a known owner and an identifier');
  const bases = allProjects ? [...new Set([...files].flatMap(sourceProjects))] : sourceProjects(owner);
  const projects = await inspectProjects(root, bases, async (project, config) => {
    const file = await project.program.getSourceFile(resolve(root, owner));
    const matches = [];
    for (const id of file ? declarations(file, name) : []) {
      matches.push(await referenceSites(root, project, id, files));
    }
    return { config, included: !!file, matches };
  });
  if (!projects.some((p) => p.matches.length)) throw Error('No matching declaration in the selected projects');
  return {
    name,
    scope:
      'Direct writes, updates and deletions in the listed TypeScript projects only. Other references may also mutate state. Check calls, destructuring, computed access and runtime dispatch separately.',
    projects,
  };
}
