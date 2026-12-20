import { service } from '../../../backend/plugin-api/plugin.ts';
import { manifest } from '../manifest.gen.ts';

// Existing terminal cores own the observers. The binding is permission
// to follow sessions for this activation, independent of terminal lifetime.
export const observation = service<true>()(manifest, 'observation');
