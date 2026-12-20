import { service } from '../../../backend/plugin-api/plugin.ts';
import { manifest } from '../manifest.gen.ts';

export const mutations = service<(machine: string, paths: readonly string[]) => void>()(manifest, 'mutations');
