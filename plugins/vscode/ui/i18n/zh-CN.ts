// The VS Code plugin's Chinese messages.
import type { en } from './en';

export const zhCN: Record<keyof typeof en, string> = {
  'command.section.code': 'VS Code',
  'settings.plugins.vscode.enabled': 'VS Code',
  'settings.plugins.vscode.enabled.desc': '在隔离来源的窗格里显示 VS Code 窗口（code-server，第一次在某台机器上打开时下载）。',
  'plugins.vscode.release':
    '此 Hub 将不再使用各台机器上的 code-server。如果同一节点没有其他 Hub 保持 VS Code 连接，code-server 会停止，VS Code 内置终端里的进程也会结束。',
  'plugins.vscode.title': 'VS Code',
  'plugins.vscode.description': '在窗格里打开任意机器上某个文件夹的 VS Code（code-server）：编辑器、更改和 Git Graph。',
  'settings.section.codeServer': 'VS Code',
  'settings.codeServer.install': 'VS Code 如何安装到机器上',
  'settings.codeServer.install.desc':
    'code-server 如何安装到机器上。“从这台电脑上传”适用于无法访问互联网的机器；另外两种方式失败时会改用上传。下次启动 VS Code 时生效。',
  'settings.codeServer.install.push': '从这台电脑上传',
  'settings.codeServer.install.download': '由机器自行下载',
  'settings.codeServer.install.existing': '使用机器上已安装的',
  'settings.codeServer.path': '已安装的 code-server',
  'settings.codeServer.path.desc':
    '用于“使用机器上已安装的”：它在机器上的路径（绝对路径或以 ~/ 开头）。留空则在 PATH、~/.local/bin、/opt/homebrew/bin、/usr/local/bin、/usr/bin 和 /snap/bin 中查找。',
  'settings.codeServer.path.placeholder': '自动查找',
  'command.code.diff': '在 VS Code 中查看更改',
  'command.code.gitGraph': '打开 Git Graph',
  'command.code.reload': '重新加载 VS Code',
  'command.code.stop': '停止 VS Code…',
  'code.title': 'VS Code',
  'code.stopped': '{machine} 上的 VS Code 已在本页面停止。',
  'code.start': '启动 VS Code',
  'code.machineDisabled': '{machine} 已禁用，那里的 VS Code 不可用。',
  'code.enableMachine': '启用 {machine}',
  'code.openInCode': '在 VS Code 中打开',
  'code.openNamed': '在 VS Code 中打开 {name}',
  'code.noAgentPane': '没有可接收的窗格：请先聚焦一个智能体窗格',
  'code.noAgentInWorkspace': '{workspace}（这个 VS Code 窗格所在的工作区）里没有智能体窗格',
  'code.stopAsk': '停止 {machine} 上的 VS Code…',
  'code.stopTitle': '要停止 {machine} 上的 VS Code 吗？',
  'code.stopBody':
    '这会结束该机器上供所有窗口和所有设备使用的 VS Code：此处打开了 {n} 个 VS Code 窗格。其中未保存的更改会丢失。窗格可以重新启动它。',
  'code.stopBodyOne':
    '这会结束该机器上供所有窗口和所有设备使用的 VS Code：此处打开了 {n} 个 VS Code 窗格。其中未保存的更改会丢失。窗格可以重新启动它。',
  'code.stopConfirm': '停止 VS Code',
  'code.stopDone': '{machine} 上的 VS Code 已停止。',
  'code.stopFailed': '无法停止 {machine} 上的 VS Code：{error}',
  'code.openFailed': '无法在此窗口打开 VS Code 工作区。',
  'code.crashed': 'VS Code 视图意外停止（{detail}）。',
};
