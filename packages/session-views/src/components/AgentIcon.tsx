// The marks of the AI services and coding agents (packages/session-views/src/assets/ai-logos,
// Lobe Icons, MIT; and marks drawn here in their manner for OpenCode and the
// others), each in its color: the service's own where it has one (Claude's
// clay, DeepSeek's blue, Grok's black or white), else a hue that keeps the
// services apart, as CodexBar does. Pi's mark keeps its own three colors,
// and its yellow colors its charts. The colors are --usage-<brand>
// (agentIcon.css, loaded with the app, darker in the light theme). Every
// place that draws a mark (panes' and tabs' agents, AI usage, Settings › AI)
// draws it from here.
import { Bot, LayoutGrid } from 'lucide-react';
import claude from '../assets/ai-logos/claude.svg?raw';
import codex from '../assets/ai-logos/codex.svg?raw';
import grok from '../assets/ai-logos/grok.svg?raw';
import antigravity from '../assets/ai-logos/antigravity.svg?raw';
import kimi from '../assets/ai-logos/kimi.svg?raw';
import deepseek from '../assets/ai-logos/deepseek.svg?raw';
import pi from '../assets/ai-logos/pi.svg?raw';
import { usageProvider } from '@workspace/client-core/agents';
import './agentIcon.css';

const opencode =
  '<svg fill="currentColor" fill-rule="evenodd" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">' +
  '<path d="M3 3h18v18H3zM6 6v12h12V6z"/><path d="M9 11h6v4H9z"/></svg>';

const gemini =
  '<svg fill="currentColor" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">' +
  '<path d="M12 2c.6 5.2 4.8 9.4 10 10-5.2.6-9.4 4.8-10 10-.6-5.2-4.8-9.4-10-10 5.2-.6 9.4-4.8 10-10z"/></svg>';

const cursor =
  '<svg fill="currentColor" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">' +
  '<path d="M12 2L3 7v10l9 5 9-5V7l-9-5zm0 2.3L18.5 8 12 11.7 5.5 8 12 4.3zM5 9.8l6 3.4v6.5l-6-3.4V9.8zm8 9.9v-6.5l6-3.4v6.5l-6 3.4z"/></svg>';

const copilot =
  '<svg fill="currentColor" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">' +
  '<path d="M12 4C7.5 4 4 6.8 4 11v4c0 2.2 1.8 4 4 4h2.2c1 0 1.8-.8 1.8-1.8V16h0v1.2c0 1 .8 1.8 1.8 1.8H16c2.2 0 4-1.8 4-4v-4c0-4.2-3.5-7-8-7zm-3 8.5a1.5 1.5 0 1 1 0-3 1.5 1.5 0 0 1 0 3zm6 0a1.5 1.5 0 1 1 0-3 1.5 1.5 0 0 1 0 3z"/></svg>';

const qwen =
  '<svg fill="currentColor" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">' +
  '<path d="M12 2.5l8.2 4.75v9.5L12 21.5l-8.2-4.75v-9.5L12 2.5zm0 3.2L6.6 8.8v6.4L12 18.3l5.4-3.1V8.8L12 5.7z"/></svg>';

const amp =
  '<svg fill="currentColor" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">' + '<path d="M13 2L4 14h6l-1 8 9-12h-6l1-8z"/></svg>';

const compactSvg = (raw: string) => raw.replace(/>\s+</g, '><').trim();

const AGENT_SVGS: Readonly<Record<string, string>> = {
  claude: compactSvg(claude),
  codex: compactSvg(codex),
  grok: compactSvg(grok),
  antigravity: compactSvg(antigravity),
  kimi: compactSvg(kimi),
  deepseek: compactSvg(deepseek),
  pi: compactSvg(pi),
  opencode,
  gemini,
  cursor,
  copilot,
  qwen,
  amp,
};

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
  const svg = brand ? AGENT_SVGS[brand] : undefined;
  const props = {
    className: `ai-logo ${plain ? 'plain ' : ''}${className}`.trim(),
    style: plain ? undefined : { color: providerColor(brand) },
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
