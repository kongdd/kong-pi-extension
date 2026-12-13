# Auto Model

输入 `/auto-model` 查看当前配置：

- **Easy / Hard**：输入模型名或提供商搜索，回车选定模型，再选推理强度。设置后返回主菜单，可继续编辑其他项。子菜单按 Esc 取消本次选择。
- **Classifier**：搜索并选择分类模型。终端中也能选择尚未配置凭据的提供商。
- **Classifier API key**：在终端中为所选分类器的提供商输入密钥，输入时不显示明文。Enter 立即保存，Esc 取消。替换已有登录前会要求确认。
- **Activate jev/auto-model**：启用自动分流。只修改配置不会切换当前模型。用 `Ctrl+L` 或 `/model` 选择普通模型即可退出。

密钥由 Pi 写入 `~/.pi/agent/auth.json`，同一提供商的所有模型共用，不随项目配置保存。例如 `openrouter/typesafe/jev-1.13` 使用 OpenRouter 密钥。可用 `/logout` 移除。

主菜单按 **Esc** 保存其他修改并退出。保存失败时，选 **Retry** 重试，或选 **Discard changes and exit** 放弃修改并退出。

菜单标题标明保存范围：受信任的项目已有 `.pi/auto-model.json` 时只更新该文件，否则更新全局配置。修改下一轮生效。可在 `/exts` 或 `/exts local` 管理扩展开关，修改开关后执行 `/reload`。

## 分流规则

- **续接**：整句为“继续”“就这么改”“Go ahead”等简短确认时，沿用上轮仍符合当前配置的模型和推理强度，不调用分类器。没有匹配的上轮记录时走复杂档。“继续排查内存泄漏”等包含新要求的消息仍会分类。同轮工具调用和已发出请求的重试沿用原模型。若路由本身失败，重试时按当前任务重新分流。
- **easy**：分类器选择 `simple` 且该选项的概率 ≥ 80%。
- **hard**：分类器选择 `complex`、简单档概率不足，或请求含图片、没有有效文本。
- **fallback**：分类器不可用、5 秒超时、调用失败或结果无效，使用复杂档模型。用户主动取消不会触发兜底。

待路由时，`ai-quota` 按 Hard 模型的提供商查询额度，不调用模型。路由后，额度跟随实际提供商，页脚显示档位、实际模型及推理强度，例如 `auto (easy gpt-5.6-luna)·low` 或 `auto (fallback gpt-6.2-sol)·high`。

## 配置

优先级：受信任的项目配置 `<cwd>/.pi/auto-model.json` > 全局配置 `~/.pi/agent/auto-model.json` > 默认值。逐字段覆盖，下一轮生效，无须重载。可只在项目中写 `{"simple":{"effort":"off"}}`。

```json
{
  "classifier": "typesafe/jev-latest",
  "simple": { "model": "openai-codex/gpt-5.6-luna", "effort": "low" },
  "complex": { "model": "openai-codex/gpt-6.2-sol", "effort": "high" }
}
```

默认分类器使用 TypeSafe 密钥，也可通过 `TYPESAFE_API_KEY` 设置。仅最新用户消息的文本（前 16,000 个字符）发送给所选分类器，不发送历史消息、图片或工具输出。物理模型仍需各自的登录或 API 密钥。

## 测试

```sh
cd extensions/auto-model
bun install --ignore-scripts
bun run typecheck
bun test
```
