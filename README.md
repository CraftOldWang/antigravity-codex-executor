# Codex Executor for Antigravity

> **Antigravity（Gemini 4）负责交互、调研与方案规划；OpenAI Codex CLI 负责写代码、跑测试与审查；右侧 Sidecar 可视化面板实时监控全过程。**

## 为什么做这个插件？

随着 **Gemini 4** 发布，在 **Antigravity** 中用它进行中文需求沟通、大上下文代码探索、方案权衡与架构设计非常顺手（真正“说人话、懂意图”）。与此同时，许多开发者在具体落盘写代码、跑单测、开多子代理并行重构时，依然非常依赖 **OpenAI Codex CLI**。

传统的桥接脚本往往只有黑盒式的 CLI 包装：既看不到 Codex 正在执行什么命令，切换模型、Thinking Effort 或子代理策略也十分繁琐。`codex-executor` 将整套协作流程打包成了一个**原生的 Antigravity 2.0 Plugin**：

```text
  人类开发者  <── 对话 / 探讨 / 确认方案 ──>  Antigravity (Gemini 4 规划 & 验收)
                                                    │
                                        MCP 工具 (codex / codex_job / codex_info)
                                                    ▼
  右侧 Sidecar 面板 <── .data/ 实时状态流 ──> 本地 Codex CLI (写代码 / 跑测试 / 子代理)
```

## 核心特性

1. **原生 Antigravity Plugin（一键启停）**
   - 启用插件后，自动加载协作规则（`rules/AGENTS.md`）、MCP Server 与右侧 Sidecar 面板：Antigravity 自动切换为“只读调研 → 出方案 → 确认后委派 Codex 执行 → 验收 Diff”的协作模式。
   - 不想用时直接在插件管理页关闭，即刻恢复 Antigravity 原生自行改代码模式。
2. **右侧常驻可视化 Sidecar 面板（0 Token 消耗）**
   - **独立配置台**：支持从本地缓存/配置探测可选模型并支持手动添加自定义模型（如 `Astra6.2`、`gpt-5.4` 等）、切换 Thinking Effort（`minimal / low / medium / high / xhigh`）、选择 4 档子代理策略（`auto / prefer / off / default`）、设置 `max_threads` 与沙箱模式。
   - **零侵入设计**：所有面板配置均保存在插件自身的 `.data/settings.json` 中，**绝不修改你的 `~/.codex/config.toml`**。
3. **告别 `codex exec` 黑盒（实时监控 + 无缝接管）**
   - 侧边栏每 1.5 秒本地轮询（不消耗任何模型 Token），实时展示 Codex 正在运行的 Shell 命令及退出码、修改的文件列表、`git diff --stat`、最终摘要。
   - 支持直接在面板里**终止正在运行的任务**，或**一键复制 `codex -C "..." resume <session_id>` 命令**，随时在终端打开 Codex TUI 接管会话。
4. **高内聚 3 工具 MCP 设计（零依赖 Node.js 实现）**
   - `codex`：统一执行入口（支持新建任务、传 `session_id` 多轮续跑、`mode: "review"` 代码审查；自动继承侧边栏配置，也支持单次传参覆盖）。
   - `codex_job`：后台长任务控制（`wait` / `status` / `cancel`），避免长任务超时中断。
   - `codex_info`：检查本地 Codex CLI 状态、探测可用模型与 `~/.codex/agents/*.toml` 子代理列表、读写面板默认配置。

## 前置要求

- **Antigravity 2.0**（桌面端或 CLI）
- **Node.js >= 20**
- 本地已安装并完成认证的 **OpenAI Codex CLI**（`@openai/codex`，确保终端可执行 `codex --version`）

## 快速安装

将本仓库克隆到 Antigravity 全局插件目录 `~/.gemini/config/plugins/codex-executor` 即可自动加载（无需额外编译）：

### Windows (PowerShell)

```powershell
git clone https://github.com/CraftOldWang/antigravity-codex-executor.git "$env:USERPROFILE\.gemini\config\plugins\codex-executor"
```

### macOS / Linux

```bash
git clone https://github.com/CraftOldWang/antigravity-codex-executor.git ~/.gemini/config/plugins/codex-executor
```

安装后新开一个 Antigravity 对话即可生效；在聊天或辅助栏菜单中可打开 **Codex Executor** 侧边栏面板。

## 目录结构

```text
codex-executor/
├── plugin.json                      # 插件清单与快捷提示词
├── mcp_config.json                  # 注册 codex-executor Stdio MCP Server
├── assets/logo.svg                  # 插件图标
├── server/
│   ├── codex-shared.mjs             # 共享配置、Codex 环境只读探测与磁盘任务存储
│   └── codex-mcp-server.mjs         # 零依赖 3 工具 Stdio MCP Server
├── sidecars/panel/
│   ├── sidecar.json                 # Sidecar 侧边栏声明 (AUX_PANE)
│   ├── package.json
│   ├── main.mjs                     # Sidecar 后端接口
│   └── index.html                   # 侧边栏可视化 UI
├── rules/AGENTS.md                  # 协作分工规则
├── skills/codex-executor/SKILL.md   # 委派 Codex 的提示词模版
├── LICENSE
└── README.md
```

## 可选环境变量

如需自定义，可在 `mcp_config.json` 的 `env` 中配置：

| 变量 | 说明 | 默认值 |
| :--- | :--- | :--- |
| `CODEX_BIN` | 手动指定 `codex` 可执行文件或 `codex.js` 路径 | 自动从 `PATH` 与常见 npm/Scoop 路径探测 |
| `CODEX_DEFAULT_SANDBOX` | 初始默认沙箱策略 | `workspace-write` |
| `CODEX_EXECUTOR_DATA_DIR` | 自定义插件状态与任务快照目录 | `<PLUGIN_ROOT>/.data` |
| `CODEX_MCP_DEBUG` | 设为 `1` 时向 `stderr` 输出调试日志 | 未开启 |

## License

[MIT](./LICENSE)
