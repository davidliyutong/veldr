// Background host bridge mounted while plugins.ai.enabled is on:
// attaches cycle-free hooks into Monaco editors (Explain, Translate and
// Dictate menu actions, editors as dictation targets, FIM inline
// completion), GitPanel/DiffPane/GraphDetail, Conversation, global
// push-to-talk, tab-switch/unmount speech teardown, and renders the shared
// Explain/Translate and Dictation HUD floats (portals to the body: this is
// a status bar item, whose styles must not reach them).
import { useEffect, useRef } from 'react';
import type * as MonacoNs from 'monaco-editor';
import { APP_SLUG } from '../../brand';
import { t } from '../../i18n';
import { useSettings } from '../../settings';
import { useStore } from '../../state/store';
import { useTerms } from '../../state/terms';
import { shownRect } from '../../components/anchoredFloat';
import { registerConversationAiHooks, useConversationAiHooks } from '../../conversation/aiHooks';
import { useTerminalAiHooks } from '../../term/aiHooks';
import { useProviders } from '../../ai/providers';
import { registerGitAiHooks } from '../git/aiHooks';
import { registerMonacoEditorHook } from '../monacoHooks';
import { sliceUtf8Head, sliceUtf8Tail } from './api';
import { BatchReviewButton } from './BatchReview';
import { CommitButton } from './CommitButton';
import { DictationHud } from './DictationHud';
import { DiffHunkOverlay, DiffToolbarReview } from './DiffReview';
import { dictationComposerSent, useDictation } from './dictation';
import { attachEditorDictation, editorPointRect, useEditorDictationTargets, watchEditor } from './editorDictation';
import { createInlineCompleteManager } from './inlineComplete';
import { toggleDictation } from './MicButton';
import { installPushToTalk } from './pushToTalk';
import { ResultOverlay } from './ResultOverlay';
import { SpeechButton } from './SpeechButton';
import { useAi, type OverlayAnchor } from './state';
import './ai.css';

const MAX_SURROUNDING_BYTES = 4 << 10;

/** The editors' context key the Dictate action shows by. */
const DICTATION_KEY = 'aiDictationAvailable';

const dictationAvailable = () => !useStore.getState().viewOnly && Boolean(useSettings.getState().values['purpose.ai.speech']?.value);

/** The overlay of an editor's selection: below its end. */
function selectionAnchor(editor: MonacoNs.editor.ICodeEditor, sel: MonacoNs.Selection): OverlayAnchor {
  const end = { lineNumber: sel.endLineNumber, column: sel.endColumn };
  return {
    rect: () => editorPointRect(editor, end),
    watch: (changed) => watchEditor(editor, changed),
    align: 'start',
  };
}

function surroundingContext(model: { getLineCount(): number; getLineContent(n: number): string }, startLine: number, endLine: number) {
  const beforeLines: string[] = [];
  for (let i = Math.max(1, startLine - 12); i < startLine; i++) beforeLines.push(model.getLineContent(i));
  const afterLines: string[] = [];
  for (let i = endLine + 1; i <= Math.min(model.getLineCount(), endLine + 12); i++) afterLines.push(model.getLineContent(i));
  return {
    before: sliceUtf8Tail(beforeLines.join('\n'), MAX_SURROUNDING_BYTES) || undefined,
    after: sliceUtf8Head(afterLines.join('\n'), MAX_SURROUNDING_BYTES) || undefined,
  };
}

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

  // Track active machine / workspace / tab so switching tabs cancels live mic recording immediately.
  const activeMachine = useStore((s) => s.machineId ?? '');
  const activeTabSig = useTerms((s) => {
    const l = activeMachine ? s.machines[activeMachine]?.layout : undefined;
    const ws = l?.workspaces.find((w) => w.id === l.activeWorkspace) ?? l?.workspaces[0];
    return `${activeMachine}\0${ws?.id ?? ''}\0${ws?.activeTab ?? -1}`;
  });
  const prevTabSig = useRef(activeTabSig);
  useEffect(() => {
    if (prevTabSig.current !== activeTabSig) {
      prevTabSig.current = activeTabSig;
      // Another tab: listening pauses (its target is out of sight); the
      // dictation stays until Esc or Done.
      void useDictation.getState().pause();
    }
  }, [activeTabSig]);

  useEffect(() => {
    const t = setTimeout(() => void refreshStatus(), 150);
    return () => clearTimeout(t);
  }, [aiConfigSig, registryRev, refreshStatus]);

  useEffect(() => {
    const inlineMgr = createInlineCompleteManager();
    const offMonaco = registerMonacoEditorHook((mount) => {
      const { editor } = mount;
      const d1 = editor.addAction({
        id: `${APP_SLUG}.ai.explain`,
        label: t('ai.menu.explain'),
        contextMenuGroupId: '9_ai',
        contextMenuOrder: 1,
        precondition: 'editorHasSelection',
        run(ed) {
          const model = ed.getModel();
          const sel = ed.getSelection();
          if (!model || !sel || sel.isEmpty()) return;
          const text = model.getValueInRange(sel);
          if (!text.trim()) return;
          useAi.getState().openExplain({
            text,
            filePath: model.uri.path,
            codeLanguage: model.getLanguageId(),
            surrounding: surroundingContext(model, sel.startLineNumber, sel.endLineNumber),
            anchor: selectionAnchor(ed, sel),
          });
        },
      });
      const d2 = editor.addAction({
        id: `${APP_SLUG}.ai.translate`,
        label: t('ai.menu.translate'),
        contextMenuGroupId: '9_ai',
        contextMenuOrder: 2,
        precondition: 'editorHasSelection',
        run(ed) {
          const model = ed.getModel();
          const sel = ed.getSelection();
          if (!model || !sel || sel.isEmpty()) return;
          const text = model.getValueInRange(sel);
          if (!text.trim()) return;
          useAi.getState().openTranslate({
            text,
            sourceHint: 'code_comment',
            anchor: selectionAnchor(ed, sel),
          });
        },
      });
      // Dictation into the editor (file, working tree diff, scratchpad):
      // a target, and "Dictate" beside Explain and Translate while voice
      // dictation is on and the editor takes text.
      const dictation = attachEditorDictation(mount);
      let d3: { dispose(): void } | undefined;
      let offAvailable: (() => void) | undefined;
      if (dictation) {
        const key = editor.createContextKey?.(DICTATION_KEY, dictationAvailable());
        let last = dictationAvailable();
        const sync = () => {
          const now = dictationAvailable();
          if (now !== last) key?.set((last = now));
        };
        const offSettings = useSettings.subscribe(sync);
        const offStore = useStore.subscribe(sync);
        offAvailable = () => {
          offSettings();
          offStore();
        };
        d3 = editor.addAction({
          id: `${APP_SLUG}.ai.dictate`,
          label: t('ai.menu.dictate'),
          contextMenuGroupId: '9_ai',
          contextMenuOrder: 3,
          precondition: `!editorReadonly && ${DICTATION_KEY}`,
          run() {
            if (!dictationAvailable() || dictation.target.readOnly()) return;
            toggleDictation({ kind: 'editor', id: dictation.target.id, label: dictation.target.label });
          },
        });
      }
      const offInline = inlineMgr.attach(mount);
      return () => {
        d1.dispose();
        d2.dispose();
        d3?.dispose();
        offAvailable?.();
        dictation?.dispose();
        offInline?.();
      };
    });

    const offGit = registerGitAiHooks({
      commitAction: CommitButton,
      diffToolbarAction: DiffToolbarReview,
      diffOverlay: DiffHunkOverlay,
      batchReviewAction: BatchReviewButton,
    });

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
    });

    // A dictation ends when its target goes away; a terminal's Insert can no
    // longer be taken back once the user types there; a composer's message
    // sent tells what its dictation became.
    const offCompWatch = useConversationAiHooks.subscribe((state, prev) => {
      const d = useDictation.getState();
      if (d.target?.kind === 'chat' && !state.composers[d.target.id]) d.endIfTarget({ kind: 'chat', id: d.target.id });
      if (state.sent && state.sent !== prev.sent) dictationComposerSent(state.sent.id, state.sent.text);
    });
    const offTermWatch = useTerminalAiHooks.subscribe((state, prev) => {
      const d = useDictation.getState();
      if (d.target?.kind === 'terminal' && !state.targets[d.target.id]) d.endIfTarget({ kind: 'terminal', id: d.target.id });
      if (state.lastUserInput && state.lastUserInput !== prev.lastUserInput) d.clearTerminalUndo(state.lastUserInput.id);
    });
    const offEditorWatch = useEditorDictationTargets.subscribe((state) => {
      const d = useDictation.getState();
      if (d.target?.kind === 'editor' && !state.targets[d.target.id]) d.endIfTarget({ kind: 'editor', id: d.target.id });
    });

    const offPtt = installPushToTalk({
      isEnabled: () => {
        if (useStore.getState().viewOnly) return false;
        const vals = useSettings.getState().values;
        return Boolean(vals['purpose.ai.speech']?.value) && (vals['ai.speech.pushToTalk']?.value ?? 'option') === 'option';
      },
      // Holding the key listens (a dictation already open goes on);
      // releasing it pauses; Esc ends it.
      onStart: () => void useDictation.getState().start(),
      onStop: () => void useDictation.getState().pause(),
      onCancel: () => useDictation.getState().cancel(),
    });

    return () => {
      offPtt();
      offCompWatch();
      offTermWatch();
      offEditorWatch();
      offMonaco();
      inlineMgr.dispose();
      offGit();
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
