// Extended tests for shared packages: skipped by `make test`, run when EXTENDED_TESTS=1.
import { describe, test } from 'vitest';

declare const process: { env: Record<string, string | undefined> };
const skip = !process.env.EXTENDED_TESTS;

export const extended = test.skipIf(skip);
export const extendedDescribe = describe.skipIf(skip);
