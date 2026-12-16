import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { App, type MobileAppProps } from '../App.tsx';
import { createFakeLink } from './fakeLink.ts';
import type { MobileOpsClient } from '../ops/index.ts';

export function appFixture() {
  let mounted: { container: HTMLDivElement; root: Root } | undefined;
  return {
    get container() {
      if (!mounted) throw Error('App is not mounted');
      return mounted.container;
    },
    async mount(props: MobileAppProps) {
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);
      mounted = { container, root };
      let opsClient!: MobileOpsClient;
      await act(async () => {
        root.render(
          <App
            {...props}
            onOpsClientReady={(client) => {
              opsClient = client;
              props.onOpsClientReady?.(client);
            }}
          />,
        );
      });
      return { container, opsClient };
    },
    unmount() {
      if (!mounted) return;
      const { root, container } = mounted;
      mounted = undefined;
      try {
        act(() => root.unmount());
      } finally {
        container.remove();
      }
    },
  };
}

export function attachFakeLink(ops: MobileOpsClient) {
  const fake = createFakeLink();
  act(() => ops.attachLink(fake.link));
  return fake;
}

export { fillInput as setInputValue } from '@workspace/ui/testing/input';
