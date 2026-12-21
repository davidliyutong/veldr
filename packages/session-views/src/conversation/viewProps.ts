import type { MouseEvent, ReactNode } from 'react';
import type { MarkdownBase } from '../markdown/links';

/** Model picker visibility filter & settings shortcut passed from ChatPane
 * into Conversation and forwarded to Composer (#3). */
export interface ModelPickerConfig {
  /** Visible model IDs allowlist (empty or undefined = show all). Current model
   * always remains visible even if not in the allowlist. */
  visibleModels?: readonly string[];
  /** Opens Chat Settings directly to this agent's provider sub-page. */
  onManageModels?(): void;
  /** The user chose a model in the picker and the chat took it. */
  onModelChosen?(value: string): void;
}

/** Shared optional props added to ConversationProps (Conversation.tsx) and
 * supplied by ChatPane.tsx. */
export interface ConversationExtras {
  /** Brand logo element for the active agent kind. */
  agentIcon?: ReactNode;
  /** Active Git branch name (or detached commit short hash) of the chat's workspace. */
  branch?: string;
  /** Model visibility allowlist (#3). */
  modelPicker?: ModelPickerConfig;
  /** Show focus-instructions input and confirmation before compacting from the
   * context ring popover (chat.compactOptions; off by default). */
  compactOptions?: boolean;
  /** Whether the Model Pricing plugin is enabled (defaults to true). When
   * false, session cost is displayed as Unknown instead of a currency amount. */
  pricingEnabled?: boolean;
  /** Fork the conversation up to `upToSeq` (or its end when omitted) (#6). */
  onFork?(upToSeq?: number): void | Promise<void>;
  /** Opens a side chat (`/btw`): a fork of the conversation through its
   * newest finished reply, beside it, with question as its first message
   * (none: empty). Resolves once it opened and has the question; rejects
   * with why not (a command's error). Without it there are no side chats. */
  onSideChat?(question: string): Promise<void>;
  /** Open a referenced chat (e.g. the source chat of a cross-agent handoff). */
  onOpenChat?(chatId: string, kind?: string): void;
  /** The menu of the project folder named below the composer (a chat's
   * folder menu); without it the name is text. */
  onProjectMenu?(e: MouseEvent): void;
  /** Shows the branch named below the composer (the Git panel); without it
   * the name is text. */
  onBranchOpen?(): void;
}

/** Shared optional props forwarded from Conversation.tsx into Composer.tsx. */
export interface ComposerExtras {
  /** Agent kind id (e.g. 'claude', 'codex', 'agy'). */
  kind?: string;
  /** Brand logo element for the active agent kind. */
  agentIcon?: ReactNode;
  /** Machine & directory base for project label, Markdown preview and local FilePicker. */
  base?: MarkdownBase;
  /** Active Git branch name (or detached commit short hash) of the chat's workspace. */
  branch?: string;
  /** Current turn activity (e.g. 'compacting' for #9 loading indicator). */
  activity?: 'compacting';
  /** Model visibility allowlist (#3). */
  modelPicker?: ModelPickerConfig;
  /** Show focus-instructions input and confirmation before compacting from the
   * context ring popover (chat.compactOptions; off by default). */
  compactOptions?: boolean;
  /** Whether the Model Pricing plugin is enabled (defaults to true). When
   * false, session cost is displayed as Unknown instead of a currency amount. */
  pricingEnabled?: boolean;
  /** The menu of the project folder named below the composer (a chat's
   * folder menu); without it the name is text. */
  onProjectMenu?(e: MouseEvent): void;
  /** Shows the branch named below the composer (the Git panel); without it
   * the name is text. */
  onBranchOpen?(): void;
}
