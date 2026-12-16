// The languages code is colored in, and which one a file is in. A language
// has an id: Monaco's where Monaco knows the language (its configuration of
// brackets and comments, and for some a language service, stay in use),
// else the name of its grammar. Grammars are Shiki's (TextMate grammars, as
// VS Code's), each a chunk of its own that loads when a file or a code
// block of that language is first shown.

import type { LanguageRegistration } from 'shiki/core';
import { languageRules } from '@workspace/text/fileLanguage';
export { languageOf } from '@workspace/text/fileLanguage';
import { ignoreGrammar } from './grammars';

/** A grammar's module (`import('@shikijs/langs/<name>')`): the grammar and
 * those it embeds. */
export type GrammarModule = { default: LanguageRegistration[] };

export interface Lang {
  /** The id: Monaco's own where `monaco` is set, else the grammar's name. */
  id: string;
  /** The grammar's name in Shiki, when it differs from the id. */
  shiki?: string;
  grammar: () => Promise<GrammarModule>;
  /** Monaco registers this id itself (monaco-editor's languages). */
  monaco?: true;
  /** Monaco colors this language itself in the editor: JSON, whose
   * language service brings its own tokenizer. */
  ownTokens?: true;
  /** For ids Monaco lacks: the line comment, or the block comment's two
   * ends, of the language (the editor's toggle-comment commands). */
  comment?: string | [string, string];
  /** File names that are of this language whatever their extension,
   * lower case (`makefile`, `.gitignore`). */
  names?: string[];
  /** A file whose lower-case name starts with one of these, followed by
   * `.` or `-`, is of this language (`dockerfile` for `Dockerfile.dev`). */
  prefixes?: string[];
  /** Extensions without the dot, lower case. */
  extensions?: string[];
  /** Programs of a `#!` line (`bash`, `python3`); a trailing version
   * number of the program is ignored. */
  interpreters?: string[];
  /** Other names of the language in a Markdown fence (`sh`, `yml`). */
  aliases?: string[];
}

const grammars: Lang[] = [
  {
    id: 'typescript',
    grammar: () => import('@shikijs/langs/typescript'),
    monaco: true,
    aliases: ['ts'],
  },
  {
    id: 'tsx',
    grammar: () => import('@shikijs/langs/tsx'),
    comment: '//',
  },
  {
    id: 'javascript',
    grammar: () => import('@shikijs/langs/javascript'),
    monaco: true,
    aliases: ['js', 'node'],
  },
  {
    id: 'jsx',
    grammar: () => import('@shikijs/langs/jsx'),
    comment: '//',
  },
  {
    id: 'json',
    grammar: () => import('@shikijs/langs/json'),
    monaco: true,
    ownTokens: true,
  },
  {
    id: 'jsonc',
    grammar: () => import('@shikijs/langs/jsonc'),
    comment: '//',
  },
  {
    id: 'json5',
    grammar: () => import('@shikijs/langs/json5'),
    comment: '//',
  },
  {
    id: 'jsonl',
    grammar: () => import('@shikijs/langs/jsonl'),
    aliases: ['ndjson'],
  },
  {
    id: 'html',
    grammar: () => import('@shikijs/langs/html'),
    monaco: true,
    aliases: ['htm'],
  },
  {
    id: 'css',
    grammar: () => import('@shikijs/langs/css'),
    monaco: true,
  },
  {
    id: 'scss',
    grammar: () => import('@shikijs/langs/scss'),
    monaco: true,
  },
  {
    id: 'less',
    grammar: () => import('@shikijs/langs/less'),
    monaco: true,
  },
  {
    id: 'sass',
    grammar: () => import('@shikijs/langs/sass'),
    comment: '//',
  },
  {
    id: 'markdown',
    grammar: () => import('@shikijs/langs/markdown'),
    monaco: true,
    aliases: ['md'],
  },
  {
    id: 'mdx',
    grammar: () => import('@shikijs/langs/mdx'),
    monaco: true,
  },
  {
    id: 'yaml',
    grammar: () => import('@shikijs/langs/yaml'),
    monaco: true,
    aliases: ['yml'],
  },
  {
    id: 'toml',
    grammar: () => import('@shikijs/langs/toml'),
    comment: '#',
  },
  {
    id: 'xml',
    grammar: () => import('@shikijs/langs/xml'),
    monaco: true,
  },
  {
    id: 'ini',
    grammar: () => import('@shikijs/langs/ini'),
    monaco: true,
    aliases: ['properties'],
  },
  {
    id: 'dotenv',
    grammar: () => import('@shikijs/langs/dotenv'),
    comment: '#',
    aliases: ['env'],
  },
  {
    id: 'shell',
    shiki: 'shellscript',
    grammar: () => import('@shikijs/langs/shellscript'),
    monaco: true,
    aliases: ['sh', 'bash', 'zsh'],
  },
  {
    id: 'fish',
    grammar: () => import('@shikijs/langs/fish'),
    comment: '#',
  },
  {
    id: 'powershell',
    grammar: () => import('@shikijs/langs/powershell'),
    monaco: true,
    aliases: ['ps1', 'pwsh'],
  },
  {
    id: 'bat',
    grammar: () => import('@shikijs/langs/bat'),
    monaco: true,
    aliases: ['batch', 'cmd'],
  },
  {
    id: 'python',
    grammar: () => import('@shikijs/langs/python'),
    monaco: true,
    aliases: ['py'],
  },
  {
    id: 'ruby',
    grammar: () => import('@shikijs/langs/ruby'),
    monaco: true,
    aliases: ['rb'],
  },
  {
    id: 'php',
    grammar: () => import('@shikijs/langs/php'),
    monaco: true,
  },
  {
    id: 'perl',
    grammar: () => import('@shikijs/langs/perl'),
    monaco: true,
    aliases: ['pl'],
  },
  {
    id: 'lua',
    grammar: () => import('@shikijs/langs/lua'),
    monaco: true,
  },
  {
    id: 'r',
    grammar: () => import('@shikijs/langs/r'),
    monaco: true,
  },
  {
    id: 'julia',
    grammar: () => import('@shikijs/langs/julia'),
    monaco: true,
    aliases: ['jl'],
  },
  {
    id: 'go',
    grammar: () => import('@shikijs/langs/go'),
    monaco: true,
    aliases: ['golang'],
  },
  {
    id: 'rust',
    grammar: () => import('@shikijs/langs/rust'),
    monaco: true,
    aliases: ['rs'],
  },
  {
    id: 'c',
    grammar: () => import('@shikijs/langs/c'),
    monaco: true,
  },
  {
    id: 'cpp',
    grammar: () => import('@shikijs/langs/cpp'),
    monaco: true,
    aliases: ['c++', 'cxx'],
  },
  {
    id: 'csharp',
    grammar: () => import('@shikijs/langs/csharp'),
    monaco: true,
    aliases: ['cs', 'c#', 'dotnet'],
  },
  {
    id: 'java',
    grammar: () => import('@shikijs/langs/java'),
    monaco: true,
  },
  {
    id: 'kotlin',
    grammar: () => import('@shikijs/langs/kotlin'),
    monaco: true,
    aliases: ['kt'],
  },
  {
    id: 'scala',
    grammar: () => import('@shikijs/langs/scala'),
    monaco: true,
  },
  {
    id: 'swift',
    grammar: () => import('@shikijs/langs/swift'),
    monaco: true,
  },
  {
    id: 'objective-c',
    grammar: () => import('@shikijs/langs/objective-c'),
    monaco: true,
    aliases: ['objc', 'objectivec'],
  },
  {
    id: 'objective-cpp',
    grammar: () => import('@shikijs/langs/objective-cpp'),
    comment: '//',
    aliases: ['objcpp'],
  },
  {
    id: 'dart',
    grammar: () => import('@shikijs/langs/dart'),
    monaco: true,
  },
  {
    id: 'zig',
    grammar: () => import('@shikijs/langs/zig'),
    comment: '//',
  },
  {
    id: 'nim',
    grammar: () => import('@shikijs/langs/nim'),
    comment: '#',
  },
  {
    id: 'haskell',
    grammar: () => import('@shikijs/langs/haskell'),
    comment: '--',
    aliases: ['hs'],
  },
  {
    id: 'ocaml',
    grammar: () => import('@shikijs/langs/ocaml'),
    comment: ['(*', '*)'],
    aliases: ['ml'],
  },
  {
    id: 'elixir',
    grammar: () => import('@shikijs/langs/elixir'),
    monaco: true,
    aliases: ['ex'],
  },
  {
    id: 'erlang',
    grammar: () => import('@shikijs/langs/erlang'),
    comment: '%',
    aliases: ['erl'],
  },
  {
    id: 'clojure',
    grammar: () => import('@shikijs/langs/clojure'),
    monaco: true,
    aliases: ['clj'],
  },
  {
    id: 'fsharp',
    grammar: () => import('@shikijs/langs/fsharp'),
    monaco: true,
    aliases: ['fs', 'f#'],
  },
  {
    id: 'vb',
    grammar: () => import('@shikijs/langs/vb'),
    monaco: true,
    aliases: ['vbnet'],
  },
  {
    id: 'pascal',
    grammar: () => import('@shikijs/langs/pascal'),
    monaco: true,
  },
  {
    id: 'sql',
    grammar: () => import('@shikijs/langs/sql'),
    monaco: true,
  },
  {
    id: 'graphql',
    grammar: () => import('@shikijs/langs/graphql'),
    monaco: true,
    aliases: ['gql'],
  },
  {
    id: 'proto',
    grammar: () => import('@shikijs/langs/proto'),
    monaco: true,
    aliases: ['protobuf'],
  },
  {
    id: 'dockerfile',
    shiki: 'docker',
    grammar: () => import('@shikijs/langs/docker'),
    monaco: true,
  },
  {
    id: 'cmake',
    grammar: () => import('@shikijs/langs/cmake'),
    comment: '#',
  },
  {
    id: 'nginx',
    grammar: () => import('@shikijs/langs/nginx'),
    comment: '#',
  },
  {
    id: 'apache',
    grammar: () => import('@shikijs/langs/apache'),
    comment: '#',
    aliases: ['htaccess'],
  },
  {
    id: 'hcl',
    grammar: () => import('@shikijs/langs/hcl'),
    monaco: true,
  },
  {
    id: 'terraform',
    grammar: () => import('@shikijs/langs/terraform'),
    comment: '#',
    aliases: ['tf'],
  },
  {
    id: 'nix',
    grammar: () => import('@shikijs/langs/nix'),
    comment: '#',
  },
  {
    id: 'diff',
    grammar: () => import('@shikijs/langs/diff'),
    aliases: ['patch'],
  },
  {
    id: 'git-commit',
    grammar: () => import('@shikijs/langs/git-commit'),
    comment: '#',
  },
  {
    id: 'git-rebase',
    grammar: () => import('@shikijs/langs/git-rebase'),
    comment: '#',
  },
  {
    id: 'ssh-config',
    grammar: () => import('@shikijs/langs/ssh-config'),
    comment: '#',
    aliases: ['ssh'],
  },
  {
    id: 'systemd',
    grammar: () => import('@shikijs/langs/systemd'),
    comment: '#',
  },
  {
    id: 'desktop',
    grammar: () => import('@shikijs/langs/desktop'),
    comment: '#',
  },
  {
    id: 'latex',
    grammar: () => import('@shikijs/langs/latex'),
    comment: '%',
  },
  {
    id: 'tex',
    grammar: () => import('@shikijs/langs/tex'),
    comment: '%',
  },
  {
    id: 'bibtex',
    grammar: () => import('@shikijs/langs/bibtex'),
    comment: '%',
    aliases: ['bib'],
  },
  {
    id: 'vue',
    grammar: () => import('@shikijs/langs/vue'),
    comment: ['<!--', '-->'],
  },
  {
    id: 'svelte',
    grammar: () => import('@shikijs/langs/svelte'),
    comment: ['<!--', '-->'],
  },
  {
    id: 'astro',
    grammar: () => import('@shikijs/langs/astro'),
    comment: ['<!--', '-->'],
  },
  {
    id: 'handlebars',
    grammar: () => import('@shikijs/langs/handlebars'),
    monaco: true,
    aliases: ['hbs'],
  },
  {
    id: 'pug',
    grammar: () => import('@shikijs/langs/pug'),
    monaco: true,
    aliases: ['jade'],
  },
  {
    id: 'twig',
    grammar: () => import('@shikijs/langs/twig'),
    monaco: true,
  },
  {
    id: 'liquid',
    grammar: () => import('@shikijs/langs/liquid'),
    monaco: true,
  },
  {
    id: 'jinja',
    grammar: () => import('@shikijs/langs/jinja'),
    comment: ['{#', '#}'],
    aliases: ['j2'],
  },
  {
    id: 'erb',
    grammar: () => import('@shikijs/langs/erb'),
    comment: ['<!--', '-->'],
  },
  {
    id: 'haml',
    grammar: () => import('@shikijs/langs/haml'),
    comment: '-#',
  },
  {
    id: 'sol',
    shiki: 'solidity',
    grammar: () => import('@shikijs/langs/solidity'),
    monaco: true,
  },
  {
    id: 'wgsl',
    grammar: () => import('@shikijs/langs/wgsl'),
    monaco: true,
  },
  {
    id: 'glsl',
    grammar: () => import('@shikijs/langs/glsl'),
    comment: '//',
  },
  {
    id: 'hlsl',
    grammar: () => import('@shikijs/langs/hlsl'),
    comment: '//',
  },
  {
    id: 'asm',
    grammar: () => import('@shikijs/langs/asm'),
    comment: ';',
    aliases: ['nasm'],
  },
  {
    id: 'llvm',
    grammar: () => import('@shikijs/langs/llvm'),
    comment: ';',
  },
  {
    id: 'wasm',
    grammar: () => import('@shikijs/langs/wasm'),
    comment: ';;',
    aliases: ['wat'],
  },
  {
    id: 'prisma',
    grammar: () => import('@shikijs/langs/prisma'),
    comment: '//',
  },
  {
    id: 'kdl',
    grammar: () => import('@shikijs/langs/kdl'),
    comment: '//',
  },
  {
    id: 'csv',
    grammar: () => import('@shikijs/langs/csv'),
  },
  {
    id: 'tsv',
    grammar: () => import('@shikijs/langs/tsv'),
  },
  {
    id: 'log',
    grammar: () => import('@shikijs/langs/log'),
  },
  {
    id: 'http',
    grammar: () => import('@shikijs/langs/http'),
    comment: '#',
  },
  {
    id: 'viml',
    grammar: () => import('@shikijs/langs/viml'),
    comment: '"',
    aliases: ['vim', 'vimscript'],
  },
  {
    id: 'common-lisp',
    grammar: () => import('@shikijs/langs/common-lisp'),
    comment: ';',
    aliases: ['lisp', 'cl'],
  },
  {
    id: 'scheme',
    grammar: () => import('@shikijs/langs/scheme'),
    monaco: true,
    aliases: ['scm'],
  },
  {
    id: 'racket',
    grammar: () => import('@shikijs/langs/racket'),
    comment: ';',
    aliases: ['rkt'],
  },
  {
    id: 'tcl',
    grammar: () => import('@shikijs/langs/tcl'),
    monaco: true,
  },
  {
    id: 'awk',
    grammar: () => import('@shikijs/langs/awk'),
    comment: '#',
  },
  {
    id: 'groovy',
    grammar: () => import('@shikijs/langs/groovy'),
    comment: '//',
  },
  {
    id: 'gleam',
    grammar: () => import('@shikijs/langs/gleam'),
    comment: '//',
  },
  {
    id: 'crystal',
    grammar: () => import('@shikijs/langs/crystal'),
    comment: '#',
    aliases: ['cr'],
  },
  {
    id: 'd',
    grammar: () => import('@shikijs/langs/d'),
    comment: '//',
    aliases: ['dlang'],
  },
  {
    id: 'v',
    grammar: () => import('@shikijs/langs/v'),
    comment: '//',
    aliases: ['vlang'],
  },
  {
    id: 'vala',
    grammar: () => import('@shikijs/langs/vala'),
    comment: '//',
  },
  {
    id: 'verilog',
    grammar: () => import('@shikijs/langs/verilog'),
    monaco: true,
  },
  {
    id: 'systemverilog',
    shiki: 'system-verilog',
    grammar: () => import('@shikijs/langs/system-verilog'),
    monaco: true,
  },
  {
    id: 'vhdl',
    grammar: () => import('@shikijs/langs/vhdl'),
    comment: '--',
  },
  {
    id: 'matlab',
    grammar: () => import('@shikijs/langs/matlab'),
    comment: '%',
    aliases: ['octave'],
  },
  {
    id: 'fortran-free-form',
    grammar: () => import('@shikijs/langs/fortran-free-form'),
    comment: '!',
    aliases: ['fortran', 'f90'],
  },
  {
    id: 'ada',
    grammar: () => import('@shikijs/langs/ada'),
    comment: '--',
  },
  {
    id: 'typst',
    grammar: () => import('@shikijs/langs/typst'),
    comment: '//',
  },
  {
    id: 'restructuredtext',
    shiki: 'rst',
    grammar: () => import('@shikijs/langs/rst'),
    monaco: true,
    aliases: ['rst'],
  },
  {
    id: 'asciidoc',
    grammar: () => import('@shikijs/langs/asciidoc'),
    comment: '//',
    aliases: ['adoc'],
  },
  {
    id: 'org',
    grammar: () => import('@shikijs/langs/org'),
    comment: '#',
  },
  {
    id: 'mermaid',
    grammar: () => import('@shikijs/langs/mermaid'),
    comment: '%%',
    aliases: ['mmd'],
  },
  {
    id: 'puppet',
    grammar: () => import('@shikijs/langs/puppet'),
    comment: '#',
  },
  {
    id: 'just',
    grammar: () => import('@shikijs/langs/just'),
    comment: '#',
  },
  {
    id: 'codeowners',
    grammar: () => import('@shikijs/langs/codeowners'),
    comment: '#',
  },
  {
    id: 'jsonnet',
    grammar: () => import('@shikijs/langs/jsonnet'),
    comment: '//',
  },
  {
    id: 'cue',
    grammar: () => import('@shikijs/langs/cue'),
    comment: '//',
  },
  {
    id: 'bicep',
    grammar: () => import('@shikijs/langs/bicep'),
    monaco: true,
  },
  {
    id: 'typespec',
    grammar: () => import('@shikijs/langs/typespec'),
    monaco: true,
  },
  {
    id: 'makefile',
    shiki: 'make',
    grammar: () => import('@shikijs/langs/make'),
    comment: '#',
    aliases: ['make'],
  },
  {
    id: 'ignore',
    grammar: async () => ({ default: [ignoreGrammar] }),
    comment: '#',
  },
];

export const LANGS: Lang[] = grammars.map((grammar) => {
  const { names, prefixes, extensions, interpreters } = languageRules.get(grammar.id)!;
  return { ...grammar, names, prefixes, extensions, interpreters };
});

const byId = new Map(LANGS.map((l) => [l.id, l]));

/** The language of id, if it is one of ours. */
export function langOf(id: string | undefined): Lang | undefined {
  return id ? byId.get(id) : undefined;
}

const lower = (s: string) => s.toLowerCase();

/** One lookup per kind of key, built once. A key two languages claimed
 * would silently go to the first, which the tests rule out. */
function index(keys: (l: Lang) => string[] | undefined): Map<string, string> {
  const m = new Map<string, string>();
  for (const l of LANGS) for (const k of keys(l) ?? []) if (!m.has(k)) m.set(k, l.id);
  return m;
}

const byExtension = index((l) => l.extensions);
// Ids and grammar names before aliases before extensions: `tex` is the
// language of that name though `.tex` files are LaTeX.
const aliasMaps = [index((l) => [l.id, l.shiki].filter((x): x is string => !!x)), index((l) => l.aliases), byExtension];

/** The id of the language a Markdown fence names (an id, a grammar's name,
 * an alias or an extension), case-insensitive. */
export function languageByAlias(name: string): string | undefined {
  const key = lower(name.trim());
  for (const m of aliasMaps) {
    const id = m.get(key);
    if (id) return id;
  }
  return undefined;
}
