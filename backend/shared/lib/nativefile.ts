// The name native/build.sh gives a helper it builds for a platform, in
// dist/native/ (backend/scripts/native.ts): what runs from the sources look
// for before a packaged copy exists (nativedev.ts: the hub's runs from the
// sources only). Shared with the desktop shell: no import.meta here.

const OS: Partial<Record<NodeJS.Platform, string>> = { darwin: 'darwin', linux: 'linux', win32: 'windows' };
const ARCH: Record<string, string> = { x64: 'amd64', arm64: 'arm64' };

/** dist/native's file of the QUIC or WebRTC helper for a platform; '' for
 * a platform native/build.sh does not build for. */
export function nativeDevFile(helper: 'quic' | 'rtc', platform: NodeJS.Platform = process.platform, arch: string = process.arch): string {
  const os = OS[platform];
  const a = ARCH[arch];
  if (!os || !a) return '';
  return `${helper}-${os}-${a}${os === 'windows' ? '.exe' : ''}`;
}
