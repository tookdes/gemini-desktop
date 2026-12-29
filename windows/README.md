# Gemini Enhanced · Windows x64 便携增强版

基于 Google Gemini Windows 客户端（支持 Prod 1.27.4 与 Teamfood 1.30.6 基线）的本地非官方构建，使用 Electron 45.6.1 与本项目自带的 Windows 本地任务连接器（`EnhancedTasks.exe`）。不是 Google 官方发行版，不会自动更新，不覆盖官方程序，也不需要运行安装器。请勿单独复制可执行文件或将包含 Google 专有资源的整个目录公开再分发。

## 第一次运行

1. 退出其他 Gemini 客户端。完整解压后双击 `Start Gemini.cmd`（或直接运行 `Gemini Enhanced.exe`）。若登录提示超时，改用 `Start Gemini - Proxy.cmd`，它只在本次启动时沿用 Windows 已启用的本机回环代理（支持 `127.0.0.1:port` 及 `http=...;https=...` 多协议格式）。右上角提供 **Tasks**、**脚本** 两个入口。
2. 关闭设置，在桌面登录页通过系统浏览器完成 Google 授权。登录后会**自动**授权并注册设备，已连接文件夹按账号持久保存，重启后自动恢复。若手动点击「断开本次连接」，本次会话不会再自动重连，直到你再次点击「启用文件任务」。
3. 点击 **添加文件夹**，选择一个要交给任务访问的本地目录。等到提示「Google 已注册」后，即可在对话中使用本机任务工具。
4. 默认关闭主窗口会留在系统托盘。勾选托盘菜单的「关闭主窗口时退出」可改为直接退出，设置会保留。也可随时选择「退出」。

## 支持的本地任务能力与安全边界

任务工具已与 Linux 移植版对齐，并在设置页 **Tasks → 任务能力开关** 中可按需调整：

- **文件工具**：列出目录、按文件名/内容搜索（`GrepSearch` 自动优先使用本机 `rg` ripgrep 加速，并内置重目录/二进制扩展名跳过、20 秒超时与扫描预算保护）、读取文本与多模态文件（图片、PDF、Office、音视频）、新建与编辑文本；可开启「编辑前自动备份文件」（默认过期自动清理）。
- **命令与 Python**：在已连接文件夹内运行命令与 Python 脚本（通过 Windows Job Object 统一清理子进程树，不弹出黑框；注意 Windows 无 OS 级进程沙箱）。
- **MCP 与浏览器工具**：支持本地 MCP（默认启用「接入 Antigravity MCP」，读取 `%USERPROFILE%\.gemini\config\mcp_config.json`；在设置中关闭后切换为 `%APPDATA%\Gemini Enhanced\tasks\mcp_config.json`）、CDP 浏览器工具（默认关闭，自动探测 Chrome / Edge / Chromium / Brave 的 `DevToolsActivePort`）、Google Drive 下载/导出/上传与云端技能。
- **路径安全限制**：仅允许普通本地目录；盘符根、用户主目录、系统目录、浏览器/凭据/应用数据目录、网络路径（UNC）、NTFS 备用数据流（ADS）、Windows 保留设备名及符号链接/联接点（Junction）均会被拦截。

**诊断与自检**：运行 `EnhancedTasks.exe --doctor`（可加 `--json`）可一键检查状态目录、Python、`rg`、代理环境、MCP 配置与本地 CDP 端口。连接器轮转日志位于 `%APPDATA%\Gemini Enhanced\tasks\connector.log`，标准错误输出位于 `%APPDATA%\Gemini Enhanced\logs\connector-stderr.log`。

## 性能优化与流式渲染兼容

- **长对话离屏渲染加速（`userscripts/perf-long-chat.js`）**：纯 CSS 规则对倒数第 2 轮之前的历史对话容器应用 `content-visibility: auto`，通过 `:has()` 严格避开最近两轮，缓解长对话滚动和输入卡顿。
- **回复显示与后台节流**：不再改写网页动画帧或暂停失焦页面的 CSS 动画，避免干扰回复渲染。只有窗口隐藏或最小化且空闲时才启用 Chromium 原生后台节流；生成期间及结束后 2 秒保持正常刷新。
- **Tasks 重连**：已成功握手且本次连接尝试已满 5 秒的长流正常关闭或发生特定瞬断时立即重连；鉴权失败和短连接仍按原策略退避。
- **轻量后台运行**：登录/授权检测采用自适应退避，设置页隐藏时自动停表，启动时禁用未使用的 `MediaRouter`、`OptimizationHints`、`Translate` 组件并限制磁盘缓存上限为 100 MiB。

## 脚本与恢复

- `Ctrl+Shift+T` 打开任务设置，`Ctrl+Shift+U` 打开脚本设置。快捷键只在应用内生效。
- 首次启动默认开启「全宽聊天」、「导出对话」、「隐藏推荐开场白与 Chat 模式」、「长对话渲染加速」和「切换对话自动滚到底部」。升级时保留已有选择。
- **多选会话并批量删除**（默认关闭）：在脚本页开启后，点侧边栏「多选会话」，点标题勾选或取消，按住 `Shift` 可连续选择。「全选已加载」不包含未加载的历史记录。点「删除已选」并核对标题，确认后脚本会逐条点击 Gemini 的删除菜单和确认按钮。删除不可恢复，「停止」不能撤回已提交的删除。
- **任务模式思考程度**（默认关闭）：按 `Ctrl+Shift+U` 开启或关闭，再从托盘选择「重新加载」。切换不会自动刷新，以免打断正在进行的任务。开关对本客户端的账号共用，但每次只从当前账号同一模型、同一变体的对话配置中补齐任务档位。已提供多档、权限受限或没有对应配置的模型保持原样。显示选项不代表服务端一定采纳。
- **默认使用任务模式**（默认关闭）：按 `Ctrl+Shift+U` 在脚本页开启，或在右键菜单「Gemini 脚本增强」中勾选。仅在主窗口或 Mini Chat 的空白新对话中尝试一次；已有对话、草稿、附件、生成中或无法安全识别按钮时跳过。仍可手动切回对话模式，与自动允许操作无关。
- **导出对话**：导出前尝试加载更早的聊天记录。加载期间切换会话会中止操作。
- **语音结束后自动聚焦输入框**（默认关闭）：支持主窗口和 Mini Chat，只聚焦，不自动发送。
- **自动允许全部操作** 默认关闭，可在脚本页手动开启或按 `Ctrl+Alt+Y` 切换。跳过识别出的远程计算机和云端沙箱授权；其他符合规则的网页操作仍可能被自动批准，仅在信任当前任务时开启。
- 异常时请先从托盘退出，再运行 `Safe Mode.cmd`，在脚本页禁用问题脚本后正常重启。
- Electron 会话和增强设置在 `%APPDATA%\Gemini Enhanced`。本应用不会接管官方更新器、开机自启或后台快捷键程序。

## 从源码构建与测试

在仓库根目录运行：

- 构建正式版（Prod 1.27.4）：`python -B windows/build.py`
- 构建 Teamfood 版（Teamfood 1.30.6，必要时自动调用 `windows/fetch_teamfood.py`）：`python -B windows/build.py --teamfood`
- 仅构建并测试 Go 连接器：`python -B windows/connector_build.py`
- 运行单元测试：`node --test windows/*.test.cjs gemini-desktop-bin/*.test.cjs`、`python -B -m unittest discover -s windows`。可选的滚动布局测试需要 Playwright 和 Chromium。
- 构建会把应用图标写入主程序，并逐个尺寸回读校验。可将包含 256×256 PNG 的多尺寸图标放在 `windows/gemini.ico`（本地文件，不随 Git 分发），同时覆盖窗口和托盘图标。未提供时使用对应渠道自带的图标。
- 运行界面冒烟测试：`python -B windows/smoke.py`

环境要求：Windows x64、Python 3.11+、Node 22+、Go 1.26+。
