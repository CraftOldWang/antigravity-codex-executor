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
   - **独立配置台**可分别设置父任务和子代理的模型与推理强度，支持自定义模型、子代理策略（`auto / prefer / off / default`）、`max_threads` 和沙箱模式。
   - **零侵入设计**：所有面板配置均保存在插件自身的 `.data/settings.json` 中，**绝不修改你的 `~/.codex/config.toml`**。
   - **自动审批（Auto-review）**：`auto_review` 默认关闭，可在面板或 `codex_info.set_defaults` 中设置，也可通过 `codex` 单次覆盖。Codex Guardian 仅处理 `workspace-write` 下执行和续跑的审批请求。任务卡片标题区显示模型、推理强度和沙箱，并在 Guardian 生效时显示 Auto-review。
3. **实时监控与任务控制**
   - 侧边栏每 1.5 秒本地轮询（不消耗任何模型 Token），实时展示 Codex 正在运行的 Shell 命令及退出码、修改的文件列表、`git diff --stat`、最终摘要。
   - 在运行中的任务卡片上点击**追加指令**或**终止任务**。也可复制 `codex -C "..." resume <session_id>`，在终端接管会话。
4. **MCP 工具（零依赖 Node.js 实现）**
   - `codex`：统一执行入口（支持新建任务、传 `session_id` 多轮续跑、`mode: "review"` 代码审查；自动继承侧边栏配置，也支持单次传参覆盖）。
   - `codex_job` 支持 `list`（可设 `scope` 和 `limit`）、`status`、`steer`、`cancel` 和 `wait`。用 `codex_job(action="steer", job_id="...", prompt="优先检查取消逻辑")` 给当前轮次追加指令，确认送达后立即返回。任务提前返回时可用 `wait`，失败后用 `detail: "full"` 查看诊断。
   - `codex_info`：检查 CLI 状态和有效默认配置；通过 `include` 按需获取 `models`、`subagents` 或 `diagnostics`，通过 `set_defaults` 更新面板默认配置。

`codex` 默认在后台等待完成（`wait_seconds: -1`）。追加指令无需重启任务，完成后原调用会自动唤醒 Antigravity。

每个任务独占一个 `codex app-server` 进程。取消时先发送 `turn/interrupt`，等待最多 5 秒收取最终状态和用量，失败或超时再终止进程树。CLI 0.177.3 的托管工作树（`worktree: true`）和指定 `profile` 的任务走 `codex exec` 兼容路径，只支持进程终止，无法追加指令。

## 前置要求

- **Antigravity 2.0**（桌面端或 CLI）
- **Node.js >= 20**
- 本地已安装并完成认证的 **OpenAI Codex CLI**（`@openai/codex`，确保终端可执行 `codex --version`）

## 模型与推理强度

常规任务使用 `gpt-6.2-sol`，推理强度选 `medium`，需要深入分析时选 `high`。复杂、多模块或需协调多个子代理的任务使用 `gpt-6.3-astra`，按复杂度选 `medium` 或 `high`。如果模型支持且任务需要，也可以用 `max`、`ultra` 或 `persistent`。

在允许委派的复杂任务中，`codex` 调用可使用以下设置。子任务需要深入分析时可将 `subagent_reasoning_effort` 改为 `high`。

```json
{
  "model": "gpt-6.3-astra",
  "reasoning_effort": "high",
  "subagent_policy": "prefer",
  "subagent_model": "gpt-6.2-sol",
  "subagent_reasoning_effort": "medium"
}
```

插件从 `~/.codex/models_cache.json` 读取各模型的推理档位。调用 `codex_info` 并传入 `include: ["models"]`，可在 `models.model_capabilities[slug]` 中查看模型的 `default_effort`、`levels`（每项含 `effort` 和 `description`）和 `visibility`。`reasoning_effort` 和 `subagent_reasoning_effort` 接受符合安全格式的自定义档位。

省略 `reasoning_effort`、`subagent_model` 或 `subagent_reasoning_effort` 会继承侧栏设置，传 `""` 会把相应设置交给 Codex。可在侧栏或用 `codex_info.set_defaults` 更新默认值，并在 `effective_defaults` 中查看。`auto`、`prefer` 和 `default` 策略通过 Codex 原生的 `agents.default_subagent_model` 和 `agents.default_subagent_reasoning_effort` 为内置子代理指定默认值。任务快照的 `effective_config` 记录所选设置。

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
│   ├── codex-app-server-client.mjs  # stdio JSON-RPC 客户端
│   ├── codex-app-server-turn.mjs    # 线程、轮次和用量统计
│   ├── codex-job-control.mjs        # 面板与 MCP 之间的任务控制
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
