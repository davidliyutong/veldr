// herdr's agent detection manifests (herdr v0.9.5, Apache-2.0,
// licenses/herdr-detect), unchanged, embedded as text in the machine build
// and parsed once on first use (./manifests), and this project's own
// amendments (./amendments): files of the same format whose rules are added
// to those of herdr's manifest of the same id, for screens herdr's rules do
// not know. herdr's files stay as herdr ships them, so a newer herdr's
// replace them as they are.
import codexAmendment from './amendments/codex.toml' with { type: 'text' };
import amp from './manifests/amp.toml' with { type: 'text' };
import antigravity from './manifests/antigravity.toml' with { type: 'text' };
import claude from './manifests/claude.toml' with { type: 'text' };
import cline from './manifests/cline.toml' with { type: 'text' };
import codex from './manifests/codex.toml' with { type: 'text' };
import cursor from './manifests/cursor.toml' with { type: 'text' };
import devin from './manifests/devin.toml' with { type: 'text' };
import droid from './manifests/droid.toml' with { type: 'text' };
import gemini from './manifests/gemini.toml' with { type: 'text' };
import githubCopilot from './manifests/github-copilot.toml' with { type: 'text' };
import grok from './manifests/grok.toml' with { type: 'text' };
import hermes from './manifests/hermes.toml' with { type: 'text' };
import kilo from './manifests/kilo.toml' with { type: 'text' };
import kimi from './manifests/kimi.toml' with { type: 'text' };
import kiro from './manifests/kiro.toml' with { type: 'text' };
import letta from './manifests/letta.toml' with { type: 'text' };
import maki from './manifests/maki.toml' with { type: 'text' };
import muse from './manifests/muse.toml' with { type: 'text' };
import opencode from './manifests/opencode.toml' with { type: 'text' };
import pi from './manifests/pi.toml' with { type: 'text' };
import qodercli from './manifests/qodercli.toml' with { type: 'text' };
import qwen from './manifests/qwen.toml' with { type: 'text' };
import { LIMITS, ManifestError, parseManifest, type Manifest } from './manifest.ts';

/** The manifests' files, by name. */
export const MANIFEST_FILES: Readonly<Record<string, string>> = {
  'amp.toml': amp,
  'antigravity.toml': antigravity,
  'claude.toml': claude,
  'cline.toml': cline,
  'codex.toml': codex,
  'cursor.toml': cursor,
  'devin.toml': devin,
  'droid.toml': droid,
  'gemini.toml': gemini,
  'github-copilot.toml': githubCopilot,
  'grok.toml': grok,
  'hermes.toml': hermes,
  'kilo.toml': kilo,
  'kimi.toml': kimi,
  'kiro.toml': kiro,
  'letta.toml': letta,
  'maki.toml': maki,
  'muse.toml': muse,
  'opencode.toml': opencode,
  'pi.toml': pi,
  'qodercli.toml': qodercli,
  'qwen.toml': qwen,
};

/** This project's amendments, by name: each a manifest of herdr's format
 * whose rules are added to the manifest of its id. */
export const AMENDMENT_FILES: Readonly<Record<string, string>> = {
  'codex.toml': codexAmendment,
};

/** m with the rules of amendment added after its own (herdr's win a tie of
 * priorities); refused when that makes more rules than herdr allows or two
 * rules of one id. */
export function amend(m: Manifest, amendment: Manifest): Manifest {
  const rules = [...m.rules, ...amendment.rules];
  if (rules.length > LIMITS.rules) throw new ManifestError(`manifest ${m.id}: ${rules.length} rules with its amendment`);
  const ids = new Set(m.rules.map((r) => r.id));
  for (const r of amendment.rules) if (ids.has(r.id)) throw new ManifestError(`manifest ${m.id}: the amendment's rule ${r.id} is herdr's`);
  return { ...m, rules };
}

let parsed: ReadonlyMap<string, Manifest> | undefined;

/** The embedded manifests by agent id, amended; throws when one does not
 * parse or an amendment names no manifest (the tests make sure none
 * fails). */
export function manifests(): ReadonlyMap<string, Manifest> {
  if (!parsed) {
    const out = new Map<string, Manifest>();
    const read = (files: Readonly<Record<string, string>>, dir: string, take: (m: Manifest) => void) => {
      for (const [name, text] of Object.entries(files)) {
        try {
          take(parseManifest(text as string));
        } catch (e) {
          throw new Error(`${dir}/${name}: ${(e as Error).message}`);
        }
      }
    };
    read(MANIFEST_FILES, 'manifests', (m) => out.set(m.id, m));
    read(AMENDMENT_FILES, 'amendments', (a) => {
      const m = out.get(a.id);
      if (!m) throw new ManifestError(`no manifest ${a.id} to amend`);
      out.set(a.id, amend(m, a));
    });
    parsed = out;
  }
  return parsed;
}

/** The manifest of an agent id; undefined without one. */
export const manifestFor = (agent: string): Manifest | undefined => manifests().get(agent);
