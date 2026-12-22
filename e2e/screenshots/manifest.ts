import { mkdirSync, mkdtempSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { paths, repoRoot } from '../harness/paths';

/** The desktop app's window, in CSS pixels at 1x: the size of its images. */
export const WIDTH = 2000;
export const HEIGHT = 1141;
export const dockerImage = `${paths.slug}-e2e-screenshots`;

/** A phone held upright (an iPhone's 390×844 CSS pixels) at 2 device
 * pixels each: the Mobile PWA's images are 780×1688. */
export const PHONE = { width: 390, height: 844, scale: 2 } as const;

interface Scene {
  readonly title: string;
  /** The feature documents (docs/features/NN-*.md) the scene shows. */
  readonly features: readonly string[];
  /** Its images' size in pixels: the desktop window's unless given. */
  readonly size?: { readonly width: number; readonly height: number };
  /** Its images, each `<scene>-<shot>[.zh-CN].png`; one `<scene>[.zh-CN].png` without. */
  readonly shots?: readonly string[];
}

export const scenes = {
  overview: {
    title: 'Machines, workspaces, agents and split terminals',
    features: ['02', '04', '07', '10', '11', '12', '21', '22', '25', '26', '39', '40', '42'],
  },
  chat: { title: 'Headless agent chats, collaboration and persisted transcripts', features: ['35', '37', '38', '47'] },
  files: { title: 'File explorer and conflict-safe editor', features: ['28', '49'] },
  quicklook: { title: 'Media preview and downloads', features: ['06'] },
  diagnostics: { title: 'Diagnostic preview', features: ['56'] },
  latex: { title: 'LaTeX Studio', features: ['55'] },
  statistics: { title: 'Project statistics', features: ['54'] },
  search: { title: 'Project search', features: ['41'] },
  git: { title: 'Source Control, Git Graph and diffs', features: ['31'] },
  usage: { title: 'Subscription windows and API-equivalent spend', features: ['29'] },
  vault: { title: 'Encrypted variable vault', features: ['30'] },
  monitor: { title: 'Resource dashboard and task manager', features: ['34'] },
  browser: { title: 'Native browser pane, Web Apps and loopback port forwarding', features: ['32', '45', '48'] },
  windows: { title: 'Program windows from a remote Linux machine', features: ['14'] },
  vscode: { title: 'Isolated VS Code panes and verified provisioning', features: ['05', '09'] },
  settings: { title: 'Settings, keybindings, themes and plugins', features: ['13', '24', '27', '43', '44', '50', '51', '52', '57'] },
  security: { title: 'Remote access and paired devices', features: ['08'] },
  formula: { title: 'LaTeX formulas in terminal panes', features: ['19'] },
  'terminal-history': { title: 'Workspace restore and terminal history', features: ['33', '36'] },
  desktop: { title: 'Desktop app with its in-process hub and remote mode', features: ['16', '46', '58'] },
  mobile: {
    title: 'Mobile PWA: what needs the user, an agent CLI’s preview, a terminal with its keys, a chat',
    features: ['53'],
    size: { width: PHONE.width * PHONE.scale, height: PHONE.height * PHONE.scale },
    shots: ['home', 'preview', 'terminal', 'chat'],
  },
} as const satisfies Record<string, Scene>;

export type SceneName = keyof typeof scenes;
export type Locale = 'en' | 'zh-CN';

/** A scene's images' size. */
export function sizeOf(name: SceneName): { width: number; height: number } {
  return (scenes[name] as Scene).size ?? { width: WIDTH, height: HEIGHT };
}

/** A scene's images by their shot (undefined: the scene's one image). */
export function shotsOf(name: SceneName): readonly (string | undefined)[] {
  return (scenes[name] as Scene).shots ?? [undefined];
}

export const outputDir = resolve(repoRoot, process.env.SCREENSHOT_DIR || 'docs/images');
/** The staging directory created by this runner, for its publisher to clean up. */
export let stageDir: string | undefined;

export function stageImages(): void {
  mkdirSync(outputDir, { recursive: true });
  stageDir = mkdtempSync(join(outputDir, '.screenshots-'));
  process.env.E2E_SCREENSHOT_STAGE = stageDir;
}

export const selected = new Set(
  (process.env.SCREENSHOT_ONLY || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
);

for (const name of selected) if (!Object.hasOwn(scenes, name)) throw new Error(`unknown screenshot scene ${name}`);

export function wants(name: SceneName): boolean {
  return selected.size === 0 || selected.has(name);
}

/** Where an image of a scene is staged: shot names one of its shots. */
export function imagePath(name: SceneName, locale: Locale, shot?: string): string {
  const stage = process.env.E2E_SCREENSHOT_STAGE;
  if (!stage) throw new Error('screenshot staging directory has not been set up');
  if (shot !== undefined && !shotsOf(name).includes(shot)) throw new Error(`scene ${name} has no shot ${shot}`);
  return join(stage, `${shot === undefined ? name : `${name}-${shot}`}${locale === 'en' ? '' : '.zh-CN'}.png`);
}

export function checkCoverage() {
  const documented = readdirSync(join(repoRoot, 'docs', 'features'))
    .map((name) => /^(\d+)-.*\.md$/.exec(name)?.[1])
    .filter((id): id is string => !!id);
  const covered = Object.values(scenes as Record<string, Scene>).flatMap((scene) => scene.features);
  const missing = documented.filter((id) => !covered.includes(id));
  const unknown = covered.filter((id) => !documented.includes(id));
  const duplicate = covered.filter((id, i) => covered.indexOf(id) !== i);
  if (missing.length || unknown.length || duplicate.length) {
    throw new Error(
      `screenshot coverage mismatch: missing=${missing.join(',') || 'none'} unknown=${unknown.join(',') || 'none'} duplicate=${duplicate.join(',') || 'none'}`,
    );
  }
}
