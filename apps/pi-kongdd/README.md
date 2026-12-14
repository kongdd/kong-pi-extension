# pi-kongdd

[![CI](https://github.com/kongdd/pi-kongdd/actions/workflows/friday-ci.yml/badge.svg)](https://github.com/kongdd/pi-kongdd/actions/workflows/friday-ci.yml)
[![codecov](https://codecov.io/gh/kongdd/pi-kongdd/graph/badge.svg)](https://codecov.io/gh/kongdd/pi-kongdd)

个人 Pi 扩展包，包含额度状态、剪贴板图片、上下文状态栏、Codex 图片生成、VS Code 上下文、RTK 命令改写、简短回复和 token 速度统计。

## 安装

本地开发时先安装依赖，再注册包：

```sh
cd /path/to/pi-kongdd
npm install --omit=peer
pi install /path/to/pi-kongdd
```

发布到 npm 后可使用 `pi install npm:pi-kongdd`。包内扩展默认全部启用，可通过 `pi config` 单独禁用。剪贴板图片保存在 Pi 配置目录的 `media/clipboard_image/` 下。

测试在包目录执行：先运行 `npm install --include=peer --ignore-scripts` 安装 Pi 测试依赖，再运行 `npm test`。测试需要支持直接运行 TypeScript 的 Node.js（22.18 或更新版本）。

额度状态需要另行安装并配置 `ai-quota`。`jev/auto-model` 待路由时按最高启用档的提供商查询额度，收到回复后跟随实际提供商；若提供商相同，不重复查询。其他虚拟模型恢复会话时沿用当前分支最近一次路由的提供商。对话进行中默认每 120 秒刷新一次，结束时立即刷新，空闲时停止轮询。可通过环境变量 `PI_QUOTA_INTERVAL_SECONDS` 设置间隔（正整数，单位为秒；无效值回退到默认值）。例如，每分钟刷新一次：

```sh
PI_QUOTA_INTERVAL_SECONDS=60 pi
```

RTK 扩展需要另行安装 `rtk`；VS Code 上下文扩展需要配套的「Pi Agent Context」插件。剪贴板图片预览依赖终端的图片协议支持。
