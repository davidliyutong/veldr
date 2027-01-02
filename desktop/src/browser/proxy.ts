// @state browser-proxy | This computer's rules, and one listener per hub and node | a rule or its hub changes | rebuild listeners and the PAC script from the kept rules | a page waits for the routes before its first load, and a route never falls back to a direct connection | browser-proxy.json and loopback listeners
// Sends the hosts the user names through a node
// (docs/features/32-browser-and-ports.md, "Hosts through a node"). The rules
// belong to this computer, as the browser sessions they apply to do.
import { stat, readPrivateJson, write } from '../../../backend/shared/host/userfile';
import { ChannelStream } from '../../../backend/shared/proto/channelStream';
import type { ChannelClient, channelClient } from '../../../backend/shared/proto/hublink/bridge';
import {
  matchProxyRule,
  MAX_PROXY_RULES,
  proxyMatchers,
  proxyPattern,
  proxyRuleSchema,
  type ProxyRule,
  type ProxyRuleResult,
  type ProxyRuleSet,
} from '@workspace/desktop-contract/contract/proxyRules';
import { SocksTunnel } from './socksTunnel';

export const BROWSER_PROXY_FILE = 'browser-proxy.json';
/** Longer than the node takes to refuse (plugins/browser/protocol.ts connect). */
const CONNECT_MS = 25_000;
/** No listener: a connection that fails, where an empty result would go direct. */
const DEAD_END = 'SOCKS5 127.0.0.1:1';

export type ProxyConfig = { mode: 'system' } | { mode: 'pac_script'; pacScript: string };
export interface ProxiedSession {
  setProxy?(config: ProxyConfig): Promise<void>;
}

/** A PAC script with the meaning of matchProxyRule: routes[i] is rule i's.
 * Without it the system's own choice applies, as it was for http and https. */
export function pacScript(rules: readonly ProxyRule[], routes: readonly string[], system: { http: string; https: string }): string {
  return `var M=${JSON.stringify(proxyMatchers(rules))},R=${JSON.stringify(routes)},S=${JSON.stringify(system)};
function pad(s,n){while(s.length<n)s='0'+s;return s}
function bits(h){
  if(/^\\d{1,3}(\\.\\d{1,3}){3}$/.test(h))return h.split('.').map(function(n){return pad((+n).toString(2),8)}).join('');
  if(h.indexOf(':')<0)return '';
  var p=h.split('::'),a=p[0]?p[0].split(':'):[],b=p[1]?p[1].split(':'):[];
  while(p.length>1&&a.length+b.length<8)a.push('0');
  return a.concat(b).map(function(w){return pad(parseInt(w,16).toString(2),16)}).join('');
}
function starts(s,p){return s.lastIndexOf(p,0)===0}
function reserved(h,b){
  if(h==='localhost'||/\\.localhost$/.test(h))return true;
  return b.length===32?starts(b,'00000000')||starts(b,'01111111')||starts(b,'1010100111111110')
    :b.length===128&&(starts(b,pad('',127))||starts(b,'1111111010'));
}
function FindProxyForURL(url,host){
  var h=host.toLowerCase().replace(/^\\[|\\]$|\\.$/g,''),b=bits(h),i;
  if(reserved(h,b))return 'DIRECT';
  if(Object.prototype.hasOwnProperty.call(M.hosts,h))return R[M.hosts[h]];
  if(b){for(i=0;i<M.cidrs.length;i++)if(M.cidrs[i][0]===b.length&&starts(b,M.cidrs[i][1]))return R[M.cidrs[i][2]]}
  else for(i=0;i<M.suffixes.length;i++){var s=M.suffixes[i][0];if(h===s||h.slice(-s.length-1)==='.'+s)return R[M.suffixes[i][1]]}
  return /^(http|ws):/.test(url)?S.http:S.https;
}`;
}

type OpenChannel = (hubId: string, path: string, on: Parameters<typeof channelClient>[1]) => ChannelClient | Promise<ChannelClient>;

/** Opens a connection to host through a node, as a stream. */
export async function dialThroughNode(
  open: OpenChannel,
  target: { hubId: string; machine: string },
  host: string,
  port: number,
  signal: AbortSignal,
): Promise<ChannelStream> {
  const query = new URLSearchParams({ host, port: String(port) });
  const path = `/api/m/${encodeURIComponent(target.machine)}/p/browser/connect?${query}`;
  const opened = Promise.withResolvers<void>();
  opened.promise.catch(() => {});
  const abort = () => opened.reject(new Error('aborted'));
  signal.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(() => opened.reject(new Error('no answer in time')), CONNECT_MS);
  let channel: ChannelClient | undefined;
  const stream = new ChannelStream({ send: (d) => channel?.send(d), close: () => channel?.close() });
  stream.on('error', () => {});
  try {
    signal.throwIfAborted();
    const opening = Promise.resolve(
      open(target.hubId, path, {
        open: () => opened.resolve(),
        message: (d) => stream.receive(d),
        close: (_code, reason) => {
          opened.reject(new Error(reason || 'closed'));
          stream.channelClosed();
        },
      }),
    );
    void opening.then(
      (c) => {
        channel = c;
        if (stream.destroyed) c.close();
      },
      (e: unknown) => opened.reject(e),
    );
    await opened.promise;
    return stream;
  } catch (e) {
    stream.destroy();
    throw e;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', abort);
  }
}

export interface BrowserProxyOptions {
  /** browser-proxy.json; none keeps the rules in memory (tests). */
  path?: string;
  open: OpenChannel;
  /** The system's proxy for an address, as a PAC result (app.resolveProxy). */
  systemProxy(url: string): Promise<string>;
  /** Rules changed and were given to the sessions; `moved` tells the hosts
   * that now take another route. */
  onChange?(moved: (host: string) => boolean): void;
  log?(message: string): void;
}

const nodeKey = (r: Pick<ProxyRule, 'hubId' | 'machine'>) => `${r.hubId}\n${r.machine}`;

export class BrowserProxy {
  private rules: readonly ProxyRule[] = [];
  private readonly tunnels = new Map<string, SocksTunnel>();
  private readonly sessions = new Map<ProxiedSession, Promise<void>>();
  /** What sessions are given; undefined while none ever needed a proxy. */
  private config?: Promise<{ proxy: ProxyConfig; complete: boolean }>;
  private closed = false;

  constructor(private readonly o: BrowserProxyOptions) {
    try {
      this.rules = this.read();
    } catch (e) {
      o.log?.(`reading ${BROWSER_PROXY_FILE}: ${(e as Error).message}`);
    }
    if (this.active) this.config = this.build();
  }

  /** Whether any host goes through a node. */
  get active(): boolean {
    return this.rules.some((r) => r.enabled);
  }

  list(): ProxyRule[] {
    return this.rules.map((r) => ({ ...r }));
  }

  /** Gives a browser session the routes; its pages load after `ready`. */
  attach(session: ProxiedSession): void {
    if (!this.sessions.has(session)) this.sessions.set(session, this.apply(session, Promise.resolve()));
  }

  /** Settles once the session has the current routes, those of a change made
   * meanwhile included; undefined when it never needed any. Routes that could
   * not be given are tried once more, then it rejects. */
  ready(session: ProxiedSession): Promise<void> | undefined {
    return this.config && this.routed(session);
  }

  private async routed(session: ProxiedSession): Promise<void> {
    for (let retried = false; ;) {
      const applied = this.sessions.get(session);
      const latest = () => this.sessions.get(session) === applied;
      try {
        await applied;
        if (latest()) return;
      } catch (e) {
        if (!latest()) continue;
        if (retried || this.closed) throw e;
        retried = true;
        this.refresh();
      }
    }
  }

  set(hubId: string, rule: ProxyRuleSet): ProxyRuleResult {
    const pattern = proxyPattern(rule.pattern);
    if (!pattern) return { ok: false, error: 'invalid_pattern' };
    return this.change((rules) => {
      const next = { pattern, hubId, machine: rule.machine, enabled: rule.enabled };
      const at = rules.findIndex((r) => r.pattern === (rule.replaces ?? pattern));
      const kept = rules.filter((r, i) => i !== at && r.pattern !== pattern);
      return at < 0 ? [...kept, next] : kept.toSpliced(Math.min(at, kept.length), 0, next);
    });
  }

  enable(pattern: string, enabled: boolean): ProxyRuleResult {
    return this.change((rules) =>
      rules.some((r) => r.pattern === pattern) ? rules.map((r) => (r.pattern === pattern ? { ...r, enabled } : r)) : undefined,
    );
  }

  remove(pattern: string): ProxyRuleResult {
    return this.change((rules) => (rules.some((r) => r.pattern === pattern) ? rules.filter((r) => r.pattern !== pattern) : undefined));
  }

  /** Settles once no change is under way: whether every session has the routes. */
  async settled(): Promise<boolean> {
    for (;;) {
      const config = this.config;
      const applied = await Promise.allSettled(this.sessions.values());
      const complete = (await config)?.complete ?? true;
      if (config === this.config) return complete && applied.every((r) => r.status === 'fulfilled');
    }
  }

  /** A hub was unpaired: its nodes are out of reach for good. */
  forgetHub(hubId: string): void {
    if (this.rules.some((r) => r.hubId === hubId)) this.change((rules) => rules.filter((r) => r.hubId !== hubId));
  }

  close(): void {
    this.closed = true;
    for (const t of this.tunnels.values()) t.close();
    this.tunnels.clear();
  }

  private read(): readonly ProxyRule[] {
    if (!this.o.path) return this.rules;
    const raw = readPrivateJson(this.o.path);
    if (raw === undefined) return [];
    const list = (raw as { version?: unknown; rules?: unknown } | null)?.rules;
    if ((raw as { version?: unknown } | null)?.version !== 1 || !Array.isArray(list) || list.length > MAX_PROXY_RULES)
      throw new Error('not a list of proxy rules');
    const rules = new Map<string, ProxyRule>();
    for (const item of list) {
      const r = proxyRuleSchema.parse(item);
      const pattern = proxyPattern(r.pattern);
      if (!pattern) throw new Error('invalid pattern');
      rules.set(pattern, { ...r, pattern });
    }
    return [...rules.values()];
  }

  /** Reads the file again first: what a hand edit added is kept. */
  private change(edit: (rules: readonly ProxyRule[]) => readonly ProxyRule[] | undefined): ProxyRuleResult {
    let next: readonly ProxyRule[] | undefined;
    try {
      const expected = this.o.path ? stat(this.o.path) : undefined;
      next = edit(this.read());
      if (!next) return { ok: false, error: 'not_found' };
      if (next.length > MAX_PROXY_RULES) return { ok: false, error: 'too_many' };
      if (this.o.path) write(this.o.path, JSON.stringify({ version: 1, rules: next }, null, 2) + '\n', { private: true, expected });
    } catch (e) {
      this.o.log?.(`saving ${BROWSER_PROXY_FILE}: ${(e as Error).message}`);
      return { ok: false, error: 'save' };
    }
    const before = this.rules;
    this.rules = next;
    if (this.active || this.config) this.refresh();
    for (const t of this.tunnels.values()) t.recheck();
    // Told once the routes apply: a page that shows a rule as on may be
    // loaded again at once, and must not take the route it had.
    const route = (rules: readonly ProxyRule[], host: string) => {
      const rule = matchProxyRule(rules, host);
      return rule && nodeKey(rule);
    };
    void this.settled().then(() => this.o.onChange?.((host) => route(before, host) !== route(this.rules, host)));
    return { ok: true };
  }

  /** Gives every session the routes of the rules as they are. */
  private refresh(): void {
    const build = () => this.build();
    this.config = (this.config ?? Promise.resolve()).then(build, build);
    for (const [session, applied] of this.sessions) this.sessions.set(session, this.apply(session, applied));
  }

  private apply(session: ProxiedSession, after: Promise<void>): Promise<void> {
    const config = this.config;
    if (!config) return after;
    const applied = after
      .catch(() => {})
      .then(async () => {
        const { proxy, complete } = await config;
        await session.setProxy?.(proxy);
        if (!complete) throw new Error('a node has no listener');
      });
    applied.catch((e: unknown) => this.o.log?.(`applying the proxy rules: ${(e as Error).message}`));
    return applied;
  }

  /** Listens for every node a rule names, ends the others' listeners, and
   * gives the configuration that leads to them. Runs one at a time. */
  private async build(): Promise<{ proxy: ProxyConfig; complete: boolean }> {
    const rules = this.rules;
    const wanted = new Map(rules.filter((r) => r.enabled).map((r) => [nodeKey(r), r]));
    for (const [key, tunnel] of this.tunnels) {
      if (wanted.has(key)) continue;
      this.tunnels.delete(key);
      tunnel.close();
    }
    if (!wanted.size) return { proxy: { mode: 'system' }, complete: true };
    await Promise.all(
      [...wanted].map(async ([key, { hubId, machine }]) => {
        if (this.tunnels.has(key) || this.closed) return;
        try {
          const tunnel = await SocksTunnel.listen({
            allowed: (host) => {
              const rule = matchProxyRule(this.rules, host);
              return !!rule && nodeKey(rule) === key;
            },
            dial: (host, port, signal) => dialThroughNode(this.o.open, { hubId, machine }, host, port, signal),
          });
          if (this.closed) tunnel.close();
          else this.tunnels.set(key, tunnel);
        } catch (e) {
          this.o.log?.(`listening for a proxy rule: ${(e as Error).message}`);
        }
      }),
    );
    const routes = rules.map((r) => {
      const tunnel = this.tunnels.get(nodeKey(r));
      return tunnel ? `SOCKS5 127.0.0.1:${tunnel.port}` : DEAD_END;
    });
    const system = (url: string) => this.o.systemProxy(url).catch(() => 'DIRECT');
    const [http, https] = await Promise.all([system('http://example.com/'), system('https://example.com/')]);
    const script = Buffer.from(pacScript(rules, routes, { http, https })).toString('base64');
    return {
      proxy: { mode: 'pac_script', pacScript: `data:application/x-ns-proxy-autoconfig;base64,${script}` },
      complete: [...wanted.keys()].every((key) => this.tunnels.has(key)),
    };
  }
}
