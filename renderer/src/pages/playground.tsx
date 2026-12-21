// Standalone development fixtures. No connection, user state or live commands.
import { useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Copy, RefreshCw } from 'lucide-react';
import { ToolCallView } from '@workspace/session-views/conversation/ToolCall';
import { Markdown } from '@workspace/session-views/markdown/Markdown';
import samples from './playgroundFixtures.json';
import { sampleCommand } from '../../../scripts/lib/playgroundSample.mjs';
import { setLocale, t, type MessageKey } from '../i18n';
import { Select, ActionBar, PanelHeader, EmptyState, ErrorState, Tooltip, disabledTriggerProps } from '@workspace/ui';
import { BarChart } from '@workspace/ui/Chart';
import { ContentHints } from '@workspace/ui/ContentHints';
import { ContextMenu } from '@workspace/ui/Menu';
import '@workspace/ui/tokens.css';
import '../styles/index.css';
import '@workspace/session-views/conversation/conversation.css';

const params = new URLSearchParams(location.search);
const preset = samples.fixtures.find((f) => f.id === params.get('case')) ?? samples.fixtures[1];
if (params.has('lab')) {
  for (const name of ['density', 'theme', 'locale'] as const) if (!params.has(name)) params.set(name, preset[name]);
}
function panelWidth(value: string | null) {
  const width = Number(value);
  return Number.isFinite(width) && width >= 16 && width <= 4096 ? width : undefined;
}
setLocale(params.get('locale') === 'zh-CN' ? 'zh-CN' : 'en');
const doc = document.documentElement;
doc.dataset.theme = params.get('theme') === 'light' ? 'light' : 'dark';
doc.dataset.motion = params.get('motion') === 'full' ? 'full' : 'reduced';
doc.dataset.density = params.get('density') === 'comfortable' ? 'comfortable' : 'compact';
const scene = params.get('scene') ?? 'command';
const command = sampleCommand(scene);
const columns = Array.from({ length: 22 }, (_, i) => 'field' + i);
const table = [columns.join('|'), columns.map(() => '---').join('|'), columns.join('|')].join('\n');

const items = [
  { id: 'copy', label: t('conversation.tool.copyCommand'), icon: Copy, onPress: () => void navigator.clipboard.writeText(command) },
  { id: 'retry', label: t('ui.retry'), icon: RefreshCw, onPress: () => location.reload() },
];
function ChartSample() {
  const [active, select] = useState<number>();
  const labels = ['TypeScript · 1,000,000', 'Objective-C++'.repeat(6) + ' · 1', 'Python · 0'];
  return (
    <div style={{ overflowWrap: 'anywhere' }}>
      <BarChart
        className="playground-chart"
        label={t('conversation.notice.command')}
        labels={labels}
        max={1000000}
        layers={[{ key: 'sample', color: 'var(--accent)', values: [1000000, 1, 0] }]}
        active={active}
        select={select}
      />
      <div data-sample-label="">{labels[active ?? 0]}</div>
    </div>
  );
}

function Playground() {
  const ref = useRef<HTMLDivElement>(null);
  const title = t('conversation.notice.command');
  return (
    <main style={{ display: 'grid', gridTemplateColumns: 'minmax(0,1fr)', placeItems: 'center', height: '100%', overflow: 'auto' }}>
      <div
        data-scene={scene}
        style={{
          resize: 'horizontal',
          paddingBottom: 20,
          overflow: 'auto',
          maxWidth: '100%',
          width: panelWidth(params.get('width')) ?? 560,
        }}
      >
        {scene === 'table' ? (
          <Markdown text={table + '\n\n[docs](https://example.invalid/' + 'section/'.repeat(12) + ')'} variant="compact" />
        ) : scene === 'shortcut' ? (
          <Tooltip content={title} shortcut={'Ctrl+Shift+ArrowRight '.repeat(5).trim()} disabledReason="offline">
            <button type="button" {...disabledTriggerProps('offline')}>
              {title}
            </button>
          </Tooltip>
        ) : scene === 'chart' ? (
          <ChartSample />
        ) : scene === 'header' ? (
          <PanelHeader title={title.repeat(15)} actions={items} menu={() => items.map((i) => ({ label: i.label, run: i.onPress }))} />
        ) : scene === 'actions' || scene === 'menu' ? (
          <ActionBar label={title} items={items} more={() => items.map((i) => ({ label: i.label, run: i.onPress }))} />
        ) : scene === 'empty' ? (
          <EmptyState>{t('sidebar.noMachines')}</EmptyState>
        ) : scene === 'error' ? (
          <ErrorState onRetry={() => location.reload()}>{t('backend.machine_offline')}</ErrorState>
        ) : (
          <ContentHints container={ref}>
            <div ref={ref} className="conv">
              <div className="conv-list" style={{ width: '100%' }}>
                <ToolCallView
                  item={{
                    id: 'tool:sample',
                    kind: 'tool',
                    title,
                    toolKind: 'execute',
                    status: scene === 'failed' ? 'failed' : 'pending',
                    content: [],
                    locations: [],
                    rawInput: { command },
                  }}
                  ctx={{ agent: 'Demo' }}
                />
              </div>
            </div>
          </ContentHints>
        )}
      </div>
      <ContextMenu />
    </main>
  );
}
// Keep the controls outside the sample viewport so Tab order, clipping and
// overlays in a frame match the separately replayable automated scene.
function Lab() {
  const zoom = [1, 1.25, 1.5].find((z) => z === Number(params.get('zoom'))) ?? preset.zoom;
  const selected = samples.scenes.includes(scene) ? scene : 'command';
  const split = params.get('layout') === 'split';
  const [copy, setCopy] = useState<MessageKey>('playground.copy');
  const choose = (key: string, value: string) => {
    const next = new URL(location.href);
    next.searchParams.set(key, value);
    if (key === 'case') {
      const fixture = samples.fixtures.find((f) => f.id === value)!;
      for (const name of ['zoom', 'density', 'theme', 'locale'] as const) next.searchParams.set(name, String(fixture[name]));
    }
    location.replace(next);
  };
  const field = (name: string, label: MessageKey, value: string, options: string[], prefix: string, labels?: string[]) => (
    <div style={{ display: 'grid', gap: 4 }}>
      <span className="muted small">{t(label)}</span>
      <Select
        aria-label={t(label)}
        value={value}
        items={options.map((v, i) => ({ value: v, label: labels?.[i] ?? t((prefix + '.' + v) as MessageKey) }))}
        onChange={(v) => choose(name, v)}
      />
    </div>
  );
  const query = new URLSearchParams({
    scene: selected,
    locale: params.get('locale') === 'zh-CN' ? 'zh-CN' : 'en',
    theme: doc.dataset.theme!,
    density: doc.dataset.density!,
    motion: doc.dataset.motion!,
  });
  if (selected === 'menu' || selected === 'chart') query.set('width', selected === 'menu' ? '174' : '210');
  const frameSource = (i: number) => {
    const frame = new URLSearchParams(query);
    const width = panelWidth(params.get('panel' + i));
    if (width) frame.set('width', String(width));
    return 'playground.html?' + frame.toString();
  };
  const copyLink = async () => {
    try {
      const url = new URL(location.pathname, location.origin);
      url.search = new URLSearchParams({
        ...Object.fromEntries(query),
        lab: '1',
        case: preset.id,
        zoom: String(zoom),
        layout: split ? 'split' : 'single',
      }).toString();
      document.querySelectorAll('iframe').forEach((frame, i) => {
        const panel = frame.contentDocument?.querySelector<HTMLElement>('[data-scene]');
        if (panel) url.searchParams.set('panel' + i, String(panel.getBoundingClientRect().width));
      });
      await navigator.clipboard.writeText(url.href);
      setCopy('playground.copied');
    } catch {
      setCopy('playground.failedCopy');
    }
  };
  const width = Math.floor(preset.width / zoom),
    height = Math.floor(preset.height / zoom);
  return (
    <main style={{ display: 'grid', height: '100%', gridTemplateRows: 'auto minmax(0,1fr)' }}>
      <section className="ui-flow" style={{ padding: 16, gap: 12, alignItems: 'end' }}>
        {field('scene', 'playground.scene', selected, samples.scenes, 'playground')}
        {field(
          'case',
          'playground.viewport',
          preset.id,
          samples.fixtures.map((f) => f.id),
          '',
          samples.fixtures.map((f) => f.width + ' × ' + f.height),
        )}
        {field('layout', 'playground.layout', split ? 'split' : 'single', ['single', 'split'], 'playground')}
        {field('locale', 'settings.appearance.language', query.get('locale')!, ['en', 'zh-CN'], 'settings.appearance.language')}
        {field('theme', 'settings.appearance.theme', doc.dataset.theme!, ['light', 'dark'], 'settings.appearance.theme')}
        {field('density', 'settings.appearance.density', doc.dataset.density!, ['compact', 'comfortable'], 'settings.appearance.density')}
        {field('zoom', 'settings.window.zoom', String(zoom), ['1', '1.25', '1.5'], '', ['100%', '125%', '150%'])}
        {field('motion', 'settings.appearance.motion', doc.dataset.motion!, ['reduced', 'full'], 'settings.appearance.motion')}
        <button className="btn" type="button" onClick={() => void copyLink()}>
          {t(copy)}
        </button>
      </section>
      <section style={{ overflow: 'auto', padding: 12 }}>
        <div style={{ width: preset.width, height: preset.height, overflow: 'hidden' }}>
          <div
            style={{
              display: 'grid',
              width,
              height,
              transform: 'scale(' + zoom + ')',
              transformOrigin: 'top left',
              gridTemplateColumns: split ? '1fr 1fr' : '1fr',
            }}
          >
            {Array.from({ length: split ? 2 : 1 }, (_, i) => (
              <iframe
                key={i}
                aria-label={t('playground.scene') + ' ' + (i + 1)}
                style={{ width: '100%', height: '100%', minWidth: 0, border: 0, outline: '1px solid currentColor' }}
                src={frameSource(i)}
              />
            ))}
          </div>
        </div>
      </section>
    </main>
  );
}

createRoot(document.getElementById('root')!).render(params.has('lab') ? <Lab /> : <Playground />);
