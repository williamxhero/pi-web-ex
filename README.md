<img align="right" src="./ex-badge.svg" alt="Pi Web Ex" width="76" />

# Pi Web Ex

Pi coding agent 的浏览器界面。Ex 版增加了可见可停的后台任务、插件配置面板、更易用的输入框命令搜索，以及常用长会话的快速切换。

## 开始使用

当前源码对应 **0.19.0+1.0.0**（上游 + fork）。需要 Node.js 22.19.0 或更新版本：

~~~sh
git clone https://github.com/williamxhero/pi-web-ex.git
cd pi-web-ex
npm ci
npm run dev
~~~

打开 <http://127.0.0.1:30141>。产品发布、下载与更新统一走 [Pi Web Ex Releases](https://github.com/williamxhero/pi-web-ex/releases)；正式首发前请使用上述源码方式。已发布后可下载其中的 `pi-web-ex.tgz`，再运行 `npm install -g ./pi-web-ex.tgz`。原来安装上游包的用户请先停止旧服务并卸载旧包，再安装 Ex；不需要删除 Pi 会话或配置目录。

网页只自动检查，不下载或安装。使用发布包时，`pi-web update --check` 只查版本，手动运行 `pi-web update` 才安装 Ex 新版；不会安装上游包。更多见[发布说明](docs/release.md)和[容器使用](docs/docker.md)。问题请提交到 [Ex Issues](https://github.com/williamxhero/pi-web-ex/issues)。

## Fork 功能

| 功能 | 使用方式 |
| --- | --- |
| Agent 轮次进度与历史 | 从一行看当前动作和生成进度，展开查阅工具、思考、每条回复的模型与用量，以及子代理完成通知。文本和图片答复留在过程组外。压缩记录显示时间和压缩前 Token，展开可读摘要及文件。切回会话或刷新后，阅读位置和手动开合会保留。 |
| 常用会话快速切换 | 回到最近常用的普通会话时，优先显示当前页面已缓存的消息，后台检查磁盘更新。回看历史时保留所选分支和阅读位置，旧消息仍按需加载。 |
| 全局默认模型 | 在「设置 › 常规」选默认模型和思考级别。保存后不必重启；未手动选择、也没有项目覆盖的普通新会话会用新默认值，已有会话不变。 |
| 复制 Session ID | 在侧栏打开会话的 `⋯` 菜单，选择「复制 Session ID」，即可把 `session={ID}` 形式的会话 ID 复制到剪贴板。 |
| 聊天任务侧栏 | 当前主聊天的扩展提供 `tasks` 内容时，点顶部最右侧「任务」查看；桌面停靠在右侧，手机使用抽屉。默认展开，同一浏览器和地址会记住上次的开关选择。 |
| 自动续跑开关 | 加载 [loop-to-done 扩展](https://github.com/williamxhero/pi-extension/blob/main/extensions/loop-to-done/README.md)后，在顶部「系统」「工具」右侧点击「自动续跑」即可开启当前会话的续跑，再点一次关闭。关闭不会打断正在生成的回复。 |
| 插件设置 | 打开「设置 › 插件」选中插件，直接在详情页改它的配置：开关、滑块、输入框、下拉，可存到全局或本项目的 `.pi`。界面由插件的描述文件决定（插件自带 `pi.config.json`、`~/.pi/agent/plugin-configs/`、或本库自带的 [`plugin-configs/`](plugin-configs)），见 [格式说明](docs/plugin-config.md)。包与散装扩展同一套机制；本库已带 pi-image-slim、pi-condense、visual-explainer、loop-to-done 四份描述；项目没覆盖的键会显示全局的值并标「继承全局」。 |
| 受管后台任务 | 独立开发任务通过内置 `Agent` 登记在父会话家族：父会话回复后仍显示运行状态，刷新后可从 **Agents** 打开实时输出并停止；派发失败时不要另启一份 Pi。Windows 自动化命令不开控制台、不抢焦点。参见[受管委托与 Windows 自动化指南](docs/agents/subagents.md#managed-delegation-operator-and-agent-guide)。 |
| 技能建议与筛选 | 在「设置 → 技能」中可按技能文件关闭斜杠命令建议；这不影响模型提示词可见性，仍可手动输入完整的 `/skill:名称` 执行。技能页底部的筛选框支持按名称、缩写或描述查找，包括已隐藏的技能和当前会话发现的扩展技能。 |
| 输入框命令面板 | 在已写好的草稿里任意词首输入 `/` 即可选命令，面板按 `/` 后的文字过滤，选中只替换该命令词；路径、网址、分数和 `!` shell 行里的 `/` 不触发。取名可用缩写：`/tstd`（每段首字母）、`/tospectodone`（去掉连字符）或 `/todone`（跳字）都能找到 `to-spec-to-done`；命中多个时全部列出，字面匹配仍排在缩写之前。技能名前的 `skill:` 只算命名空间：`/skill` 只找名字里含 skill 的技能，写全 `/skill:` 才列出全部技能。 |
| 删除技能 | 在「设置 › 技能」选中技能后点底部「删除技能」。只删 pi 技能目录里的技能；包、插件和设置路径里的技能会说明原因并保留文件。 |

按钮右侧的图标显示当前进度：等待任务、等待本轮结束、判断下一步、发送指令和等待重试时，图标以 0.5 秒节奏自行播放；关闭、完成、阻塞和手动停止时静止。悬停可看状态说明，开启系统「减少动态效果」后不播放动画。

自动续跑的监督逻辑由独立插件提供，本库负责显示状态和转发按钮操作。

## 来源与文档

本项目基于 [Pi Web](https://github.com/agegr/pi-web)，保留原许可证与署名。原版基础功能见[上游中文说明归档](https://github.com/williamxhero/pi-web-ex/blob/main/docs/README.zh-CN.md)；安装和更新以本页为准。
