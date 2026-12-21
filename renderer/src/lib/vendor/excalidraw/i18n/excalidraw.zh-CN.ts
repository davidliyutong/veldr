// The strings of Excalidraw's interface its own zh-CN locale lacks (0.18.1:
// 91 of 513, which it would show in English: the arrow tool's hint and type,
// search, the font picker, image cropping…), nested as Excalidraw's locale
// files nest them, its {{placeholders}} kept. The build adds them to that
// locale (excalidrawPatch.ts); the locale's own strings stay as they are.
// whiteboardPatch.test.ts checks that each is one of Excalidraw's strings and
// that together they leave none of the installed version's in English.
export const EXCALIDRAW_ZH_CN = {
  labels: {
    changeStroke: '更改描边颜色',
    changeBackground: '更改背景颜色',
    arrowhead_crowfoot_many: '鸦脚（多）',
    arrowhead_crowfoot_one: '鸦脚（一）',
    arrowhead_crowfoot_one_or_many: '鸦脚（一或多）',
    more_options: '更多选项',
    arrowtypes: '箭头类型',
    arrowtype_sharp: '直线箭头',
    arrowtype_round: '曲线箭头',
    arrowtype_elbowed: '折线箭头',
    clearCanvas: '清空画布',
    toggleGrid: '切换网格',
    loadScene: '从文件加载画布',
    showFonts: '显示字体选择器',
    theme: '主题',
    link: {
      hint: '在此输入或粘贴链接',
      goToElement: '转到目标对象',
    },
    lineEditor: {
      editArrow: '编辑箭头',
    },
    followUs: '关注我们',
    discordChat: 'Discord 聊天',
    zoomToFitViewport: '缩放以适应视口',
    zoomToFitSelection: '缩放以适应选中内容',
    zoomToFit: '缩放以适应所有元素',
    installPWA: '在本地安装 Excalidraw（PWA）',
    autoResize: '启用文本自动调整大小',
    imageCropping: '图像裁剪',
    unCroppedDimension: '未裁剪尺寸',
    copyElementLink: '复制对象链接',
    linkToElement: '链接到对象',
    wrapSelectionInFrame: '用画框包裹选中内容',
  },
  elementLink: {
    title: '链接到对象',
    desc: '点击画布上的形状或粘贴链接。',
    notFound: '画布上找不到链接的对象。',
  },
  search: {
    title: '在画布上查找',
    noMatch: '没有找到匹配项…',
    singleResult: '个结果',
    multipleResults: '个结果',
    placeholder: '在画布上查找文本…',
  },
  buttons: {
    copyLink: '复制链接',
    systemMode: '跟随系统',
  },
  errors: {
    saveLibraryError: '无法将素材库保存到存储中。请将素材库保存为本地文件，以免丢失更改。',
  },
  element: {
    rectangle: '矩形',
    diamond: '菱形',
    ellipse: '椭圆',
    arrow: '箭头',
    line: '线条',
    freedraw: '自由书写',
    text: '文字',
    image: '图像',
    group: '编组',
    frame: '画框',
    magicframe: '线框图至代码',
    embeddable: '嵌入网页',
    selection: '选区',
    iframe: 'IFrame',
  },
  hints: {
    dismissSearch: '按 Esc 关闭搜索',
    arrowTool: '点击创建多个点，拖动创建单条线。再按 {{arrowShortcut}} 可切换箭头类型。',
    createFlowchart: '按住 Ctrl/Cmd 和方向键以创建流程图',
    enterCropEditor: '双击图像或按回车键以裁剪图像',
    leaveCropEditor: '点击图像外部或按回车键、Esc 键以完成裁剪',
  },
  shareDialog: {
    or: '或',
  },
  helpDialog: {
    createFlowchart: '从普通元素创建流程图',
    navigateFlowchart: '在流程图中移动',
    cropStart: '裁剪图像',
    cropFinish: '完成图像裁剪',
  },
  stats: {
    shapes: '形状',
    fullTitle: '画布与形状属性',
    generalStats: '常规',
    elementProperties: '形状属性',
  },
  toast: {
    copyToClipboardAsSvg: '已将 {{exportSelection}} 作为 SVG 复制到剪贴板\n({{exportColorScheme}})',
    elementLinkCopied: '链接已复制到剪贴板',
  },
  quickSearch: {
    placeholder: '快速搜索',
  },
  fontList: {
    badge: {
      old: '旧',
    },
    sceneFonts: '此画布中',
    availableFonts: '可用字体',
    empty: '没有找到字体',
  },
  userList: {
    empty: '没有找到用户',
    hint: {
      text: '点击用户以跟随',
      followStatus: '您正在跟随此用户',
      inCall: '用户正在语音通话',
      micMuted: '用户的麦克风已静音',
      isSpeaking: '用户正在讲话',
    },
  },
  commandPalette: {
    title: '命令面板',
    shortcuts: {
      select: '选择',
      confirm: '确认',
      close: '关闭',
    },
    recents: '最近使用',
    search: {
      placeholder: '搜索菜单和命令，发现隐藏功能',
      noMatch: '没有匹配的命令…',
    },
    itemNotAvailable: '命令不可用…',
    shortcutHint: '使用 {{shortcut}} 打开命令面板',
  },
};
