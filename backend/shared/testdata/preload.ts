// Loaded before the test files of every backend test run (bunfig.toml): a
// hook of the whole run removes the temporary directories the tests made
// (tempdir.ts) after the last test file ran.
import { afterAll } from 'bun:test';
import { removeTempDirs } from './tempdir.ts';

afterAll(removeTempDirs);
