import type { en } from './en';

export const zhCN: Record<keyof typeof en, string> = {
  'pdf.title': 'PDF 阅读器',
  'pdf.description': '在预览、编辑器和 Git 差异中用 pdf.js 显示 PDF：翻页、缩放、文本查找和链接，文件被重新写入时保持阅读位置。',
  'pdf.previousPage': '上一页',
  'pdf.nextPage': '下一页',
  'pdf.page': '页码',
  'pdf.pageLabel': '第 {page} 页',
  'pdf.zoomIn': '放大',
  'pdf.zoomOut': '缩小',
  'pdf.fitWidth': '适合宽度',
  'pdf.resetZoom': '重置缩放',
  'pdf.find': '在文档中查找',
  'pdf.findPrevious': '上一个匹配（Shift+Enter）',
  'pdf.findNext': '下一个匹配（Enter）',
  'pdf.failed': '无法显示这个 PDF。可以下载，或在 VS Code 中打开。',
  'pdf.annotation': '[{type} 批注]',
  'pdf.showComment': '显示批注',
};
