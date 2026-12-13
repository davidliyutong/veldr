// The UI kit's rules (docs/features/52-ui-components.md), checked by
// scripts/check.sh and by src/__tests__/kitRules.test.ts:
//
// 1. React Aria (react-aria, react-stately, react-aria-components,
//    @react-aria/*, @react-stately/*) is imported by the kit (web/src/ui)
//    alone. The rest of the web UI, the Mobile PWA, the Cloud Portal and the
//    desktop shell draw with the kit's components, so what the hooks do is
//    decided in one place, and none of them reaches a terminal pane, whose
//    keys Ghostty encodes. Tests may import it.
// 2. No native `title` attribute on a DOM element (an intrinsic, lowercase
//    JSX element) in the .tsx files of web/src, mobile/src and cloud/web/src
//    (the Cloud Portal draws with the kit too), and no imperative DOM
//    `.title = ...` / `.setAttribute('title', ...)` assignment in any .ts/.tsx
//    source of those roots (`document.title` aside): a hint is the kit's
//    Tooltip (web/src/ui/Tooltip.tsx). A component's own `title` prop (an
//    uppercase element) and an SVG's <title> element are not one. The files
//    that had JSX titles when the rule came are listed with their count in
//    spec/allowlists/native-title.json as `<path>#<count>`: a file may not
//    gain one, and an entry must be lowered (or removed) as its titles go,
//    so the list only shrinks (`--shrink` lowers it). Imperative DOM title
//    assignments are rejected unconditionally.
// 3. No hand-written icon button in the same files: a <button> whose class
//    list has the class `icon` (`"icon"`, `"icon sm"`, `"ghost sm icon"`, a
//    template or a condition that yields it) is the kit's IconButton, which
//    takes its size from where it is and its hint from its label. Counted
//    per file the same way, against spec/allowlists/icon-buttons.json.
// 4. No wrapping toolbar or header: a `flex-wrap: wrap` (or wrap-reverse,
//    or `flex-flow` with wrap) declaration in a stylesheet of web/src or
//    cloud/web/src makes
//    a row of controls two rows when it narrows, where the kit's ActionBar
//    folds what does not fit into its "⋯" and PanelHeader keeps one line.
//    Content that flows onto more lines (chips, swatches, a legend, names, a
//    gallery) takes the kit's class `ui-flow`, whose one rule in
//    web/src/ui/ui.css (FLOW) is the only declaration that wraps: a row
//    that wraps is then content by its class, never a toolbar by accident.
//    Counted per file against spec/allowlists/flex-wrap.json.
// 5. No menu of its own outside the kit: an element (or a component, a
//    Popover) given role="menu" in the .tsx files of web/src, mobile/src
//    and cloud/web/src
//    is a menu drawn by hand, where the kit's menu (web/src/ui/Menu.tsx:
//    openMenu at the pointer, openMenuAt and MenuButton at a button) has the
//    keys, the filter, the guards and the overlay stack. Counted per file
//    against spec/allowlists/role-menu.json.
//
// The files are parsed (Vite's parseAst, Oxc), so multi-line tags, attribute
// values in braces and JSX nested in them are read as the compiler reads
// them.
//
//   bun web/scripts/kitRules.mjs --check
//   bun web/scripts/kitRules.mjs --shrink
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseAst } from 'vite';

/** The repository's root. */
export const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));

/** A module specifier of React Aria. */
export const ARIA = /^(react-aria|react-stately|react-aria-components|@react-aria\/[^/]+|@react-stately\/[^/]+)(\/|$)/;
/** Where React Aria is looked for, and the one place it may be imported. */
export const ARIA_ROOTS = ['web/src', 'mobile/src', 'cloud/web/src', 'desktop/src'];
export const KIT = 'web/src/ui/';
/** Where native titles and hand-written icon buttons are counted. */
export const TITLE_ROOTS = ['web/src', 'mobile/src', 'cloud/web/src'];
export const TITLE_ALLOWLIST = 'native-title';
export const ICON_BUTTON_ALLOWLIST = 'icon-buttons';
/** Where wrapping rows are counted: the web UI's stylesheets and the Cloud
 * Portal's, which draw rows of the kit's. */
export const WRAP_ROOTS = ['web/src', 'cloud/web/src'];
export const WRAP_ALLOWLIST = 'flex-wrap';
/** The one rule that wraps: the kit's class for content that flows. */
export const FLOW = { file: 'web/src/ui/ui.css', selector: '.ui-flow' };
/** Menus drawn by hand are counted where native titles are, the kit aside. */
export const MENU_ALLOWLIST = 'role-menu';

/** The rules counted per file against a shrink-only allowlist: what their
 * messages call a finding, and what to use instead. */
const COUNTED = {
  titles: {
    allowlist: TITLE_ALLOWLIST,
    one: 'native title attribute',
    none: 'native title',
    use: 'use the kit Tooltip (web/src/ui/Tooltip.tsx)',
  },
  iconButtons: {
    allowlist: ICON_BUTTON_ALLOWLIST,
    one: 'hand-written icon button',
    none: 'hand-written icon button',
    use: 'use the kit IconButton (web/src/ui/IconButton.tsx)',
  },
  wraps: {
    allowlist: WRAP_ALLOWLIST,
    one: 'flex-wrap: wrap rule',
    none: 'flex-wrap: wrap',
    use: 'keep the row one line: the kit ActionBar (web/src/ui/ActionBar.tsx) folds what does not fit; content that flows (chips, swatches) takes the kit class ui-flow',
  },
  menus: {
    allowlist: MENU_ALLOWLIST,
    one: 'role="menu" drawn by hand',
    none: 'role="menu"',
    use: 'open the kit menu (web/src/ui/Menu.tsx: openMenu, openMenuAt, MenuButton)',
  },
};

const SOURCE = /\.(tsx?|mts|mjs|jsx?)$/;

/** A test, its helpers or test data: free of these rules. */
export const isTest = (rel) => /(^|\/)(__tests__|testdata)\//.test(rel) || /\.test\.[cm]?[jt]sx?$/.test(rel);

/** The sources under dir (relative to root), sorted, node_modules aside. */
function sources(root, dir, pattern = SOURCE) {
  const out = [];
  const walk = (abs) => {
    let names;
    try {
      names = readdirSync(abs).sort();
    } catch {
      return;
    }
    for (const name of names) {
      if (name === 'node_modules' || name === 'dist') continue;
      const path = join(abs, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (pattern.test(name) && !name.endsWith('.d.ts')) out.push(relative(root, path).replaceAll('\\', '/'));
    }
  };
  walk(join(root, dir));
  return out;
}

function lang(file) {
  if (file.endsWith('.tsx')) return 'tsx';
  if (/\.m?ts$/.test(file)) return 'ts';
  return file.endsWith('.jsx') ? 'jsx' : 'js';
}

/** The module's AST (ESTree). */
export function parse(text, file) {
  return parseAst(text, { lang: lang(file) }, file);
}

/** Calls visit on every node below node. */
function walk(node, visit) {
  if (Array.isArray(node)) {
    for (const n of node) walk(n, visit);
    return;
  }
  if (!node || typeof node !== 'object') return;
  if (typeof node.type === 'string') visit(node);
  for (const key in node) {
    const v = node[key];
    if (v && typeof v === 'object') walk(v, visit);
  }
}

/** The line of an offset of text. */
function lines(text) {
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text[i] === '\n') starts.push(i + 1);
  return (offset) => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= offset) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };
}

const literal = (n) => (n && n.type === 'Literal' && typeof n.value === 'string' ? n.value : undefined);

/** Every module the AST names: imports, exports from, import(), require(),
 * import types and `import x = require()`. */
function specifiers(ast) {
  const out = [];
  walk(ast, (n) => {
    let spec;
    switch (n.type) {
      case 'ImportDeclaration':
      case 'ExportNamedDeclaration':
      case 'ExportAllDeclaration':
      case 'ImportExpression':
        spec = literal(n.source);
        break;
      case 'CallExpression':
        if (n.callee?.type === 'Identifier' && n.callee.name === 'require') spec = literal(n.arguments?.[0]);
        break;
      case 'TSImportType':
        spec = literal(n.source) ?? literal(n.argument?.literal) ?? literal(n.argument);
        break;
      case 'TSExternalModuleReference':
        spec = literal(n.expression);
        break;
    }
    if (spec !== undefined) out.push({ spec, start: n.start });
  });
  return out;
}

/** The React Aria modules a module's text imports, with their lines. */
export function ariaImports(text, file) {
  const line = lines(text);
  return specifiers(parse(text, file))
    .filter((s) => ARIA.test(s.spec))
    .map((s) => ({ line: line(s.start), spec: s.spec }));
}

/** Whether a JSX name is a DOM element's: lowercase (`div`, `my-element`,
 * `svg:rect`), not a component (`Foo`, `ui.Foo`). */
function intrinsic(name) {
  if (name.type === 'JSXIdentifier') return /^[a-z]/.test(name.name);
  return name.type === 'JSXNamespacedName';
}

/** The native `title` attributes of a parsed module's JSX. */
function titlesIn(ast, line) {
  const out = [];
  walk(ast, (n) => {
    if (n.type !== 'JSXOpeningElement' || !intrinsic(n.name)) return;
    for (const a of n.attributes) {
      if (a.type === 'JSXAttribute' && a.name.type === 'JSXIdentifier' && a.name.name === 'title') {
        const tag = n.name.type === 'JSXIdentifier' ? n.name.name : `${n.name.namespace.name}:${n.name.name.name}`;
        out.push({ line: line(a.start), tag });
      }
    }
  });
  return out;
}

/** The native `title` attributes in a module's JSX: their lines and
 * elements. */
export function nativeTitles(text, file) {
  return titlesIn(parse(text, file), lines(text));
}

const DOM_TYPE_RE = /^(?:Element|Node|HTMLElement|HTML[A-Z]\w*Element|SVGElement|SVG[A-Z]\w*Element|MathMLElement|EventTarget)$/;
const DOM_MEMBER_PROPS = new Set([
  'currentTarget',
  'target',
  'parentElement',
  'firstElementChild',
  'lastElementChild',
  'nextElementSibling',
  'previousElementSibling',
  'activeElement',
  'documentElement',
  'body',
]);
const DOM_QUERY_METHODS = new Set(['querySelector', 'querySelectorAll', 'closest', 'getElementById', 'createElement', 'createElementNS']);
const DOM_EVIDENCE_MEMBERS = new Set([
  'removeAttribute',
  'setAttribute',
  'getAttribute',
  'hasAttribute',
  'classList',
  'dataset',
  'getBoundingClientRect',
  'querySelector',
  'querySelectorAll',
  'closest',
  'scrollIntoView',
  'scrollWidth',
  'clientWidth',
  'scrollHeight',
  'clientHeight',
  'offsetWidth',
  'offsetHeight',
  'appendChild',
  'insertBefore',
  'innerHTML',
  'outerHTML',
  'textContent',
  'style',
  'addEventListener',
  'removeEventListener',
]);

function unwrapExpr(node) {
  let n = node;
  while (
    n &&
    (n.type === 'ParenthesizedExpression' ||
      n.type === 'TSAsExpression' ||
      n.type === 'TSSatisfiesExpression' ||
      n.type === 'TSNonNullExpression' ||
      n.type === 'ChainExpression')
  ) {
    n = n.expression;
  }
  return n;
}

function propName(member) {
  if (!member || member.type !== 'MemberExpression') return undefined;
  if (!member.computed && member.property?.type === 'Identifier') return member.property.name;
  if (member.computed) return literal(member.property);
  return undefined;
}

function isDocumentExpr(node) {
  const n = unwrapExpr(node);
  if (!n) return false;
  if (n.type === 'Identifier' && n.name === 'document') return true;
  if (n.type === 'MemberExpression' && propName(n) === 'document') {
    const obj = unwrapExpr(n.object);
    return obj?.type === 'Identifier' && (obj.name === 'window' || obj.name === 'globalThis' || obj.name === 'self');
  }
  return false;
}

function typeContainsDom(typeNode) {
  let found = false;
  walk(typeNode, (n) => {
    if (found) return;
    if (n.type === 'TSTypeReference') {
      const name = n.typeName?.type === 'Identifier' ? n.typeName.name : n.typeName?.right?.name;
      if (name && DOM_TYPE_RE.test(name)) found = true;
    }
  });
  return found;
}

function domTitlesIn(ast, line) {
  // Track refs explicitly typed with a non-DOM type (`useRef<{ title: string }>`)
  // so `.current.title = ...` on data refs is not flagged.
  const nonDomRefs = new Set();
  const domVars = new Set();

  walk(ast, (n) => {
    if (n.type === 'VariableDeclarator' && n.id?.type === 'Identifier') {
      const name = n.id.name;
      if (n.id.typeAnnotation && typeContainsDom(n.id.typeAnnotation)) domVars.add(name);
      const init = unwrapExpr(n.init);
      if (init?.type === 'CallExpression') {
        const callee = unwrapExpr(init.callee);
        const fn = callee?.type === 'Identifier' ? callee.name : propName(callee);
        if (fn === 'useRef' || fn === 'createRef') {
          const typeParams = init.typeArguments ?? init.typeParameters;
          if (typeParams && !typeContainsDom(typeParams)) nonDomRefs.add(name);
        }
      }
    }
    if ((n.type === 'Identifier' || n.type === 'AssignmentPattern') && n.typeAnnotation && typeContainsDom(n.typeAnnotation)) {
      const id = n.type === 'Identifier' ? n : n.left;
      if (id?.type === 'Identifier') domVars.add(id.name);
    }
    // Any identifier accessed with DOM-element-only members/methods is a DOM element.
    if (n.type === 'MemberExpression') {
      const prop = propName(n);
      const obj = unwrapExpr(n.object);
      if (prop && DOM_EVIDENCE_MEMBERS.has(prop) && obj?.type === 'Identifier' && obj.name !== 'document' && obj.name !== 'window') {
        domVars.add(obj.name);
      }
    }
  });

  const isDomExpr = (node) => {
    const n = unwrapExpr(node);
    if (!n || isDocumentExpr(n)) return false;
    if (n.type === 'Identifier') return domVars.has(n.name);
    if (n.type === 'TSAsExpression' && typeContainsDom(n.typeAnnotation)) return true;
    if (n.type === 'MemberExpression') {
      const prop = propName(n);
      if (prop && DOM_MEMBER_PROPS.has(prop)) return true;
      if (prop === 'current') {
        const refObj = unwrapExpr(n.object);
        return !(refObj?.type === 'Identifier' && nonDomRefs.has(refObj.name));
      }
      return false;
    }
    if (n.type === 'CallExpression') {
      const callee = unwrapExpr(n.callee);
      const method = callee?.type === 'MemberExpression' ? propName(callee) : undefined;
      if (method && DOM_QUERY_METHODS.has(method)) return true;
    }
    if (n.type === 'LogicalExpression') return isDomExpr(n.left) || isDomExpr(n.right);
    if (n.type === 'ConditionalExpression') return isDomExpr(n.consequent) || isDomExpr(n.alternate);
    return false;
  };

  // Propagate DOM variable initializers/assignments to a fixed point.
  let changed = true;
  while (changed) {
    changed = false;
    walk(ast, (n) => {
      if (n.type === 'VariableDeclarator' && n.id?.type === 'Identifier' && !domVars.has(n.id.name)) {
        const init = n.init;
        if ((init?.type === 'TSAsExpression' && typeContainsDom(init.typeAnnotation)) || isDomExpr(init)) {
          domVars.add(n.id.name);
          changed = true;
        }
      } else if (n.type === 'AssignmentExpression' && n.left?.type === 'Identifier' && !domVars.has(n.left.name)) {
        if (isDomExpr(n.right)) {
          domVars.add(n.left.name);
          changed = true;
        }
      }
    });
  }

  const out = [];
  walk(ast, (n) => {
    if (n.type === 'AssignmentExpression') {
      const left = unwrapExpr(n.left);
      if (left?.type === 'MemberExpression' && propName(left) === 'title') {
        if (!isDocumentExpr(left.object) && isDomExpr(left.object)) {
          out.push({ line: line(n.start), kind: 'property' });
        }
      }
    } else if (n.type === 'CallExpression') {
      const callee = unwrapExpr(n.callee);
      if (callee?.type === 'MemberExpression' && propName(callee) === 'setAttribute') {
        const attr = literal(n.arguments?.[0]);
        if (typeof attr === 'string' && attr.toLowerCase() === 'title') {
          out.push({ line: line(n.start), kind: 'setAttribute' });
        }
      }
    }
  });
  return out;
}

/** Imperative DOM `.title = ...` and `.setAttribute('title', ...)` assignments
 * in a module (excluding `document.title` and plain data objects). */
export function domTitleAssignments(text, file) {
  return domTitlesIn(parse(text, file), lines(text));
}

/** The class lists a className's value may yield, as runs of static text:
 * each with whether an interpolation touches its start or its end (a word
 * there is only part of a class). A condition's, a fallback's and a
 * concatenation's parts are each such a value; an array (joined) and a
 * call's arguments (a class-name helper) are too. */
function classTexts(node) {
  if (!node) return [];
  switch (node.type) {
    case 'Literal':
      return typeof node.value === 'string' ? [{ text: node.value, joinedBefore: false, joinedAfter: false }] : [];
    case 'TemplateLiteral':
      return node.quasis.map((q, i) => ({
        text: q.value.cooked ?? q.value.raw,
        joinedBefore: i > 0,
        joinedAfter: i < node.quasis.length - 1,
      }));
    case 'JSXExpressionContainer':
    case 'ParenthesizedExpression':
    case 'TSAsExpression':
    case 'TSSatisfiesExpression':
    case 'TSNonNullExpression':
      return classTexts(node.expression);
    case 'ConditionalExpression':
      return [...classTexts(node.consequent), ...classTexts(node.alternate)];
    case 'LogicalExpression':
      // `on && 'x'` yields its right side; `a || 'x'` and `a ?? 'x'` either.
      return node.operator === '&&' ? classTexts(node.right) : [...classTexts(node.left), ...classTexts(node.right)];
    case 'BinaryExpression':
      return node.operator === '+' ? [...classTexts(node.left), ...classTexts(node.right)] : [];
    case 'ArrayExpression':
      return node.elements.flatMap((e) => classTexts(e));
    case 'CallExpression':
      // A method of a list or a string (`[...].filter(Boolean).join(' ')`,
      // `x.trim()`) yields what it is called on; a helper (`cx('icon', …)`)
      // its arguments.
      return node.callee?.type === 'MemberExpression' ? classTexts(node.callee.object) : node.arguments.flatMap((a) => classTexts(a));
    default:
      return [];
  }
}

/** Whether a className's value yields the class `icon`. */
function hasIconClass(value) {
  return classTexts(value).some(({ text, joinedBefore, joinedAfter }) => {
    const words = text.split(/(\s+)/);
    return words.some((w, i) => {
      if (w !== 'icon') return false;
      // A word against an interpolation is part of a longer class.
      if (i === 0 && joinedBefore) return false;
      if (i === words.length - 1 && joinedAfter) return false;
      return true;
    });
  });
}

/** The hand-written icon buttons of a parsed module's JSX. */
function iconButtonsIn(ast, line) {
  const out = [];
  walk(ast, (n) => {
    if (n.type !== 'JSXOpeningElement' || n.name.type !== 'JSXIdentifier' || n.name.name !== 'button') return;
    const cls = n.attributes.find((a) => a.type === 'JSXAttribute' && a.name.type === 'JSXIdentifier' && a.name.name === 'className');
    if (cls && hasIconClass(cls.value)) out.push({ line: line(n.start) });
  });
  return out;
}

/** The hand-written icon buttons in a module's JSX: their lines. */
export function iconButtons(text, file) {
  return iconButtonsIn(parse(text, file), lines(text));
}

/** The value a JSX attribute names as text: a string, or a string in
 * braces; undefined for any other expression. */
function attributeText(value) {
  if (!value) return undefined;
  if (value.type === 'Literal') return literal(value);
  if (value.type === 'JSXExpressionContainer') {
    const e = value.expression;
    if (e?.type === 'Literal') return literal(e);
    if (e?.type === 'TemplateLiteral' && !e.expressions.length) return e.quasis[0]?.value.cooked;
  }
  return undefined;
}

/** The elements and components a parsed module gives role="menu". */
function menuRolesIn(ast, line) {
  const out = [];
  walk(ast, (n) => {
    if (n.type !== 'JSXOpeningElement') return;
    for (const a of n.attributes) {
      if (a.type === 'JSXAttribute' && a.name.type === 'JSXIdentifier' && a.name.name === 'role' && attributeText(a.value) === 'menu') {
        out.push({ line: line(a.start) });
      }
    }
  });
  return out;
}

/** The role="menu" of a module's JSX: their lines. */
export function menuRoles(text, file) {
  return menuRolesIn(parse(text, file), lines(text));
}

/** The selector of the innermost rule around each offset of a stylesheet
 * (comments blanked): its blocks with where they start and end. */
function ruleAt(css) {
  const blocks = [];
  const open = [];
  let prelude = 0;
  for (let i = 0; i < css.length; i++) {
    const c = css[i];
    if (c === '{') {
      open.push({ start: i, selector: css.slice(prelude, i).trim().replace(/\s+/g, ' ') });
      prelude = i + 1;
    } else if (c === '}') {
      const b = open.pop();
      if (b) blocks.push({ ...b, end: i });
      prelude = i + 1;
    } else if (c === ';') prelude = i + 1;
  }
  return (offset) => {
    let best;
    for (const b of blocks) if (b.start < offset && offset < b.end && (!best || b.start > best.start)) best = b;
    return best?.selector;
  };
}

/** The wrapping rows of a stylesheet: each `flex-wrap` declaration whose
 * value wraps (wrap, wrap-reverse) and each `flex-flow` that names wrap,
 * comments aside, with their lines; in the kit's stylesheet (file) the
 * flow class's own rule (FLOW) aside. */
export function flexWraps(text, file) {
  const line = lines(text);
  // Comments become spaces of the same length, so offsets keep their lines.
  const css = text.replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, ' '));
  const selectorAt = file === FLOW.file ? ruleAt(css) : undefined;
  const out = [];
  const decl = /(^|[{;\s])(flex-wrap|flex-flow)\s*:\s*([^;{}]*)/g;
  for (let m; (m = decl.exec(css));) {
    const value = m[3].trim().toLowerCase();
    const wraps = m[2] === 'flex-wrap' ? /^wrap(-reverse)?\b/.test(value) : /(^|\s)wrap(-reverse)?(\s|!|$)/.test(value);
    if (!wraps || selectorAt?.(m.index) === FLOW.selector) continue;
    out.push({ line: line(m.index + m[1].length), property: m[2] });
  }
  return out;
}

/** The repository's findings: React Aria imported outside the kit, and the
 * number of native titles, of hand-written icon buttons and of wrapping
 * rows of each file that has some. */
export function scan(root = ROOT) {
  const aria = [];
  const domTitles = [];
  const titles = new Map();
  const buttons = new Map();
  const menus = new Map();
  const files = new Set([...ARIA_ROOTS, ...TITLE_ROOTS].flatMap((dir) => sources(root, dir)));
  for (const file of [...files].sort()) {
    if (isTest(file)) continue;
    const inAria = ARIA_ROOTS.some((d) => file.startsWith(`${d}/`)) && !file.startsWith(KIT);
    const inTitleRoot = TITLE_ROOTS.some((d) => file.startsWith(`${d}/`));
    const inCounted = file.endsWith('.tsx') && inTitleRoot;
    if (!inAria && !inTitleRoot) continue;
    const text = readFileSync(join(root, file), 'utf8');
    const ast = parse(text, file);
    const line = lines(text);
    if (inAria) for (const s of specifiers(ast)) if (ARIA.test(s.spec)) aria.push({ file, line: line(s.start), spec: s.spec });
    if (inTitleRoot) {
      for (const hit of domTitlesIn(ast, line)) domTitles.push({ file, line: hit.line, kind: hit.kind });
    }
    if (inCounted) {
      const n = titlesIn(ast, line).length;
      if (n) titles.set(file, n);
      const b = iconButtonsIn(ast, line).length;
      if (b) buttons.set(file, b);
      const r = file.startsWith(KIT) ? 0 : menuRolesIn(ast, line).length;
      if (r) menus.set(file, r);
    }
  }
  const wraps = new Map();
  for (const dir of WRAP_ROOTS) {
    for (const file of sources(root, dir, /\.css$/)) {
      const n = flexWraps(readFileSync(join(root, file), 'utf8'), file).length;
      if (n) wraps.set(file, n);
    }
  }
  return { aria, domTitles, titles, iconButtons: buttons, wraps, menus };
}

/** An allowlist's counts by file, from its `<path>#<count>` keys. */
export function allowedCounts(entries, allowlist = TITLE_ALLOWLIST) {
  const counts = new Map();
  const bad = [];
  for (const { key } of entries) {
    const m = /^(.+)#([1-9]\d*)$/.exec(key);
    if (m) counts.set(m[1], Number(m[2]));
    else bad.push(`spec/allowlists/${allowlist}.json: '${key}' is not <path>#<count>`);
  }
  return { counts, bad };
}

/** What is wrong with a rule's findings (counts by file) against its
 * allowlist's entries: a file not listed or with more than listed, and an
 * entry that is above what is left (lower it) or names a file with none
 * (remove it). */
function reconcile(found, entries, rule) {
  const { counts, bad } = allowedCounts(entries, rule.allowlist);
  const out = [...bad];
  for (const [file, n] of [...found].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const allowed = counts.get(file);
    if (allowed === undefined) out.push(`${file}: ${n} ${rule.one}(s): ${rule.use}`);
    else if (n > allowed) out.push(`${file}: ${n} ${rule.one}s, ${allowed} allowed: ${rule.use}`);
    else if (n < allowed) out.push(`${file}: ${n} ${rule.one}(s) left: lower its allowlist entry to ${file}#${n}`);
  }
  for (const file of [...counts.keys()].sort()) {
    if (!found.has(file)) out.push(`${file}: no ${rule.none} left: remove its allowlist entry`);
  }
  return out;
}

/** The native titles found against spec/allowlists/native-title.json. */
export function reconcileTitles(titles, entries) {
  return reconcile(titles, entries, COUNTED.titles);
}

/** The hand-written icon buttons found against
 * spec/allowlists/icon-buttons.json. */
export function reconcileIconButtons(buttons, entries) {
  return reconcile(buttons, entries, COUNTED.iconButtons);
}

/** The wrapping rows found against spec/allowlists/flex-wrap.json. */
export function reconcileWraps(wraps, entries) {
  return reconcile(wraps, entries, COUNTED.wraps);
}

/** The menus drawn by hand found against spec/allowlists/role-menu.json. */
export function reconcileMenus(menus, entries) {
  return reconcile(menus, entries, COUNTED.menus);
}

const allowlistPath = (root, name) => join(root, 'spec/allowlists', `${name}.json`);

export function readAllowlist(root = ROOT, name = TITLE_ALLOWLIST) {
  const data = JSON.parse(readFileSync(allowlistPath(root, name), 'utf8'));
  if (data.schema !== 1 || data.name !== name || !Array.isArray(data.entries)) {
    throw new Error(`invalid allowlist ${allowlistPath(root, name)}`);
  }
  return data;
}

/** Every problem of the repository under the five rules. */
export function check(root = ROOT) {
  const { aria, domTitles, titles, iconButtons: buttons, wraps, menus } = scan(root);
  const problems = aria.map(
    (a) => `${a.file}:${a.line}: imports '${a.spec}': React Aria is the kit's alone (web/src/ui); draw with its components`,
  );
  problems.push(
    ...domTitles.map(
      (d) =>
        `${d.file}:${d.line}: imperative DOM ${d.kind === 'setAttribute' ? "setAttribute('title', ...)" : '.title = ...'}: use the kit Tooltip (web/src/ui/Tooltip.tsx)`,
    ),
  );
  problems.push(...reconcileTitles(titles, readAllowlist(root, TITLE_ALLOWLIST).entries));
  problems.push(...reconcileIconButtons(buttons, readAllowlist(root, ICON_BUTTON_ALLOWLIST).entries));
  problems.push(...reconcileWraps(wraps, readAllowlist(root, WRAP_ALLOWLIST).entries));
  problems.push(...reconcileMenus(menus, readAllowlist(root, MENU_ALLOWLIST).entries));
  return problems;
}

/** Lowers the allowlists to what is left: never adds or raises. */
export function shrink(root = ROOT) {
  const found = scan(root);
  for (const [name, counted] of [
    [TITLE_ALLOWLIST, found.titles],
    [ICON_BUTTON_ALLOWLIST, found.iconButtons],
    [WRAP_ALLOWLIST, found.wraps],
    [MENU_ALLOWLIST, found.menus],
  ]) {
    const data = readAllowlist(root, name);
    const { counts } = allowedCounts(data.entries, name);
    data.entries = data.entries.flatMap((e) => {
      const file = e.key.replace(/#\d+$/, '');
      const n = Math.min(counted.get(file) ?? 0, counts.get(file) ?? 0);
      return n ? [{ ...e, key: `${file}#${n}` }] : [];
    });
    writeFileSync(allowlistPath(root, name), `${JSON.stringify(data, null, 2)}\n`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes('--shrink')) shrink();
  const problems = check();
  for (const p of problems) console.error(p);
  if (problems.length) process.exit(1);
}
