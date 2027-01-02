import { useHubPlugins, activation } from './hubPlugins';
import * as z from 'zod/mini';
import type { UiCapabilities } from '@workspace/hub-contract/plugins';

const positive = z.int().check(z.positive());
const localized = z.object({ en: z.string(), 'zh-CN': z.optional(z.string()) });
const panelIconSchema = z.object({
  name: z.string(),
  size: positive,
  node: z.array(z.tuple([z.string(), z.record(z.string(), z.string())])),
  aliases: z.optional(z.array(z.string())),
});
const schema = z.object({
  packages: z.optional(
    z.array(
      z.object({
        id: z.string().check(z.regex(/^[a-z][a-z0-9]{0,63}$/)),
        digest: z.string().check(z.regex(/^[0-9a-f]{64}$/)),
        title: z.optional(localized),
        description: z.optional(localized),
        version: z.string(),
        requires: z.optional(z.array(z.string())),
        workbench: z.optional(
          z.object({
            shipped: z.boolean(),
            order: z.optional(z.int()),
            uiRequires: z.optional(z.array(z.string())),
            imports: z.array(z.string()),
            manifestImports: z.optional(z.array(z.string())),
            mode: z.optional(z.enum(['startup', 'resident', 'settings', 'lazy'])),
            panel: z.optional(z.string()),
            panelIcon: z.optional(panelIconSchema),
            panelLabel: z.optional(localized),
            editorExtensions: z.optional(z.array(z.string())),
          }),
        ),
        commands: z.array(z.object({ id: z.string(), title: localized })),
        ui: z.boolean(),
        extension: z.boolean(),
        workspace: z.boolean(),
        toggle: z.nullable(z.string()),
      }),
    ),
  ),
  bootId: z.string().check(z.minLength(1)),
  revision: positive,
  available: z.record(z.string(), positive),
}) satisfies z.ZodMiniType<UiCapabilities>;

export const uiAvailable = (id: string) => !!activation(id);
export const useUiAvailable = (id: string) => useHubPlugins((s) => !!activation(id, s));

export function uiFeed() {
  const controller = new AbortController();
  const receive = (raw: unknown) => {
    if (controller.signal.aborted) return;
    const next = schema.safeParse(raw).data;
    const prev = useHubPlugins.getState().local;
    if (!next || (prev && (prev.bootId !== next.bootId || prev.revision >= next.revision))) return;
    useHubPlugins.setState({ local: next });
  };
  // Each /api/ui/ws open also carries the snapshot, even if this read fails.
  void fetch('/api/ui/capabilities', { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]), cache: 'no-store' })
    .then(async (r) => {
      if (r.ok) receive(await r.json());
    })
    .catch(() => {});
  return {
    receive,
    close() {
      controller.abort();
      useHubPlugins.setState({ local: undefined });
    },
  };
}
