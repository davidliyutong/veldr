import { act } from 'react';

type Field = HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;

// React tracks assignments on the instance. Use the browser setter so
// React observes the change when the event arrives.
export function dispatchInput(field: Field, value: string) {
  Reflect.set(Object.getPrototypeOf(field), 'value', value, field);
  field.dispatchEvent(new Event(field instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }));
}

export async function fillInput(field: Field, value: string) {
  await act(async () => dispatchInput(field, value));
}
