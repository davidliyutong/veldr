// The marks of the AI services and coding agents (packages/session-views/src/assets/ai-logos,
// Lobe Icons, MIT; Pi's own; Cursor's drawn here in their manner). A mark
// of one color is drawn in its brand's: the service's own where it has one
// (Claude's clay, DeepSeek's blue, Grok's and Kimi's black or white), else a
// hue that keeps the services apart, as CodexBar does. A brand whose mark
// is of several colors (Codex, Antigravity, Gemini, Qwen, Copilot, Amp, Pi)
// keeps them, and its brand color colors its charts. The colors are --usage-<brand>
// (agentIcon.css, loaded with the app, darker in the light theme). Every
// place that draws a mark (panes' and tabs' agents, AI usage, Settings › AI)
// draws it from here.
import { useId, useMemo } from 'react';
import { Bot, LayoutGrid } from 'lucide-react';
import claude from '../assets/ai-logos/claude.svg?raw';
import codex from '../assets/ai-logos/codex.svg?raw';
import grok from '../assets/ai-logos/grok.svg?raw';
import antigravity from '../assets/ai-logos/antigravity.svg?raw';
import kimi from '../assets/ai-logos/kimi.svg?raw';
import deepseek from '../assets/ai-logos/deepseek.svg?raw';
import pi from '../assets/ai-logos/pi.svg?raw';
import opencode from '../assets/ai-logos/opencode.svg?raw';
import gemini from '../assets/ai-logos/gemini.svg?raw';
import copilot from '../assets/ai-logos/copilot.svg?raw';
import qwen from '../assets/ai-logos/qwen.svg?raw';
import amp from '../assets/ai-logos/amp.svg?raw';
import { usageProvider } from '@workspace/client-core/agents';
import './agentIcon.css';

const cursor =
  '<svg fill="currentColor" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">' +
  '<path d="M12 2L3 7v10l9 5 9-5V7l-9-5zm0 2.3L18.5 8 12 11.7 5.5 8 12 4.3zM5 9.8l6 3.4v6.5l-6-3.4V9.8zm8 9.9v-6.5l6-3.4v6.5l-6 3.4z"/></svg>';

const compactSvg = (raw: string) => raw.replace(/>\s+</g, '><').trim();

const AGENT_SVGS: Readonly<Record<string, string>> = {
  claude: compactSvg(claude),
  codex: compactSvg(codex),
  grok: compactSvg(grok),
  antigravity: compactSvg(antigravity),
  kimi: compactSvg(kimi),
  deepseek: compactSvg(deepseek),
  pi: compactSvg(pi),
  opencode: compactSvg(opencode),
  gemini: compactSvg(gemini),
  cursor,
  copilot: compactSvg(copilot),
  qwen: compactSvg(qwen),
  amp: compactSvg(amp),
};

/** A mark whose parts refer to each other by id (a gradient, a mask), its
 * ids made its own with suffix: drawn twice, the same ids would be shared,
 * and a reference finds the first, which drawn nothing when it is hidden. */
export function ownIds(svg: string, suffix: string): string {
  let out = svg;
  for (const [, id] of svg.matchAll(/\sid="([^"]+)"/g)) {
    const own = `${id}-${suffix}`;
    out = out
      .replaceAll(`id="${id}"`, `id="${own}"`)
      .replaceAll(`url(#${id})`, `url(#${own})`)
      .replaceAll(`href="#${id}"`, `href="#${own}"`);
  }
  return out;
}

/** Maps an agent kind id to its canonical brand key (matching
 * --usage-<key>): its usage provider's (the kind "agy" is "antigravity")
 * or its own when there is a mark of it; '' for a kind without one, drawn
 * with the generic mark. */
export function agentBrandKey(kind: string | undefined): string {
  if (!kind) return '';
  const fromUsage = usageProvider(kind);
  if (fromUsage && fromUsage in AGENT_SVGS) return fromUsage;
  return kind in AGENT_SVGS ? kind : '';
}

/** The CSS color of a brand (a key of the marks, as a usage provider's). */
export const providerColor = (brand: string) => (brand in AGENT_SVGS ? `var(--usage-${brand})` : 'var(--fg-dim)');

/** The brands whose mark is drawn in the color of the text, unlike their
 * charts: Kimi's (Moonshot's) is black or white, its charts keep a hue of
 * their own beside the others'. */
const TEXT_MARKS: ReadonlySet<string> = new Set(['kimi']);

/** The CSS color a brand's mark is drawn in. */
const markColor = (brand: string) => (TEXT_MARKS.has(brand) ? 'var(--fg)' : providerColor(brand));

/** CSS brand color variable for an agent kind. */
export const agentBrandColor = (kind: string | undefined): string => providerColor(agentBrandKey(kind));

/** A brand's mark, in its color unless plain; the generic mark for a brand
 * without one. */
function Mark({
  brand,
  plain,
  className = '',
  title,
  agent,
}: {
  brand: string;
  plain?: boolean;
  className?: string;
  title?: string;
  /** The agent kind it stands for (data-agent-icon). */
  agent?: string;
}) {
  const raw = brand ? AGENT_SVGS[brand] : undefined;
  const suffix = useId().replace(/[^\w-]/g, '');
  const svg = useMemo(() => (raw?.includes(' id="') ? ownIds(raw, suffix) : raw), [raw, suffix]);
  const props = {
    className: `ai-logo ${plain ? 'plain ' : ''}${className}`.trim(),
    style: plain ? undefined : { color: markColor(brand) },
    'data-agent-icon': agent,
    title,
    'aria-hidden': true,
  };
  // The marks are files of the repository, not data from elsewhere.
  if (svg) return <span {...props} dangerouslySetInnerHTML={{ __html: svg }} />;
  return (
    <span {...props}>
      <Bot />
    </span>
  );
}

/** The mark of a coding agent kind. */
export function AgentIcon({ kind, ...rest }: { kind: string | undefined; plain?: boolean; className?: string; title?: string }) {
  return <Mark brand={agentBrandKey(kind)} agent={kind ?? ''} {...rest} />;
}

/** The mark of an AI service (a usage provider: claude, codex, …). */
export function ProviderLogo({ provider, ...rest }: { provider: string; plain?: boolean; className?: string }) {
  return <Mark brand={provider} {...rest} />;
}

/** The mark of the AI usage overview. */
export function OverviewLogo({ className = '' }: { className?: string }) {
  return (
    <span className={`ai-logo ${className}`.trim()} aria-hidden>
      <LayoutGrid />
    </span>
  );
}
