# Auto Model

输入 `/auto-model` 查看当前配置：

- **Easy / Mid / Hard**：输入模型名或提供商搜索，回车选定模型，再选推理强度。设置后返回主菜单，可继续编辑其他项。子菜单按 Esc 取消本次选择。
- **Disabled tier**：默认三档全开。可关闭 Easy、Mid 或 Hard 中的一档；选 **None (all enabled)** 恢复全开。
- **Classifier**：搜索并选择分类模型。终端中也能选择尚未配置凭据的提供商。
- **Classifier API key**：在终端中为所选分类器的提供商输入密钥，输入时不显示明文。Enter 立即保存，Esc 取消。替换已有登录前会要求确认。
- **Activate jev/auto-model**：启用自动分流。只修改配置不会切换当前模型。用 `Ctrl+L` 或 `/model` 选择普通模型即可退出。

快捷键 `⌘⇧L`、`⌘⇧M`、`⌘⇧H` 分别切换到 Easy、Mid、Hard 配置的物理模型及推理强度，退出自动分流；即使该档位已关闭，仍可手动切换。返回自动分流请使用 **Activate jev/auto-model**。终端须支持通过 Kitty 键盘协议传递 Command。

密钥由 Pi 写入 `~/.pi/agent/auth.json`，同一提供商的所有模型共用，不随项目配置保存。例如 `openrouter/typesafe/jev-1.13` 使用 OpenRouter 密钥。可用 `/logout` 移除。

主菜单按 **Esc** 保存其他修改并退出。保存失败时，选 **Retry** 重试，或选 **Discard changes and exit** 放弃修改并退出。

菜单标题标明保存范围：受信任的项目已有 `.pi/auto-model.json` 时只更新该文件，否则更新全局配置。修改下一轮生效。可在 `/exts` 或 `/exts local` 管理扩展开关，修改开关后执行 `/reload`。

## 分流规则

- **续接**：整句为“继续”“就这么改”“Go ahead”等简短确认时，沿用上轮仍符合当前配置的模型和推理强度，不调用分类器。没有匹配的上轮记录时走复杂档。“继续排查内存泄漏”等包含新要求的消息仍会分类。同轮工具调用和已发出请求的重试沿用原模型。若路由本身失败，重试时按当前任务重新分流。
- **easy**：直接问答、文本转换或小改动。分类器选择 `simple` 时，概率 ≥ 80% 走 Easy，否则升至 Mid。
- **mid**：日常编程、局部调试、测试和常规代码审查。分类器选择 `mid` 时，若该档概率领先 `complex` 不足 10 个百分点，则升至 Hard。
- **hard**：复杂推理、架构设计、疑难排查或跨模块重构。分类器选择 `complex` 时使用。含图片或没有有效文本的请求直接走 Hard。
- **fallback**：分类器不可用、5 秒超时、调用失败或结果无效时，使用最高启用档。三档概率须在 [0, 1] 内，合计为 1（允许 10⁻⁶ 的误差），且所选档位的概率须为最高值。用户主动取消不会触发兜底。

命中已关闭的档位时，Easy 改走 Mid，Mid 改走 Hard，Hard 改走 Mid。已发出请求的重试和同轮工具调用不受影响。

待路由时，`ai-quota` 按最高启用档的提供商查询额度，不调用模型。路由后，额度跟随实际提供商，页脚显示档位、实际模型及推理强度，例如 `auto (mid gpt-6.2-sol)·high` 或 `auto (fallback gpt-6.3-astra)·high`。

## 配置

优先级：受信任的项目配置 `<cwd>/.pi/auto-model.json` > 全局配置 `~/.pi/agent/auto-model.json` > 默认值。逐字段覆盖，下一轮生效，无须重载。可只在项目中写 `{"simple":{"effort":"off"}}`。用 `disabledTier` 指定关闭的档位（`"simple"`、`"mid"` 或 `"complex"`）；`null` 表示全开，可覆盖全局设置。

```json
{
  "classifier": "typesafe/jev-latest",
  "simple": { "model": "openai-codex/gpt-5.6-luna", "effort": "low" },
  "mid": { "model": "openai-codex/gpt-6.2-sol", "effort": "high" },
  "complex": { "model": "openai-codex/gpt-6.3-astra", "effort": "high" }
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
