// Machines as the UI manages them: the list and its order, adding an ssh
// machine (with the Host aliases of the user's ssh configuration to choose
// from), renaming, enabling, removing; an interactive ssh login in a
// terminal on the hub's host; and the machines' states and agents' events
// on /ws.
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { sample } from '#shared/host/perf.ts';
import { atLeast } from '#kernel/access/index.ts';
import { defineFeature } from '#kernel/feature.ts';
import { ERROR_CODES, WS_EVENTS } from './protocol.ts';
import { settings } from './settings.ts';
import { Fail } from '#kernel/fail.ts';
import { jsonBody } from '#kernel/http/app.ts';
import { CloseCode } from '#kernel/channel.ts';
import { validTarget } from '#kernel/machines/spec.ts';
import type { AgentEvent } from '#kernel/machines/manager.ts';
import type { Machine } from '#kernel/machines/machine.ts';
import type { Caller } from '#kernel/access/caller.ts';
import type { Page } from '#kernel/pages.ts';
import { Askpass } from '#kernel/machines/transport/askpass.ts';
import { authCommand } from '#kernel/machines/transport/ssh.ts';
import type { HubSSH } from '#kernel/machines/transport/hubssh.ts';
import { knownHosts, readKnownHosts, removeKnownHost } from '#kernel/machines/transport/knownhosts.ts';
import type { SpawnPty } from '#kernel/pty.ts';
import type { SSHSecrets } from '#features/vault/ops/ssh.ts';
import { MAX_ANSWER, SSHLogins, type LoginStep, type SSHLoginsOptions } from './sshlogin.ts';
import { read as readSSHConfig, type Host } from './sshconfig.ts';

/** A label: short, without control characters (no odd bytes in the audit
 * log). */
const MAX_LABEL = 64;
const validLabel = (l: string) => [...l].length <= MAX_LABEL && !/\p{Cc}/u.test(l);

/** The host of an ssh target: without ssh://, the user and the port ("gpu"
 * for "ssh://me@gpu:22" and "me@gpu"). */
export function targetHost(t: string): string {
  t = t.replace(/^ssh:\/\//, '');
  const at = t.lastIndexOf('@');
  if (at >= 0) t = t.slice(at + 1);
  if (t.startsWith('[')) {
    const end = t.indexOf(']');
    if (end > 0) return t.slice(1, end);
  }
  const colon = t.indexOf(':');
  if (colon >= 0 && t.split(':').length === 2) t = t.slice(0, colon);
  return t;
}

/** Machine ids appear in URLs and in per-machine settings, so they are
 * random, never derived from what the user typed. */
const newMachineID = () => randomBytes(8).toString('hex');

/** A registry or manager failure that is not a Fail: the file could not be
 * written. fn may be async (removing waits for the session's end). */
const saving = <T>(fn: () => T): T => {
  const fail = (e: unknown): never => {
    if (e instanceof Fail) throw e;
    // The system's reason, which the dialog shows (it names the user's file).
    throw new Fail('save', 500, (e as Error).message, { detail: (e as Error).message });
  };
  try {
    const r = fn();
    return (r instanceof Promise ? r.catch(fail) : r) as T;
  } catch (e) {
    return fail(e);
  }
};

export interface MachinesFeatureOptions {
  /** The hub host user's home, whose ~/.ssh/config the Add Machine dialog
   * lists. */
  home: () => string;
  /** The directory of ssh's control sockets; "" where ssh shares no
   * connections (Windows): there is no login in the UI then. */
  controlDir: string;
  /** The hub's own ssh configuration and known hosts (hubssh.ts). */
  hubSSH?: HubSSH;
  /** Terminals on the hub's host, for the ssh login; undefined where the
   * host has none. */
  pty?: SpawnPty;
  /** How long the login's last output is forwarded after ssh exited. */
  ptyDrainMs?: number;
  /** The variable vault's part that keeps ssh sign-in secrets the user
   * asked to remember; undefined where the hub has no vault. */
  secrets?: () => SSHSecrets | undefined;
  /** Tests: the askpass of the sign-ins (another ssh), and their timing. */
  askpass?: Askpass;
  loginTiming?: Pick<SSHLoginsOptions, 'promptTimeoutMs' | 'loginTimeoutMs' | 'autoTimeoutMs' | 'autoRetryMs'>;
}

const label = z.string().transform((s) => s.trim());

export const machinesFeature = (o: MachinesFeatureOptions) =>
  defineFeature({
    id: 'machines',
    operation: 'machines',
    toggle: false,
    audit: 'machine',
    settings,
    wsEvents: WS_EVENTS,
    errorCodes: ERROR_CODES,
    setup(ctx) {
      const { machines, pages } = ctx;
      // The machines a caller may know of: those it holds any grant on (a
      // request to one of the machine's routes would get a level), as
      // GET /api/machines and /ws tell them.
      const visible = (caller: Caller | undefined, id: string) => !caller || caller.machineLevel(id, 'hub') !== undefined;
      const listFor = (caller: Caller | undefined) => machines.states().filter((st) => visible(caller, st.id));
      const broadcastList = () => pages.each((p) => p.send({ t: 'machines', list: listFor(p.caller) }));

      // What a page starts from and follows: the machines its caller may
      // know of, their states, and the agents' events of the machines whose
      // terminals (a terminal's agent) or chats (a chat's) its caller may
      // view, as the machine's routes would let it. After a change of the
      // grants the page gets the list again.
      const mayKnow = (p: Page, ev: AgentEvent): boolean => {
        if (!p.caller) return true;
        const chat = typeof (ev.data as { chat?: unknown } | null)?.chat === 'string' && (ev.data as { chat: string }).chat !== '';
        return (chat ? p.caller.machineLevel(ev.m, 'chat', 'chat') : p.caller.machineLevel(ev.m, 'terminal')) !== undefined;
      };
      pages.onOpen((p) => {
        p.send({ t: 'machines', list: listFor(p.caller) });
        const off = machines.subscribe({
          state: (state) => {
            if (visible(p.caller, state.id)) p.send({ t: 'machine', state });
          },
          agent: (ev) => {
            if (mayKnow(p, ev)) p.send({ t: 'agent', m: ev.m, data: ev.data, sound: pages.soundPage() === p });
          },
        });
        const offAccess = p.caller?.onChange(() => p.send({ t: 'machines', list: listFor(p.caller) }));
        return () => {
          off();
          offAccess?.();
        };
      });
      // Sign-ins the hub answers ssh's prompts of: a page's, and those with
      // a secret the user saved in the vault (sshlogin.ts). The hosts' dial
      // asks for the latter when ssh could not authenticate without the user.
      const logins = new SSHLogins({
        askpass: o.askpass ?? new Askpass({ dir: o.controlDir, hubSSH: o.hubSSH }),
        secrets: () => o.secrets?.(),
        audit: ctx.audit,
        logger: ctx.logger,
        ...o.loginTiming,
      });
      machines.storedLogin = (spec, signal) => logins.auto(spec, signal);
      ctx.onForget((id) => {
        logins.forgetLocal(id);
      });
      ctx.service('ssh-logins', async (signal) => {
        await new Promise((r) => (signal.aborted ? r(null) : signal.addEventListener('abort', r, { once: true })));
        logins.close();
      });

      // Whether a page may reconnect or park machine id: as the machine's
      // management (machines, which a phone may not do) at operate, also on
      // the hub (users below operate are viewers).
      const mayManage = (p: Page, id: string) =>
        atLeast(p.level, 'operate') && (!p.caller || atLeast(p.caller.machineLevel(id, 'machines'), 'operate'));
      // Ends the wait before a machine's next connection attempt; not for
      // viewers (users below operate), as an attempt may start an ssh login.
      pages.on('retry', (p, m) => {
        const mc = typeof m.m === 'string' ? machines.get(m.m) : undefined;
        if (!mc) return;
        if (!mayManage(p, mc.id)) return ctx.audit.log(p.who, 'denied.retry', { machine: m.m });
        logins.clearQuiet(mc.id);
        mc.wake();
      });
      // Interrupts an in-flight connection attempt or automatic retry wait,
      // parking the machine for manual Retry or Disable.
      pages.on('stop', (p, m) => {
        const mc = typeof m.m === 'string' ? machines.get(m.m) : undefined;
        if (!mc) return;
        if (!mayManage(p, mc.id)) return ctx.audit.log(p.who, 'denied.stop', { machine: m.m });
        mc.stop();
      });

      const api = ctx.route('/api');
      api.get('/machines', ctx.meta({ operation: 'hub', isBootstrapRead: true }), (c) => c.json(listFor(ctx.caller(c))));
      api.get('/perf', ctx.meta({ operation: 'monitor' }), (c) => c.json(sample()));

      // The Host aliases of the hub host's ssh configuration that are no
      // machine's target yet: each alias with its HostName and User,
      // nothing else. Only pages that may add machines get it.
      api.get('/ssh/hosts', ctx.writable, async (c) => {
        const home = o.home();
        if (!home) return c.json([]);
        const added = new Set<string>();
        for (const st of machines.states())
          if (st.kind === 'ssh' && st.target) {
            added.add(st.target.toLowerCase());
            added.add(targetHost(st.target).toLowerCase());
          }
        const hosts: Host[] = (await readSSHConfig(home)).filter((h) => validTarget(h.alias) && !added.has(h.alias.toLowerCase()));
        return c.json(hosts);
      });

      // Adds an ssh machine: stored, then connected. The answer is its
      // state; whether it connects, needs a login or fails follows on /ws.
      api.post(
        '/machines',
        ctx.mutating('add'),
        jsonBody(z.object({ target: z.string().optional().default(''), label: label.optional().default('') }), {
          limit: 4 << 10,
          code: 'invalid',
        }),
        (c) => {
          const body = c.req.valid('json');
          const target = body.target.trim();
          Object.assign(c.var.audit, { target, label: body.label || target });
          if (!validTarget(target)) throw new Fail('invalid_target', 400);
          if (!validLabel(body.label)) throw new Fail('invalid', 400, 'invalid label');
          const id = newMachineID();
          c.var.audit.machine = id;
          const m = saving(() => machines.add({ id, label: body.label || target, target }));
          broadcastList();
          return c.json(m.state(), 201);
        },
      );

      // The hub's own known hosts (hubssh.ts): the keys its ssh trusts,
      // which an administrator sees and removes one of (a machine whose key
      // changed is refused until its old key goes). Hosts hashed in the
      // file are listed by their key only.
      api.get('/machines/known-hosts', ctx.writable, (c) => {
        if (!atLeast(c.var.level, 'admin')) throw new Fail('forbidden', 403, "the hub's known hosts are an administrator's");
        const file = o.hubSSH?.knownHosts ?? '';
        c.header('Cache-Control', 'no-store');
        return c.json({ file, hosts: file ? knownHosts(readKnownHosts(file)) : [] });
      });
      api.delete('/machines/known-hosts/:id', ctx.admin('known_host_remove'), (c) => {
        const file = o.hubSSH?.knownHosts ?? '';
        const id = c.req.param('id');
        if (!/^[0-9a-f]{16}$/.test(id)) throw new Fail('invalid', 400, 'id: a known host entry');
        const entry = file ? knownHosts(readKnownHosts(file)).find((h) => h.id === id) : undefined;
        if (!entry) throw new Fail('not_found', 404, 'no such known host');
        Object.assign(c.var.audit, { fingerprint: entry.fingerprint, hosts: entry.hashed ? ['(hashed)'] : entry.hosts });
        return c.json({ removed: saving(() => removeKnownHost(file, id)) });
      });

      // Puts the machines in an order, each once; every page gets the list.
      api.put(
        '/machines/order',
        ctx.mutating('order'),
        jsonBody(z.object({ order: z.array(z.string()) }), { limit: 16 << 10, code: 'invalid' }),
        (c) => {
          const { order } = c.req.valid('json');
          c.var.audit.order = order;
          saving(() => machines.setOrder(order));
          broadcastList();
          return c.json(machines.states());
        },
      );

      // Called after OS wake-from-sleep (desktop powerMonitor): probes live SSH
      // sessions so half-open tunnels (e.g. a VPN re-handshaking after sleep)
      // fail fast, clears saved-secret cooldowns, and wakes retrying machines
      // into a fresh fast-recovery window. Access middleware requires hub-wide
      // `machines` authorization (target.ts) and ctx.writable enforces operate+;
      // disabled, unusable and user-stopped machines are skipped.
      api.post('/machines/resume', ctx.writable, (c) => {
        const caller = ctx.caller(c);
        let resumed = 0;
        for (const m of machines.list()) {
          if (m.kind !== 'ssh') continue;
          if (!atLeast(caller.machineLevel(m.id, 'machines'), 'operate')) continue;
          if (!m.resume()) continue;
          logins.clearQuiet(m.id);
          resumed++;
        }
        return c.json({ ok: true, resumed });
      });

      const one = ctx.route('/api/m/:id');
      // Removes an ssh machine: its record goes, its session ends (its
      // terminal core and programs keep running there) and it leaves every
      // page. The local machine stays.
      one.delete('/', ctx.mutating('remove'), async (c) => {
        const m = c.var.machine;
        c.var.audit.target = m.target;
        await saving(() => machines.remove(m.id));
        ctx.forget(m.id);
        broadcastList();
        return c.json({ removed: m.id });
      });

      one.put('/label', ctx.mutating('rename'), jsonBody(z.object({ label }), { limit: 1 << 10, code: 'invalid' }), (c) => {
        const m = c.var.machine;
        const { label } = c.req.valid('json');
        Object.assign(c.var.audit, { from: m.label, label });
        if (!label || !validLabel(label)) throw new Fail('invalid', 400, 'invalid label');
        saving(() => machines.setLabel(m.id, label));
        return c.json(m.state());
      });

      // Replaces an SSH machine's target by removing it (forgetting its old id
      // in every feature, including vault grants) and adding a fresh machine at
      // the same position in the order.
      one.put(
        '/target',
        ctx.mutating('replace'),
        jsonBody(z.object({ target: z.string() }), { limit: 4 << 10, code: 'invalid' }),
        async (c) => {
          const m = c.var.machine;
          const target = c.req.valid('json').target.trim();
          Object.assign(c.var.audit, { from: m.target, target });
          if (!validTarget(target)) throw new Fail('invalid_target', 400);
          const id = newMachineID();
          const { machine: next, replaced } = await saving(() => machines.replaceTarget(m.id, { id, target }));
          if (replaced) {
            c.var.audit.next = next.id;
            // The machine's own settings follow it to its new id; what
            // features keep of the old one goes.
            ctx.settings.moveMachine(m.id, next.id);
            ctx.forget(m.id);
            broadcastList();
          }
          return c.json(next.state());
        },
      );

      const enabled = z.object({ enabled: z.boolean() });
      one.put('/enabled', ctx.mutating('enable'), jsonBody(enabled, { limit: 1 << 10, code: 'invalid' }), (c) => {
        const m = c.var.machine;
        const on = c.req.valid('json').enabled;
        if (!on) c.set('event', 'disable');
        saving(() => machines.setEnabled(m.id, on));
        return c.json(m.state());
      });

      // An interactive ssh login in a terminal on the hub's host, bridged
      // to a channel. The control master it creates is reused by the
      // BatchMode connections afterwards; without a control directory
      // (Windows) a login would hold nothing, and it is refused.
      // The machine as a sign-in takes it: an ssh machine with a target
      // ssh may be given, on a hub whose ssh shares connections.
      const loginTarget = (c: { var: { machine: Machine } }) => {
        const m = c.var.machine;
        if (m.kind !== 'ssh') throw new Fail('not_ssh', 400, 'not an ssh machine');
        if (!validTarget(m.target)) throw new Fail('invalid_target', 400);
        if (!logins.supported) throw new Fail('ssh_login_unsupported', 501);
        return m;
      };

      // Whether the machine has a saved sign-in secret (its kind and when it
      // was saved, never the secret) and whether the vault can keep or give
      // one now.
      one.get('/auth/secret', ctx.writable, (c) => c.json(logins.status(c.var.machine.id)));

      // Forgets the machine's saved sign-in secrets, or the one of ?kind=.
      one.delete('/auth/secret', ctx.mutating('ssh.forget'), async (c) => {
        const k = c.req.query('kind');
        if (k !== undefined && k !== 'password' && k !== 'passphrase') throw new Fail('invalid', 400, 'kind is password or passphrase');
        if (k) c.var.audit.kind = k;
        const removed = await saving(() => logins.forget(c.var.machine.id, k as 'password' | 'passphrase' | undefined));
        if (!removed) c.set('unchanged', true);
        return c.json({ removed });
      });

      // A sign-in the page answers ssh's prompts of. Without `login` it
      // starts one (ending the machine's earlier one); with it, `value`
      // answers the prompt it waits on, and `remember` keeps a password or
      // passphrase in the vault once ssh has authenticated. Each answer is
      // the next prompt or how the sign-in ended; a secret is in no answer,
      // audit record or log.
      //
      // A host key never seen is trusted by `accept_host_key`, its
      // fingerprint, and only by an administrator: whoever trusts it vouches
      // for every connection to the machine from then on, the hub's
      // machines are an administrator's to vouch for, and the terminal
      // sign-in refuses a new key to everyone else (/auth). A paired
      // administrator sees the fingerprint relayed by the hub it paired
      // with, which is not who it guards against (whoever is between the
      // hub and the machine). Others are told the question (may_accept
      // false) and may decline it.
      one.post(
        '/auth/login',
        ctx.mutating('ssh.login'),
        jsonBody(
          z.object({
            login: z.string().max(64).optional(),
            value: z.string().max(MAX_ANSWER).optional().default(''),
            remember: z.boolean().optional().default(false),
            accept_host_key: z.string().max(64).optional(),
          }),
          { limit: 16 << 10, code: 'invalid' },
        ),
        async (c) => {
          const m = loginTarget(c);
          const body = c.req.valid('json');
          c.var.audit.target = m.target;
          const mayAccept = atLeast(c.var.level, 'admin');
          let step: LoginStep;
          if (body.login && body.accept_host_key !== undefined) {
            c.var.audit.step = 'host_key';
            if (!mayAccept) throw new Fail('host_key_forbidden', 403, 'a host key is trusted by an administrator');
            c.var.audit.fingerprint = body.accept_host_key;
            step = await logins.acceptHostKey(m.id, body.login, body.accept_host_key, c.var.who);
          } else {
            c.var.audit.step = body.login ? 'answer' : 'start';
            step = await (body.login ? logins.answer(m.id, body.login, body.value, body.remember) : logins.start(m));
          }
          if ('done' in step) {
            Object.assign(c.var.audit, { ok: step.ok, ...(step.code ? { code: step.code } : {}), ...(step.saved ? { saved: true } : {}) });
            if (step.ok) m.wake();
            return c.json(step);
          }
          c.var.audit.prompt = step.prompt.kind;
          return c.json(step.prompt.kind === 'hostkey' ? { ...step, may_accept: mayAccept } : step);
        },
      );

      // Ends the machine's sign-in under way.
      one.delete('/auth/login', ctx.writable, (c) =>
        c.json({ cancelled: logins.cancel(c.var.machine.id, c.req.query('login') || undefined) }),
      );

      one.get('/auth', ctx.meta({ kind: 'ws' }), ctx.writable, async (c) => {
        const m = c.var.machine;
        if (m.kind !== 'ssh') throw new Fail('not_ssh', 400, 'not an ssh machine');
        // A stored target validTarget refuses never reaches ssh.
        if (!validTarget(m.target)) throw new Fail('invalid_target', 400);
        if (!o.controlDir || !o.pty) throw new Fail('ssh_login_unsupported', 501);
        if (!c.env.upgrade) throw new Fail('upgrade_required', 426);
        ctx.audit.log(c.var.who, 'ssh.auth', { machine: m.id, target: m.target });
        const cols = Number(c.req.query('cols'));
        const rows = Number(c.req.query('rows'));
        const size = cols > 0 && rows > 0 && cols <= 1000 && rows <= 1000 ? { cols, rows } : { cols: 100, rows: 24 };
        const spawn = o.pty;
        await o.hubSSH?.ready();
        return c.env.upgrade((ch) => {
          // ssh asks the terminal about a key never seen: only an
          // administrator may trust one there, as in the prompt.
          const strict = atLeast(c.var.level, 'admin') ? [] : ['-o', 'StrictHostKeyChecking=yes'];
          const pty = spawn(authCommand(o.controlDir, m.target, [...(o.hubSSH?.args() ?? []), ...strict]), size);
          let last = Date.now();
          pty.onData((d) => {
            last = Date.now();
            ch.send(d);
          });
          void pty.exited.then(async () => {
            // The last output may still be in the terminal: forward it until
            // it is quiet after exit (resetting the quiet clock on exit so a
            // process that exited after >100 ms of silence still drains its
            // final PTY buffer), capped by ptyDrainMs for lingering descendants.
            last = Date.now();
            const until = last + (o.ptyDrainMs ?? 2000);
            while (Date.now() - last < 100 && Date.now() < until) await new Promise((r) => setTimeout(r, 50));
            ch.close(CloseCode.Normal, 'done');
            m.wake();
          });
          return {
            message: (data) => pty.write(data),
            close: () => pty.kill(),
          };
        });
      });
    },
  });
