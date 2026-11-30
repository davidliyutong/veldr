// Isolated Excalidraw canvas wrapper: configures window.EXCALIDRAW_ASSET_PATH
// to our local bundled assets BEFORE dynamically importing @excalidraw/excalidraw,
// ensuring zero external CDN requests offline/in desktop and keeping vendor code
// in its own chunk (no bloated vendor source maps in the embedded hub binary).
import { lazy, Suspense } from 'react';
import type { ExcalidrawImperativeAPI, ExcalidrawInitialDataState, ExcalidrawProps } from '@excalidraw/excalidraw/types';
import type { ThemeKind } from '../../appearance';
import { locale, t } from '../../i18n';
import { ensureExcalidrawAssetPath } from './excalidrawAssets';
import type { WhiteboardData } from './scene';

const LazyExcalidraw = lazy(async () => {
  ensureExcalidrawAssetPath();
  await import('@excalidraw/excalidraw/index.css');
  const mod = await import('@excalidraw/excalidraw');
  return { default: mod.Excalidraw };
});

export interface ExcalidrawCanvasHandle {
  updateScene(scene: { elements?: unknown[]; appState?: Record<string, unknown> }): void;
  addFiles(files: unknown[]): void;
}

export interface ExcalidrawCanvasProps {
  /** Remount key when switching boardId or reloading cleanly. */
  boardKey: string;
  initialData: WhiteboardData;
  theme: ThemeKind;
  readOnly: boolean;
  onSceneChange(elements: readonly unknown[], appState: Record<string, unknown>, files: Record<string, unknown>): void;
  onApiReady?(api: ExcalidrawCanvasHandle): void;
}

export function ExcalidrawCanvas({ boardKey, initialData, theme, readOnly, onSceneChange, onApiReady }: ExcalidrawCanvasProps) {
  const initial: ExcalidrawInitialDataState = {
    elements: (initialData.elements ?? []) as ExcalidrawInitialDataState['elements'],
    appState: {
      ...(initialData.appState ?? {}),
      theme,
    } as ExcalidrawInitialDataState['appState'],
    files: (initialData.files ?? {}) as ExcalidrawInitialDataState['files'],
  };

  const handleApi = (api: ExcalidrawImperativeAPI) => {
    onApiReady?.({
      updateScene: (scene) => {
        api.updateScene(scene as Parameters<ExcalidrawImperativeAPI['updateScene']>[0]);
      },
      addFiles: (files) => {
        if (files.length > 0) api.addFiles(files as Parameters<ExcalidrawImperativeAPI['addFiles']>[0]);
      },
    });
  };

  const handleChange: NonNullable<ExcalidrawProps['onChange']> = (elements, appState, files) => {
    onSceneChange(elements, appState as unknown as Record<string, unknown>, files as unknown as Record<string, unknown>);
  };

  return (
    <div className="whiteboard-excalidraw" data-board-key={boardKey}>
      <Suspense
        fallback={
          <div className="whiteboard-empty">
            <span className="whiteboard-empty-hint">{t('whiteboard.status.loading')}</span>
          </div>
        }
      >
        <LazyExcalidraw
          key={boardKey}
          initialData={initial}
          theme={theme}
          langCode={locale === 'zh-CN' ? 'zh-CN' : 'en'}
          viewModeEnabled={readOnly}
          aiEnabled={false}
          handleKeyboardGlobally={false}
          UIOptions={{
            canvasActions: {
              toggleTheme: false,
              saveAsImage: true,
              loadScene: !readOnly,
              export: { saveFileToDisk: true },
              clearCanvas: !readOnly,
            },
          }}
          excalidrawAPI={handleApi}
          onChange={handleChange}
        />
      </Suspense>
    </div>
  );
}
