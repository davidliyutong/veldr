import { residentView } from '../core/residentView';

// Chats can still request attention when terminal detection is switched off.
export const { register: registerInbox, Renderer: Inbox } = residentView<Record<string, never>>('attention inbox');
