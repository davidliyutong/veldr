// Crisp colored vector SVG icons for every supported coding agent kind.
// Uses the repository's bundled SVG marks (web/src/assets/ai-logos) plus
// crisp inline vector marks for OpenCode and secondary agents, styled with
// eager brand CSS variables (agentIcon.css) so icons always render in color
// without waiting for lazy plugin stylesheets.
import { Bot } from 'lucide-react';
import claude from '../assets/ai-logos/claude.svg?raw';
import codex from '../assets/ai-logos/codex.svg?raw';
import grok from '../assets/ai-logos/grok.svg?raw';
import antigravity from '../assets/ai-logos/antigravity.svg?raw';
import kimi from '../assets/ai-logos/kimi.svg?raw';
import deepseek from '../assets/ai-logos/deepseek.svg?raw';
import { usageProvider } from '../conversation/kinds';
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

/** CSS brand color variable for an agent kind. */
export function agentBrandColor(kind: string | undefined): string {
  const key = agentBrandKey(kind);
  return key ? `var(--usage-${key})` : 'var(--fg-dim)';
}

/** Crisp colored vector SVG icon for a coding agent kind. */
export function AgentIcon({
  kind,
  plain,
  className = '',
  title,
}: {
  kind: string | undefined;
  plain?: boolean;
  className?: string;
  title?: string;
}) {
  const key = agentBrandKey(kind);
  const svg = key ? AGENT_SVGS[key] : undefined;
  const style = plain ? undefined : { color: agentBrandColor(kind) };
  if (svg) {
    return (
      <span
        className={`ai-logo ${className}`.trim()}
        style={style}
        data-agent-icon={kind ?? ''}
        title={title}
        aria-hidden
        dangerouslySetInnerHTML={{ __html: svg }}
      />
    );
  }
  return (
    <span className={`ai-logo ${className}`.trim()} style={style} data-agent-icon={kind ?? ''} title={title} aria-hidden>
      <Bot />
    </span>
  );
}
