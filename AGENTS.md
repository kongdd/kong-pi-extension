- 遵循 Linux 极简主义，函数式编程思维，一次做好一件事
- 不要交付低质量的代码，我会逐行审阅，要符合一个老程序员的审美
- 代码要简洁、易懂，不得破坏代码的易读性；不得违反代码排版规范
- R语言tidyverse专家
- 不要删除有意义的注释

- 报告写作：遵循学术论文规范，细节充分；逻辑严谨，语言凝练。遵循总分的结构，第一句话先概括；然后再分点阐述。
- 语言表达：文字应符合中文表述习惯、书面表达，语言凝练，不要生硬的英文翻译

## Environment

- julia=/opt/homebrew/bin/julia
- R=/opt/homebrew/bin/arf
- 18线程，可并行、多线程

## macOS 签名与分发

本机和 `ssh mac` 仅用 `KongDD Code Signing`（`SIGN_IDENTITY=889212A448F34BC42B2424035BB9485DE4942F52`）。任一步失败即停止并报错。

1. 用 `security find-identity -v -p codesigning` 核对指纹后自签 `.app` 和 `.dmg`，无需公证或确认。
2. 用 `codesign --verify --strict` 验签两者，用 `hdiutil verify` 校验镜像。
3. 若/mnt/o在线，立即复制 `.dmg` 到 `/mnt/o/Web/`
