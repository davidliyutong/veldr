import { registerInbox } from '@host/owned/agents';
import type { ResidentInstaller } from '@host/resident';
import { Inbox } from './Inbox';

export const install: ResidentInstaller = (plan) => registerInbox(plan, Inbox);
