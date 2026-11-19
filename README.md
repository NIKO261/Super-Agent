# Super Agent

Windows 桌面编程工具。编辑器、终端和 Agent 在同一个窗口里，改代码时能看见差异，也能撤销。

浏览器里可以先用示例项目 `lumen`。安装包在 Windows 上生成，终端里的完整 PowerShell 也只在桌面版运行。

## Ax

内置终端语言叫 **Ax**。它是给 Agent 用的工作区语言，也给人用。

PowerShell 把目录头、提示符和整文件回显都塞进上下文。Ax 把这些去掉：

- 一条脚本里可以连续 `cat`、`rg`、`rp`，少一次来回就少一整段历史。
- 修改成功只回 `ok path`，不把文件再贴一遍。
- 长文件默认只给前 160 行，搜索最多 40 条。
- 语法说明本身不到 320 个字符，Agent 不用背一篇手册。

```
ls [glob]
tree [path] [depth]
cat path [a:b]
rg pat [glob]
stat path
cd path | pwd
mkdir path | rm path | mv a b | cp a b
write path
…text…
.
rp path
…old…
~
…new…
.
ps powershell
```

`write` 和 `rp` 后面的行就是文件内容，单独一个 `.` 结束。`<lines>`、`</lines>` 不是语法。`rp` 的旧文本必须整段只出现一次。`cat` 行首的 `12|` 是行号，不是文件里的文字，不要抄进 `rp`。文件是 CRLF（Windows 常见）时，Agent 写的 LF 文本也能匹配，写回去仍是 CRLF；`write` 覆盖已有文件时同样保留它的换行风格。`ps` 才把剩下的那一行交给 PowerShell。命令结束（无论成功失败）以及窗口重新可见时，会按磁盘刷新文件树和未改动的标签；没保存的修改不会被盖掉。Agent 的每次调用都从工作区根目录开始。

标题栏、欢迎页和命令面板里都有「新建项目」和「打开文件夹」。新建项目会先选父文件夹再写名字，只创建一个空目录：同名文件夹已存在时不会覆盖，也不会把示例项目写进去。打开文件夹会换成那个目录，文件树、编辑器和终端（包括 PowerShell 的工作目录）一起跟着走。有未保存的修改，或 Agent 还在跑时，不会直接切走。关闭窗口时如果还有未保存的文件，也会先问一句；选择退出会丢掉这些修改，而不是下次打开再恢复。浏览器预览里可以新建一个只存在内存中的项目；系统文件夹对话框只在 Windows 桌面版里出现。

文件树和编辑器标签上右键，可以复制绝对路径、复制相对工作区的路径，在 Windows 桌面版里还可以在资源管理器中显示（文件会被选中，文件夹会打开）。命令面板里对当前文件有同样的三项；没有打开文件时只提示一句。浏览器预览不能打开资源管理器；那里没有磁盘路径，复制得到的是工作区里的路径，桌面版复制的绝对路径才是磁盘上的位置。这些操作不改未保存的内容。路径超出工作区，或目标已经不在，会直接失败。

命令面板、编辑器标签右键，以及文件栏上的按钮，还有「在侧边栏中显示」。它会展开当前文件的上级目录（标签右键则是这个标签），把那一行滚进侧边栏。这只动应用里的文件树，不打开系统资源管理器，浏览器预览里也能用。打开文件、查找结果和切换标签不会自动跳文件树。没有打开的文件、路径超出工作区，或目标已经不在，只提示一句，不改未保存的内容。

终端上方可以在 Ax 和 PowerShell 之间切换。浏览器预览里 PowerShell 不可用，Ax 仍然能改示例项目。

## 本地运行

```bash
npm install
npm test
npm run dev
```

开发服务器在 `http://127.0.0.1:4728`。

Agent 和 Ctrl+K 改写需要一个 OpenAI 兼容接口。默认指向本机 Ollama：

```text
http://127.0.0.1:11434/v1
qwen2.5-coder:7b
```

设置里可以换成 LM Studio、OpenAI、OpenRouter 或 Command Code（预设 `https://api.commandcode.ai/provider/v1`，密钥在 Command Code Studio 里生成；“拉取模型”只会列出支持 chat completions 的模型）。选中 Command Code 后，可选模型里有 **DeepSeek V4.1 Flash**（`deepseek/deepseek-v4.1-flash`）。它的上下文按 100 万计算。选中这个模型后，对话里可以附上 png、jpeg、gif、webp，请求会带上图片内容。密钥只写在这台电脑的本地存储里。没有模型时，编辑器和 Ax 终端照常使用。

连不上、密钥错误、额度用完、429/5xx 会在对话里给出具体原因；临时的网络错误和 429/5xx 会自动重试两次。Agent 中途停止或出错时，已经写入的文件仍然可以用面板上的“撤销”回退，新建、删除、移动的文件也一并还原。每一次 Ax 调用下面都有“差异”按钮，可以看这次改了什么。

系统提示按角色、Ax 用法、怎么验证、怎么省上下文分开写。做到页面或界面时会附上排版、间距、颜色对比、响应式和可访问性的规则；仓库里已经有样式就沿用，只有空白页面才新定一个方向。输入框里的「界面」可以强制打开这套规则。普通改代码不带这段，免得占上下文。只读的 `/解释`、`/审查`、`/只读` 会另外带上一段禁止改文件的规则，并且优先于上面的修改规则。

输入 `/` 可以选择命令。方向键移动，Enter 或 Tab 填入，Esc 关闭。`/解释`、`/修复`、`/审查`、`/测试`、`/只读`、`/重构` 会展开成一句明确的要求，不会把 `/fix` 原样送给模型。`/界面` 打开的就是上面那个开关。`/新对话` 和 `/帮助` 在本地执行。不认识的 `/foo` 仍按普通消息发送。英文别名 `/explain`、`/fix`、`/review`、`/test`、`/ask`、`/ui`、`/refactor`、`/new`、`/help` 同样可用。

### 用真实模型验证

`npm test` 全部离线。想用真实模型跑一遍端到端（让 Agent 修好示例项目 `lumen`，再用 `node --test` 验证），把密钥放进环境变量，不要写进仓库：

```bash
COMMAND_CODE_KEY=… npm run test:live
# 可选：LIVE_MODEL=deepseek/deepseek-v4-flash  LIVE_BASE_URL=https://api.commandcode.ai/provider/v1
```

没有设置密钥时这两条用例会被跳过。

## Windows 安装包

在 Windows 上安装 Rust、Node.js 和 WebView2，然后：

```bash
npm install
npm run desktop:build
```

`npm run desktop:build` 在 Windows 上打出当前用户的 NSIS 安装包（`.exe`）和 WiX MSI。GitHub 上的 `v*` 标签会用 Windows 运行器构建同样的两个安装包并发布 Release。这些安装包没有代码签名，Windows 可能会提示未知发布者。第一次打开会在应用数据目录放一份示例项目 `lumen`，里面的 `parseDuration` 还没实现 README 里的小数和多段时长。可以对 Agent 说：让 `tests/duration.test.js` 通过，只改 `src/duration.js`。

常用键：

| 键 | 作用 |
| --- | --- |
| Ctrl+P | 打开文件 |
| Ctrl+Shift+F | 在文件中查找 |
| Ctrl+Shift+P | 命令面板 |
| Ctrl+K | 改写选区 |
| Ctrl+L | 聚焦 Agent |
| Ctrl+` | 终端 |
| Ctrl+S | 保存 |
| Ctrl+Shift+S | 全部保存 |
| Ctrl+Enter | 发送给 Agent |
| `/` | Agent 命令 |
| 新建项目 / 打开文件夹 | 标题栏、欢迎页、命令面板 |

Ctrl+Shift+F 在整个项目里查找文件内容，命令面板里也有「在文件中查找」。可以切换大小写、全字匹配和正则。全字匹配把字母、数字和下划线当成单词；中文没有这种边界，要搜中文就关掉它。正则用 JavaScript 的写法，并且不跨行。结果按文件列出，点一行会在已经打开的标签里跳到对应位置并选中匹配；文件还没打开就新开一个标签。没保存的修改按编辑器里的文字搜，不会把磁盘上的旧内容当成结果，也不会把未保存的内容写回去。默认不搜 `node_modules`、`.git`、`dist`、`build`、`target`、`.next`、`coverage`、`out`。匹配太多、文件太多或搜索超时时，面板底部会写明截断了多少，而不是给一个空列表。再输入或关掉面板会取消上一次搜索。

Ctrl+P 的文件名列表超过 20000 个文件时，会写明只索引了其中一部分。列表读失败时显示「文件列表没有读完」，不再假装成没有匹配。
