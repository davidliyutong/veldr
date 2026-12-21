import { installCache } from './cache';
import { lazy } from 'react';
import type { ResidentInstaller } from '@host/resident';
import { registerPreviewRenderer } from '@host/previewView';

const Preview = lazy(() => import('./PreviewPane').then((m) => ({ default: m.PreviewPaneInHeader })));

export const install: ResidentInstaller = (plan) => {
  installCache(plan);
  registerPreviewRenderer(plan, Preview);
};
