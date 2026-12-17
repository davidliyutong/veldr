// File-language detection (@workspace/text/fileLanguage): shared vector parity and filename/shebang rules.
import { describe, expect, it } from 'vitest';
import vectors from '../../../spec/vectors/file-language.json';
import { languageOf, languageRules } from '@workspace/text/fileLanguage';

describe('file-language vectors', () => {
  it('agrees with the machine on every shared file vector', () => {
    for (const { file, first, id } of vectors) expect(languageOf(file, first) ?? null).toBe(id);
  });
});

describe('languageOf', () => {
  const cases: [string, string | undefined, string | undefined][] = [
    ['Makefile', undefined, 'makefile'],
    ['GNUmakefile', undefined, 'makefile'],
    ['rules.mk', undefined, 'makefile'],
    ['Makefile.in', undefined, 'makefile'],
    ['Makefile.linux', undefined, 'makefile'],
    ['Dockerfile', undefined, 'dockerfile'],
    ['Dockerfile.dev', undefined, 'dockerfile'],
    ['dockerfile-prod', undefined, 'dockerfile'],
    ['dev.Dockerfile', undefined, 'dockerfile'],
    ['Containerfile', undefined, 'dockerfile'],
    ['CMakeLists.txt', undefined, 'cmake'],
    ['toolchain.cmake', undefined, 'cmake'],
    ['.gitignore', undefined, 'ignore'],
    ['.dockerignore', undefined, 'ignore'],
    ['.env', undefined, 'dotenv'],
    ['.env.local', undefined, 'dotenv'],
    ['prod.env', undefined, 'dotenv'],
    ['.bashrc', undefined, 'shell'],
    ['.zshrc', undefined, 'shell'],
    ['install.sh', undefined, 'shell'],
    ['config.yaml.example', undefined, 'yaml'],
    ['settings.json.sample', undefined, 'json'],
    ['src/app/main.TSX', undefined, 'tsx'],
    ['a/b/c.test.ts', undefined, 'typescript'],
    ['x.d.ts', undefined, 'typescript'],
    ['x.mts', undefined, 'typescript'],
    ['x.cts', undefined, 'typescript'],
    ['x.mjs', undefined, 'javascript'],
    ['x.cjs', undefined, 'javascript'],
    ['App.jsx', undefined, 'jsx'],
    ['A.JSON', undefined, 'json'],
    ['tsconfig.json', undefined, 'jsonc'],
    ['data.jsonl', undefined, 'jsonl'],
    ['main.go', undefined, 'go'],
    ['lib.rs', undefined, 'rust'],
    ['main.c', undefined, 'c'],
    ['main.cpp', undefined, 'cpp'],
    ['Gemfile', undefined, 'ruby'],
    ['Jenkinsfile', undefined, 'groovy'],
    ['justfile', undefined, 'just'],
    ['CODEOWNERS', undefined, 'codeowners'],
    ['.htaccess', undefined, 'apache'],
    ['sshd_config', undefined, 'ssh-config'],
    ['COMMIT_EDITMSG', undefined, 'git-commit'],
    ['dir.with.dots/README.md', undefined, 'markdown'],
    ['unit.service', undefined, 'systemd'],
    ['README', undefined, undefined],
    ['LICENSE', undefined, undefined],
    ['a.unknownext', undefined, undefined],
    ['.hidden', undefined, undefined],
    ['run', '#!/usr/bin/env python3', 'python'],
    ['run', '#!/bin/bash', 'shell'],
    ['run', '#!/usr/bin/env -S node --flag', 'javascript'],
    ['run', '#!/usr/bin/python3.12', 'python'],
    ['run', '#! /bin/sh -e', 'shell'],
    ['run', '#!/usr/bin/env', undefined],
    ['run', '# not a shebang', undefined],
    ['run', '#!/opt/unknown/tool', undefined],
    ['notes.unknownext', '#!/usr/bin/env ruby', 'ruby'],
    ['main.py', '#!/bin/bash', 'python'],
  ];
  for (const [name, first, want] of cases) {
    it(`${name}${first === undefined ? '' : ` (${first})`} is ${want ?? 'none'}`, () => {
      expect(languageOf(name, first)).toBe(want);
    });
  }

  it('gives only ids of the table', () => {
    for (const l of languageRules.values()) {
      for (const k of [...(l.names ?? []), ...(l.extensions ?? []).map((e) => `x.${e}`)])
        expect(languageRules.has(languageOf(k) ?? '')).toBe(true);
    }
  });
});
