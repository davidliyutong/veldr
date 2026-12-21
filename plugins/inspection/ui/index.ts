import type { ResidentInstaller } from '@host/resident';
import { isDetachedWindow } from '@host/detachedWindow';
import { isStandalonePage } from '@host/windowMode';
import { registerWorkspaceBanner } from '@host/workspaceBanners';
import { LayoutNotice } from './LayoutNotice';

export const install: ResidentInstaller = (plan) => {
  registerWorkspaceBanner(plan, 'inspection', LayoutNotice);
  if (import.meta.env.MODE === 'e2e') {
    plan.subscribe(() => {
      let disposed = false;
      let close: (() => void) | undefined;
      void import('./fixtureInspection').then(({ installFixtureInspection }) => {
        if (disposed || isStandalonePage() || isDetachedWindow()) return;
        close = installFixtureInspection();
      });
      return () => {
        disposed = true;
        close?.();
      };
    });
  }
};
