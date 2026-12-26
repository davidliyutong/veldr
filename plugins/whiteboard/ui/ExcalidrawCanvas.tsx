// Isolated Excalidraw canvas wrapper: configures window.EXCALIDRAW_ASSET_PATH
// to our local bundled assets BEFORE dynamically importing @excalidraw/excalidraw,
// ensuring zero external CDN requests offline/in desktop and keeping vendor code
// in its own chunk (no bloated vendor source maps in the embedded hub binary).
//
// What the board connection (board.ts) does to the canvas goes through
// CanvasHandle: changes made elsewhere are reconciled by element version, as
// Excalidraw's own collaboration does, and passed with
// CaptureUpdateAction.NEVER. updateScene without it records nothing at
// once but folds the change into the next captured edit, so the canvas's
// next undo would also undo another window's strokes.
import { lazy, memo, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ExcalidrawImperativeAPI, ExcalidrawInitialDataState, ExcalidrawProps } from '@excalidraw/excalidraw/types';
import { libraries } from '@host/libraries';
import type { ThemeKind } from '@host/appearance';
import { locale, t, type Locale } from '@host/i18n';
import { saveHandlers } from '@host/saveKey';
import { LoadingState } from '@workspace/ui/States';
import type { BoardFile } from '../shared/contract.ts';
import type { CanvasHandle } from './board';
import { ensureExcalidrawAssetPath } from './excalidrawAssets';
import { persistentAppState, type WhiteboardData } from './scene';

type ExcalidrawModule = typeof import('@excalidraw/excalidraw');
/** The module, once loaded: its reconciliation and capture actions. */
let excalidraw: ExcalidrawModule | undefined;

const LazyExcalidraw = lazy(async () => {
  ensureExcalidrawAssetPath();
  await libraries['@excalidraw/excalidraw/index.css']();
  const mod = await libraries['@excalidraw/excalidraw']();
  excalidraw = mod;
  return { default: mod.Excalidraw };
});

/** Excalidraw's language for each of the UI's (0.18 has zh-CN, zh-TW,
 * zh-HK and others; en is its default). Its locales are chunks of its own
 * bundle, served with the app's code: nothing is fetched elsewhere. The
 * strings its zh-CN lacks the host supplies. */
const EXCALIDRAW_LANG: Record<Locale, string> = { en: 'en', 'zh-CN': 'zh-CN' };

/** Hoisted static UIOptions so Excalidraw's React.memo comparator never sees
 * freshly allocated option objects across re-renders. */
const EXCALIDRAW_UI_OPTIONS: ExcalidrawProps['UIOptions'] = {
  canvasActions: {
    // Boards are kept by the hub; Excalidraw's own save writes
    // the file it opened.
    saveToActiveFile: false,
    toggleTheme: false,
    saveAsImage: true,
    loadScene: true,
    export: { saveFileToDisk: true },
    clearCanvas: true,
  },
};

export interface ExcalidrawCanvasProps {
  /** Remount key when switching boardId. */
  boardKey: string;
  initialData: WhiteboardData;
  theme: ThemeKind;
  /** Another window draws, or the hub is out of reach: look, do not draw. */
  viewOnly: boolean;
  onSceneRestored(elements: readonly unknown[]): void;
  onSceneChange(elements: readonly unknown[], appState: Record<string, unknown>, files: Record<string, unknown>): void;
  /** The canvas's handle, from its constructor; undefined once it unmounted. */
  onApiReady?(api: CanvasHandle | undefined): void;
  /** The save chord (Cmd/Ctrl+S, with Shift too) pressed in the editor:
   * never Excalidraw's save to a file nor the browser's Save Page. */
  onSave?(): Promise<unknown> | void;
}

type Elements = Parameters<ExcalidrawImperativeAPI['updateScene']>[0]['elements'];
type SceneAppState = Parameters<ExcalidrawImperativeAPI['updateScene']>[0]['appState'];

function canvasHandle(api: ExcalidrawImperativeAPI, container: () => HTMLElement | null): CanvasHandle {
  const never = () => excalidraw?.CaptureUpdateAction.NEVER ?? 'NEVER';
  return {
    apply(elements, settings) {
      const local = api.getSceneElementsIncludingDeleted();
      const merged = excalidraw
        ? excalidraw.reconcileElements(local, elements as Parameters<ExcalidrawModule['reconcileElements']>[1], api.getAppState())
        : elements;
      api.updateScene({
        elements: merged as Elements,
        ...(settings ? { appState: settings as SceneAppState } : {}),
        captureUpdate: never(),
      });
    },
    reset(scene, forget) {
      api.updateScene({
        elements: (scene.elements ?? []) as Elements,
        appState: persistentAppState(scene.appState) as SceneAppState,
        captureUpdate: never(),
      });
      if (forget) api.history.clear();
    },
    addFiles(files: BoardFile[]) {
      if (files.length > 0) api.addFiles(files as unknown as Parameters<ExcalidrawImperativeAPI['addFiles']>[0]);
    },
    elements: () => api.getSceneElementsIncludingDeleted(),
    // Excalidraw's text editor commits what was typed when it loses focus.
    endTextEditing() {
      const editor = container()?.querySelector<HTMLTextAreaElement>('textarea.excalidraw-wysiwyg');
      editor?.blur();
    },
  };
}

export const ExcalidrawCanvas = memo(function ExcalidrawCanvas({
  boardKey,
  initialData,
  theme,
  viewOnly,
  onSceneRestored,
  onSceneChange,
  onApiReady,
  onSave,
}: ExcalidrawCanvasProps) {
  const initial = useMemo<ExcalidrawInitialDataState>(
    () => ({
      elements: (initialData.elements ?? []) as ExcalidrawInitialDataState['elements'],
      appState: {
        ...(initialData.appState ?? {}),
        theme,
      } as ExcalidrawInitialDataState['appState'],
      files: (initialData.files ?? {}) as ExcalidrawInitialDataState['files'],
    }),
    [initialData, theme],
  );

  // Excalidraw is a React.memo comparing its props (but initialData and
  // UIOptions) by identity, and its editor calls onChange from
  // componentDidUpdate on every update. A callback of a new identity on each
  // render would update the editor whenever the pane renders, whose onChange
  // sets the pane's state and renders it again: a loop (React error #185).
  // The callbacks it gets keep their identity and call the latest props.
  const latest = useRef({ onSceneRestored, onSceneChange, onApiReady, onSave });
  latest.current = { onSceneRestored, onSceneChange, onApiReady, onSave };
  const container = useRef<HTMLDivElement | null>(null);
  // Excalidraw takes Cmd/Ctrl+S on its container (onKeyDown): its save to the
  // file it opened, with Shift its Save As to disk, and in its text editor
  // the browser's Save Page goes on. The wrapper takes the chord first.
  const [keys] = useState(() => saveHandlers(() => latest.current.onSave?.()));

  const handleApi = useCallback((api: ExcalidrawImperativeAPI) => {
    latest.current.onApiReady?.(canvasHandle(api, () => container.current));
  }, []);
  useEffect(() => () => latest.current.onApiReady?.(undefined), []);

  // Excalidraw suppresses onChange while isLoading. Its first update
  // publishes the restored scene, including repaired bindings and defaults.
  const restored = useRef(false);
  const handleChange = useCallback<NonNullable<ExcalidrawProps['onChange']>>((elements, appState, files) => {
    if (!restored.current) {
      restored.current = true;
      latest.current.onSceneRestored(elements);
      return;
    }
    latest.current.onSceneChange(elements, appState as unknown as Record<string, unknown>, files as unknown as Record<string, unknown>);
  }, []);

  return (
    <div
      className="whiteboard-excalidraw"
      data-board-key={boardKey}
      data-view-only={viewOnly || undefined}
      ref={container}
      onKeyDownCapture={keys.capture}
    >
      <Suspense
        fallback={
          <div className="whiteboard-empty">
            <LoadingState>{t('whiteboard.status.loading')}</LoadingState>
          </div>
        }
      >
        <LazyExcalidraw
          initialData={initial}
          theme={theme}
          langCode={EXCALIDRAW_LANG[locale]}
          aiEnabled={false}
          viewModeEnabled={viewOnly}
          handleKeyboardGlobally={false}
          UIOptions={EXCALIDRAW_UI_OPTIONS}
          excalidrawAPI={handleApi}
          onChange={handleChange}
        />
      </Suspense>
    </div>
  );
});
