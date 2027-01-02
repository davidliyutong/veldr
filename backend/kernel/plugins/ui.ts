import { isDeepStrictEqual } from 'node:util';
import { requirements, uiRequirements } from '#shared/plugins/dependencies.ts';
import type { Distribution } from '#shared/plugins/archive.ts';
import {
  inDependencyOrder,
  type PluginsDocument,
  type UiCapabilities,
  type LocalPackage,
} from '../../../packages/hub-contract/src/plugins.ts';
import { enableSetting } from '../config/toggles.ts';
import type { Settings } from '../config/settings/index.ts';
import type { Pages } from '../pages.ts';
import { routeMeta, type Http } from '../http/app.ts';

export type UiSources = ReadonlyMap<string, { id: string; when: string }>;

/** This view is served by the window's local hub. Never expose the backend
 * document, model setting, or restart request through a UI channel. */
export function projectUi(
  sources: () => UiSources,
  settings: Settings,
  pages: Pages,
  distribution: (id: string) => Distribution | undefined,
) {
  let view: UiCapabilities;
  function update(document: PluginsDocument) {
    const available: Record<string, number> = {};
    for (const [key, { id, when }] of sources()) {
      const state = document.plugins.find((p) => p.id === id)?.state;
      if (state?.kind === 'active' && settings.lookup(when) && settings.get(when)) available[key] = state.activation.seq;
    }
    const visible: LocalPackage[] = [];
    for (const { id } of document.plugins) {
      const pack = distribution(id);
      if (!pack || !(pack.modules.ui || pack.modules.extension)) continue;
      const { manifest, digest } = pack;
      const requires = Object.keys(requirements(manifest)).filter((key) => {
        const provider = distribution(key);
        return provider?.modules.ui || provider?.modules.extension;
      });
      visible.push({
        id,
        digest,
        version: manifest.version,
        ...(requires.length && { requires }),
        ...(manifest.api && {
          workbench: {
            shipped: !!pack.shipped,
            order: manifest.order,
            uiRequires: uiRequirements(manifest),
            imports: manifest.imports ?? [],
            ...(manifest.manifestImports !== undefined && { manifestImports: manifest.manifestImports }),
            mode: manifest.ui,
            panel: manifest.panel,
            ...(manifest.panelIcon && { panelIcon: manifest.panelIcon }),
            ...(manifest.panelLabel && { panelLabel: manifest.panelLabel }),
            editorExtensions: manifest.editorExtensions,
          },
        }),
        title: manifest.title,
        ...(manifest.description && { description: manifest.description }),
        commands: manifest.contributes?.commands ?? [],
        ui: !!pack.modules.ui,
        extension: !!pack.modules.extension,
        workspace: !!pack.modules.hub,
        toggle: pack.modules.hub ? (enableSetting({ id, toggle: manifest.hub?.toggle }) ?? null) : null,
      });
    }
    // UI dependencies may be optional service bindings in the hub.
    const packages = inDependencyOrder(visible, (p) => p.requires ?? []);
    if (view && isDeepStrictEqual(view.available, available) && isDeepStrictEqual(view.packages ?? [], packages)) return;
    view = { bootId: document.bootId, revision: (view?.revision ?? 0) + 1, available, ...(packages.length && { packages }) };
    pages.broadcast({ t: 'ui.capabilities', ...view });
  }
  function serve(http: Http, read: () => PluginsDocument) {
    pages.declareOutbound('ui.capabilities', 'ui');
    update(read());
    pages.onOpen((page) => page.send({ t: 'ui.capabilities', ...view }));
    http.app.get('/api/ui/capabilities', routeMeta({ operation: 'hub', owner: 'ui' }), (c) => c.json(view));
    http.app.get('/api/ui/extensions/:id/:digest/:side', routeMeta({ operation: 'hub', owner: 'ui' }), (c) => {
      const { id, digest, side } = c.req.param();
      if (!c.env.desktop || !view.packages?.some((p) => p.id === id && p.digest === digest)) return c.notFound();
      const module = (side === 'ui' || side === 'extension' || side === 'desktop') && distribution(id)?.modules[side];
      if (!module) return c.notFound();
      return new Response(module as Uint8Array<ArrayBuffer>, {
        headers: { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store' },
      });
    });
    return settings.onChange(() => update(read()));
  }
  return { update, serve };
}
