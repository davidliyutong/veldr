// Legacy terminal cores can still hold a running chat service. Keep its
// terminal private until it exits, even across node upgrades.
import { SLUG } from '#shared/lib/brand.ts';

/** The key of the label that marks a terminal as one of the product's helpers. */
export const HIDDEN_LABEL = `${SLUG}.hidden`;
/** HIDDEN_LABEL's value for the chat host. */
export const HIDDEN_CHAT_HOST = 'chat-host';
export const CHAT_HOST_NAME = `${SLUG}-${HIDDEN_CHAT_HOST}`;

/** Whether name is CHAT_HOST_NAME or one of its fallback names. */
export const isChatHostName = (name: string): boolean => name === CHAT_HOST_NAME || name.startsWith(CHAT_HOST_NAME + '-');

/** Whether a terminal named name, whose HIDDEN_LABEL has value, is a
 * helper's that no client sees. Both are needed: labels are free-form, so a
 * program that sets the label on another terminal does not hide it. */
export const hidden = (name: string, value: string): boolean => isChatHostName(name) && value === HIDDEN_CHAT_HOST;
