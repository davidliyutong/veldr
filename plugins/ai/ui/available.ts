import { uiAvailable, useUiAvailable } from '@host/desktop';

// The backend model of a remote window belongs to a different computer.
export const dictationAvailable = () => uiAvailable('speech');
export const useDictationAvailable = () => useUiAvailable('speech');
