// Extended tests for the Cloud Worker suite: skipped unless EXTENDED_TESTS=1.
import { describe, test } from 'bun:test';

const skip = !process.env.EXTENDED_TESTS;

/** An extended test, skipped unless EXTENDED_TESTS is set. */
export const extended = test.skipIf(skip);

/** A suite of extended tests, skipped unless EXTENDED_TESTS is set. */
export const extendedDescribe = describe.skipIf(skip);
