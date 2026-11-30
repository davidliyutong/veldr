import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { App } from '../App.tsx';
import { MobileCloudClient } from '../auth/cloudClient.ts';
import { en } from '../i18n/en.ts';
import { setLocale, t } from '../i18n/index.ts';
import { zhCN } from '../i18n/zh-CN.ts';
import { useMobileStore } from '../state/mobileStore.ts';
import { MemoryIndexedDbDriver, MobileNamespaceStore } from '../storage/index.ts';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let mountedRoot: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  if (mountedRoot) {
    act(() => {
      mountedRoot!.unmount();
    });
    mountedRoot = null;
  }
  if (container) {
    container.remove();
    container = null;
  }
  setLocale('en');
});

describe('Mobile PWA i18n & Responsive UI Shell', () => {
  it('keeps EN and zh-CN translation tables strictly in sync with zero empty entries', () => {
    const enKeys = Object.keys(en).sort();
    const zhKeys = Object.keys(zhCN).sort();
    expect(zhKeys).toEqual(enKeys);
    for (const key of enKeys as Array<keyof typeof en>) {
      expect(en[key].trim().length).toBeGreaterThan(0);
      expect(zhCN[key].trim().length).toBeGreaterThan(0);
    }
  });

  it('renders Inbox, Chat, Terminal, Hubs tabs, UncertainBanner, and switches EN/zh-CN locale cleanly', async () => {
    const cloud = new MobileCloudClient({
      baseUrl: 'https://api.example.test',
      fetchImpl: async () => new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401 }),
    });
    const store = new MobileNamespaceStore(new MemoryIndexedDbDriver());

    useMobileStore.setState({
      locale: 'en',
      tab: 'inbox',
      account: { id: 'acc_1', email: 'dev@example.com', emailVerified: true, displayName: 'Dev' },
      activeHubId: 'hub_1',
      connectionStatus: 'connected',
      transportKind: 'rtc',
      noiseVerified: true,
      uncertainActions: [
        {
          id: 'u_1',
          kind: 'approval',
          targetId: 'ap_1',
          summary: 'Approve terraform apply',
          payload: { approvalId: 'ap_1', decision: 'approve' },
          sentAt: 1000,
          disconnectedAt: 1050,
        },
      ],
    });

    container = document.createElement('div');
    document.body.appendChild(container);
    mountedRoot = createRoot(container);

    await act(async () => {
      mountedRoot!.render(<App cloud={cloud} store={store} />);
    });

    // Uncertain outcome banner is rendered visibly with explicit controls (never auto-sent!)
    expect(container.textContent).toContain('Approve terraform apply');
    expect(container.textContent).toContain(t('status.noiseVerified'));

    // Navigate to Hubs tab and verify isolated namespace & QR pairing card render
    const navButtons = Array.from(container.querySelectorAll('.nav-item'));
    expect(navButtons.length).toBe(4);
    await act(async () => {
      (navButtons[3] as HTMLButtonElement).click();
    });
    expect(container.textContent).toContain(t('pair.title'));
    expect(container.textContent).toContain('acc_1 / hub_1');

    // Toggle language to zh-CN
    const langBtn = container.querySelector('.top-actions .icon-btn') as HTMLButtonElement;
    await act(async () => {
      langBtn.click();
    });
    expect(container.textContent).toContain('扫码配对');
    expect(container.textContent).toContain('断线前有 1 项操作的结果未知');
  });
});
