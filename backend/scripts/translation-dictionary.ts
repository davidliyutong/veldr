import { parseSource } from './import-graph.ts';

export function translationDictionary(source: string, filepath: string, name: string) {
  // Inspect literals without importing the package or evaluating expressions.
  const invalid = () => new Error('invalid translation dictionary: ' + filepath);
  const file = parseSource(source, filepath);
  if (file.errors?.length) throw invalid();
  const keys = new Map<string, string>();
  let found = false;
  for (const statement of file.program.body) {
    if (statement.type !== 'ExportNamedDeclaration') continue;
    const decl = statement.declaration;
    if (decl?.type !== 'VariableDeclaration' || decl.kind !== 'const' || decl.declarations.length !== 1) continue;
    const item = decl.declarations[0]!;
    if (item.id.type !== 'Identifier' || item.id.name !== name) continue;
    const init = item.init;
    const data = init?.type === 'TSAsExpression' || init?.type === 'TSSatisfiesExpression' ? init.expression : init;
    if (found || data?.type !== 'ObjectExpression') throw invalid();
    found = true;
    for (const prop of data.properties) {
      if (prop.type !== 'ObjectProperty' || prop.computed || prop.key.type !== 'StringLiteral' || prop.value.type !== 'StringLiteral')
        throw invalid();
      const value = prop.key.value;
      const text = prop.value.value;
      if (!value.trim() || !text.trim() || keys.has(value)) throw invalid();
      keys.set(
        value,
        [...text.matchAll(/\{(\w+)\}/g)]
          .map((m) => m[1])
          .sort()
          .join(','),
      );
    }
  }
  if (!found) throw invalid();
  return keys;
}
