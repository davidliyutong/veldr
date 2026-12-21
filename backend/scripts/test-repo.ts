// Temporary repository and directory tree fixtures shared by backend/scripts/*.test.ts.
// Backed by shared/testdata/tempdir.ts so every directory is removed when the
// test run finishes, including on test failure.
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tempDir } from '../shared/testdata/tempdir.ts';

export type RepoFiles = Record<string, string | Uint8Array>;

export interface TestRepoOptions {
  /** Prefix passed to tempDir(). Defaults to 'script-repo-'. */
  prefix?: string;
  /** Resolve the temporary root via realpathSync (for symlink/canonical-path checks). */
  realpath?: boolean;
  /** Empty subdirectories to ensure exist under the repo root. */
  dirs?: readonly string[];
}

export interface TestRepo {
  readonly root: string;
  /** Resolve a path relative to the repo root. */
  path(...segments: string[]): string;
  /** Ensure a subdirectory relative to the repo root exists and return its absolute path. */
  mkdir(relPath: string): string;
  /** Write one file relative to the repo root (creating parent dirs) and return its absolute path. */
  write(relPath: string, content: string | Uint8Array): string;
  /** Write multiple files under the repo root (or an optional subdirectory). */
  writeFiles(files: RepoFiles, baseRel?: string): void;
  /** Read a UTF-8 file relative to the repo root. */
  read(relPath: string): string;
}

/** Writes every entry in files under root, creating parent directories as needed. */
export function writeRepoFiles(root: string, files: RepoFiles): void {
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    if (typeof content === 'string') writeFileSync(abs, content, 'utf8');
    else writeFileSync(abs, content);
  }
}

/** Creates a temporary repository directory populated with files and optional empty dirs. */
export function createTestRepo(files: RepoFiles = {}, options: TestRepoOptions = {}): TestRepo {
  const rawRoot = tempDir(options.prefix ?? 'script-repo-');
  const root = options.realpath ? realpathSync(rawRoot) : rawRoot;
  for (const dir of options.dirs ?? []) mkdirSync(join(root, dir), { recursive: true });
  writeRepoFiles(root, files);
  return {
    root,
    path: (...segments) => join(root, ...segments),
    mkdir(relPath) {
      const abs = join(root, relPath);
      mkdirSync(abs, { recursive: true });
      return abs;
    },
    write(relPath, content) {
      const abs = join(root, relPath);
      mkdirSync(dirname(abs), { recursive: true });
      if (typeof content === 'string') writeFileSync(abs, content, 'utf8');
      else writeFileSync(abs, content);
      return abs;
    },
    writeFiles(more, baseRel) {
      writeRepoFiles(baseRel ? join(root, baseRel) : root, more);
    },
    read: (relPath) => readFileSync(join(root, relPath), 'utf8'),
  };
}

/** Convenience wrapper when a test only needs the populated temporary root path. */
export function makeTestRepo(prefix: string, files: RepoFiles, options: Omit<TestRepoOptions, 'prefix'> = {}): string {
  return createTestRepo(files, { ...options, prefix }).root;
}
