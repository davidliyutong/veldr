// The working copy owns the text and its baseline. The pane owns which
// decisions are available for that text, including a single outstanding save.
import { useCallback, useRef, useState } from 'react';
import type { EditorStatus } from './model';

type Notice = Extract<EditorStatus, { kind: 'ready' | 'conflict' | 'saveAs' }>;
type Editing = { kind: 'editing'; key: string; notice: Notice };
type Saving = { kind: 'saving'; from: Editing };
type Blocked = Exclude<EditorStatus, Notice>;
type Session = Editing | Saving | { kind: 'hydrating' } | { kind: 'unavailable'; status: Blocked };
type Event =
  | { type: 'block'; status: Blocked }
  | { type: 'loaded'; key: string }
  | { type: 'save'; key: string }
  | { type: 'failed'; attempt: Saving; notice?: Notice }
  | { type: 'saveAs' }
  | { type: 'disk'; conflict?: string }
  | { type: 'dismiss'; disk?: string };

function transition(state: Session, event: Event): Session {
  switch (event.type) {
    case 'block':
      return { kind: 'unavailable', status: event.status };
    case 'loaded':
      return { kind: 'editing', key: event.key, notice: { kind: 'ready' } };
    case 'save':
      return state.kind === 'editing' && state.key === event.key ? { kind: 'saving', from: state } : state;
    case 'failed':
      if (state !== event.attempt) return state;
      return { ...event.attempt.from, notice: event.notice ?? event.attempt.from.notice };
    case 'saveAs':
      return state.kind === 'editing' ? { ...state, notice: { kind: 'saveAs' } } : state;
    case 'disk':
      if (state.kind !== 'editing' || state.notice.kind === 'saveAs') return state;
      if (!event.conflict) return state.notice.kind === 'conflict' ? { ...state, notice: { kind: 'ready' } } : state;
      if (state.notice.kind === 'ready' && state.notice.dismissed === event.conflict) return state;
      return { ...state, notice: { kind: 'conflict', disk: event.conflict } };
    case 'dismiss':
      if (state.kind === 'editing' && state.notice.kind === 'saveAs' && !event.disk) return { ...state, notice: { kind: 'ready' } };
      return state.kind === 'editing' && state.notice.kind === 'conflict' && state.notice.disk === event.disk
        ? { ...state, notice: { kind: 'ready', dismissed: event.disk } }
        : state;
  }
}

export function useEditorSession(key: string, warm: boolean) {
  const [state, render] = useState<Session>(warm ? { kind: 'hydrating' } : { kind: 'unavailable', status: { kind: 'loading' } });
  const current = useRef(state);
  // Multiple keyboard events can arrive before React renders. Each save
  // gets a distinct identity even if the same path is opened again.
  const send = useCallback((event: Event) => {
    const next = transition(current.current, event);
    if (next !== current.current) {
      current.current = next;
      render(next);
    }
    return next;
  }, []);
  const editing = state.kind === 'saving' ? state.from : state;
  const ready = editing.kind === 'editing' && editing.key === key;
  const status: EditorStatus =
    editing.kind === 'unavailable'
      ? editing.status
      : editing.kind === 'hydrating'
        ? { kind: 'ready' }
        : ready
          ? editing.notice
          : { kind: 'loading' };
  return { current, send, status, isTextReady: ready, saving: ready && state.kind === 'saving' };
}
