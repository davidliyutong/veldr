import type { en } from './en';

export const zhCN: Record<keyof typeof en, string> = {
  'whiteboard.title': '白板',
  'whiteboard.description': '在标签页中打开 Excalidraw 白板，内容保存在服务器上，自动保存，不会覆盖别处的修改，可关联多个工作区。',
  'whiteboard.newTab': '白板',
  'whiteboard.untitled': '未命名白板',
  'whiteboard.deleted': '白板已删除',
  'command.whiteboard.open': '新建白板标签页',

  // Toolbar & switcher
  'whiteboard.boards': '白板列表',
  'whiteboard.boardsHere': '当前工作区',
  'whiteboard.boardsOther': '其他白板',
  'whiteboard.boardsEmpty': '暂无白板。',
  'whiteboard.newBoard': '新建白板',
  'whiteboard.newBoardInTab': '在新标签页中打开',
  'whiteboard.renamePlaceholder': '白板名称…',
  'whiteboard.renameHint': '{title} · 双击重命名',
  'whiteboard.titleGone': '{title} · 已删除',
  'whiteboard.toolbar': '白板操作',
  'whiteboard.deleteBoard': '删除白板',
  'whiteboard.deleteConfirmTitle': '删除白板？',
  'whiteboard.deleteConfirm': '确定永久删除“{title}”吗？所有指向它的标签页将显示为已删除。',
  'whiteboard.deleteConfirmButton': '删除',
  'whiteboard.deleteN': '删除 {n} 个白板…',
  'whiteboard.deleteNTitle': '删除 {n} 个白板？',
  'whiteboard.deleteNConfirm': '将永久删除{names}，此操作无法撤销。所有指向它们的标签页将显示为已删除。',
  'whiteboard.deleteNButton': '删除 {n} 个白板',
  'whiteboard.panel.open': '打开',

  // The landing of a new whiteboard tab
  'whiteboard.landing.title': '白板',
  'whiteboard.landing.hint': '新建一张白板，或打开最近使用过的白板。',
  'whiteboard.landing.hintReadOnly': '打开一张白板以查看。',
  'whiteboard.landing.opened': '{when}打开',
  'whiteboard.landing.edited': '{when}编辑',
  'whiteboard.landing.more': '再显示 {n} 个',
  'whiteboard.landing.forget': '从最近列表中移除',

  // The right sidebar's panel
  'whiteboard.panel.title': '白板',
  'whiteboard.panel.filter': '按名称筛选',
  'whiteboard.panel.scope': '显示的白板',
  'whiteboard.panel.all': '全部',
  'whiteboard.panel.here': '当前工作区',
  'whiteboard.panel.sort': '排序',
  'whiteboard.panel.sortModified': '按修改时间',
  'whiteboard.panel.sortTitle': '按名称',
  'whiteboard.panel.noMachine': '没有显示的机器。',
  'whiteboard.panel.noMatch': '没有匹配的白板。',
  'whiteboard.panel.rename': '重命名',
  'whiteboard.panel.duplicate': '创建副本',
  'whiteboard.copyOf': '{title} 副本',
  'whiteboard.copyOfN': '{title} 副本 {n}',
  'whiteboard.panel.renameNamed': '重命名“{title}”',
  'whiteboard.panel.deleteNamed': '删除“{title}”',

  // Workspace bindings
  'whiteboard.workspaces': '工作区',
  'whiteboard.workspacesCount': '{count} 个工作区',
  'whiteboard.workspacesOne': '1 个工作区',
  'whiteboard.workspacesNone': '未绑定工作区',
  'whiteboard.workspacesTitle': '绑定工作区',
  'whiteboard.workspacesEmpty': '暂无可用工作区。',
  'whiteboard.workspacesCurrent': '当前',

  // Save status & optimistic concurrency conflict
  'whiteboard.status.loading': '正在加载…',
  'whiteboard.status.saved': '已保存 · v{version}',
  'whiteboard.status.saving': '正在保存…',
  'whiteboard.status.dirty': '有未保存的更改…',
  'whiteboard.status.readOnly': '只读 · v{version}',
  'whiteboard.status.conflict': '版本冲突',
  'whiteboard.status.tooLarge': '超过 16 MiB 上限',
  'whiteboard.status.error': '保存失败',
  'whiteboard.saveNow': '立即保存',

  'whiteboard.conflict.banner': '该白板已在别处被更新（服务器版本为 v{serverVersion}，当前编辑基于 v{baseVersion}）。',
  'whiteboard.conflict.reload': '重新加载最新版本',
  'whiteboard.conflict.overwrite': '保留本地并覆盖',

  // Missing / error states
  'whiteboard.notFoundTitle': '找不到白板',
  'whiteboard.notFoundHint': '该白板已被删除，或不存在于当前 Hub 中。',
  'whiteboard.retry': '重试',

  // Error codes
  'whiteboard.error.payload_too_large': '白板内容超过 16 MiB 保存上限，请移除大图片或部分元素后再保存。',
  'whiteboard.error.version_conflict': '该白板已在别处更新（当前版本 v{version}），请重新加载或覆盖后继续。',
  'whiteboard.error.not_found': '找不到该白板。',
  'whiteboard.error.forbidden': '你没有修改白板的权限。',
  'whiteboard.error.read_only': 'Hub 数据库当前为只读状态。',
  'whiteboard.error.limit_exceeded': '已达到白板数量上限。',
  'whiteboard.error.network': '无法连接到 Hub。',
  'whiteboard.error.failed': '白板请求失败：{error}',
};
