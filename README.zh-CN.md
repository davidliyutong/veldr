# veldr

[English](README.md) | 简体中文

自带终端核心（沿用 [herdr-core](https://github.com/herdrdev/herdr-core) 的协议）的桌面优先、多机器、智能体原生 IDE：在一个桌面应用里使用本机与远端所有机器的工作区和终端，独立隔离的 VS Code（code-server）窗格点一下就能打开，并可通过端到端加密的 hublink 连接远端无头 hub。

> 英文版 README 为主版本，本文与其保持相同的章节结构。
> 参数、快捷键等参考资料统一维护在英文文档 [docs/reference.md](docs/reference.md) 中。

![一个窗口里的工作站和 GPU 服务器：agent 收件箱里 Claude Code 在等待处理，分屏里是对话和终端，旁边是 GPU 监控](docs/images/overview.zh-CN.png)

## 功能

- **硬件加速终端**：编译成 WebAssembly 的 Ghostty 终端库模拟每个终端，并用 WebGL 绘制。
  按键按窗格里程序的模式编码（包括 kitty 键盘协议），支持鼠标、中文输入法、滚动回看和 OSC 52 复制。
- **工作区、标签页和分屏**：保存在每台机器上的布局文档，在桌面窗口与已连接的远端客户端之间保持同步。
  用鼠标即可拖动、重命名、固定、分屏和排序，也可将标签页拖出或移至独立窗口并在不中断会话的情况下移回主窗口；右键任何东西都能打开它的命令菜单。
  固定的标签页排在最前，`cmd+w` 也不会关闭它。
  关闭后可以撤销，原来的程序仍在运行；在菜单里一次关闭多个标签页或工作区需要长按（菜单项会写明将结束多少个终端），会结束正在工作的智能体时则先询问。
  按住 Cmd（Windows 和 Linux 上为 Alt）左右来回滑动即可选择标签页，指针在左侧栏上时上下滑动则选择工作区，越过第一个工作区继续上滑则选择“智能体”区中的智能体，松开按键即切换（智能体已完成的任务随之标为已读）。
  两种滑动的方向都可以在“设置 › 窗格与标签页”中反转。
- **按键留给程序**：默认快捷键很少，几乎不占用终端里程序要用的按键；`ctrl+b` 把键盘焦点从编辑器移到窗格标题栏，再按一次移回；在终端里它仍归程序（如 tmux）。
  所有快捷键都可以重新绑定或取消，包括组合键。
- **自带终端核心**：每个终端由机器上一个独立的小进程托管，第一次显示某台机器的终端时自动安装；机器上不需要预先安装任何东西，也不需要外网。
桌面应用、hub 或机器端代理停止或升级时，程序都会继续运行。
之前版本的终端核心 herdr-core 仍可作为回退使用（设置 → 机器 → 终端服务），将在未来的某个版本中移除。
  退出桌面应用或停止 hub（控制端）后，程序继续运行。
- **工作区自动恢复**：机器重启后，标签页恢复为各自文件夹里的 shell。
  Claude Code、Codex 和 Antigravity 经机器确认后回到各自原来的会话（`claude --resume <id>`、`codex resume <id>`、`agy --resume <id>`），否则接着该文件夹里最近的一次对话继续（[33](docs/features/33-workspace-restore.md)）。
- **多机器**：可以添加 `~/.ssh/config` 里的任意主机或任意 ssh 目标。
  每台机器只开一条 ssh 连接，在上面运行一个静态 agent，所有通信都在这条连接里多路复用；机器上不监听任何端口。
  共用同一个主目录（NFS）的集群节点仍是各自独立的机器，各有自己的 socket、终端核心和文件（[40](docs/features/40-shared-homes.md)）。
- **为 agent 设计**：汇总所有机器上 blocked 和 done 的 agent，并发通知、播放提示音。
  每台机器都能识别 Claude Code、Codex、Antigravity、Gemini、OpenCode 等，以及它们是在工作、等待还是已完成。
  还能找出 Claude Code、Codex 和 Antigravity 正在使用的会话，并在状态栏显示实时上下文用量（[35](docs/features/35-agent-native-view.md)）。
  会话依据智能体进程自己打开的文件确定，否则按其启动时间匹配；仍有多个候选时，可在终端的预览里自行选择。
- **对话**：标签页可以是与 Claude Code、Codex、Antigravity（ACP）、Kimi Code 或 Grok 的对话，智能体在任意机器上不经终端运行。
  文字（含公式和 Mermaid 图表的 Markdown）边生成边显示，权限请求、提问和计划在卡片里回答；支持按提供方筛选可见模型、设置新对话的起始模型（固定模型或沿用上次选择）、切换思考强度和模式（只有机器允许时才能完全访问）。
  输入框支持图片、递归 `@` 文件补全与文件选择器、Markdown 编辑辅助与预览、用 ↑/↓ 调出之前的提示词、可逐条撤回与显式打断/引导的排队消息，以及点击上下文用量手动压缩、后台任务与子智能体控制，还有分叉、编辑回退与跨智能体切换。
  用 `/btw` 可以开旁聊：问题在原对话旁分叉出的新对话里多轮进行，不打断正在进行的回合，也不写入原对话。
  对话左侧的导航条标出你的消息和智能体的回复，点击即可跳到对应消息。
  每台机器上的对话宿主在断线后保留对话（上限由你设定），并停止空闲的智能体；对话计入智能体列表。
  会话可以在终端和对话之间双向切换（[37](docs/features/37-agent-chats.md)）。
- **终端历史**：为某台机器打开后（终端输出里可能有机密，默认关闭），机器会保存有上限的终端输出快照。
  终端核心重启后，每个终端会在新 shell 上方显示原来的输出（[36](docs/features/36-terminal-history.md)）。
- **按需打开 VS Code**：每台机器一个 code-server，由 hub 所在主机安装、机器无需外网，作为窗格显示在终端旁边；终端里的 `path:line` 链接默认在文件资源管理器的预览编辑器中打开，将 `files.openLinks` 设为 `vscode` 时在 VS Code 中打开。
  每台机器的工作台都运行在拥有独立源与独立存储分区的原生 `WebContentsView` 中（[05](docs/features/05-vscode-panes.md)）。
- **程序窗口**：远端 Linux 机器上程序打开的窗口（matplotlib、MuJoCo、Isaac Sim）会在独立的应用窗口里显示；有 GPU 时用 GPU 绘制（可按机器或窗格选择 GPU，也可暂时屏蔽 GPU 或暂停窗口），画面变化时以视频传输，看不见时不传输。
兼容的 GUI helper 支持双向文本剪贴板同步和中文输入法。
窗口顶部的工具栏可以发送会被本机拦截的组合键、打开虚拟键盘，也可以收起窗口：程序继续运行，之后可从应用里重新显示。
- **快速查看**：在终端里 ⌘/Ctrl+点击或右键路径，即可在旁边分屏预览图片、视频、音频、PDF、代码（约 125 种语言）或 Markdown（包括 Mermaid 图表）；文件夹则在文件资源管理器的树中展开。
  预览会跟随文件变化：LaTeX 或 Typst 重新编译写出的 PDF、重新生成的图表，写完后自动重新显示，PDF 停留在你正在读的那一页；再次显示的预览直接取自缓存，不再从机器上重新读取（[06](docs/features/06-quick-look-and-files.md)）。
- **每个终端里都有 `veldr`**：应用在任何机器上启动的终端，`PATH` 里最先找到的就是 `veldr`。
  像 VS Code 的 `code FILE` 一样，`veldr open FILE`（或直接 `veldr FILE`，相对于 shell 的当前目录，`-g FILE:LINE` 指定位置）会在你的窗口的编辑器中打开文件，文件夹则在文件资源管理器中展开（[49](docs/features/49-terminal-command.md)）。
- **公式**：鼠标停在 agent 输出的 LaTeX 公式上，即可看到排版后的公式并复制源码。
- **查找**：按 ⌘F（其他系统为 Ctrl+Shift+F）可在窗格的输出里查找文字，包括滚动回看的内容。
- **与机器互传文件**：把文件粘贴或拖到窗格里即可上传并粘贴路径；任何路径都可以下载，文件夹打包成 zip。
  状态栏显示传输进度。
  在桌面应用中，下载完成的文件可以从它的行或右键菜单在访达（文件资源管理器、文件管理器）中显示或直接打开。
- **远程模式与多用户同时使用**：在常开 Linux 或 macOS 主机上运行无头 hub（`veldr serve`），或发布桌面应用的内置 hub，默认不监听 TCP 端口、也不内置任何硬编码 Cloud 地址；已配对的桌面应用（经 SSH 或 WSS）与 Mobile PWA（经直连 WSS，或经可选自建 Cloud Worker `cloud.xxx.yy` 与同站纯静态 PWA `mobile.xxx.yy` 承载的 WebRTC）均通过端到端 Noise IK hublink 连接。
  设备通过 hub 管理员核对密钥指纹后批准的一次性配对码或 Cloud 二维码配对。
  经 Cloud 配对的手机会在 agent 等待决策（无论是否在窗格中，例如 agent 为协作自行启动的 chat）或窗格中的 agent 完成时收到端到端加密的锁屏通知，已静音的标签页与工作区除外；应用留在后台或手机锁屏时同样会收到，应用在前台时发生、离开时仍待处理的事项会在离开后补发（[53](docs/features/53-mobile-pwa.md#notifications)）。
  没有任何桌面窗口显示的终端里的编码 agent CLI 同样会通知：手机需要时，Hub 会自己关注其所在机器。
  手机上的对话与桌面应用中呈现一致（Markdown、工具调用、审批与提问卡片），先加载最近的消息，向上滚动时再加载更早的（[53](docs/features/53-mobile-pwa.md#sync)）。
  终端里的编码 agent CLI 在手机上默认打开为预览：从会话记录读出的对话按 chat 的样式呈现，底部的输入栏把你的消息输入到 CLI；agent 在终端里等你回答时预览收起、露出终端与按键栏，它继续工作后预览自动回来（[53](docs/features/53-mobile-pwa.md#the-agents-preview)）。
  手机上的终端就是桌面应用的终端（全部颜色、模式与按键），按桌面设定的尺寸以可读字号显示、视图跟随光标，可双指缩放，也可一键适配手机、离开时还原；键盘上方的按键栏有 Esc、Tab、可锁定的 Ctrl、Alt、Shift、可长按连发的方向键，以及控制键、导航、符号与 agent 应答几页按键（[53](docs/features/53-mobile-pwa.md#terminals)）。
  手机首页把等待你处理的事项放在最前（审批可在该行直接批准或拒绝），其下是在窗格中打开的 chat、agent 与终端，其余收在菜单里；读取首页不会在机器上启动终端服务，终端服务未运行的机器显示为没有打开的会话；界面是桌面应用的设计语言按手指尺寸放大，支持浅色与深色，铺满全面屏并贴在键盘上方，返回手势逐层返回（[53](docs/features/53-mobile-pwa.md#screens)）。
  首页与“未打开的 chat”中的行可以从某一行的操作（长按或点“⋯”）进入多选，一次把多行标为已查看、归档对话、停止智能体或结束终端，各项操作的确认方式与桌面应用一致（[53](docs/features/53-mobile-pwa.md#selecting-rows)）。
  已配对客户端共享终端、布局与对话，每个用户和设备类别的权限由 hub 数据库中按标签授予的权限决定（在另有授权之前，所有用户都有完全权限）；用户只会收到其权限可见的机器、对话、agent 与窗口的消息。
- **插件与右侧栏**：以插件形式提供的功能会添加面板、窗格、命令和状态栏项目；每个插件都可以在“设置 › 插件”中关闭，右侧栏图标也支持在本地拖拽排序或隐藏；按住 Cmd（Windows 和 Linux 上为 Alt）上下来回滑动即可从列表中选择工具，松开按键即切换（macOS 上每走一格触控板会轻震一下）。
- **文件资源管理器**：机器上文件的树，跟随当前终端，支持全项目文件名筛选（含正则表达式）；把条目拖到终端即粘贴其路径，拖到对话中即作为文件附加；编辑器内置 Markdown 预览/分栏/源码模式，保存时绝不会覆盖在机器上发生的修改；新标签页里的“便笺”可随手记录，保存时再选择位置（[28](docs/features/28-file-explorer.md)）。
  右键已打开文件的标签页、窗格标题或图片、视频、PDF 本身，即可下载、复制路径或相对路径、在资源管理器或访达中显示、重命名；重命名、移动和移到废纸篓会立即执行并可撤销，已打开的编辑器会跟随文件的新位置。
- **浏览器**：原生 `WebContentsView` 标签页通过按需或手动端口转发显示机器 `localhost` 上的服务，在右侧「端口转发」面板中管理（列出当前机器已转发和正在监听的端口及其程序，一次点击即可转发或打开，转发失败时说明原因）并支持按需探测 HTTP/HTTPS 端口、独立开发者工具、带网站图标的侧栏 Web Apps 启动器和相互隔离的多身份会话池；转发只在你自己打开时建立，设为“保留到手动停止”的转发在重启后自动恢复（[32](docs/features/32-browser-and-ports.md)、[45](docs/features/45-web-apps.md)）。
- **Git**：不用 VS Code 也有 VS Code 的源代码管理和 Git Graph，作用于当前窗格所在的仓库，任何机器都可以：暂存单个更改或所选范围、逐版本对比图片和 PDF、提交、分支、拉取和推送（[31](docs/features/31-git.md)）。
- **系统监控与任务管理器**：每台机器的 CPU、内存、GPU、网络和磁盘，硬件温度与风扇转速，以及带确认的进程树，可选中多个进程一并结束或复制（[34](docs/features/34-system-monitor.md)）。
- **项目搜索**：搜索面板像 VS Code 的搜索视图一样，在任一机器上某个文件夹的文件中查找文本，支持区分大小写、全字匹配、正则表达式以及包含和排除的文件，点击即在匹配处打开；机器上有 ripgrep 时使用 ripgrep，否则使用自带的有限搜索（[41](docs/features/41-project-search.md)）。
- **数据库查看器**：默认关闭的插件，可查看 PostgreSQL、MySQL 与 MongoDB 连接（密码加密保存在 hub 所在电脑上）以及任一机器上 SQLite 文件中的表和数据行，SQLite 文件在你开启编辑前保持只读；支持筛选、排序和分页，逐行编辑且不会覆盖期间发生的修改；也可以选中多行，复制为 TSV、JSON 或 INSERT 语句，或在一个事务中一并删除。
  在编辑器中打开 SQLite 文件时，会根据文件头识别出数据库，点击一下即可在查看器中打开（[50](docs/features/50-database-viewer.md)）。
- **变量库**：API 密钥用你的主口令加密，保存在 hub 所在电脑上，可按分组和可复用预设管理；各机器上的编程 agent 可通过 MCP 服务器按机器授权或经你用主口令、触控 ID、Windows Hello 或 WebAuthn 凭据批准后读取，也可在解锁时按需注入已关联工作区的新建终端与对话（[30](docs/features/30-variable-vault.md)）。
  登录 SSH 机器时可以选择记住密码或密钥口令：它同样加密保存在变量库中，变量库解锁期间由 hub 自动登录（[02](docs/features/02-multi-machine-transport.md#saved-sign-in-secrets)）。
- **AI 用量**：显示各机器上已登录的 AI 订阅还剩多少（Claude、Codex、Grok、Antigravity、Kimi Code、DeepSeek），支持按价值加权的多账号合并与提醒，按 API 价格折算本地日志的费用，并显示当前窗格里各编程智能体会话到目前为止的费用（[29](docs/features/29-ai-usage.md)）。
- **AI 提供方**：在「设置 › AI 提供方」中统一管理应用调用模型的所有方式：OpenAI、Anthropic 以及任意 OpenAI 兼容端点（每种可添加多个，密钥保存在 hub 主机上且不再显示）、各机器上已登录的编程智能体和本地模型；各功能的用途（与各智能体的对话、AI 助手的每项任务）用同一个选择器选定提供方和模型，模型的显示与屏蔽在各处一致（[44](docs/features/44-ai-providers.md)）。
- **AI 助手**：默认关闭的插件，支持根据暂存区变更生成 Git 提交描述（格式、语言和上下文大小可自定义：Conventional Commits、你自己的要求，可参考当前分支最近的提交）、可查看可清除缓存的逐段与批量差异审查（切换到别处时继续进行，暂存或移动后仍命中缓存，每条解释注明生成它的提供方和模型）、编辑器、终端和对话中选中文字（右键菜单）的解释和翻译、整条对话消息的翻译、可选本地或 API 模型且可调参并带统计的行内补全、在终端、对话和编辑器中的语音听写（一直收音直到你结束，每句话追加到光标处；按住说话可绑定任意按键，默认长按 Option/Alt，也可双击；会参考你输入习惯的润色与撤销，带统计）以及长期用量统计（[43](docs/features/43-ai-assistant.md)）。
- **智能体协作**：按工作区启用（默认关闭）的智能体互联 MCP，支持 Claude Code、Codex、Antigravity、Kimi Code 与 Grok，在该工作区中开始的每个对话都会作为其会话的 MCP 服务器获得它，提供 30 个按工作区隔离的工具、严格绑定 `(会话, 对象, 动作)` 的审批、按优先级投递到智能体工作中的消息（普通消息在空闲时、优先消息在下一步、紧急消息立即投递；可同步等待回复，也可不等，并有发件箱），以及基于 Git 的托管配置（`skills`、`agents`、`rules`、`MCP`），在节点上原子激活并仅注入到对话会话、不修改 `$HOME`。
  托管配置以普通文件的形式在应用的编辑器中编辑，保存即生成版本；无论面板是否打开，hub 都会在文件保存时自行生成版本。
  每个对话的标题栏会显示其智能体是否已获得协作服务器（以及未获得的原因），并列出它能访问的智能体和终端。
  在工作区开启协作之前开始的对话，也可以在那里为它启用协作（其智能体会带着协作服务器重新启动）。
  工作区的协作可在面板中停止或删除，也可以一次处理多个（[47](docs/features/47-agent-collab.md)）。
- **设置**：界面语言（中文、英文）、主题、终端字体和配色、通知以及所有快捷键，集中在一个与 VS Code 布局相同、可搜索的标签页里；它在每个客户端各自打开、位于终端旁边，不会改变其他客户端看到的布局。
  页面分为六个区域，从“通用与外观”到“系统与维护”；搜索也能找到页面中列出的内容（受信任的文件夹、用户、设备等），标题匹配的结果排在前面，并标明每个结果所在的位置；被侧栏面板按钮在此浏览器中覆盖的设置会注明这一点，并提供恢复的方法。
  每台机器可以有自己的值，用同样的控件设置；“机器差异”页把它们并排列出，可以把某个值应用到其他机器，或恢复为你的设置。
  保存在 hub 所在主机上的两个 JSON 文件里，也可以直接手改（[13](docs/features/13-settings-and-appearance.md)）。
  在 macOS 和 Windows 11 上可以把窗口设为玻璃材质，模糊地透出后面的桌面。

## 截图

点击截图可查看原图。

<table>
  <tr>
    <td width="50%" valign="top">
      <a href="docs/images/vscode.zh-CN.png"><img src="docs/images/vscode.zh-CN.png" width="100%" alt="固定的 nanoGPT 项目，VS Code 窗格中打开了 train.py"></a>
      <br><b>VS Code 就在终端旁边：</b>将 <code>files.openLinks</code> 设为 <code>vscode</code> 时，agent 输出里的 <code>路径:行号</code> 会在窗格所在机器的 VS Code 里打开；窗格标题栏上的按钮可以打开它的文件夹、diff 或 Git Graph。
    </td>
    <td width="50%" valign="top">
      <a href="docs/images/windows.zh-CN.png"><img src="docs/images/windows.zh-CN.png" width="100%" alt="GPU 服务器上固定的双源干涉图，合成在启动它的终端画面上"></a>
      <br><b>程序窗口：</b>远端 Linux 机器上 matplotlib 打开的窗口，会出现在独立的应用窗口里，支持鼠标和键盘。
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <a href="docs/images/quicklook.zh-CN.png"><img src="docs/images/quicklook.zh-CN.png" width="100%" alt="从文件资源管理器里预览一张训练 loss 曲线"></a>
      <br><b>快速查看：</b>不用离开工作区即可预览图片、视频、音频、PDF、代码、Markdown 或目录。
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
      <a href="docs/images/security.zh-CN.png"><img src="docs/images/security.zh-CN.png" width="100%" alt="远程访问设置：用户与按标签授权"></a>
      <br><b>远程访问：</b>在设置中直接通过 SSH、WSS 或可选自建 Cloud 发布 hub，用一次性配对码或 Cloud 二维码配对设备，并管理已配对设备、用户和按标签授予的权限。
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
      <a href="docs/images/formula.zh-CN.png"><img src="docs/images/formula.zh-CN.png" width="100%" alt="终端里的学习率公式和 KaTeX 弹出预览"></a>
      <br><b>公式：</b>鼠标停在终端里的 LaTeX 公式上，即可查看排版并复制源码。
    </td>
    <td width="50%" valign="top">
      <a href="docs/images/desktop.zh-CN.png"><img src="docs/images/desktop.zh-CN.png" width="100%" alt="隔离的桌面应用，显示终端、文件资源管理器和 train.py"></a>
      <br><b>桌面应用：</b>同一套工作区和功能在 Electron 外壳中运行，hub 在应用内运行。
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

在 macOS、Windows 或 Linux 上直接从 [GitHub Releases](https://github.com/davidliyutong/veldr/releases) 下载[桌面应用](#桌面应用)即可开始使用。

若要在常开 Linux 或 macOS 主机上运行无头 hub（默认仅监听 `<run>/client.sock`，权限 `0600`，供已配对的桌面应用经 SSH 连接），可一键安装 CLI（默认安装到 `~/.local/bin/veldr`，并校验发布包的 `SHA256SUMS`）：

```bash
curl -fsSL https://veldr.app/cli/install.sh | sh
veldr
```

或从源码构建：

- 能正常连到要使用的机器的 OpenSSH 客户端（只用本机时不需要）；
- 构建需要：Bun 1.4.5（hub 程序、其机器端和构建工具）、Node.js 22.12+ 和 pnpm（`corepack enable` 会使用固定的版本）。

```bash
make deps && make build
cd dist/packages/veldr-$(scripts/platform.sh)
./veldr
```

也可以解压 `dist/release/` 中对应平台的压缩包，运行 `./veldr`；手动下载发布版本见[从 GitHub Releases 下载](#从-github-releases-下载)。
SSH 机器用侧栏的「添加机器…」添加。
从 GitHub Releases 下载的 hub 会让每台机器自行下载对应平台的程序。
自己构建的 hub 只能服务与它平台相同的机器；要服务其他平台的机器，请连同本机平台一起构建（`TARGETS="linux/amd64 linux/arm64 …" make build`），再用 `--agent-dir dist/release` 启动。

桌面应用或 Mobile PWA 用一次性配对码配对：「设置 › 远程访问 › 配对设备」会显示配对码及其配对文本的二维码，设备扫描二维码或粘贴配对文本即可。
有 SSH 登录权限的桌面应用也可以通过 SSH（`veldr pair`）配对，详见[远程访问](#远程访问)。
状态栏可以打开命令面板和快捷键列表。
全部参数见 [docs/reference.md](docs/reference.md)。

## 从 GitHub Releases 下载

[GitHub Releases](https://github.com/davidliyutong/veldr/releases) 上的每个版本都包含 Linux 和 macOS 的命令行程序、macOS、Windows 和 Linux 的桌面应用，以及覆盖所有文件的 `SHA256SUMS`。
按你的系统选择文件：

| 系统 | 命令行程序（hub 和机器端） | 桌面应用 |
| --- | --- | --- |
| macOS，Apple Silicon | `veldr-darwin-arm64.tar.gz` | `veldr-<version>-mac-arm64.dmg` 或 `.zip` |
| macOS，Intel | `veldr-darwin-amd64.tar.gz` | `veldr-<version>-mac-x64.dmg` 或 `.zip` |
| Linux x86-64 | `veldr-linux-amd64.tar.gz` | `veldr-<version>-linux-amd64.deb`、`veldr-<version>-linux-x86_64.AppImage` |
| Linux ARM64 | `veldr-linux-arm64.tar.gz` | `veldr-<version>-linux-arm64.deb`、`veldr-<version>-linux-arm64.AppImage` |
| 使用 musl 的 Linux（Alpine） | `veldr-linux-amd64-musl.tar.gz`、`veldr-linux-arm64-musl.tar.gz` | – |
| Windows x64 | –（hub 在桌面应用内运行） | `veldr-<version>-win-x64.exe` |

手动安装命令行程序：下载压缩包和 `SHA256SUMS`，校验压缩包，再运行其中的可执行文件：

```bash
name=veldr-linux-amd64        # 你的压缩包名，不含 .tar.gz
base=https://github.com/davidliyutong/veldr/releases/latest/download
curl -fL -O "$base/$name.tar.gz" -O "$base/SHA256SUMS"
sha256sum -c --ignore-missing SHA256SUMS    # macOS：shasum -a 256 -c --ignore-missing SHA256SUMS
tar -xzf "$name.tar.gz"
"./$name/veldr"
```

- 要安装指定版本，把 `latest/download` 换成 `download/v0.6.0`（该版本的 tag）。
  也可以用 GitHub CLI：`gh release download --repo davidliyutong/veldr -p "$name.tar.gz" -p SHA256SUMS`。
- 想在任意目录下运行，把 `$name/veldr` 复制到 `PATH` 中的目录，例如 `~/.local/bin`；[快速开始](#快速开始)里的安装脚本做的正是这件事。
- 在 macOS 上，用浏览器下载的压缩包会被加上隔离标记，Gatekeeper 会拒绝运行其中的程序：请像上面一样用 `curl` 下载，或在解压前运行 `xattr -d com.apple.quarantine "$name.tar.gz"`。
- musl 版本需要 `libstdc++` 和 `libgcc`（Alpine：`apk add libstdc++ libgcc`）。
- 升级时把新版本安装到旧版本上即可；hub 下次连接各台机器时，会先通过机器上已有的版本连上，再在后台换成相同的版本，不会关闭任何终端。

桌面应用请从同一个版本中下载对应系统的安装包，再按[桌面应用](#桌面应用)一节操作。

## 桌面应用

桌面应用是主要客户端，基于 Electron，支持 macOS、Windows 和 Linux，内置通过多路复用 stdio 运行的 hub（`veldr desktop`，instance 为 `desktop`），在「设置 › 远程访问」中发布之前不监听任何端口，并可通过 hublink（SSH，或固定了证书的 hub WSS 端点）连接远端 hub。
可以通过 SSH 配对，也可以使用一次性配对码配对：hub 的管理员核对设备的密钥指纹后批准。
内置 hub 的设置、快捷键、机器列表和变量库保存在 `~/.veldr/`，与不带 `--instance` 运行的 `veldr` 相同，所以在同一台电脑上，其中一个运行时另一个无法启动；各机器上的终端和对话与默认命名空间的所有 hub 共用。
可从 GitHub Releases 下载：

| | macOS | Windows | Linux |
| --- | --- | --- | --- |
| 安装包 | `…-mac-arm64.dmg`（Apple Silicon）、`…-mac-x64.dmg`（Intel），另有 `.zip` | `…-win-x64.exe`，为当前用户安装（无需管理员权限） | `…-linux-amd64.deb`、`…-linux-arm64.deb`、`…-linux-x86_64.AppImage`、`…-linux-arm64.AppImage` |
| 签名 | ad-hoc 签名；发布时配置了 Developer ID 则正式签名并经过公证 | 无 | 无 |
| 本机终端 | 支持 | 不支持：本机需要 Linux 或 macOS | 支持 |
| SSH 机器 | 支持 | 支持，需使用密钥认证 | 支持 |
| VS Code | 所有机器 | SSH 机器 | 所有机器 |
| 程序窗口 | 来自远端 Linux 机器 | 来自远端 Linux 机器 | 来自远端 Linux 机器 |
| 通知 | 支持，Dock 图标上显示角标 | 支持，任务栏按钮上显示叠加图标 | 需要通知守护进程（桌面环境都自带） |

- **macOS**：把 DMG 里的应用拖入 Applications。
  如果 macOS 提示无法检查该应用是否包含恶意软件，按住 Control 点按应用并选择「打开」（macOS 15 及以后：在“系统设置 → 隐私与安全性”中选择「仍要打开」）。
  要让终端不经询问就能打开桌面、文稿、下载或外置磁盘，请在「设置 → 终端 → 权限」中授予完全磁盘访问权限；采用临时签名（ad hoc）的应用每次更新后都需要重新授予。
- **Windows**：运行安装程序；如果 SmartScreen 提示“Windows 已保护你的电脑”，点「更多信息」→「仍要运行」。
  应用需要 Windows 的 OpenSSH 客户端，并且只能使用 SSH 机器：先用 `ssh <目标>` 接受每台机器的主机密钥，并使用 ssh agent 持有的密钥（`ssh-add`），因为应用无法询问密码。
- **Linux**：`sudo apt install ./veldr-<version>-linux-amd64.deb`（Ubuntu 24.04 及以后需要用 deb 包，它让 Chromium 的沙箱能够运行）。
  AppImage 需要先 `chmod +x`，并需要 FUSE 2（`libfuse2`，Ubuntu 24.04 上为 `libfuse2t64`）。

没有自动更新：把新版本安装到旧版本上即可。
也可以在当前系统上自行打包：

```bash
make desktop-app                 # 未打包的应用，位于 dist/desktop/
make desktop-dist                # 当前系统的安装包：DMG 和 zip、安装程序，或 AppImage 和 deb
make desktop-install             # macOS：.app，并复制到 /Applications
ARCH=x64 make desktop-dist       # 其他架构；默认使用当前 Node 的架构
```

把文件夹拖到侧栏或 Dock 图标上，即可在本机为每个文件夹新建一个工作区。
应用的快捷键是直接按键（macOS 上 `cmd+t`、`cmd+w`、`cmd+d`；Windows 和 Linux 上 `ctrl+t`、`ctrl+shift+w`；`cmd+shift+t` / `ctrl+shift+t` 像浏览器一样恢复刚关闭的内容）；其他按键（包括 `ctrl+c`）都会发给终端。
完整列表见 [docs/reference.md](docs/reference.md#keyboard-shortcuts)；可在**设置 → 键盘快捷键**中修改。

退出应用时会回收它的 hub；各机器上的终端继续运行。
版本号、数据目录和隔离开发方式见[桌面部署说明](docs/deployment.md#desktop-app)。

## 远程访问

hub 默认不监听任何 TCP 端口，不内置任何硬编码 Cloud 地址，也不提供浏览器 WebUI。
Linux 与 macOS 上的无头 `veldr serve` 仅在 `0600` Unix socket（`<run>/client.sock`）上接受端到端加密的 Noise IK hublink 会话，可通过 SSH 访问（`veldr dial`、`veldr pair`、`veldr devices`；非 owner 用户可通过受限 SSH 密钥 `command="veldr dial --instance X",restrict` 提交配对请求并由管理员审批）。
管理员在「设置 › 远程访问」中发布 hub（无头 `veldr serve` 与桌面应用内置 hub 方式完全一致，后者发布前不监听任何端口）：可启用 SSH、直连 WSS 端点（`remote.wss.listen` 或 `veldr serve --wss-listen <host:port>`，配合 `--wss-cert`/`--wss-key` 提供手机浏览器信任的证书），或连接可选自建的 Cloudflare Workers Cloud 服务（`cloud/`，如 `cloud.xxx.yy`，搭配部署在同站子域名 `mobile.xxx.yy` 且通过 `/config.json` 配置的纯静态 Mobile PWA `mobile/`），经 WebRTC DataChannels（`veldr-rtc`）穿透 NAT 连接手机，同时 Noise IK 加密全程端到端。
设备用「配对设备」签发的一次性直连配对码或 v1 Cloud 二维码配对：设备扫描二维码或粘贴配对文本，管理员核对两端显示的密钥指纹后批准；有 SSH 登录权限的桌面应用也可以通过 SSH 配对。
每个 hub 默认使用所在电脑的名称，也可以在「设置 › 远程访问」（`remote.name`）中自定义名称，方便已配对的桌面端、手机和 Cloud 目录区分多个 hub。
已配对的桌面应用与 Mobile PWA（`device_class: "mobile"`，仅限注意力收件箱、聊天与终端）可以同时使用同一个 hub。
每个用户能做什么（查看、操作、管理）由 hub 数据库中的标签授权与设备类别决定，从不由命令行参数决定；新数据库默认给所有用户完全权限。
可通过 `--audit-log` 记录安全相关事件；桌面应用的内置 hub 把它们记在 `~/.veldr/audit.log`。
详见 [docs/deployment.md](docs/deployment.md#self-hosting-cloud--mobile-pwa-on-cloudflare)、[46 号文档](docs/features/46-remote-mode.md) 和 [SECURITY.md](SECURITY.md)。

## 离线（air-gap）环境

各台机器不需要能联网。
能联网的机器会自己从 GitHub Releases 下载对应平台的 veldr，并用该版本的 `SHA256SUMS` 校验。
不能联网的机器则由 hub 通过 ssh 把它上传过去。
如果运行 veldr 的主机访问不到 GitHub Releases，它会经由该机器的 ssh 连接获取 `SHA256SUMS`，全程使用 hub 自己的 TLS。
Claude Code 的对话需要 Anthropic 的 Agent SDK，各台机器以同样的方式从 npm 仓库获取。
code-server 和扩展在运行 veldr 的主机上准备好，再推送到各台机器。
（AI 用量插件会从已登录 CLI 的机器上访问各 AI 提供方的服务器；没有网络时它会静默失败。）
如果运行 veldr 的主机也不能联网：
1. 在一台能联网的机器上运行 `veldr fetch-assets DIR`；
2. 把 `DIR` 拷进内网；
3. 用 `--offline --seed-dir DIR` 启动；
4. 若有机器的平台与该主机不同，把该版本的 `SHA256SUMS` 和这些平台的压缩包放进一个目录，再用 `--agent-dir` 指向它。

所有下载都会用写死在代码里的 SHA-256 校验。
详见 [docs/deployment.md](docs/deployment.md#air-gapped-networks)。

## 文档

- [docs/reference.md](docs/reference.md)：参数、快捷键、环境变量、文件位置
- [docs/deployment.md](docs/deployment.md)：无头 hub、远程模式、在 Cloudflare 上自建 Cloud 与 Mobile PWA、离线安装、远程资源、作为服务运行
- [cloud/README.md](cloud/README.md) 与 [mobile/README.md](mobile/README.md)：自建 Cloud Worker（账号/管理门户、D1、信令、STUN/TURN）与纯静态 Mobile PWA 部署指南
- [docs/architecture.md](docs/architecture.md)：组件与协议
- [docs/features/](docs/features/README.md)：每个功能一篇设计文档，包括考虑过的方案与取舍
- [SECURITY.md](SECURITY.md)：威胁模型与漏洞报告

## 开发

```bash
make dev-desktop   # 源码模式桌面开发（前端热更新 + 自动重启 dev hub）
make dev-hub       # 以 --instance dev 运行编译后的无头 hub（仅 client.sock）
make check test    # 提交 PR 之前运行
```

见 [CONTRIBUTING.md](CONTRIBUTING.md)；
编码 agent 请先读 [AGENTS.md](AGENTS.md)。

## 参与贡献

欢迎用中文或英文提 issue 和 PR，请先阅读 [CONTRIBUTING.md](CONTRIBUTING.md) 和[行为准则](CODE_OF_CONDUCT.md)。

## 许可证

[MIT](LICENSE)。
第三方许可证：hub 程序的 Bun 运行时和 npm 依赖见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)，前端打包的依赖（包括 Ghostty 的终端库（MIT）、KaTeX 和 JetBrains Mono 字体）见桌面应用提供的 `/licenses.md`。
hub 程序内嵌供各机器使用的 [herdr-core](https://github.com/herdrdev/herdr-core)（Apache-2.0），其许可证及依赖声明在发布包的 `licenses/herdr-core/` 中。
agent 中带有 herdr 的 agent 识别规则（Apache-2.0，见 [licenses/herdr-detect/](licenses/herdr-detect/)）。
hub 程序还内嵌供 Linux 机器使用的视频编码器（FFmpeg，LGPL-2.1，以及 libvpx、libva 和 libdrm；见 [licenses/encoder/](licenses/encoder/)）。
code-server 和 Git Graph 使用各自的许可证，在运行时下载。
Git Graph 明确限制衍生作品分发，对原版的一般再分发授权不明确，因此不纳入公开发布包。
