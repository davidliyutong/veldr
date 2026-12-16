import type { Registration, ResidentPlan } from '../../core/residentRegistry';
import { DisposableStore } from './disposable';

type Release = () => void;
type Start = () => Registration;

// Preparing an installer cannot replace a running window's descriptors.
// Start shared resources before publishing views, then release views first.
// A void return accepts async functions in TypeScript. Preparation and
// acquisition must finish synchronously before publication can start.
export type ResidentInstaller = (plan: ResidentPlan) => undefined;

export function mountResidents(...installers: ResidentInstaller[]): Release {
  const resources: Start[] = [];
  const publications: Start[] = [];
  let preparing = true;
  const claims = new Map<symbol, Set<string>>();
  function checkPreparing() {
    if (!preparing) throw new Error('resident preparation ended');
  }
  const plan: ResidentPlan = {
    subscribe(start) {
      checkPreparing();
      resources.push(start);
    },
    claim(namespace, keys) {
      checkPreparing();
      const taken = claims.get(namespace) ?? new Set<string>();
      for (const key of keys) {
        if (!key.trim() || taken.has(key)) throw new Error('invalid or duplicate ' + namespace.description + ': ' + key);
        taken.add(key);
      }
      claims.set(namespace, taken);
    },
    publish(start) {
      checkPreparing();
      publications.push(start);
    },
  };
  try {
    for (const install of installers) install(plan);
  } finally {
    preparing = false;
  }
  const release = acquire((own) => {
    for (const start of resources) own(start());
    for (const publish of publications) own(publish());
  });
  release.commit?.();
  return release;
}

type Acquire = (own: (release: Registration) => undefined) => undefined;

function acquire(start: Acquire): Registration {
  const store = new DisposableStore();
  const pending: Registration[] = [];
  let committed = false;
  try {
    start((release) => {
      if (!committed && release.commit) pending.push(release);
      store.addFn(() => {
        if (!committed && release.rollback) release.rollback();
        else release();
      });
    });
  } catch (error) {
    store.dispose();
    throw error;
  }
  return Object.assign(() => store.dispose(), {
    commit() {
      if (committed) return;
      committed = true;
      for (const registration of pending) registration.commit?.();
      pending.length = 0;
    },
  });
}

// Development reload can overlap owners of the same store. Retain one
// subscription until the last owner releases it.
export function shareResident(install: Acquire): ResidentInstaller {
  let current: { release: Registration; owners: number } | undefined;
  let starting = false;
  return (plan) =>
    plan.subscribe(() => {
      if (starting) throw new Error('recursive resident installation');
      if (!current) {
        starting = true;
        try {
          current = { release: acquire(install), owners: 0 };
        } finally {
          starting = false;
        }
      }
      const entry = current;
      entry.owners++;
      return Object.assign(
        () => {
          if (--entry.owners > 0) return;
          current = undefined;
          entry.release();
        },
        { commit: entry.release.commit },
      );
    });
}
