import type { en } from './en';

export const zhCN: Record<keyof typeof en, string> = {
  'inspection.pairedTarget': '已配对的 Hub {hub} · 机器 {machine} · 工作区 {workspace}',
  'inspection.localTarget': '内置 Hub · 机器 {machine} · 工作区 {workspace}',
  'inspection.allow': '允许',
  'inspection.title': '允许启动应用的程序查看并修改当前工作区？',
  'inspection.detail':
    '请确认你信任启动应用的程序。在你停止共享或启动管道关闭（启动程序以及它转交管道的进程都已退出）之前，它可以读取当前工作区的布局和窗格活动状态、采样帧间隔、截取整个窗口、展开侧栏，并为整个应用或当前机器开启或关闭插件。它改动的设置在停止共享后仍会保留。',
};
