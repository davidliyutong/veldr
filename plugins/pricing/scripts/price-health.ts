// Check the scheduled collection independently of its review decision, and
// signal an external dead-man's-switch monitor so a stopped or broken
// scheduler alerts outside GitHub Actions. Manual runs cannot hide a stopped
// schedule, and an uploaded failure report is not a completed comparison.
//
//   PRICE_BRANCH=main GITHUB_REPOSITORY=owner/repo bun plugins/pricing/scripts/price-health.ts
//   bun plugins/pricing/scripts/price-health.ts --fixture FILE [--heartbeat-url URL] [--fail-url URL]
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { strictUrlRefusal, type FetchLike } from '../../../backend/shared/lib/http.ts';
import { discardResponse } from '../../../backend/shared/lib/response-body.ts';

export interface WorkflowRun {
  id: number;
  event: string;
  created_at: string;
  head_branch: string;
  status: string;
}

export interface WorkflowJob {
  run_id: number;
  name: string;
  steps?: Array<{ name: string; conclusion: string }>;
}

export type PriceHealthResult = { status: 'current'; run: number; started: string } | { status: 'no-comparison' | 'no-scheduled-run' };

export interface PriceHealthAlert {
  shouldAlert: boolean;
  reason: string;
  heartbeatSent: boolean;
  failSignalSent: boolean;
  deliveryError?: string;
}

export interface RunPriceHealthOptions {
  now: number;
  branch: string;
  runs: WorkflowRun[];
  jobs: (id: number) => WorkflowJob[];
  /** Optional HTTPS dead-man's-switch heartbeat URL, pinged ONLY when healthy. */
  heartbeatUrl?: string;
  /** Optional HTTPS immediate-failure URL, pinged ONLY when unhealthy. */
  failUrl?: string;
  /** Fetch implementation (override in tests). */
  fetch?: FetchLike;
  /** URL validator (defaults to strictUrlRefusal; tests may opt in to loopback). */
  validateUrl?: (url: string, label: string) => string | undefined;
  /** Outbound notification timeout in ms (default 10s). */
  timeoutMs?: number;
}

export interface RunPriceHealthResult {
  health: PriceHealthResult;
  exitCode: 0 | 1;
  alert: PriceHealthAlert;
}

export interface HealthFixture {
  now?: number | string;
  branch: string;
  runs: WorkflowRun[];
  jobs?: Record<string, WorkflowJob[]> | WorkflowJob[];
}

const windowMs = 48 * 60 * 60 * 1000;
const DEFAULT_NOTIFY_TIMEOUT_MS = 10_000;

export function priceHealth(now: number, branch: string, runs: WorkflowRun[], jobs: (id: number) => WorkflowJob[]): PriceHealthResult {
  const scheduled = runs
    .filter((run) => run.event === 'schedule' && run.head_branch === branch && Number.isSafeInteger(run.id) && run.id > 0)
    .filter((run) => {
      const age = now - Date.parse(run.created_at);
      return age >= 0 && age < windowMs;
    })
    .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
  for (const run of scheduled) {
    if (run.status !== 'completed') continue;
    if (
      jobs(run.id).some(
        (job) =>
          job.run_id === run.id &&
          job.name === 'review' &&
          job.steps?.some((step) => step.name === 'Record completed comparison' && step.conclusion === 'success'),
      )
    ) {
      return { status: 'current', run: run.id, started: run.created_at };
    }
  }
  return { status: scheduled.length ? 'no-comparison' : 'no-scheduled-run' };
}

function defaultValidateUrl(url: string, label: string): string | undefined {
  return strictUrlRefusal(url, { label });
}

// Never include the URL, host, path, or token in any returned message:
// dead-man's-switch endpoints carry secret ping tokens in their URL path.
async function sendSignal(
  url: string,
  label: 'heartbeat URL' | 'fail URL',
  payload: Record<string, unknown>,
  opts: { fetch: FetchLike; validateUrl: (url: string, label: string) => string | undefined; timeoutMs: number },
): Promise<{ sent: boolean; error?: string }> {
  const trimmed = url.trim();
  const refusal = opts.validateUrl(trimmed, label);
  if (refusal) return { sent: false, error: `rejected ${label}: ${refusal}` };
  try {
    const res = await opts.fetch(trimmed, {
      method: 'POST',
      credentials: 'omit',
      redirect: 'manual',
      signal: AbortSignal.timeout(opts.timeoutMs),
      headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
      body: JSON.stringify(payload),
    });
    discardResponse(res);
    if (res.redirected || (res.status >= 300 && res.status < 400)) {
      return { sent: false, error: `${label} rejected redirect (HTTP ${res.status})` };
    }
    if (res.status < 200 || res.status >= 300) {
      return { sent: false, error: `${label} returned HTTP ${res.status}` };
    }
    return { sent: true };
  } catch (err) {
    const timedOut = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
    return { sent: false, error: timedOut ? `${label} timed out` : `${label} delivery failed` };
  }
}

export async function runPriceHealth(opts: RunPriceHealthOptions): Promise<RunPriceHealthResult> {
  const health = priceHealth(opts.now, opts.branch, opts.runs, opts.jobs);
  const fetchFn: FetchLike = opts.fetch ?? ((input, init) => globalThis.fetch(input, init));
  const validateUrl = opts.validateUrl ?? defaultValidateUrl;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_NOTIFY_TIMEOUT_MS;
  const heartbeatUrl = opts.heartbeatUrl?.trim() || undefined;
  const failUrl = opts.failUrl?.trim() || undefined;

  if (health.status === 'current') {
    let heartbeatSent = false;
    let deliveryError: string | undefined;
    if (heartbeatUrl) {
      const outcome = await sendSignal(
        heartbeatUrl,
        'heartbeat URL',
        { status: health.status, run: health.run, started: health.started },
        { fetch: fetchFn, validateUrl, timeoutMs },
      );
      heartbeatSent = outcome.sent;
      deliveryError = outcome.error;
    }
    return {
      health,
      exitCode: deliveryError ? 1 : 0,
      alert: {
        shouldAlert: false,
        reason: 'current',
        heartbeatSent,
        failSignalSent: false,
        ...(deliveryError ? { deliveryError } : {}),
      },
    };
  }

  const reason =
    health.status === 'no-scheduled-run'
      ? 'No scheduled pricing comparison run in the last 48 hours'
      : 'No completed scheduled pricing comparison in the last 48 hours';
  let failSignalSent = false;
  let deliveryError: string | undefined;
  if (failUrl) {
    const outcome = await sendSignal(failUrl, 'fail URL', { status: health.status, reason }, { fetch: fetchFn, validateUrl, timeoutMs });
    failSignalSent = outcome.sent;
    deliveryError = outcome.error;
  }
  return {
    health,
    exitCode: 1,
    alert: {
      shouldAlert: true,
      reason,
      heartbeatSent: false,
      failSignalSent,
      ...(deliveryError ? { deliveryError } : {}),
    },
  };
}

function loadFixture(path: string): { now: number; branch: string; runs: WorkflowRun[]; jobs: (id: number) => WorkflowJob[] } {
  const raw = JSON.parse(readFileSync(path, 'utf8')) as HealthFixture;
  if (!raw || typeof raw !== 'object' || typeof raw.branch !== 'string' || !Array.isArray(raw.runs)) {
    throw new Error('invalid health fixture');
  }
  const now = typeof raw.now === 'number' ? raw.now : typeof raw.now === 'string' ? Date.parse(raw.now) : Date.now();
  if (!Number.isFinite(now)) throw new Error('invalid fixture clock');
  const jobMap = raw.jobs;
  const jobs = (id: number): WorkflowJob[] => {
    if (!jobMap) return [];
    if (Array.isArray(jobMap)) return jobMap.filter((j) => j.run_id === id);
    return jobMap[String(id)] ?? [];
  };
  return { now, branch: raw.branch, runs: raw.runs, jobs };
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      fixture: { type: 'string' },
      'heartbeat-url': { type: 'string' },
      'fail-url': { type: 'string' },
    },
  });
  const heartbeatUrl = values['heartbeat-url'] ?? process.env.PRICE_HEALTH_HEARTBEAT_URL;
  const failUrl = values['fail-url'] ?? process.env.PRICE_HEALTH_FAIL_URL;

  let input: { now: number; branch: string; runs: WorkflowRun[]; jobs: (id: number) => WorkflowJob[] };
  if (values.fixture) {
    input = loadFixture(values.fixture);
  } else {
    const branch = process.env.PRICE_BRANCH;
    const repo = process.env.GITHUB_REPOSITORY;
    if (!branch || !repo || !/^[-\w.]+\/[-\w.]+$/.test(repo)) throw new Error('missing repository or default branch');
    const get = (path: string, filter: string): unknown[] => {
      const result = spawnSync('gh', ['api', '--method', 'GET', 'repos/' + repo + '/actions/' + path, '--jq', filter], {
        encoding: 'utf8',
        timeout: 15_000,
      });
      if (result.status !== 0 || result.error) throw new Error('unable to check pricing schedule');
      const data: unknown = JSON.parse(result.stdout);
      if (!Array.isArray(data)) throw new Error('missing workflow records');
      return data;
    };
    const runs = get(
      'workflows/pricecheck.yml/runs?event=schedule&per_page=10&branch=' + encodeURIComponent(branch),
      '.workflow_runs | map({id,event,created_at,head_branch,status})',
    ) as WorkflowRun[];
    input = {
      now: Date.now(),
      branch,
      runs,
      jobs: (id) => get('runs/' + id + '/jobs?filter=latest&per_page=10', '.jobs | map({run_id,name,steps})') as WorkflowJob[],
    };
  }

  const result = await runPriceHealth({
    ...input,
    heartbeatUrl,
    failUrl,
  });
  console.log(JSON.stringify({ ...result.health, alert: result.alert }));
  if (result.alert.deliveryError) console.error('price-health: ' + result.alert.deliveryError);
  if (result.exitCode !== 0) process.exitCode = result.exitCode;
}
