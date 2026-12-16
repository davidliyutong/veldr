// Background host bridge mounted while plugins.ai.enabled is on:
// attaches cycle-free hooks into Monaco editors (Explain, Translate and
// Dictate actions of the command palette, Dictate in the editor's menu,
// editors as dictation targets, FIM inline completion), the menus of
// selected text in terminals, chat transcripts, Markdown previews and
// editors (Explain, Translate: selectionActions.ts, monacoMenu.tsx),
// Conversation, push-to-talk
// (the keys of ai.pushToTalk), tab-switch/unmount speech teardown, and renders the shared
// Explain/Translate and Dictation HUD floats (portals to the body: this is
// a status bar item, whose styles must not reach them).
import { selectedWorkspace, selectedTab, panesOf } from '@host/layout';
import { useEffect } from 'react';
import { Languages, Mic, Sparkles } from 'lucide-react';
import { APP_SLUG } from '@workspace/client-core/brand';
import { t } from '@host/i18n';
import { useSettings } from '@host/settings';
import { useStore } from '@host/windowState';
import { useTerms } from '@host/terminals';
import { shownRect } from '@host/float';
import { registerSelectionAction, type SelectionAction, type SelectionContext, type SelectionSurface } from '@host/selectionActions';
import { registerConversationAiHooks } from '@workspace/session-views/conversation/aiHooks';
import { useTerminalAiHooks } from '@host/terminalHooks';
import { useProviders } from '@host/providers';
import { registerMonacoEditorHook } from '@host/editorHooks';
import { addEditorMenuItems, editorSelection } from '@host/editorMenu';
import { sliceUtf8Head, sliceUtf8Tail } from '@workspace/client-core/bytes';
import { dictationAvailable } from './available';
import { DictationHud } from './DictationHud';
import { prepareDictationSend, useDictation } from './dictation';
import { attachEditorDictation } from './editorDictation';
import { createInlineCompleteManager } from './inlineComplete';
import { toggleDictation } from './MicButton';
import { followPinned } from './pinned';
import { installPushToTalk } from './pushToTalk';
import { ResultOverlay } from './ResultOverlay';
import { SpeechButton } from './SpeechButton';
import { editorSourceHint, useAi } from './state';
import './ai.css';

import { MAX_SURROUNDING_BYTES } from '../shared/contract.ts';

/** What a translation of text selected on a surface keeps: a chat's
 * Markdown, a document's prose, a terminal's text as it is, an editor's by
 * its language (a Markdown file's whole, code's comments). */
const SELECTION_SOURCE_HINT: Record<Exclude<SelectionSurface, 'editor'>, 'chat_message' | 'text'> = {
  terminal: 'text',
  chat: 'chat_message',
  document: 'text',
};
const sourceHintOf = (at: SelectionContext) =>
  at.surface === 'editor' ? editorSourceHint(at.codeLanguage ?? '') : SELECTION_SOURCE_HINT[at.surface];

/** The editors' context key the Dictate action shows by. */
const DICTATION_KEY = 'aiDictationAvailable';

/** Explain and Translate on selected text, in the menus of selected text
 * and as the editors' actions. */
const EXPLAIN: SelectionAction = {
  id: `${APP_SLUG}.ai.explain`,
  label: 'ai.menu.explain',
  icon: <Sparkles />,
  run: (text, at) =>
    useAi.getState().openExplain({
      text,
      filePath: at.filePath,
      codeLanguage: at.codeLanguage,
      surrounding: at.surrounding && {
        before: sliceUtf8Tail(at.surrounding.before, MAX_SURROUNDING_BYTES) || undefined,
        after: sliceUtf8Head(at.surrounding.after, MAX_SURROUNDING_BYTES) || undefined,
      },
      anchor: at.anchor,
    }),
};
const TRANSLATE: SelectionAction = {
  id: `${APP_SLUG}.ai.translate`,
  label: 'ai.menu.translate',
  icon: <Languages />,
  run: (text, at) =>
    useAi.getState().openTranslate({
      text,
      sourceHint: sourceHintOf(at),
      codeLanguage: at.codeLanguage,
      anchor: at.anchor,
    }),
};

export function AiHostBridge() {
  const refreshStatus = useAi((s) => s.refreshStatus);
  const aiConfigSig = useSettings((s) =>
    JSON.stringify(
      Object.entries(s.values)
        .filter(([k]) => k.startsWith('ai.') || k.startsWith('purpose.ai.') || k === 'plugins.ai.enabled')
        .map(([k, v]) => [k, v?.value]),
    ),
  );
  // The providers changing (one turned off, a key set) changes what tasks can run.
  const registryRev = useProviders((s) => s.rev);

  // A tab has no stable id. Its panes survive reordering and splits.
  // Observe each transition even if React batches a switch away and back.
  useEffect(() => {
    const pause = () => void useDictation.getState().pause();
    const offMachine = useStore.subscribe((s, prev) => {
      if (s.machineId !== prev.machineId) pause();
    });
    const offTab = useTerms.subscribe((s, prev) => {
      const m = useStore.getState().machineId;
      if (!m) return;
      const before = prev.machines[m]?.layout;
      const after = s.machines[m]?.layout;
      if (before === after) return;
      const oldTab = before && selectedTab(before);
      const nextTab = after && selectedTab(after);
      if (!before || !after || !oldTab || !nextTab || selectedWorkspace(before)?.id !== selectedWorkspace(after)?.id) return pause();
      if (oldTab.root === nextTab.root) return;
      const panes = new Set(panesOf(nextTab.root));
      if (!panesOf(oldTab.root).some((key) => panes.has(key))) pause();
    });
    return () => {
      offTab();
      offMachine();
    };
  }, []);

  useEffect(() => {
    const t = setTimeout(() => void refreshStatus(), 150);
    return () => clearTimeout(t);
  }, [aiConfigSig, registryRev, refreshStatus]);

  useEffect(() => {
    const inlineMgr = createInlineCompleteManager();
    const offMonaco = registerMonacoEditorHook((mount, owned) => {
      const { editor } = mount;
      // Explain and Translate for the command palette; the editor's menu
      // lists them as actions on its selection (monacoMenu.tsx).
      for (const a of [EXPLAIN, TRANSLATE])
        owned.add(
          editor.addAction({
            id: a.id,
            label: t(a.label),
            precondition: 'editorHasSelection',
            run(ed) {
              if (owned.isDisposed) return;
              const s = editorSelection(ed);
              if (s) a.run(s.text, s.at);
            },
          }),
        );
      // Dictation into the editor (file, working tree diff, scratchpad):
      // a target, and "Dictate" in the palette and in the editor's menu
      // after Explain and Translate while voice dictation is on and the
      // editor takes text.
      const dictation = attachEditorDictation(mount);
      if (dictation) {
        owned.add(dictation);
        const key = editor.createContextKey?.(DICTATION_KEY, dictationAvailable());
        let last = dictationAvailable();
        const sync = () => {
          const now = dictationAvailable();
          if (now !== last) key?.set((last = now));
        };
        owned.addFn(useSettings.subscribe(sync));
        owned.addFn(useStore.subscribe(sync));
        const dictate = () => {
          if (owned.isDisposed || !dictationAvailable() || dictation.target.readOnly()) return;
          toggleDictation({ kind: 'editor', id: dictation.target.id, label: dictation.target.label });
        };
        owned.add(
          editor.addAction({
            id: `${APP_SLUG}.ai.dictate`,
            label: t('ai.menu.dictate'),
            precondition: `!editorReadonly && ${DICTATION_KEY}`,
            run: dictate,
          }),
        );
        owned.addFn(
          addEditorMenuItems(editor, () =>
            dictationAvailable() && !dictation.target.readOnly() ? [{ label: t('ai.menu.dictate'), icon: <Mic />, run: dictate }] : [],
          ),
        );
      }
      return inlineMgr.attach(mount);
    });

    // Explain and Translate in the menus of selected text (a terminal's, a
    // chat transcript's, a Markdown preview's, an editor's): for any
    // selection that is not only white space.
    const offSelection = [registerSelectionAction(EXPLAIN), registerSelectionAction(TRANSLATE)];

    const offConv = registerConversationAiHooks({
      messageActions: [
        {
          id: 'ai.translate',
          label: () => t('ai.menu.translate'),
          onSelect: (target, anchorEl) => {
            if (!target.text.trim()) return;
            useAi.getState().openTranslate({
              text: target.text,
              sourceHint: 'chat_message',
              anchor: anchorEl ? { rect: () => shownRect(anchorEl), align: 'end' } : undefined,
            });
          },
        },
      ],
      composerSpeech: SpeechButton,
      prepareSend: prepareDictationSend,
    });

    // Typing clears terminal undo. A sent message records what the user kept.
    const offTermWatch = useTerminalAiHooks.subscribe((state, prev) => {
      const d = useDictation.getState();
      if (state.lastUserInput && state.lastUserInput !== prev.lastUserInput) d.clearTerminalUndo(state.lastUserInput.id);
    });
    // Results pinned as panes go with their panes (pinned.ts).
    const offPinned = followPinned();

    const offPtt = installPushToTalk({
      isEnabled: dictationAvailable,
      isListening: () => ['connecting', 'listening'].includes(useDictation.getState().phase),
      // Listening goes on in a dictation already open; letting a held key
      // go pauses; Esc ends it.
      onStart: () => void useDictation.getState().start(),
      onStop: () => void useDictation.getState().pause(),
      onCancel: () => useDictation.getState().cancel(),
    });

    return () => {
      offPinned();
      offPtt();
      offTermWatch();
      offMonaco();
      for (const off of offSelection) off();
      inlineMgr.dispose();
      offConv();
      useAi.getState().closeOverlay();
      useDictation.getState().cancel();
    };
  }, []);

  return (
    <>
      <ResultOverlay />
      <DictationHud />
    </>
  );
}
