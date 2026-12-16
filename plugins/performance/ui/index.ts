import type { ResidentInstaller } from '@host/resident';
import { registerSectionExtension } from '@host/settingsPages';
import { Performance } from './Performance';
import './performance.css';

export const install: ResidentInstaller = (plan) => {
  registerSectionExtension(plan, 'performance', { footer: Performance });
};
