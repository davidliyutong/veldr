// macOS: the panel shown over System Settings with the programs to drag into
// a permission's list. It floats and never takes the focus: a drag out of the
// main window would bring that window in front of the list it is meant for.
import { app, BrowserWindow, screen } from 'electron';
import { basename, join } from 'node:path';
import { GRANT_CLOSE, GRANT_DRAG, GRANT_WIDTH, grantHeight, grantPageUrl } from '../grantPage';
import type { Permission } from '../privacy';
import { localeFor, translateFor, viewBackground } from './prefs';
import type { MainState } from './state';

const MARGIN = 24;
let close: (() => void) | undefined;

/** Shows the panel, in place of an earlier one, until it is closed or the
 * user comes back to the main window. */
export async function showGrantPanel(state: MainState, permission: Permission, paths: readonly string[]): Promise<void> {
  const main = state.mainWindow;
  if (!main || main.isDestroyed()) return;
  const programs = await Promise.all(paths.map(async (file) => ({ file, icon: await app.getFileIcon(file, { size: 'normal' }) })));
  if (main.isDestroyed()) return;
  close?.();

  const { workArea } = screen.getDisplayMatching(main.getBounds());
  const height = grantHeight(programs.length);
  const win = new BrowserWindow({
    type: 'panel',
    show: false,
    frame: false,
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    focusable: false,
    acceptFirstMouse: true,
    alwaysOnTop: true,
    width: GRANT_WIDTH,
    height,
    x: Math.round(workArea.x + (workArea.width - GRANT_WIDTH) / 2),
    y: workArea.y + workArea.height - height - MARGIN,
    backgroundColor: viewBackground(),
    webPreferences: {
      preload: join(__dirname, 'grant.cjs'),
      partition: 'grant-panel',
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  // Over a full-screen space too, where System Settings may open.
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });

  const end = () => {
    if (!win.isDestroyed()) win.destroy();
  };
  close = end;
  main.on('focus', end);
  main.on('closed', end);
  win.once('closed', () => {
    if (close === end) close = undefined;
    if (main.isDestroyed()) return;
    main.off('focus', end);
    main.off('closed', end);
  });

  const { ipc } = win.webContents;
  ipc.on(GRANT_CLOSE, end);
  ipc.on(GRANT_DRAG, (event, index: unknown) => {
    const program = programs.find((_, i) => i === index);
    if (program) event.sender.startDrag(program);
  });
  win.once('ready-to-show', () => win.showInactive());
  await win.loadURL(
    grantPageUrl({
      lang: localeFor(state),
      title: translateFor(state, `desktop.grant.${permission}`),
      close: translateFor(state, 'desktop.grant.close'),
      programs: programs.map(({ file, icon }) => ({ name: basename(file), icon: icon.toDataURL() })),
    }),
  );
}
