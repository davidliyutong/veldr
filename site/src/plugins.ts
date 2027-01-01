import anchors from '../../spec/plugin-roots.json';
import {
  authenticateRegistry,
  verifyRoots,
  registryLimit,
  rootsLimit,
  type Trust,
  type Checkpoint,
} from '../../backend/shared/plugins/trust';
import { NAME } from '../../backend/shared/lib/brand';
import type { SiteEnv } from './worker';

import type { Registry } from '../../backend/shared/plugins/registry';
type Entry = Registry['plugins'][number];
interface Catalog {
  raw: ArrayBuffer;
  signature: ArrayBuffer;
  entries: Entry[];
  expires: number;
}
interface State {
  trust: Trust;
  rootsUntil: number;
  indexUntil: number;
  checkpoint?: Checkpoint;
  catalog?: Catalog;
}
const cache = new Map<string, State>();
const escape = (s: string) => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');

async function asset(repo: string, name: string, limit: number, send: typeof fetch) {
  const response = await send('https://github.com/' + repo + '/releases/latest/download/' + name, {
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok || Number(response.headers.get('content-length')) > limit || !response.body) throw Error('registry unavailable');
  const reader = response.body.getReader();
  const data = new Uint8Array(limit);
  let total = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return data.buffer.slice(0, total);
    if (total + value.length > limit) {
      await reader.cancel();
      throw Error('oversize asset');
    }
    data.set(value, total);
    total += value.length;
  }
}

async function roots(repo: string, anchor: unknown, send: typeof fetch) {
  const id = repo + '/' + JSON.stringify(anchor);
  let state = cache.get(id);
  if (!state) {
    const trust = await verifyRoots(anchor);
    state = cache.get(id) ?? { trust, rootsUntil: 0, indexUntil: 0 };
    cache.set(id, state);
  }
  if (state.rootsUntil > Date.now()) return state;
  try {
    const published = await asset(repo, 'roots.json', rootsLimit, send);
    const previous = state.trust;
    const next = await verifyRoots(JSON.parse(new TextDecoder().decode(published)), previous);
    if (previous === state.trust && next.root.version > previous.root.version) {
      state.trust = next;
      state.catalog = undefined;
      state.indexUntil = 0;
    }
    state.rootsUntil = Date.now() + 60000;
  } catch {
    // The deployed chain can revoke a release independently of GitHub.
    state.rootsUntil = Date.now() + 10000;
  }
  return state;
}
async function load(repo: string, state: State, send: typeof fetch) {
  const trust = state.trust;
  if (state.indexUntil <= Date.now()) {
    try {
      const [raw, signature] = await Promise.all([
        asset(repo, 'registry.json', registryLimit, send),
        asset(repo, 'registry.sig', 64, send),
      ]);
      const prior = state.checkpoint;
      const { doc, checkpoint, expires } = await authenticateRegistry(new Uint8Array(raw), new Uint8Array(signature), trust, prior);
      const entries = doc.plugins;
      if (expires <= Date.now() || entries.some((p) => !p.url.startsWith('https://github.com/' + repo + '/releases/download/')))
        throw Error('invalid index');
      if (state.trust === trust && state.checkpoint === prior) {
        state.checkpoint = checkpoint;
        state.catalog = { raw, signature, entries, expires };
        state.indexUntil = Math.min(Date.now() + 60000, expires);
      }
    } catch {
      /* Only an unexpired, verified snapshot may be served from cache. */
    }
  }
  if (state.catalog && state.catalog.expires > Date.now()) return state.catalog;
}

export async function pluginPage(request: Request, env: SiteEnv, send: typeof fetch = fetch, anchor: unknown = anchors) {
  if (!['GET', 'HEAD'].includes(request.method)) return new Response(null, { status: 405, headers: { Allow: 'GET, HEAD' } });
  const url = new URL(request.url);
  const repo = env.GITHUB_REPO;
  if (!repo || !/^[\w.-]+\/[\w.-]+$/.test(repo)) return new Response(null, { status: 503 });
  const path = url.pathname.slice('/plugins'.length);
  const state = await roots(repo, anchor, send).catch(() => undefined);
  if (!state) return new Response(null, { status: 503 });
  const serve = (body: string | ArrayBuffer, type: string, cached = false) =>
    new Response(request.method === 'HEAD' ? null : body, {
      headers: {
        'Content-Type': type,
        'Cache-Control': cached ? 'no-store' : 'public, max-age=60',
        'X-Registry-Cache': cached ? 'stale' : 'fresh',
      },
    });
  if (path === '/roots.json') return serve(JSON.stringify(state.trust.chain), 'application/json');
  const catalog = await load(repo, state, send);
  if (!catalog) return new Response(null, { status: 503 });
  const cached = state.indexUntil <= Date.now();
  if (path === '/registry.json') return serve(catalog.raw, 'application/json', cached);
  if (path === '/registry.sig') return serve(catalog.signature, 'application/octet-stream', cached);
  const download = path.match(/^\/([a-z][a-z0-9]*)\/download\/([\w.+-]+)$/);
  const missing = () => new Response(null, { status: 404 });
  if (download) {
    const entry = catalog.entries.find((p) => p.id === download[1] && p.version === download[2]);
    return entry ? Response.redirect(entry.url, 302) : missing();
  }
  const zh = request.headers.get('accept-language')?.startsWith('zh');
  const label = (p: Entry) => p.title?.[zh ? 'zh-CN' : 'en'] || p.title?.en || p.id;
  const detail = path.slice(1);
  const description = (p: Entry) => p.description?.[zh ? 'zh-CN' : 'en'] || p.description?.en || '';
  const category = url.searchParams.get('category') ?? '';
  const labels = zh
    ? { development: '开发工具', documents: '文档与创作', monitoring: '监控与统计', ai: '人工智能' }
    : { development: 'Development', documents: 'Documents', monitoring: 'Monitoring', ai: 'AI' };
  const filters = Object.entries(labels)
    .filter(([id]) => catalog.entries.some((p) => p.category === id))
    .map(([id, text]) => `<option value="${id}" ${id === category ? 'selected' : ''}>${text}</option>`)
    .join('');
  const query = url.searchParams.get('q')?.trim().toLowerCase() ?? '';
  const seen = new Set<string>();
  const entries = catalog.entries.filter((p) => {
    if (detail) return p.id === detail;
    if (seen.has(p.id)) return false;
    seen.add(p.id);
    return (!category || p.category === category) && (p.id + ' ' + label(p) + ' ' + description(p)).toLowerCase().includes(query);
  });
  if (detail && !entries.length) return missing();
  const title = zh ? '插件' : 'Plugins';
  const cards = entries
    .map(
      (p) => `<article><h2><a href="/plugins/${p.id}">${escape(label(p))}</a></h2>
    <p>${escape(description(p))}</p><p>${p.id} · v${p.version} · API ${escape(p.engines.host)} · ${Math.ceil(p.size / 1024)} KiB</p>
    ${detail ? `<code>SHA-256 ${escape(p.digest)}</code>` : ''}
    <a href="/plugins/${p.id}/download/${p.version}">${zh ? '下载' : 'Download'} ZIP</a>
    <a href="https://github.com/${repo}/tree/main/plugins/${p.id}">${zh ? '源码' : 'Source'}</a></article>`,
    )
    .join('');
  return serve(
    `<!doctype html><html lang="${zh ? 'zh-CN' : 'en'}"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${NAME} · ${title}</title><link rel="stylesheet" href="/plugins.css"><main>
    <nav><a href="/">${NAME}</a> / <a href="/plugins">${title}</a></nav>
    <h1>${detail || title}</h1>${cached ? '<p>' + (zh ? '正在显示缓存目录' : 'Showing cached catalog') + '</p>' : ''}
    <form action="/plugins"><input name="q" type="search" aria-label="${zh ? '搜索插件' : 'Search plugins'}" value="${escape(query)}"><select name="category" aria-label="${zh ? '分类' : 'Category'}"><option value="">${zh ? '全部分类' : 'All categories'}</option>${filters}</select><button>${zh ? '搜索' : 'Search'}</button></form>
    <section>${cards || (zh ? '没有匹配的插件' : 'No matching plugins')}</section></main></html>`,
    'text/html; charset=utf-8',
    cached,
  );
}
