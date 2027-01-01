// Desktop shell contribution for layout inspection: opens the opt-in launch
// pipe delegation, binds the inspection IPC endpoints, revokes the active grant
// on hide/minimize, power events, hub switch, remote disconnect/revocation or
// window loss, and permanently stops on quit, explicit stop, or pipe close.
import type { BrowserWindow, WebContents } from 'electron';
import type { CapturePlan } from '@workspace/desktop-contract';
import type { DesktopPlugin, DesktopPluginHost } from '../../../desktop/src/pluginHost';
import { desktopEndpoints } from './contract';
import { launchLayout, type InspectionBinding } from './delegation';
import { en } from './i18n/en';
import { zhCN } from './i18n/zh-CN';

type LayoutChannel = NonNullable<ReturnType<typeof launchLayout>>;

export function installInspectionDesktop(
  host: DesktopPluginHost,
  createChannel: (args: readonly string[], audit: (message: string) => void) => LayoutChannel | undefined = launchLayout,
): () => void {
  const channel = createChannel(host.args, (message) => host.audit('shell:layout', message));
  const ipc = host.ipc(desktopEndpoints);
  const t = host.localize({ en, 'zh-CN': zhCN });
  let bound: { win: BrowserWindow; contents: WebContents; onGone: () => void; detach: () => void } | undefined;
  let activeBinding: InspectionBinding | undefined;

  ipc.handle('offer', (ctx) => {
    const win = host.mainWindow();
    if (!channel || !win || win.isDestroyed() || win.webContents !== ctx.sender) return false;
    const paired = ctx.mode === 'remote';
    const hub = host.mainHubId();
    const remote = paired ? host.remoteSessionAlive(hub) : undefined;
    if (paired && !remote) return false;
    const contents = win.webContents;
    const frame = contents.mainFrame;
    const binding: InspectionBinding = {
      kind: paired ? 'paired' : 'local',
      current: () =>
        !host.isQuitting() &&
        !host.isSwitchingMainWindow() &&
        host.mainWindow() === win &&
        !win.isDestroyed() &&
        !contents.isDestroyed() &&
        contents.mainFrame === frame &&
        host.mainHubId() === hub &&
        (!remote || remote()),
      capture: (plan: CapturePlan) => host.captureWindow(win, plan),
    };
    if (!channel.session.offer(binding)) return false;
    activeBinding = binding;
    if (bound?.contents !== contents) {
      bound?.detach();
      const onNavigation = (details: { isMainFrame: boolean }) => {
        if (details.isMainFrame) onGone();
      };
      const onHide = () => {
        if (channel.session.bound) channel.session.revoke();
      };
      const onGone = () => {
        if (channel.session.bound) channel.session.revoke();
        if (activeBinding) channel.session.unoffer(activeBinding);
        detach();
      };
      const detach = () => {
        if (bound?.contents === contents) bound = undefined;
        channel.session.signal.removeEventListener('abort', detach);
        if (!contents.isDestroyed()) {
          contents.off('destroyed', onGone);
          contents.off('render-process-gone', onGone);
          contents.off('did-start-navigation', onNavigation);
        }
        if (!win.isDestroyed()) {
          win.off('hide', onHide);
          win.off('minimize', onHide);
        }
      };
      bound = { win, contents, onGone, detach };
      contents.once('destroyed', onGone);
      contents.once('render-process-gone', onGone);
      contents.on('did-start-navigation', onNavigation);
      win.on('hide', onHide);
      win.on('minimize', onHide);
      channel.session.signal.addEventListener('abort', detach, { once: true });
    }
    return bound?.contents === contents;
  });

  ipc.handle('allow', (ctx, scope) => {
    const win = host.mainWindow();
    if (!channel || !win || win.isDestroyed() || ctx.sender !== bound?.contents) return { ok: false };
    const paired = ctx.mode === 'remote';
    return channel.session.allow(async (signal) => {
      const target = t(paired ? 'inspection.pairedTarget' : 'inspection.localTarget', {
        hub: host.mainHubId(),
        machine: scope.machine,
        workspace: scope.workspace,
      });
      const { response } = await host.showMessageBox(win, {
        signal,
        type: 'warning',
        buttons: [t('inspection.allow'), host.translateCore('dialog.cancel')],
        defaultId: 1,
        cancelId: 1,
        message: t('inspection.title'),
        detail: t('inspection.detail') + '\n\n' + target,
      });
      return response === 0 && !signal.aborted && host.mainWindow() === win && !win.isDestroyed();
    });
  });

  ipc.handle('next', (ctx, { grant, reply }) => (ctx.sender === bound?.contents ? (channel?.session.next(grant, reply) ?? null) : null));
  ipc.on('revoke', (ctx, grant) => {
    if (ctx.sender === bound?.contents) channel?.session.revokeToken(grant);
  });
  ipc.on('stop', (ctx) => {
    if (ctx.sender === bound?.contents) channel?.session.stop();
  });

  const disposers: Array<() => void> = [];
  if (channel) {
    disposers.push(
      host.onQuit(() => channel.close()),
      host.onPowerEvent(() => {
        if (channel.session.bound) channel.session.revoke();
      }),
      host.onMainHubSwitch(() => {
        if (channel.session.bound) channel.session.revoke();
      }),
      host.onRemoteHubEnd((hubId) => {
        if (host.mainHubId() === hubId && channel.session.bound) channel.session.revoke();
      }),
      host.onMainWindowClosing((win) => {
        if (bound?.win === win) bound.onGone();
      }),
    );
  }

  return () => {
    for (const off of disposers.splice(0)) off();
    bound?.detach();
    channel?.close();
  };
}

export const desktopPlugin: DesktopPlugin = {
  id: 'inspection',
  install: (host) => installInspectionDesktop(host),
};
