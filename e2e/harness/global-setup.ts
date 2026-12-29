import { desktopUnavailable } from './desktop';
import { checkBuilt } from './paths';
import { sweepLeftovers, warmRuntimeSeed } from './home';
import { sshUnavailable, sweepContainers } from './sshd';

export { warmRuntimeSeed };

export default function globalSetup() {
  checkBuilt();
  sweepLeftovers();
  warmRuntimeSeed();
  // Throws with E2E_REQUIRE_DESKTOP set (CI) when Electron or a display is unavailable.
  const desktopWhy = desktopUnavailable();
  if (desktopWhy) console.warn(`Desktop Electron tests skip: ${desktopWhy}`);
  // Throws with E2E_REQUIRE_DOCKER set (CI) when SSH machines cannot run.
  const why = sshUnavailable();
  if (why) console.warn(`SSH machine tests skip: ${why}`);
  else sweepContainers();
}
