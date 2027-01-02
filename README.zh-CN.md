# veldr

[English](README.md) | 简体中文

桌面优先、多机器、为智能体而设计的 IDE：在一个应用里使用本机与远端机器上的终端、编程智能体和文件。
由你自己运行的 Hub（在桌面应用内，或以无头方式运行在服务器上）通过 ssh 连接各台机器；桌面应用和手机经端到端加密连接 Hub。
终端运行在各自的机器上，关闭应用后仍继续运行。

> 以英文版 README 为准；参数、快捷键等参考资料只有英文版，见 [docs/reference.md](docs/reference.md)。

![一个窗口里的工作站和 GPU 服务器：agent 收件箱里 Claude Code 在等待处理，分屏里是对话和终端，旁边是 GPU 监控](docs/images/overview.zh-CN.png)

## 功能

- **终端**使用 Ghostty 和 WebGL，支持 kitty 键盘协议、鼠标、输入法、滚动回看、查找和 OSC 52 复制（[26](docs/features/26-web-terminals.md)）。
  在桌面或手机上重新连接内置终端服务时，即使程序一直没有新输出，也能恢复正在运行的终端画面和输入模式。
- **工作区、标签页和分屏**：各设备共享工作区、标签页和分屏结构。
  每台电脑分别记住上次选中的机器、工作区、标签页、窗格和分屏比例。
  可以拖动、分屏、固定标签页，也可以把标签页移到独立窗口。
  面板可以放在右侧栏或窗格下方的底部面板里（[04](docs/features/04-layout-and-keyboard.md)）。
  面板的标签（Git 的历史、变量库的预设）可以拖出来，作为单独的一节上下排列（[52](docs/features/52-ui-components.md#panels)）。
  独立窗口只是标签页的查看器：关闭它会把整个标签页送回主窗口，不会关闭任何内容。
  不同窗口的编辑器和工作树差异共享修改和撤销历史。
  其他设备关闭了你正在编辑的文件，你仍能在本机继续编辑和保存。
- **键盘**：默认快捷键很少，几乎所有按键都留给终端；每个快捷键都可以重新绑定或取消。
  按下组合键的第一个键后，会列出可以接着按的键（[04](docs/features/04-layout-and-keyboard.md)）。
  在面板按钮上滚动时，按工具滑动方向切换同组面板。
- **撤销**：关闭窗格、标签页和工作区，移动标签页，把文件移到废纸篓，归档对话，都会立即生效并可以撤销；还能撤销时，关闭的终端里的程序仍在运行。
  在终端、编辑器和输入框之外按 ⌘Z（Ctrl+Z）撤销最近的一项，“撤销历史”列出其余各项（[04](docs/features/04-layout-and-keyboard.md)）。
- **通知历史**：toast 和请求消失后仍留在状态栏的铃铛里，铃铛显示你没看到的条数；还能撤销的操作也可以从那里撤销（[52](docs/features/52-ui-components.md#feedback)）。
- **终端比应用活得久**：每个终端由所在机器上的一个小进程托管，应用、Hub 或机器上的节点停止或升级时，程序都继续运行（[21](docs/features/21-terminal-core.md)）。
  机器重启后，标签页恢复为各自目录里的 shell，你可以继续上次确认的智能体会话，也可以另选会话（[33](docs/features/33-workspace-restore.md)）。
  “重新启动程序”在结束旧进程前会核对终端。
  如果重启中断，请先检查机器菜单中的“其他终端”，再决定是否重试。
  用新 Shell 恢复的窗格会显示提示。
  内置服务会先记录用户对保留终端的关闭请求，再结束程序，避免节点中断后重新打开已关闭的终端。
  可以在**设置 › 机器**中检查终端和聊天宿主的占用情况。
  旧版外部终端服务会继续运行，等程序全部结束后可[切换到内置服务](docs/deployment.md#switching-an-idle-legacy-terminal-service)。
- **多机器**：可以添加 `~/.ssh/config` 里的任意主机或任意 ssh 目标：每台机器一条 ssh 连接，无需预先安装任何东西，也不在机器上开放网络端口（[02](docs/features/02-multi-machine-transport.md)）。
  SSH 登录对话框切换机器时会清空之前输入的内容。
  共用同一个主目录的集群节点仍是各自独立的机器（[40](docs/features/40-shared-homes.md)）。
- **为智能体而设计**：汇总所有机器上等待你或已完成的智能体，并发出通知；能在终端里识别 Claude Code、Codex、Antigravity、Gemini、OpenCode、Pi 等，并显示其会话的上下文用量（[07](docs/features/07-agent-native-workflow.md)、[35](docs/features/35-agent-native-view.md)）。
- **对话**：标签页可以是与 Claude Code、Codex、Antigravity、Kimi Code 或 Grok 的对话，智能体在任意机器上不经终端运行：含公式和图表的 Markdown、在卡片里回答的权限请求和提问、图片和文件、排队消息、旁聊、分叉、回退和切换智能体。
  独立对话移交后，其他窗口和手机上的原对话也会转为只读。
  会话可以在终端和对话之间双向切换（[37](docs/features/37-agent-chats.md)）。
  批量导出对话时，ZIP 保留中文文件名，重名文件会自动编号。
  Pi 文字对话需要在目标机器上允许完全访问，并将对话权限设为完全访问。
  Pi 对话与终端会话独立保存。
  停止终端服务不会中断由独立对话宿主运行的对话。
  所有对话空闲后，节点会自动重试待处理的对话宿主升级。
  消息送达情况未确认时，在同一窗口重新打开对话，内存中未修改的草稿会保留提示。
  重试前请先核对对话记录和队列。
- **交给智能体**：右键文件、文件夹、终端、Git 改动、提交、进程或选中的文字，即可把它交给某个对话或终端里的编程智能体，内容停在输入框里，由你发送。
  也可以先从各个面板把这些东西收进上下文篮，再一起交出去（[07](docs/features/07-agent-native-workflow.md#handing-work-to-agents)）。
- **@ 提及**：在对话或提交信息里输入 `@`，即可提及文件、机器或终端，终端会把屏幕上的文字带进来（[52](docs/features/52-ui-components.md#lists-dropdowns-and-fields)）。
- **终端历史**：为某台机器开启后，终端服务重启后，每个终端会在新 shell 上方显示之前的输出（[36](docs/features/36-terminal-history.md)）。
- **VS Code**：启用这个可选插件后，可以在终端旁打开 [VS Code](docs/features/05-vscode-panes.md)。
  Hub 可以在每台机器上安装 code-server，机器无需连接外网。
  关闭 VS Code 或重启插件会释放 code-server。
  如果同一节点上没有其他 Hub 保持 VS Code 连接，code-server 会停止，VS Code 内置终端里的进程也会结束。
- **程序窗口**：远端 Linux 机器上程序的窗口（matplotlib、MuJoCo、Isaac Sim）在应用窗口中打开；机器有 GPU 时用 GPU 绘制，只在你看着时传输（[14](docs/features/14-gui-windows.md)）。
- **快速预览**：在终端里 ⌘/Ctrl+点击路径，即可在旁边预览图片、视频、音频、PDF、代码或 Markdown；构建重新写出文件后，预览随之更新（[06](docs/features/06-quick-look-and-files.md)）。
- **与机器互传文件**：把文件粘贴或拖到窗格里即可上传；把一台机器的文件拖到另一台机器的终端或文件资源管理器（或剪切后到那里粘贴），就会复制过去；任何路径都可以下载，文件夹打包成 zip；所有传输都可以在状态栏里查看（[06](docs/features/06-quick-look-and-files.md)、[52](docs/features/52-ui-components.md#drops-and-cut-and-paste)）。
  上传前若选中的项目同名，可以选择其中一个或保留两份。
  剪切粘贴后，跳过或未完成的项目仍留在文件资源管理器的剪贴板中，可以再次粘贴。
- **每个终端里都有 `veldr`**：在应用启动的终端里运行 `veldr FILE`，就会在你的窗口的编辑器里打开该文件，就像 VS Code 的 `code FILE`；运行 `veldr FOLDER` 会把该文件夹打开为工作区（[49](docs/features/49-terminal-command.md)）。
- **公式**：鼠标停在智能体输出的 LaTeX 公式上，即可看到排版后的公式并复制源码（[19](docs/features/19-formulas-in-panes.md)）。
- **文件资源管理器**：跟随当前终端的机器文件树，以及保存前检查文件变化的编辑器（[28](docs/features/28-file-explorer.md)）。
  在本应用内改名或移动文件，未保存的修改会跟着文件走。
  如果其他设备移走或删除了文件，保存会将草稿写回原路径。
  如果在重建期间出现了同名文件，编辑器会提示冲突。
  如果原文件夹也已消失，可用「另存为」将草稿保存到其他位置。
  双击文件夹进入目录，点击地址栏的当前文件夹可输入路径，用后退和前进重访目录。
  右键点击终端可以打开当前目录，或在这里新建工作区。
文件树和文件名搜索共用 `files.exclude` 排除规则。
文件名搜索和文本搜索都可以通过搜索框旁的按钮包含被 `.gitignore` 忽略的文件。
  在插件页或文件设置中开关 Markdown 预览，编辑器都会保留未保存的修改。
  如果桌面提示已配对的 Hub 无法核对更改，请升级 Hub 并重新连接后再保存。
  如果旧节点无法核对文件内容或暂存文件权限，请重新连接机器后再保存。
  如果保存结果未确认，请保持编辑器打开并重新连接。
  编辑器会核对文件内容，保留提交之后的修改。
- **Git**：不用 VS Code 也有 VS Code 的源代码管理和 Git Graph，作用于任意机器上当前窗格所在的仓库（[31](docs/features/31-git.md)）。
  如果编辑器在保存回执丢失后确认了暂存内容，请先检查工作区，再提交或取消暂存。
- **项目搜索**：像 VS Code 的搜索视图一样，在任意机器上的文件夹中查找文本（[41](docs/features/41-project-search.md)）。
- **项目统计**。选择主机和文件夹，按语言统计已保存的文件和行数，桌面端只接收汇总数据（[54](docs/features/54-project-statistics.md)）。
- **LaTeX Studio**。打开 TeX 或 BibTeX 文件时，若只有 LaTeX Studio 匹配，就会自动打开面板。
  若有多个匹配项，可以选择面板或仅使用编辑器。
  面板可用于查看章节、预览公式和从多个文献库插入引用，也可以选择包含未保存的文献编辑。
  文件菜单中可以按扩展名设置这台设备上的默认打开方式。
在 BibTeX 文件中可以按 DOI 或 arXiv 编号查询，核对条目后再追加。
使用 `\includegraphics{figures/plot.png}` 等明确的相对路径，可加入项目中已保存的 PNG、JPEG 或 PDF 插图。
主机支持隔离运行系统 pdfTeX 时，可确认单次编译未保存的源码，在源码行与 PDF 之间双向跳转（[55](docs/features/55-latex-studio.md)）。
编辑章节时，可以选择编译原主文件，把未保存的修改一并纳入，也可以单独编译该章节。
检测到被引用的 TeX 文件有修改或被替换后，需要重新编译才能继续在源码和 PDF 之间跳转。
窄窗中可用“显示源码”和“显示 LaTeX Studio”来回切换，编辑时保留 PDF 和缩放。
- **浏览器与端口转发**：浏览器标签页通过打开时才建立的端口转发显示机器 `localhost` 上的服务，也可以让你指定的主机经某台机器的网络访问，还有固定在侧栏的 Web Apps 和相互隔离的身份（[32](docs/features/32-browser-and-ports.md)、[45](docs/features/45-web-apps.md)）。
- **系统监控与任务管理器**：每台机器的 CPU、内存、GPU、网络、磁盘和进程树（[34](docs/features/34-system-monitor.md)）。
- **白板**：标签页中的 Excalidraw 白板，边画边由 Hub 保存（[51](docs/features/51-whiteboard.md)）。
  所有窗口实时显示同一块板，同一时间只有一个窗口能画：同一个应用的其他窗口直接画就接管；正在画的窗口里这块板失去焦点后，另一台设备可以直接画，否则点**在这里画**接管。
  关闭窗格、窗口或退出应用都不会询问白板，除非 Hub 连不上或存不上时还有笔画没存好；这期间白板只能查看。
  如果其他窗口修改了绑定的工作区，请核对刷新后的列表再试。
- **数据库查看器**：可选插件：查看 PostgreSQL、MySQL 和 MongoDB 连接以及任意机器上 SQLite 文件中的表和数据行，开启编辑前保持只读。MySQL 仅允许编辑支持事务的表（[50](docs/features/50-database-viewer.md)）。
  切换 SQLite 文件后恢复只读。
  刷新数据页或关闭编辑后，需要重新确认删除。
  四种数据库均能识别仅改变字母大小写的并发修改，SQL 生成列保持只读。
  MongoDB 副本集在事务内批量删除，独立服务器遇到并发修改时可能仅删除部分文档，界面会显示实际数量。
- **变量库**：API 密钥用你的主口令加密，保存在 Hub 所在电脑上，编程智能体经你批准后通过 MCP 服务器读取，也可以注入新建的终端和对话（[30](docs/features/30-variable-vault.md)）。
  它还能记住 SSH 机器的密码（[02](docs/features/02-multi-machine-transport.md)）。
- **AI 用量**：各机器上已登录的 AI 订阅还剩多少，以及你的会话按 API 价格折算的费用。
  Hub 每天从 LiteLLM 更新价表。
  “设置 › 模型定价”显示价表的拉取时间和上次检查结果，可以立即拉取，也可以按模型 ID 补充单价。
  离线或首次下载成功前，费用显示为未知。
  缺价的用量可在有价格后补算，调价不会改变已存费用，聊天状态栏也一样。
  停用定价也会停用价表提供的上下文窗口（[29](docs/features/29-ai-usage.md)、[57](docs/features/57-model-pricing.md)）。
- **布局检查**。可信的启动程序可以申请[查看布局](docs/reference.md#local-layout-inspection)，最多共享一分钟，随时可以停止。
  共享前请核对工作区和 Hub。
  查看插件状态、采样帧间隔和单次截图分别需要你的同意。
  批准截图前请检查整个窗口的内容。
  使用内置 Hub 时，还可以共享可见终端和对话的状态，以及编辑器是否有未保存的改动。
  你可以单独批准展开一次侧栏，或更改一次指定插件的应用级或当前机器设置。
- **诊断**。在输出面板预览筛选后的报告，确认后可复制或保存压缩包，默认不含日志正文。
  还可以查看匿名事件顺序、编译和扫描耗时，以及价表版本差异（[56](docs/features/56-diagnostic-evidence.md)）。
- **AI 提供方**：应用调用模型的所有方式（API 端点、各机器上已登录的编程智能体、本地模型）集中在一个列表里，按用途选择（[44](docs/features/44-ai-providers.md)）。
  更换端点或 API 密钥后，刷新模型列表即可查看新来源的模型。
  若其他窗口已修改同一提供方，请核对刷新后的设置再保存。
- **AI 助手**内置于应用，可生成提交说明、审查差异、解释和翻译选中的文字，还支持行内补全和语音听写。
  除听写外，每项都可以另选一个备用模型，在所选模型用不了或请求失败时使用（[43](docs/features/43-ai-assistant.md)）。
- **智能体协作（可选）**：先在设置中安装智能体协作插件，再为工作区开启协作。
  在该工作区开始的对话会获得一个 MCP 服务器，可以互相发消息，并在你确认后使用该工作区的终端和桌面应用的浏览器标签页；还有用 Git 管理版本、不修改 `$HOME` 的共享智能体配置（[47](docs/features/47-agent-collab.md)、[48](docs/features/48-agent-browser-cdp.md)）。
- **插件**。终端历史已并入终端。
  安装包随附[核心插件](spec/plugin-distribution.json)，内置 AI 助手可以停用，对话和 VS Code 等可选功能按需安装。
  在「设置 › 插件管理」中开关已安装的插件，大多数开关立即生效。
  可以[从 ZIP 安装插件](docs/deployment.md#installing-plugins)，也可以在「插件市场」中浏览[官方目录](https://veldr.app/plugins)、随应用分发的插件和自己添加的目录。
  插件市场可筛选全部、已安装或未安装的插件。
  勾选多个插件后，可以连同缺少的依赖一起安装，也可以批量卸载。
  如果停用或卸载会影响其他插件，Hub 会阻止操作并列出原因。
  卸载插件后，它的设置保留在文件中，重新安装后自动生效。
  打开「详情」可更新或卸载插件，查看版本、签名密钥、所在进程和各 Node 的同步状态。
  应用会自动验证官方插件的更新，停止加载已吊销的插件。
  安装未签名包需要二次确认。
  随应用分发的 ZIP 插件都能导出，也可以[独立开发替换版本](CONTRIBUTING.md#developing-a-shipped-plugin)。
  在 Hub 安装一次即可，已连接和后来重连的 Node 都会自动接收已启用插件所需的机器端代码。
  需要重启的插件会保持当前状态，直到你确认「重启插件」。
  待处理的移除和更新也会在这时生效。
  确认框会说明重启的是本地还是远端 Hub 上的插件。
  如果要关闭或移除插件，还会显示当前窗口有多少个窗格会因此无法使用。
  连接这台 Hub 的所有设备都会短暂断开并重新连接插件，普通终端里的程序继续运行。
- **设置**：一个可搜索的设置标签页（界面语言、主题、密度、对比度与动态效果、终端字体和配色、通知、所有快捷键），每台机器可以有自己的值；保存在 Hub 所在主机上的 JSON 文件里，也可以直接手改（[13](docs/features/13-settings-and-appearance.md)）。
  保存机器设置前会检查其他窗口的修改。
  输入期间如果文本设置发生变化，可以保存自己的修改或采用最新值。
  “机器差异”中的批量操作遇到冲突会停下，之前已保存的项目仍然生效。
  可以在“机器差异”中清除已移除机器遗留的设置。
- **远程访问**。用电脑或手机连接[已发布的 Hub](docs/features/46-remote-mode.md)。
  所有已配对设备都能完全控制 Hub 和连接的机器。
  对于不再信任的设备，可以[撤销配对](docs/deployment.md#remote-mode-hublink)。
- **Mobile PWA**：在手机上，需要处理的事项排在最前，对话与桌面应用中一样，终端里的智能体 CLI 读成对话，桌面的终端带快捷键栏。
  检测到对话更新缺失时，手机会提示收件箱可能已过期，并提供刷新入口。
  经你的 Cloud 配对的手机会在智能体等待或完成时收到端到端加密的锁屏通知（[53](docs/features/53-mobile-pwa.md)）。
  重连后手机会重新核对待审批请求。
  断线后可在手机上核对结果未知的操作。
  手机会丢弃尚未发出的请求，收到对话宿主的接收凭据后会从待核对列表中移除对应消息。
  共享同一浏览器数据库的页面会协调重发，重发中断时请先在 Hub 上核对结果。
  断线满七天后无法重发，手机下次访问这条记录时会清除已保存的重发内容。
  终端输入不会自动重发，重新加载后也不保留输入内容。
  如果云端配对中断，请先核对 Hub 和云端的设备列表，再重新配对。
- **云端管理面板**：你自建的 Cloud 带有一个管理面板，用来管理你的账户、会话、已配对设备和 Hub，以及 Cloud 的用户和系统设置。
  宽窗口里的排法和桌面应用的设置页一样，窄窗口里和 Mobile PWA 一样（[52](docs/features/52-ui-components.md#the-cloud-portal)）。

## 截图

点击截图可查看原图。

<table>
  <tr>
    <td width="50%" valign="top">
      <a href="docs/images/vscode.zh-CN.png"><img src="docs/images/vscode.zh-CN.png" width="100%" alt="固定的 nanoGPT 项目，VS Code 窗格中打开了 train.py"></a>
      <br><b>VS Code 就在终端旁边：</b>智能体输出里的 <code>路径:行号</code> 可以在窗格所在机器的 VS Code 里打开；窗格标题栏上的按钮可以打开它的文件夹、diff 或 Git Graph。
    </td>
    <td width="50%" valign="top">
      <a href="docs/images/windows.zh-CN.png"><img src="docs/images/windows.zh-CN.png" width="100%" alt="GPU 服务器上固定的双源干涉图，合成在启动它的终端画面上"></a>
      <br><b>程序窗口：</b>远端 Linux 机器上 matplotlib 打开的窗口，会出现在独立的应用窗口里，支持鼠标和键盘。
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <a href="docs/images/quicklook.zh-CN.png"><img src="docs/images/quicklook.zh-CN.png" width="100%" alt="从文件资源管理器里预览一张训练 loss 曲线"></a>
      <br><b>快速预览：</b>不用离开工作区即可预览图片、视频、音频、PDF、代码、Markdown 或目录。
    </td>
    <td width="50%" valign="top">
      <a href="docs/images/chat.zh-CN.png"><img src="docs/images/chat.zh-CN.png" width="100%" alt="训练审查对话，包含 diff 和修改文件的权限请求"></a>
      <br><b>对话：</b>不经终端运行的智能体把 Markdown、公式、工具结果和 diff 流式写入与终端相同的布局，权限请求在卡片中回答。
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <a href="docs/images/files.zh-CN.png"><img src="docs/images/files.zh-CN.png" width="100%" alt="nanoGPT 文件树和编辑器里的 train.py"></a>
      <br><b>文件资源管理器：</b>跟随当前终端的目录，在编辑器中安全保存，不覆盖机器上同时发生的修改。
    </td>
    <td width="50%" valign="top">
      <a href="docs/images/git.zh-CN.png"><img src="docs/images/git.zh-CN.png" width="100%" alt="源代码管理面板、固定的提交图和 train.py 的 diff"></a>
      <br><b>Git：</b>不用 VS Code 也能使用源代码管理、分支与标签图和 Monaco diff。
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <a href="docs/images/monitor.zh-CN.png"><img src="docs/images/monitor.zh-CN.png" width="100%" alt="GPU 服务器的 CPU、内存、两块 GPU、网络、磁盘和训练进程"></a>
      <br><b>系统监控与任务管理器：</b>实时机器资源和可搜索的进程树显示在同一个窗格里。
    </td>
    <td width="50%" valign="top">
      <a href="docs/images/settings.zh-CN.png"><img src="docs/images/settings.zh-CN.png" width="100%" alt="外观设置里的配色主题，以及插件和快捷键导航"></a>
      <br><b>设置：</b>搜索设置，选择外观和主题，配置插件和快捷键。
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <a href="docs/images/security.zh-CN.png"><img src="docs/images/security.zh-CN.png" width="100%" alt="远程访问设置和已配对设备"></a>
      <br><b>远程访问：</b>在设置中通过 SSH、WSS 或你自建的 Cloud 发布 Hub、配对设备或撤销配对。
    </td>
    <td width="50%" valign="top">
      <a href="docs/images/browser.zh-CN.png"><img src="docs/images/browser.zh-CN.png" width="100%" alt="浏览器窗格里的远端训练仪表盘和端口转发列表"></a>
      <br><b>浏览器与端口转发：</b>通过回环端口转发打开机器 localhost 上的服务，并查看监听和已转发的端口。
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <a href="docs/images/search.zh-CN.png"><img src="docs/images/search.zh-CN.png" width="100%" alt="Python 文件中的 learning_rate 搜索结果和匹配的源码"></a>
      <br><b>项目搜索：</b>使用筛选条件搜索，并在编辑器里打开匹配项。
    </td>
    <td width="50%" valign="top">
      <a href="docs/images/vault.zh-CN.png"><img src="docs/images/vault.zh-CN.png" width="100%" alt="已解锁的变量库，包含三个演示变量，未显示变量值"></a>
      <br><b>变量库：</b>加密保存变量并按机器授权，变量值保持隐藏。
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <a href="docs/images/usage.zh-CN.png"><img src="docs/images/usage.zh-CN.png" width="100%" alt="固定的 Claude、Codex、Kimi Code 和 Grok 用量，以及每日费用图"></a>
      <br><b>AI 用量：</b>比较不同提供方和机器上的订阅窗口、重置时间、余额和按 API 价格折算的费用。
    </td>
    <td width="50%" valign="top">
      <a href="docs/images/terminal-history.zh-CN.png"><img src="docs/images/terminal-history.zh-CN.png" width="100%" alt="两个恢复后的终端，以及保存的训练和 GPU 输出"></a>
      <br><b>终端历史：</b>恢复的工作区保留分屏布局，并在每个新 shell 上方显示保存的输出。
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <a href="docs/images/latex.zh-CN.png"><img src="docs/images/latex.zh-CN.png" width="100%" alt="当前文档的公式预览、目录和文献库入口"></a>
      <br><b>LaTeX Studio</b>。选中公式即可预览，并可从大纲跳转到源文件中的对应行。
    </td>
    <td width="50%" valign="top">
      <a href="docs/images/statistics.zh-CN.png"><img src="docs/images/statistics.zh-CN.png" width="100%" alt="Python 训练项目的文件数、代码行数和语言分布"></a>
      <br><b>项目统计</b>。在所选主机上统计文件，查看各语言的代码、注释和空行数。
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <a href="docs/images/formula.zh-CN.png"><img src="docs/images/formula.zh-CN.png" width="100%" alt="终端里的学习率公式和 KaTeX 弹出预览"></a>
      <br><b>公式：</b>鼠标停在终端里的 LaTeX 公式上，即可查看排版并复制源码。
    </td>
    <td width="50%" valign="top">
      <a href="docs/images/desktop.zh-CN.png"><img src="docs/images/desktop.zh-CN.png" width="100%" alt="隔离的桌面应用，显示终端、文件资源管理器和 train.py"></a>
      <br><b>桌面应用：</b>同一套工作区和功能在 Electron 外壳中运行，Hub 在应用内运行。
    </td>
  </tr>
  <tr>
    <td colspan="2" align="center">
      <a href="docs/images/diagnostics.zh-CN.png"><img src="docs/images/diagnostics.zh-CN.png" width="70%" alt="默认不含日志正文的诊断预览"></a>
      <br>诊断预览。复制前核对报告，需要时再勾选日志正文。
    </td>
  </tr>
</table>

手机上的 Mobile PWA，与同一个 Hub 配对：

<table>
  <tr>
    <td width="25%" valign="top">
      <a href="docs/images/mobile-home.zh-CN.png"><img src="docs/images/mobile-home.zh-CN.png" width="100%" alt="手机首页：对话的权限请求带批准和拒绝，Claude Code 在等待，下面是各工作区的对话、agent 和终端"></a>
      <br><b>需要你处理的</b>排在最前，权限请求在它那一行就能回答，下面是各工作区里打开的内容。
    </td>
    <td width="25%" valign="top">
      <a href="docs/images/mobile-preview.zh-CN.png"><img src="docs/images/mobile-preview.zh-CN.png" width="100%" alt="Claude Code 的预览：会话记录显示成对话，底部输入栏把消息输入到它的终端"></a>
      <br><b>agent CLI 的预览：</b>会话记录读成对话，输入栏把消息输入到 CLI。
    </td>
    <td width="25%" valign="top">
      <a href="docs/images/mobile-terminal.zh-CN.png"><img src="docs/images/mobile-terminal.zh-CN.png" width="100%" alt="Claude Code 在终端里请求权限，下方是快捷键栏"></a>
      <br><b>终端和快捷键栏：</b>agent 在终端里等你回答时显示。
    </td>
    <td width="25%" valign="top">
      <a href="docs/images/mobile-chat.zh-CN.png"><img src="docs/images/mobile-chat.zh-CN.png" width="100%" alt="训练评审对话，带 diff、公式和权限卡片"></a>
      <br><b>对话</b>与桌面应用里一样，权限请求在卡片里回答。
    </td>
  </tr>
</table>

## 快速开始

在 macOS、Windows 或 Linux 上从 [GitHub Releases](https://github.com/davidliyutong/veldr/releases) 下载[桌面应用](#桌面应用)即可开始使用，它自带 Hub。
用侧栏的「添加机器…」添加机器：OpenSSH 客户端能连到的任何主机都可以。

要在常开的 Linux 或 macOS 主机上运行无头 Hub，把 CLI 安装到 `~/.local/bin`（会用发布版本的 `SHA256SUMS` 校验）并启动：

```bash
curl -fsSL https://veldr.app/cli/install.sh | sh
veldr
```

[一个可执行文件](docs/features/42-typescript-backend.md)就包含了 Hub、机器服务和随附插件需要的运行时。
可以直接复制给同平台的另一台机器，无需安装 Node.js 或 Bun。
首次运行时会校验并缓存内嵌程序，主目录需允许执行文件并留有可用空间。

用 `veldr update` 更新到最新版本。
它不开放任何 TCP 端口：桌面应用通过 SSH 连接它，其他发布方式见[远程访问](#远程访问)。
在「设置 › 远程访问 › 配对设备」中配对设备，这里会显示一次性配对码及其二维码；有该主机 SSH 登录权限的桌面应用也可以通过 SSH（`veldr pair`）配对。
在手机上打开你自己部署的 Mobile PWA（[部署说明](docs/deployment.md#self-hosting-cloud--mobile-pwa-on-cloudflare)），以同样的方式配对。

从源码构建需要 Bun 1.4.5、Node.js 22.12+ 和 pnpm（`corepack enable`）：

```bash
make deps && make build
dist/packages/veldr-$(scripts/platform.sh)/veldr --agent-dir dist/release
```

`make build` 会把每个平台的压缩包放进 `dist/release/`；不带 `--agent-dir` 时，自己构建的 Hub 只能服务与它平台相同的机器。
全部参数见 [docs/reference.md](docs/reference.md)。

## 从 GitHub Releases 下载

[GitHub Releases](https://github.com/davidliyutong/veldr/releases) 上的每个版本都包含 Linux 和 macOS 的命令行程序、macOS、Windows 和 Linux 的桌面应用，以及覆盖所有文件的 `SHA256SUMS`：

| 系统 | 命令行程序（Hub 和机器端） | 桌面应用 |
| --- | --- | --- |
| macOS，Apple Silicon | `veldr-darwin-arm64.tar.gz` | `veldr-<version>-mac-arm64.dmg` 或 `.zip` |
| macOS，Intel | `veldr-darwin-amd64.tar.gz` | `veldr-<version>-mac-x64.dmg` 或 `.zip` |
| Linux x86-64 | `veldr-linux-amd64.tar.gz` | `veldr-<version>-linux-amd64.deb`、`veldr-<version>-linux-x86_64.AppImage` |
| Linux ARM64 | `veldr-linux-arm64.tar.gz` | `veldr-<version>-linux-arm64.deb`、`veldr-<version>-linux-arm64.AppImage` |
| 使用 musl 的 Linux（Alpine） | `veldr-linux-amd64-musl.tar.gz`、`veldr-linux-arm64-musl.tar.gz` | – |
| Windows x64 | –（Hub 在桌面应用内运行） | `veldr-<version>-win-x64.exe` |
| Windows ARM64 | –（Hub 在桌面应用内运行） | `veldr-<version>-win-arm64.exe` |

手动安装命令行程序：用 `SHA256SUMS` 校验压缩包，再运行其中的可执行文件：

```bash
name=veldr-linux-amd64        # 你的压缩包名，不含 .tar.gz
base=https://github.com/davidliyutong/veldr/releases/latest/download
curl -fL -O "$base/$name.tar.gz" -O "$base/SHA256SUMS"
sha256sum -c --ignore-missing SHA256SUMS    # macOS：shasum -a 256 -c --ignore-missing SHA256SUMS
tar -xzf "$name.tar.gz"
"./$name/veldr"
```

- 要安装指定版本，把 `latest/download` 换成 `download/<tag>`。
- 在 macOS 上，用浏览器下载的压缩包里的程序会被 Gatekeeper 拒绝运行：请像上面一样用 `curl` 下载，或在解压前运行 `xattr -d com.apple.quarantine "$name.tar.gz"`。
- musl 版本需要 `libstdc++` 和 `libgcc`（Alpine：`apk add libstdc++ libgcc`）。
- 请[同时升级 Hub 和客户端](docs/deployment.md#upgrading)。
  下次连接时，Hub 会更新各台机器上的程序，普通终端会话会保留。

## 桌面应用

桌面应用无法读取配对或 Web Apps 配置时，会保留本地会话数据。
升级和恢复时请同时更新桌面应用及其内置 Hub。
刷新失败时，设置页保留上次读取的列表和当前草稿，重新加载成功后才能保存。
若其他窗口在编辑期间更改了 Web Apps，请重新加载并核对后再保存。
清理身份时若发生中断，本地登录数据可能保留。
桌面应用不会用旧删除请求重试清理后来重建的目录。

桌面应用基于 Electron，支持 macOS、Windows 和 Linux；内置的 Hub 在「设置 › 远程访问」中发布之前不开放任何端口，应用也能连接远端 Hub。
内置 Hub 的状态保存在 `~/.veldr/`，与不带 `--instance` 运行的 `veldr` 相同，所以同一台电脑上两者只能运行其一。
启动时如有新版本会提示你，你同意后才下载安装包，校验后打开。

- **macOS**：把 DMG 里的应用拖入 Applications。
  如果 macOS 提示无法检查该应用是否包含恶意软件，按住 Control 点按应用并选择「打开」（macOS 15 及以后：在“系统设置 → 隐私与安全性”中选择「仍要打开」）。
  要让终端打开桌面、文稿、下载或外置磁盘，请在「设置 › 终端」中授予完全磁盘访问权限（要控制其他应用的程序还需要辅助功能权限）；采用临时签名（ad hoc）的版本每次更新后都需要重新授予。
- **Windows**：运行 x64 或 ARM64 安装程序；SmartScreen 提示时点「更多信息」→「仍要运行」。
  应用只能使用 SSH 机器（没有本机终端），经由 Windows 的 OpenSSH 客户端连接，且无法用密码登录：先用 `Push-Location "$env:USERPROFILE\.veldr"; ssh -F ssh_config <目标>; Pop-Location` 接受每台机器的主机密钥（应用的已知主机与你自己的分开），再把密钥加入 ssh agent（`ssh-add`）。
  Windows ARM64 版本暂不包含内置本地 AI 运行时，需等待上游 `veldr-ai-runtime` 发布对应架构包。
- **Linux**：`sudo apt install ./veldr-<version>-linux-amd64.deb`；Ubuntu 24.04 及以后请使用 deb 包，因为在那里 Chromium 的沙箱无法在 AppImage 中启动。
  AppImage 需要先 `chmod +x`，并需要 FUSE 2（`libfuse2`，Ubuntu 24.04 上为 `libfuse2t64`）。

在当前系统上自行打包：

```bash
make desktop-app                 # 未打包的应用，位于 dist/desktop/
make desktop-dist                # 当前系统的安装包
make desktop-install             # macOS：.app，并复制到 /Applications
```

路径、签名和隔离开发见[桌面部署说明](docs/deployment.md#desktop-app)。

## 远程访问

在「设置 › 远程访问」中通过 SSH、WSS 或[自建 Cloud](docs/deployment.md#self-hosting-cloud--mobile-pwa-on-cloudflare) 发布 Hub。
Hub 默认不开启 TCP 监听。
可以用配对码直连，也可以从 Cloud 目录选择已发布的 Hub。
手机还可以扫描 Cloud 二维码。

对于[无法通过 SSH 访问或没有显示器的服务器](docs/deployment.md#pair-a-headless-hub-through-cloud)，部署时在控制台登录并发布 Hub，再运行 `veldr pair --cloud`。
桌面端在 Hub 切换器选择「+ › Cloud」，手机在「Hub」中选择目标。
在两个屏幕上核对 Hub 和设备的指纹，均一致后在两端确认。
Cloud 条目优先尝试受信任的 WSS，再尝试 WebRTC。
直连条目保持独立。

**升级前**，请撤销不应继续控制 Hub 的设备。
所有保留配对的设备都会获得完整权限，包括手机和原来只能查看的设备。
请同步更新 Hub 和客户端，已有配对会保留。
详见[升级说明](docs/deployment.md#upgrading)和[安全模型](SECURITY.md)。

## 离线（air-gap）环境

各台机器不需要联网：机器自己下载不了的东西（它的程序、code-server 及其扩展、Claude Code 对话所需的 Agent SDK），由 Hub 经 ssh 送过去，每个下载都会校验摘要。
AI 用量插件通过能联网的机器查询订阅额度。
启用 `--offline` 后，Hub 会停用机器安装包下载，跳过额度和服务状态查询，标明缓存的额度已过期，仍可根据会话日志统计费用。
如果 Hub 所在主机也不能联网：

1. 在一台能联网的电脑上运行 `veldr fetch-assets DIR`；
2. 把 `DIR` 拷过去；
3. 用 `--offline --seed-dir DIR` 启动 Hub；
4. 若有机器的平台与 Hub 不同，再用 `--agent-dir` 指向一个放有该版本 `SHA256SUMS` 和这些平台压缩包的目录。

详见 [docs/deployment.md](docs/deployment.md#air-gapped-networks)。

## 文档

- [docs/reference.md](docs/reference.md)：参数、快捷键、环境变量、文件位置
- [docs/deployment.md](docs/deployment.md)：无头 Hub、远程模式、自建 Cloud 与 Mobile PWA、离线安装、远程资源、作为服务运行
- [cloud/README.md](cloud/README.md) 与 [mobile/README.md](mobile/README.md)：Cloud 的变量与密钥、在其他静态主机上部署 Mobile PWA
- [docs/architecture.md](docs/architecture.md)：组件与协议
- [docs/features/](docs/features/README.md)：每个功能一篇设计文档，包括考虑过的方案与取舍
- [SECURITY.md](SECURITY.md)：威胁模型与漏洞报告

## 开发

用 `make guide` 查看本地改动影响的测试。
`make playground` 在本机回环地址启动合成界面样例，`make playground PLAYGROUND_ARGS=--check` 用 Chromium 检查布局。
[Playground 检查工具](docs/reference.md#synthetic-command-inspection)可在独立浏览器中聚焦、展开合成命令并截图。

```bash
make dev-desktop   # 源码模式桌面应用（前端热更新，dev Hub 自动重启）
make dev-hub       # 以 --instance dev 运行编译后的无头 Hub
make check test    # 提交 PR 之前运行
```

见 [CONTRIBUTING.md](CONTRIBUTING.md)；
编码智能体请先读 [AGENTS.md](AGENTS.md)。

## 参与贡献

欢迎用中文或英文提 issue 和 PR，请先阅读 [CONTRIBUTING.md](CONTRIBUTING.md) 和[行为准则](CODE_OF_CONDUCT.md)。

## 许可证

[MIT](LICENSE)。
第三方许可证：Hub 程序的 Bun 运行时和 npm 依赖见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)，前端打包的依赖（包括 Ghostty 的终端库（MIT）、KaTeX 和 JetBrains Mono 字体）见桌面应用提供的 `/licenses.md`。
Hub 程序内嵌供各机器使用的 [herdr-core](https://github.com/herdrdev/herdr-core)（Apache-2.0），其许可证及依赖声明在发布包的 `licenses/herdr-core/` 中。
机器端带有 herdr 的智能体识别规则（Apache-2.0，见 [licenses/herdr-detect/](licenses/herdr-detect/)）。
Hub 程序还内嵌供 Linux 机器使用的视频编码器（FFmpeg，LGPL-2.1，以及 libvpx、libva 和 libdrm；见 [licenses/encoder/](licenses/encoder/)）。
code-server 和 Git Graph 使用各自的许可证，在运行时下载。
Git Graph 明确限制衍生作品分发，对原版的一般再分发授权不明确，因此不纳入公开发布包。
