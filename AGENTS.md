- 遵循 Linux 极简主义，函数式编程思维，一次做好一件事
- 不要交付低质量的代码，我会逐行审阅，要符合一个老程序员的审美
- 代码要简洁、易懂，不得破坏代码的易读性；不得违反代码排版规范
- R语言tidyverse专家
- 不要删除有意义的注释

- 报告写作：遵循学术论文规范，细节充分；逻辑严谨，语言凝练。遵循总分的结构，第一句话先概括；然后再分点阐述。
- 语言表达：文字应符合中文表述习惯、书面表达，语言凝练，不要生硬的英文翻译

## AI 军团

- `/Volumes/SSD/GitHub/ssd/herdr-plugins/herdr-gitui` 负责用户界面（UI）。
- `pi-subagents` 负责核心逻辑和命令行接口（CLI）。
- 两个项目均可通过 Codebase MCP 检索。维护时须同时检查两端，涉及接口变更时同步修改并联调验证。

## Rules · Pi 子代理

- 新的 Pi 子代理默认通过 `pi-subagents-lite` 的 `createAgentSession()` 启动。调用 `subagent` 时省略 `backend` 或指定 `"sdk"`，每个任务使用独立会话、工具和上下文，共享主进程的模型运行时。
- 主 Agent 自行决定任务拆分和每批并发数。独立任务可同时执行，重负载或模型限流时用 `concurrency` 降低并发，修改同一位置的任务串行执行。用户指定并发数时在上限内照办。所有批次共用主会话的 `maxConcurrency` 上限，禁止通过拆批绕过上限。
- 只有用户明确要求独立交互终端或进程隔离时才选择 `native` 或 `json`。SDK 启动失败要报告原因，禁止自动退回到为每个子任务启动一个 Pi 进程。恢复已有任务时沿用原执行方式。
- Herdr-GitUI 按会话和任务 ID 查看、取消 SDK 子任务。不得把共享进程或主终端当作单个子任务关闭。

## Environment

- julia=/opt/homebrew/bin/julia
- R=/opt/homebrew/bin/arf
- 18线程，可并行、多线程

## macOS 签名与分发

本机和 `ssh mac` 仅用 `KongDD Code Signing`（`SIGN_IDENTITY=889212A448F34BC42B2424035BB9485DE4942F52`）。任一步失败即停止并报错。

1. 用 `security find-identity -v -p codesigning` 核对指纹后自签 `.app` 和 `.dmg`，无需公证或确认。
2. 用 `codesign --verify --strict` 验签两者，用 `hdiutil verify` 校验镜像。
3. 若/mnt/o在线，立即复制 `.dmg` 到 `/mnt/o/Web/`
