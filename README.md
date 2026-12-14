<h1>pi-coding-agent 配置</h1>

`pi-coding-agent` 的全局配置目录。`extensions/` 下的 TypeScript 文件随进程启动加载；`skills/` 下的技能包按 `SKILL.md` 中的 `description` 字段自动按需触发。

```
.
├── AGENTS.md           项目级 Agent 行为准则
├── README.md           本文件
├── config.yml          pi 基础配置
├── settings.json       模型、会话等运行时设置
├── extensions/         扩展源码（启动时自动加载）
└── skills/             技能包（按 description 触发）
```

## 1 Extensions

扩展使用 TypeScript 编写，每个文件默认导出 `(pi: ExtensionAPI) => void`，通过 `pi.registerTool` / `pi.registerCommand` 注入新能力。除 `extensions/` 下自动加载的扩展外，`apps/pi-kong/` 中的扩展作为本地 Pi 包加载，安装方法见[包说明](apps/pi-kong/README.md)。

### 1.1 图像生成

- **`image-gen-codex.ts`** — 注册 `image_codex` 工具与 `/image-codex` 命令。复用 pi `auth.json` 中 `openai-codex` 的 ChatGPT OAuth token 调用 `gpt-image-2`。
- **`minimax-image-gen.ts`** — 注册 `minimax_image` 工具。复用 `auth.json` 中 `minimax-cn` 的 API key 调用 MiniMax `image-01` / `image-01-live`，支持文生图与图生图（`subject_reference`）。

### 1.2 联网

- **`web-search.ts`** — 注册 `web_search` 与 `web_fetch` 工具。配置 `GOOGLE_SEARCH_API_KEY` + `GOOGLE_SEARCH_CX` 时走 Google Custom Search，否则回落到 Bing RSS。

### 1.3 编辑器集成

- **`pi-vscode-context.ts`** — 注册 `vscode_context` 工具、`/vscode` 与 `/vscode-auto` 命令。通过 loopback socket 与「Pi Agent Context」VSCode 插件通信，自动注入当前文件与选区上下文，支持 `Cmd+Alt+K` 提及。

### 1.4 Friday 语音

`/friday on|off` 仅切换当前会话，追加 `global` 保存到 `~/.pi/Friday.json`，追加 `local` 保存到当前项目 `.pi/Friday.json`；项目开关优先，重启后仍生效。`/friday test` 测试。默认根据 SSH 环境变量判断播放位置；若本地终端继承了 SSH 变量，可在 `~/.pi/Friday.json` 设置 `"mode": "local"`，然后 `/reload`。`"remote"` 强制远程模式，删除 `mode` 恢复自动判断。`/friday config --save-audio=yes/no` 不会覆盖此设置。

### 1.5 工具链

- **`skill-manager/`** — `/skills`、`/exts` 管理技能和扩展，追加 `local` 设置项目覆盖；项目优先于全局，扩展开关重载后生效。详见 [使用说明](extensions/skill-manager/README.md)。

- **`auto-pilot/`** — `/auto-pilot <目标>` 让 Jev 决定续改、审查、停止或请求人工决策；提交需显式启用并确认。见[使用说明](extensions/auto-pilot/README.md)。
- **`auto-model/`** — 在 `Ctrl+L` 选择 `jev/auto-model`，由 Jev 按问题难度分流；支持全局与项目配置。详见 [使用说明](extensions/auto-model/README.md)。
- **`watch-ci.ts`** — 默认开启：Pi 每轮结束后自动监看新推送的提交（限 GitHub `origin` 同名分支，需登录 `gh`）。每个工作流失败时立即报告，不因新推送停止监看旧提交。仍在出错提交上时，唤醒 Pi 定位、修复并反馈，不自动提交或推送。`/watch-ci` 立即监看当前提交，也可在查询出错后重试；`/watch-ci off` 停止本次会话的监看。
- **`quota.ts`** — 注册 `/quota` 命令，调用系统 `ai-quota` 查询各 AI 服务额度。
- **`rtk.ts`** — RTK（Rust Token Killer）代理层，自动将 bash 命令重写为 `rtk` 等价形式以节省 token。改写逻辑全部位于 Rust 注册表 `src/discover/registry.rs`，本扩展只是薄壳。
- **`orca-agent-status.ts`** — Orca 管理器集成，监听 `before_agent_start` / `tool_call` / `message_end` 等 pi 事件并 POST 到 Orca hook 端点（`/hook/pi` 或 `/hook/omp`）上报 Agent 运行状态。

## 2 Skills

位于 `skills/<name>/SKILL.md`。`SKILL.md` 首段 YAML 必须包含 `name` 与 `description` 字段；`description` 是 LLM 自动触发的唯一依据，正文在被触发时按需读取。

| 名称       | 触发场景                                                                                                                                                                                                    |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `edge-tts` | 用户提到「tts / 语音 / 朗读」，或希望把文本转为音频。基于 `uvx edge-tts` 调用 Microsoft Edge 神经语音，支持多语言、语速 / 音量 / 音调调节与字幕生成。                                                       |
| `pdf`      | 涉及 PDF 的读取、创建或审阅，且需要关注排版与渲染。基于 Poppler 渲染为图片做视觉检查，`reportlab` 生成，`pdfplumber` / `pypdf` 提取。                                                                       |
| `pptx`     | 任何 `.pptx` 文件相关操作（读取、解析、创建、编辑、合并、模板、版式、备注、批注），或用户提到「deck / slides / 演示」。提供 markitdown、pptxgenjs、thumbnail、unpack/pack 等脚本，并对每张幻灯片做视觉 QA。 |

## 3 添加新扩展 / 技能

- **扩展**：在 `extensions/` 下新增 `.ts` 文件，默认导出 `(pi: ExtensionAPI) => void`，重启 pi 即生效。
- **技能**：在 `skills/<name>/` 下新建 `SKILL.md`，首段 YAML 包含 `name` 与 `description`；`description` 越具体，自动触发越精准。

## 4 全仓测试

从仓库根目录执行。各包在包内安装测试依赖，不使用全局 Pi：

```sh
(cd apps/pi-review && bun install --frozen-lockfile --ignore-scripts)
(cd apps/pi-subagents-lite && bun install --frozen-lockfile --ignore-scripts)
(cd apps/pi-kongdd && npm install --include=peer --ignore-scripts)
(cd extensions/auto-model && bun install --ignore-scripts)
bun test
```
