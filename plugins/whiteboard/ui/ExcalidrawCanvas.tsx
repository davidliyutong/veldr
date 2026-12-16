// Isolated Excalidraw canvas wrapper: configures window.EXCALIDRAW_ASSET_PATH
// to our local bundled assets BEFORE dynamically importing @excalidraw/excalidraw,
// ensuring zero external CDN requests offline/in desktop and keeping vendor code
// in its own chunk (no bloated vendor source maps in the embedded hub binary).
import { lazy, Suspense, useCallback, useRef, useState } from 'react';
import type { ExcalidrawImperativeAPI, ExcalidrawInitialDataState, ExcalidrawProps } from '@excalidraw/excalidraw/types';
import type { ThemeKind } from '@host/appearance';
import { locale, t, type Locale } from '@host/i18n';
import { saveHandlers } from '@host/saveKey';
import { LoadingState } from '@workspace/ui/States';
import { ensureExcalidrawAssetPath } from './excalidrawAssets';
import type { WhiteboardData } from './scene';

const LazyExcalidraw = lazy(async () => {
  ensureExcalidrawAssetPath();
  await import('@excalidraw/excalidraw/index.css');
  const mod = await import('@excalidraw/excalidraw');
  return { default: mod.Excalidraw };
});

/** Excalidraw's language for each of the UI's (0.18 has zh-CN, zh-TW,
 * zh-HK and others; en is its default). Its locales are chunks of its own
 * bundle, served with the app's code: nothing is fetched elsewhere. The
 * strings its zh-CN lacks the build fills in (excalidrawPatch.ts). */
const EXCALIDRAW_LANG: Record<Locale, string> = { en: 'en', 'zh-CN': 'zh-CN' };

export interface ExcalidrawCanvasHandle {
  updateScene(scene: { elements?: unknown[]; appState?: Record<string, unknown> }): void;
  addFiles(files: unknown[]): void;
}

export interface ExcalidrawCanvasProps {
  /** Remount key when switching boardId or reloading cleanly. */
  boardKey: string;
  initialData: WhiteboardData;
  theme: ThemeKind;
  onSceneRestored: ExcalidrawCanvasProps['onSceneChange'];
  onSceneChange(elements: readonly unknown[], appState: Record<string, unknown>, files: Record<string, unknown>): void;
  onApiReady?(api: ExcalidrawCanvasHandle): void;
  /** The save chord (Cmd/Ctrl+S, with Shift too) pressed in the editor: the
   * board's save to the hub, never Excalidraw's to a file nor the browser's
   * Save Page. */
  onSave?(): Promise<unknown> | void;
}

export function ExcalidrawCanvas({
  boardKey,
  initialData,
  theme,
  onSceneRestored,
  onSceneChange,
  onApiReady,
  onSave,
}: ExcalidrawCanvasProps) {
  const initial: ExcalidrawInitialDataState = {
    elements: (initialData.elements ?? []) as ExcalidrawInitialDataState['elements'],
    appState: {
      ...(initialData.appState ?? {}),
      theme,
    } as ExcalidrawInitialDataState['appState'],
    files: (initialData.files ?? {}) as ExcalidrawInitialDataState['files'],
  };

  // Excalidraw is a React.memo comparing its props (but initialData and
  // UIOptions) by identity, and its editor calls onChange from
  // componentDidUpdate on every update. A callback of a new identity on each
  // render would update the editor whenever the pane renders, whose onChange
  // sets the pane's state and renders it again: a loop (React error #185).
  // The callbacks it gets keep their identity and call the latest props.
  const latest = useRef({ onSceneRestored, onSceneChange, onApiReady, onSave });
  latest.current = { onSceneRestored, onSceneChange, onApiReady, onSave };
  // Excalidraw takes Cmd/Ctrl+S on its container (onKeyDown): its save to the
  // file it opened, with Shift its Save As to disk, and in its text editor
  // the browser's Save Page goes on. The wrapper takes the chord first.
  const [keys] = useState(() => saveHandlers(() => latest.current.onSave?.()));

  const handleApi = useCallback((api: ExcalidrawImperativeAPI) => {
    latest.current.onApiReady?.({
      updateScene: (scene) => {
        api.updateScene(scene as Parameters<ExcalidrawImperativeAPI['updateScene']>[0]);
      },
      addFiles: (files) => {
        if (files.length > 0) api.addFiles(files as Parameters<ExcalidrawImperativeAPI['addFiles']>[0]);
      },
    });
  }, []);

  // Excalidraw suppresses onChange while isLoading. Its first update
  // publishes the restored scene, including repaired bindings and defaults.
  const restored = useRef(false);
  const handleChange = useCallback<NonNullable<ExcalidrawProps['onChange']>>((elements, appState, files) => {
    const notify = restored.current ? latest.current.onSceneChange : latest.current.onSceneRestored;
    restored.current = true;
    notify(elements, appState as unknown as Record<string, unknown>, files as unknown as Record<string, unknown>);
  }, []);

  return (
    <div className="whiteboard-excalidraw" data-board-key={boardKey} onKeyDownCapture={keys.capture}>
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
          handleKeyboardGlobally={false}
          UIOptions={{
            canvasActions: {
              // Boards are saved to the hub (onSave); Excalidraw's own save
              // writes the file it opened.
              saveToActiveFile: false,
              toggleTheme: false,
              saveAsImage: true,
              loadScene: true,
              export: { saveFileToDisk: true },
              clearCanvas: true,
            },
          }}
          excalidrawAPI={handleApi}
          onChange={handleChange}
        />
      </Suspense>
    </div>
  );
}
