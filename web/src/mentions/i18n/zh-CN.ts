import type { en } from './en';

export const zhCN: Record<keyof typeof en, string> = {
  'mentions.list': '提及',
  'mentions.unreadable': '无法读取“{name}”。',
  'mentions.chat.terminal': '终端“{name}”显示：',
  'mentions.chat.terminalIn': '终端“{name}”（{where}）显示：',
  'mentions.chat.thisMachine': '{name}（本机）',
};
