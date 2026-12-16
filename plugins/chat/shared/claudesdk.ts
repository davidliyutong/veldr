// Re-exports Anthropic Agent SDK pin constants, URL helpers, and digest rules
// from #shared/artifacts/pins/claude-sdk.ts (canonical location shared with
// features/deps).
export {
  CLAUDE_SDK,
  MAX_SDK_TARBALL,
  MAX_SDK_UNPACKED,
  NPM_REGISTRY,
  SDK_DIR,
  integrityRefusal,
  pinnedSha512,
  sdkDir,
  tarballURL,
  type NpmTarball,
} from '../../../backend/shared/artifacts/pins/claude-sdk.ts';
