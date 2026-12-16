// Check the scheduled collection independently of its review decision.
// Manual runs cannot hide a stopped schedule, and an uploaded failure
// report is not a completed comparison.
interface Run {
  id: number;
  event: string;
  created_at: string;
  head_branch: string;
  status: string;
}
interface Job {
  run_id: number;
  name: string;
  steps?: Array<{ name: string; conclusion: string }>;
}
const windowMs = 48 * 60 * 60 * 1000;

export function priceHealth(now: number, branch: string, runs: Run[], jobs: (id: number) => Job[]) {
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

if (import.meta.main) {
  const branch = process.env.PRICE_BRANCH;
  const repo = process.env.GITHUB_REPOSITORY;
  if (!branch || !repo || !/^[-\w.]+\/[-\w.]+$/.test(repo)) throw new Error('missing repository or default branch');
  function get(path: string, filter: string) {
    const result = Bun.spawnSync(['gh', 'api', '--method', 'GET', 'repos/' + repo + '/actions/' + path, '--jq', filter], {
      timeout: 15_000,
      stderr: 'pipe',
    });
    if (!result.success) throw new Error('unable to check pricing schedule');
    const data: unknown = JSON.parse(result.stdout.toString());
    if (!Array.isArray(data)) throw new Error('missing workflow records');
    return data;
  }
  const runs = get(
    'workflows/pricecheck.yml/runs?event=schedule&per_page=10&branch=' + encodeURIComponent(branch),
    '.workflow_runs | map({id,event,created_at,head_branch,status})',
  );
  const health = priceHealth(Date.now(), branch, runs, (id) =>
    get('runs/' + id + '/jobs?filter=latest&per_page=10', '.jobs | map({run_id,name,steps})'),
  );
  console.log(JSON.stringify(health));
  if (health.status !== 'current') process.exitCode = 1;
}
