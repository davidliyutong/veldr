// The agents plugin's Chinese messages.
import type { en } from './en';

export const zhCN: Record<keyof typeof en, string> = {
  'settings.plugins.agents.enabled': '编程智能体',
  'settings.plugins.agents.enabled.desc':
    '在各机器上找出终端中每个编程智能体（Claude Code、Codex）的会话：状态栏显示它的用量，终端核心重新启动后，智能体会回到它自己的对话中。',
  'agents.title': '编程智能体',
  'agents.description':
    '在机器上识别终端中运行的编程智能体（Claude Code、Codex、Antigravity、Kimi Code、Grok、OpenCode）会话：支持下拉卷帘富文本预览、会话用量统计与工作区恢复。',
  'agents.continueInChat': '在对话中继续',
  'agents.continueInChat.title': '在对话中继续这个 {agent} 会话',
  'agents.switchToChat.label': '切到对话',
  'agents.switchToChat.title': '优雅退出当前 CLI 并在对话面板中继续这个 {agent} 会话',
  'agents.switchToChat.confirmTitle': '将 {agent} 切换到对话面板？',
  'agents.switchToChat.confirmMessage': '{agent} 当前正在此终端中运行。切换将先优雅退出 CLI 进程，然后在对话面板中继续此会话。',
  'agents.switchToChat.confirmButton': '切换到对话',
  'agents.switchToChat.exitTimeout':
    '已向 {agent} 发送 {command}，但 {seconds} 秒后它仍未退出。它可能正在终端中询问什么：请在终端中回答或退出 {agent}，再点击「在对话中继续」。',
  'agents.switchToChat.noTerminal': '无法让 {agent} 退出：它的终端没有显示在此页面上。请先显示该终端，再重试。',
  'agents.switchToChat.stillWorking': '发送 Ctrl+C 后 {agent} 仍在工作或等待回答。请在终端中完成或停止它的这一轮，再重试。',
  'agents.switchToChat.menu': '{agent} 在终端中显示了一个列表或对话框，按回车会选中当前选项。请先在终端中回答或关闭它，再重试。',
  'agents.switchToChat.showTerminal': '显示终端',
  'command.agents.preview.cycle': '切换智能体预览形态',
  'agents.inbox.title': '智能体',
  'agents.inbox.working': ' · {n} 个工作中',
  'agents.inbox.pending': ' · {n} 个需要处理',
  'agents.inbox.nothingPending': ' · 无待处理',
  'agents.inbox.noPending': '没有等待你处理的智能体',
  'agents.inbox.open': '打开',
  'agents.inbox.focus': '聚焦窗格',
  'agents.inbox.dismiss': '忽略',
  'agents.inbox.markRead': '标为已读',
  'agents.inbox.mutePane': '静音标签页',
  'agents.inbox.openN': '打开 {n} 个智能体',
  'agents.inbox.dismissN': '忽略 {n} 条通知',
  'agents.inbox.markReadN': '将 {n} 条标为已读',
  'agents.inbox.mutePanesN': '静音 {n} 个标签页',
  'agents.inbox.markAllRead': '全部标为已读',
  'agents.inbox.waitingOnly': '只看等我回答的',
  'agents.inbox.noneWaiting': '没有智能体在等你回答',
};
