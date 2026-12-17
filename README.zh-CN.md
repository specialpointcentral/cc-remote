# cc-remote

[English](README.md) | 简体中文

**在本机使用 Claude Code，而本机既不用安装，也不用登录。**

cc-remote 让 Claude Code 跑在一台你能 ssh 上去的服务器上，而它调用的每个工具都在你自己的机器上执行。
模型、登录状态和订阅都留在服务器；代码、shell、工具链和编辑器都留在你身边。

它是一个 [ACP](https://agentclientprotocol.com) agent，可以直接接入终端里的 [acpc](https://github.com/AkaraChen/acpc)、Zed、paseo 以及任何 ACP 客户端。
在编辑器看来，它就是 Claude Code。它还可以替代内嵌 Claude Agent SDK 的应用（例如 [Orca](#orca)）所调用的 `claude` 可执行文件。

```
  本机                                           服务器
 ┌───────────────────────────────┐   ssh    ┌─────────────────────────┐
 │ Zed / paseo / 任意 ACP 客户端 │          │ claude（已登录）        │
 │        ⇅                      │ ───────► │  模型、提示词、         │
 │ cc-remote                     │ ◄─────── │  网页搜索、子代理、     │
 │  Read · Write · Edit · Bash   │          │  skills、服务器端 MCP   │
 │  Glob · Grep · 你的 MCP       │          │                         │
 └───────────────────────────────┘          └─────────────────────────┘
```

## 为什么用它

- **Claude 登录在别的机器上。** 开发机、公司服务器、某个能用 Claude 的地区的主机。
  在那里登录一次，你所有的电脑都能用。
- **代码留在本地。** 和 ssh 上去直接跑 `claude` 不同，被编辑的文件、被执行的命令都在你本机，
  用的是你本机的依赖、git 配置和构建工具。
- **本地的 MCP 服务器照样能用。** 编辑器传来的、以及本地 Claude Code 配置里的 MCP 服务器都在本机运行，
  需要 OAuth 登录的也支持。
- **服务器上什么都不用装。** 不用安装服务，也不用开放端口：cc-remote 会自己把需要的东西复制到
  `~/.cc-remote/` 下。只要 `ssh <your-server> claude --version` 能跑通，cc-remote 就能用。
- **本机只需一个二进制，支持 macOS、Linux 和 Windows。** 本机不需要安装 `claude`，也不需要登录 Claude。
- **就是原汁原味的 Claude Code。** cc-remote 就是 Claude Code 的 ACP 适配器
  [claude-agent-acp](https://github.com/agentclientprotocol/claude-agent-acp)，只改了一处：
  它启动的 `claude` 跑在服务器上。会话、权限确认、模式、模型、fork 和 diff 都和 claude-agent-acp 一样工作。

## 什么在哪里运行

| 在本机运行 | 在服务器运行 |
|---|---|
| Read、Write、Edit、NotebookEdit、Bash（Windows 上为 PowerShell）、Glob、Grep，以及 Monitor 监视的对象 | 模型、系统提示词、会话 |
| ACP 客户端带来的 MCP 服务器，以及本地 Claude Code 配置里的 MCP 服务器 | 网页搜索、子代理、skills |
| 你的 `CLAUDE.md` 文件、git 状态、环境信息 | 服务器自己的设置、钩子和 MCP 服务器 |
| 本机 Claude Code 设置里的 command 和 http 钩子 | 你设置里的 prompt 和 MCP 工具钩子、插件的钩子 |

## 前置条件

本文中的 `<your-server>` 指你的服务器，请替换成任何 `ssh` 接受的写法，比如主机名、`user@host`，
或 `~/.ssh/config` 里的 `Host` 别名。

开始之前，先准备好这两样：

- **能 ssh 到服务器。** `ssh <your-server>` 能免密登录（用密钥，端口、用户名和跳板机写进 `~/.ssh/config`）。
- **服务器上的 `claude` 已登录。** Claude Code 2.1.268 或更新版本，登录 shell 为 POSIX shell。
  在服务器上运行一次 `claude` 并登录，或者装好 cc-remote 后用 `cc-remote --cli auth login`。

服务器上的 `python3`（3.6 或更高）是可选的：有它，连接断开后会话还能继续。

本机上的 cc-remote 是一个没有任何依赖的二进制，只有从源码构建时才需要 [Bun](https://bun.sh)。
支持 macOS、Linux 和 Windows；Windows 上还需要 Windows 10 及以上自带的 OpenSSH 客户端。

## 安装

在每台要用 cc-remote 的机器上（你的笔记本，或每台运行 Orca Server 的项目机器）运行：

```sh
curl -fsSL https://raw.githubusercontent.com/specialpointcentral/cc-remote/main/install.sh | sh
```

安装脚本会下载适合本机的发布版二进制（linux-x64、linux-arm64 或 darwin-arm64），用发布中的
`SHA256SUMS` 校验，放到 `~/.local/share/cc-remote/versions/<版本>/`，让 `~/.local/bin/cc-remote` 指向它，
然后运行 [`cc-remote setup`](#设置)。它从不使用 sudo，也从不修改 shell 的启动文件；如果 `~/.local/bin`
不在 PATH 上，会告诉你要加什么。`sh -s --` 之后的选项会传给 setup，例如 `| sh -s -- --host <your-server>`；
`--no-setup` 跳过 setup，`CC_REMOTE_VERSION=0.3.1` 安装指定版本。Windows 上请从发布页面下载
`cc-remote-windows-x64.exe`（或 `-arm64.exe`），之后用 [`cc-remote update`](#更新) 保持更新。

### 从源码安装

```sh
git clone https://github.com/specialpointcentral/cc-remote && cd cc-remote
bun install
bun run compile    # 为当前机器构建二进制，输出到 dist/cc-remote
bun link           # 把 cc-remote 加到 PATH，位于 ~/.bun/bin
```

`bun run compile` 会根据当前机器选择对应的 `build:<os>-<arch>` 脚本。要一次构建所有平台
（linux-x64、linux-arm64、darwin-arm64、windows-x64、windows-arm64），运行 `bun run build`，产物在 `dist/`。
`bun run compile` 会在二进制里记下它来自哪个源码目录，因此 [`cc-remote update`](#更新) 可以重新编译
该目录并安装。用量插件的运行文件也会编进二进制，所以之后安装插件不需要保留源码目录，也不需要从
GitHub Release 下载插件。

运行 `cc-remote setup`，或者自己指定要用的主机，然后检查连接：

```sh
mkdir -p ~/.config/cc-remote && echo <your-server> > ~/.config/cc-remote/host
cc-remote doctor
```

cc-remote 按以下顺序查找主机：`--host`，然后 `$CC_REMOTE_HOST`，然后 `~/.config/cc-remote/host`。
主机可以是任何 `ssh` 接受的写法，端口、密钥和跳板机写进 `~/.ssh/config`。

如果需要换一个 ssh 命令，设置 `CC_REMOTE_SSH`，用法类似 rsync 的 `RSYNC_RSH`：

```sh
export CC_REMOTE_SSH="ssh -p 2222 -i ~/.ssh/id_ed25519"
```

如果服务器还没登录，运行 `cc-remote --cli auth login`。

## 设置

`cc-remote setup` 会逐步检查和配置本机的一切，可以放心重复运行；已有设置会保留，服务器输入直接按回车会保留原值：

1. **本机：** ssh、cc-remote 的安装、ripgrep、登录 shell、git 和主机名。缺少工具时会显示确切的安装命令，
   并先以 `[y/N]` 询问再运行。
2. **中心服务器：** 询问要用哪台服务器。Tab 会从 `~/.ssh/config`、`~/.ssh/known_hosts` 和以前的输入中补全，
   上下方向键可以浏览它们。
3. **连接：** 检查 ssh 能否不用密码、也不靠 ssh-agent 登录（Orca Server 没有 ssh-agent）。它可以通过 OpenSSH
   自己的提示信任未知的主机密钥，为 cc-remote 生成密钥并用 `ssh-copy-id` 复制过去（密码输给 ssh），
   再把这个密钥写进 `~/.ssh/config` 中一个受管理的块（会先备份）。绝不接受改变了的主机密钥。
4. **检查服务器：** claude 的版本和登录状态、auto 权限模式、`~/.cc-remote`、python3（用于重连），以及
   sshd 的限制和账号的资源。
   claude 不存在、太旧或未登录时，setup 会停下并给出提示：setup 从不安装、更新或登录 claude，
   也不会改动服务器上 `~/.cc-remote` 以外的任何东西。给服务器管理员的建议（例如 sshd 的 `MaxSessions`）
   只会打印出来，绝不自动应用。
5. **保存：** host 文件 `~/.config/cc-remote/host`，以及服务器上本机的标记，两台项目机器主机名相同时会发出警告。
6. **本机的 Orca Server**（如果在运行）：把它的 Claude Command 设为 `~/.local/bin/cc-remote claude`，
   为新的 Claude 聊天提供 auto 权限模式（只改 Claude 的，其他 agent 保持不变），还可以把 `CC_REMOTE_SSH`
   复制到 Orca 的 Claude 环境变量。setup 还会先检查 Orca 的版本和桌面窗口、用量插件的安装状态；
   符合条件且需要安装时，说明插件权限并询问是否安装。每项改动都会先询问，再从 Orca 读回确认。
7. **端到端：** 按 Orca 的方式运行 Orca 的命令加 `--version`，使用 Orca Server 的环境、不依赖 ssh-agent，
   实时询问服务器。

```sh
cc-remote setup                                   # 在终端里交互运行
cc-remote setup --check                           # 只验证，不做任何改动；有失败时退出码为 1
cc-remote setup --yes --host <your-server>        # 无人值守，采用默认选择；不安装任何东西
cc-remote setup --yes --install --host <your-server> --orca set
cc-remote setup --yes --orca-plugin install       # 明确同意安装内置的 Orca 用量插件
```

没有终端或加了 `--yes` 时，setup 只采用安全的选择：写 host 文件和它自己的记录；Orca 的 Claude Command
只在它是 Orca 默认值或其他 cc-remote 路径时才修改（`--orca set` 总是替换，`--orca skip` 不碰 Orca）；
权限模式只从 Orca 的默认值修改。只有加 `--install` 才会安装工具，并通过 `sudo -n` 进行；这个选项和
`--yes` 都不会自动同意安装插件，无人值守安装插件须明确使用 `--orca-plugin install`。`--orca-plugin skip`
跳过插件，`--orca skip` 跳过所有 Orca 修改。`--smoke`
会在最后发送一次很小的真实提问，会消耗 token。`cc-remote setup --help` 列出所有选项。提示信息按你的
locale 或 `--lang` 使用中文或英文。

setup 会在 `~/.config/cc-remote/` 中保存输入历史，以及它做过的每项改动和被替换的旧值。

## 更新

```sh
cc-remote update --check          # 已安装的版本和源码现在的版本；不做任何改动
cc-remote update                  # 编译源码目录、安装并切换过去
cc-remote update --source <目录>  # 改为编译另一个源码目录（也可用 $CC_REMOTE_SOURCE 指定）
cc-remote update --rollback       # 切回上一个版本
cc-remote update --release [0.3.1] # 改为安装 GitHub 发布版本：最新版本，或指定的版本
```

更新来自二进制编译时所在的源码目录：每次编译的版本号由 package.json 的版本、commit，以及进入二进制的
内容（`src`、`scripts`、`package.json`、`bun.lock`、`patches`、`orca-usage-plugin`；文档和测试不算）中
未提交改动的哈希组成。`cc-remote update` 在源码目录里运行 `bun install --frozen-lockfile` 和
`bun run compile`，版本号与已安装的相同时什么也不做。第一次更新时，原来拷贝或链接过去的二进制会保留为
上一个版本。每次 Orca 聊天、ACP 会话、`doctor`、`setup` 和 `cc-remote usage` 都会在后台检查源码目录，
最多每十分钟一次（只用本机 git；`CC_REMOTE_NO_UPDATE_CHECK=1` 可关闭）。源码有新版本时，`doctor` 和
`setup` 会提示，并在终端中询问是否立即更新；Orca 用量插件的状态栏图标变为下载箭头，弹窗中有“更新”按钮。
新版本内置的用量插件更新时，更新会一并更新 Orca 中已安装的插件（`cc-remote update --orca-plugin only`
只做这一步：不会安装尚未安装的插件，也不改动其他设置）。插件未能一并更新时，主程序的更新仍然保留，
退出状态为 3；再次运行 `cc-remote update` 会重试插件更新。`--orca-plugin skip` 不动插件；setup 指定
跳过插件或 Orca 时会把它传下去；`--orca-profile <目录>` 指定 Orca，与 setup 相同，setup 会传入它所用的那个。

更新从不打断正在运行的东西。新版本放进当前版本旁边自己的目录，`~/.local/bin/cc-remote` 通过一次原子的
重命名切换过去：正在运行的会话和 Orca 聊天继续使用它们启动时的版本，新开的才会用新版本。Orca 聊天
空闲 30 秒后会自己换到新版本：没有等待回答的消息，没有后台任务，没有用 CronCreate 或 `/loop` 定下的
唤醒（它们只存在于 claude 的内存里），本机也没有正在运行的命令。它像关闭聊天那样结束自己的 claude，
Orca 的下一条消息就用新版本启动，接着同一个会话；正好在切换的一两秒内发出的消息会收到一条回复，请你
重新发送。设 `CC_REMOTE_NO_UPDATE_SWITCH=1` 则聊天一直使用原来的版本，直到结束。Orca 的
Claude Command 指向 `~/.local/bin/cc-remote`，因此永远不需要修改。切换之前，更新会运行新版本（发布版本
先用 `SHA256SUMS` 校验），并在配置了服务器时用它在服务器上运行 `doctor`：服务器上的 claude 对新版本来说
太旧时，更新会停止（服务器连不上时，`--skip-host-check` 可以照样切换）。旧版本在没有任何进程使用后才会
删除，上一个版本会保留以便 `--rollback`。没有你在终端里确认或在插件里点击，cc-remote 不会自行更新。

**服务器上的 claude。** `cc-remote update --host-claude` 会在中心服务器上运行 `claude update`，按它设置里的更新渠道
（`autoUpdatesChannel`，没设时为 `latest`），然后重新读取版本，供 Orca 的版本探测使用。`--host-claude --check`
只说明这个渠道有没有新版本。服务器上正在运行的会话继续用启动时的 claude，新开的才用新版本。配置了唤醒钩子
且已停机的服务器不会因此开机：更新以状态码 75 退出，并提示先发一条聊天消息让它开机。`cc-remote usage`
最多每小时检查一次渠道（`CC_REMOTE_NO_UPDATE_CHECK=1` 可关闭），`doctor` 在有新版本时会说明，Orca 用量插件
里也有对应的按钮。

## 查看用量

在终端运行 `cc-remote usage`，会通过远端 Claude 查询这个账号的套餐实际有哪些限额，以及各自的用量和重置时间：
按服务器给出的分组和顺序列出（五小时会话、每周总量、Fable 等模型的每周限额，或其他种类），并标出头条那一行。
没有五小时窗口的账号不会显示这一项；cc-remote 还不认识的限额种类也照样显示。
命令还会显示本机最近完成的 cc-remote 会话的累计 Token 用量和记录时间；尚未记录时会明确显示没有数据。
这是最近一个完成回合的会话，不是所有会话之和。需要查询另一台服务器时可使用 `cc-remote --host <your-server> usage`。
查询失败时会显示之前保存的额度及各自的记录时间，并以状态码 1 退出。

Orca 1.4.248 及以上可安装 [`orca-usage-plugin/`](orca-usage-plugin/)，在状态栏单独显示远程 Claude
的头条限额，也就是服务器选出的那一行：通常是五小时会话，没有五小时窗口的套餐则是某个每周限额。在 macOS 上
点击条目会打开紧凑浮层，为套餐的每一项限额显示一条进度条、距离重置的时间以及最近完成会话的 Token 明细。
弹窗目前仅支持 macOS，需要本机有 Swift 编译器：插件启动时编译浮层程序，每个插件版本只编译一次，然后让它在后台隐藏运行（约 15 MB）。
点击只是把它显示出来，内容已经填好；还没有任何数据时，先显示占位条，等刷新结果到了再替换。进度条按使用速度着色，与 Claude 状态栏的算法一致：
不超过窗口已过时间对应的平均进度时为正常色，超过就变橙，超出部分达到剩余空间的 60% 就变红。不知道窗口长度
或重置时间的限额，改用服务器自己的评级（正常、警告、严重）。cc-remote 源码有新版本，或服务器上的 claude
在它的渠道有新版本时，状态栏图标会变成下载箭头，浮层里各有一个更新按钮。点击打开时会通过 `cc-remote usage` 刷新远端额度，
最多每分钟一次；平时用正常对话的 SDK 事件更新额度，显示的数据超过 20 分钟时插件也会自动刷新
（刷新失败后间隔 30 分钟）。超过 30 分钟或重置时间已过会标为过期。
插件是以当前用户权限运行的本机可信 worker，可读取 cc-remote 的主机配置和用量缓存，也可运行
`cc-remote usage` 刷新额度；它的按钮会运行 `cc-remote update` 和 `cc-remote update --host-claude`。setup 会先说明权限，并在用户同意后向 Orca 提交授权。需要 macOS、
Orca 1.4.248 及以上和可用的 Orca 桌面窗口；缺少条件时跳过插件，不影响 cc-remote 本身的安装。
已禁用的插件不会被自动启用，已安装的较新版本也不会被覆盖。

Token 数来自 Claude 的 `modelUsage`，包含其查询流程中的子代理和辅助调用；它们不是订阅额度百分比，
也不是账单。cc-remote 只在本机私有缓存中保存数字、会话标识和时间，不保存对话文本或远端登录凭据。

## 使用

装好 cc-remote 后，任何支持 ACP 的客户端都能用。添加一个命令为 `cc-remote --host <your-server>` 的 agent
（如果上面已经写了 host 文件，直接用 `cc-remote` 也行）。

**acpc**，在终端里使用。[acpc](https://github.com/AkaraChen/acpc) 为任何 ACP agent 提供 Codex 的终端界面。
安装它，把 cc-remote 添加为 agent，然后开始会话：

```sh
curl -fsSL https://raw.githubusercontent.com/AkaraChen/acpc/main/install.sh | sh
acpc add --slug cc-remote --name "Claude (remote)" cc-remote --host <your-server>
acpc -a cc-remote
```

给 `acpc add` 加上 `--default`，直接运行 `acpc` 时就会用它。在 acpc 里，`/model` 和 Shift+Tab
可以切换 Claude 的模型和模式，`/resume` 重新打开会话，`/agent` 可以把对话在 cc-remote 和其他 agent 之间转移。

**Zed**，在 `settings.json` 中：

```json
"agent_servers": {
  "Claude (remote)": { "command": "cc-remote", "args": ["--host", "<your-server>"] }
}
```

**paseo**，在 `~/.paseo/config.json` 的 `agents.providers` 下：

```json
"claude-remote": {
  "extends": "acp",
  "label": "Claude (remote)",
  "command": ["cc-remote", "--host", "<your-server>"]
}
```

paseo 还有一个插件，在 [`paseo-plugin/`](paseo-plugin)。可以装插件代替手改配置：它会添加一个
"Claude (remote)" provider，以及设置主机、ssh 命令和可执行文件路径的界面
（Settings → Plugins → cc-remote）。界面上的 "Check" 按钮会运行 `cc-remote doctor`。

```sh
paseo plugin install github:AkaraChen/cc-remote:paseo-plugin
```

### Orca

[Orca](https://github.com/stablyai/orca) 不能添加 ACP agent，但它的 Claude 对话会运行 **Claude Command**
所指定的可执行文件，并像 Claude Agent SDK 对待 `claude` 那样与之通信。`cc-remote claude` 就替代这个
可执行文件：模型跑在服务器上，Read、Write、Edit、Bash、Glob 和 Grep 在运行 Orca Server 的机器上、
对话所在的文件夹里执行。有多台项目机器时，每台都运行 Orca Server 和 cc-remote，共用同一台已登录
`claude` 的服务器。

在每台项目机器上（运行 Orca Server、存放文件的那台）：

1. 按[安装](#安装)一节安装 cc-remote。安装脚本会运行 [`cc-remote setup`](#设置)，它会写好主机文件、
   设置 Orca 的 Claude Command，并提议把新 Claude 对话的权限模式设为 auto。Orca Server 不读取你的
   shell 配置文件，所以请用主机文件，而不是 `$CC_REMOTE_HOST`。
2. 如果想手动设置：把 Orca 的 Claude Command（在 Claude agent 的设置里）设为 cc-remote 的完整路径，
   后面加上 `claude`：

   ```
   /home/me/.local/bin/cc-remote claude
   ```

   `command -v cc-remote` 会输出这个路径。如果想在这里指定服务器而不是用主机文件，就在 `claude`
   前加上 `--host <your-server>`。需要 `CC_REMOTE_SSH` 的话，把它加到 Orca 里 Claude agent 的环境变量中。
3. 新开一个 Claude 对话。权限确认、工具卡片和 diff 都和本地 Claude 一样。

Orca 新对话默认的权限模式是 full-access，这时 Bash 会在项目机器上直接执行，不经询问。`cc-remote setup`
会提议把 Claude 对话改成 auto，也可以在 Orca 设置里自己改。即使在 full-access 下，settings 里的 deny 规则仍会拒绝，ask 规则仍会弹出卡片。
Orca 只提供"本次会话允许"，没有"总是允许"；需要长期生效的授权请写进 `.claude/settings.local.json`。
在 Orca 里切换对话的模式或模型时，Orca 会重启 claude，这个对话里"本次会话允许"的授权会保留。

每个对话的记录都会镜像到项目机器上的 `~/.claude/projects/`，Orca 从那里读取，所以历史记录、追问，
以及 Orca Server 重启后恢复对话都能正常工作。Orca 自带的对话插件（内嵌可视化）会在第一次需要时
复制到服务器的 `~/.cc-remote/plugins/` 下。如果某个应用只接受一个路径、不能带参数，可以建一个名为
`claude`、指向 cc-remote 可执行文件的链接，它的作用和 `cc-remote claude` 一样。不要把这个链接放进
`PATH`，以免遮住本地的 `claude`。

在[通用限制](#限制)之外，Orca 还有这些限制：

- 对话总是使用服务器上的 Claude 登录。Orca 的账号切换改变不了这一点，所以请用 Orca 的系统账号；
  选了托管账号时，对话记录会写到该账号的目录，但登录仍然是服务器的。
- Orca 一次性的 `claude -p` 调用（例如给对话起名）在服务器上运行，不带任何工具。
- Orca 终端面板里的 Claude 也用这个命令，cc-remote 会拒绝它：交互式的 `claude` 会在服务器的
  文件夹里工作，而不是你的项目。请用 Orca 的对话，或在终端里用 acpc。

项目机器 Claude 设置里的钩子在项目机器上运行，和本地 Claude 一样；Orca 把 agent 状态钩子装在那里时，
它们也一样（见[行为](#行为)里的"钩子"）。

### 命令

```
cc-remote [--host <host>]                    在 stdio 上提供 ACP（客户端运行的就是这个）
cc-remote [--host <host>] doctor             检查 ssh 和远端 claude 的版本
cc-remote [--host <host>] --cli <args...>    在服务器上运行 `claude <args...>`
cc-remote [--host <host>] claude <args...>   在内嵌 Agent SDK 的应用（如 Orca）里替代 `claude`
cc-remote [--host <host>] usage              远端 Claude 的额度和最近一个会话的 Token 用量
cc-remote [--host <host>] setup [--check]    设置本机、服务器和 Orca；见“设置”
cc-remote [--host <host>] update [--check]   编译源码目录并切换过去；见“更新”
cc-remote [--host <host>] update --host-claude [--check]
                                             更新服务器上的 claude；见“更新”
cc-remote --version | --help
```

各命令的参数含义一致。全局参数（`--host`、`-h`/`--help`、`-v`/`--version`）作用于其后的命令，任何命令都
不会把它们用作别的含义。短参数只有 `-h`、`-v`（版本）和 `-y`（不提问）。`--check` 从不改动任何东西。选择型
参数用 `auto` 表示默认、`skip` 表示不动（`--orca`、`--orca-plugin`、`--ssh-key`）。有对应环境变量的参数，
环境变量名为 `CC_REMOTE_<参数名>`，参数优先。

## 行为

**权限。** 权限请求会发到你的客户端，和其他 ACP agent 一样。Read、Glob 和 Grep 从不询问。
"Accept edits" 会批准会话目录内的 Write、Edit 和 NotebookEdit，但 Claude Code 的受保护路径（`.git`、
`.claude`、shell 启动文件、`.mcp.json` 等）和经符号链接跑到项目外的路径除外。在 auto 模式下，这些编辑
直接放行，不必再去问分类器；其他操作由服务器上 Claude 的 auto 模式分类器判断，它看到的是真实的命令或文件。

本地 shell 命令按你本机的 settings 判断：managed settings、`~/.claude/settings.json`、项目的
`.claude/settings.json`，以及 `.claude/settings.local.json`（和 Claude Code 一样放在仓库根目录）里的
`Bash(...)` 规则。服务器上的规则对它们不起作用。deny 规则会在命令执行前拒绝，任何模式都一样，包括 bypass；
ask 规则总会询问，bypass（Orca 的 full-access）下也一样；allow 规则在默认、accept-edits 和 don't-ask
模式下批准简单的单条命令，在 auto 模式下批准范围窄的规则。命令会像 shell 那样拆开，所以藏在 `&&`、`|`、
`$(…)` 后面，或者套了 `sudo`、`env` 这类包装的命令也能匹配到规则。删除 `/`、顶层目录、你的 home 目录或
项目目录的上级目录（`rm`、`rmdir`）总会询问，在 auto 模式下直接拒绝，任何规则都不能放行。
相对路径从 shell 当前所在目录算起，同一条命令里的 `cd` 也会跟进；`cd` 到 cc-remote 无法确定的位置
（如 `cd "$DIR"`）之后，所有相对路径都按关键路径处理。
如果其中某个 settings 文件存在但不是合法的 JSON，或者读不了，它里面的规则就无从得知。Claude Code 会直接跳过这种文件，
其中的 deny 规则也就悄悄失效；cc-remote 则会在修好之前对每条本地 shell 命令都先询问（don't-ask 模式下直接拒绝），
并在提示里写明是哪个文件。`cc-remote doctor` 也会指出它。

只读命令在默认、accept-edits、plan 和 don't-ask 模式下不再询问，和 Claude Code 自己的 Bash 一样：`ls`、
`cat`、`head`、`tail`、`wc`、`grep`/`rg`、不带 `-exec`/`-delete`/`-fprint` 的 `find`、`git status`/`log`/
`diff`/`show`/`branch` 等，也可以用管道或 `&&` 连起来，输出只能重定向到 `/dev/null`，`cd` 只能进入会话
目录。这份清单比 Claude Code 的窄，其他命令照旧询问。auto 模式下仍由分类器判断。

Bash 命令需要确认时，提供的授权针对的是命令前缀（比如 `npm test:*`），而不是整个 Bash。Windows 上的
PowerShell 命令同理。含有 `;`、`&`、`|`、重定向、`$(…)`、反引号或换行的命令永远不会被前缀授权放行。
"不再询问"会把 `Bash(<前缀>:*)` 写进 `.claude/settings.local.json`，并像 Claude Code 一样在第一次写入时
把这个文件加进全局 git 忽略列表；如果这个文件已被 git 跟踪，授权只在本次会话内有效。本次会话的授权
跟着会话保存在 `~/.cache/cc-remote/grants/` 下的私有文件里，同一会话新起的 claude（比如在 Orca 里切换
模式或模型时重启的那个）仍然有效；三天没用的文件会被删除。子代理不能使用 `isolation: worktree`，因为 worktree 会建在服务器上。

**服务器自己的文件。** claude 在服务器上保存一些自己的文件并让模型使用：plan 模式的计划文件（服务器上的
`~/.claude/plans/`）、服务器上 `~/.claude/projects/` 里本会话的目录（自动记忆、因为太大而被存成文件的工具
结果、子代理记录）、子代理记忆（`~/.claude/agent-memory/`）以及后台任务的输出。Read、Write、Edit 和
Glob 会通过同一条 ssh 连接在服务器上读写这些文件，所以 plan 模式照常可用：计划写在 ExitPlanMode 读取它
的地方，审批时也能看到。和 Claude Code 一样，写计划文件和记忆文件不会询问。

**Shell。** Bash 在你的登录 shell 环境里运行，所以即使是 Orca 这类应用拉起 cc-remote，profile 里配置的
工具（conda、nvm、`module` 等）也找得到。用 bash 或 zsh 时，cc-remote 只抓取一次这个环境并在会话之间共享，
十分钟后或启动文件变化时重新抓取；设 `CC_REMOTE_SHELL_SNAPSHOT=off` 则每条命令都以登录 shell 运行。
命令超时或被停止时先收到 SIGTERM，五秒后再收到 SIGKILL。

**Monitor。** Claude 的 Monitor 工具监视的是你的机器。监视启动的命令在本机运行，方式和 Bash 命令一样：
用你的登录 shell 环境，在 shell 当前所在的目录里运行。它打印的每一行都作为一个事件送到 Claude，和
Claude Code 自己的 Monitor 一样；命令退出时监视结束，它留在后台的进程也会被停止。
WebSocket 监视（`ws`）也在本机打开。工具本身仍由
服务器上的 claude 运行，超时和停止按钮都照旧：运行之前，cc-remote 把这次调用改写成中继的一条命令
`"$CC_REMOTE_PYTHON" -S "$CC_REMOTE_RELAY" monitor <令牌> '<原命令>'`，由它让你的机器执行原命令并把
输出传回。auto 模式的分类器和 claude 的任务列表看到的就是这个形式。权限上，这条命令和 Bash 命令待遇
相同：deny 规则会拒绝它，命令启动时也会再查一次；ask 规则会询问；allow 规则和只读命令直接放行。
弹出的确认显示的是 Claude 原本要执行的命令，选"不再询问"会把这条命令的前缀加进你的 Bash 规则。
链路断开期间，输出留在你的机器上，恢复后再送到 Claude。命令输出得比服务器接收得快时会被暂停，等
服务器跟上再继续。监视结束时（超时、Claude 或你停止它、会话结束），命令所在的整个进程组都会被停掉。
Monitor 需要下文"连接断开"里介绍的中继。Claude Code 会在后台 Bash 命令结束时通知 Claude，cc-remote 的 Bash
做不到，所以它的说明里会建议 Claude 改用 Monitor。

为了保留 Monitor，这样的会话启动服务器上的 claude 时，会用 `--tools` 列出它可用的工具，而不是用 deny
规则禁掉 Bash：Monitor 按 Bash 的规则走，Bash 一被禁，claude 会把 Monitor 一起去掉。这份名单是 cc-remote
所知道的 claude 内置工具，去掉会在服务器上操作的那些；新版 claude 新增的内置工具，要等 cc-remote 知道
它之后才会出现在名单里。没有 Monitor 的会话照旧用 deny 规则禁掉这些工具。

**钩子。** 本机 Claude Code 设置里的钩子在本机运行，和本地 Claude Code 的运行方式一样：来自 managed
settings（含 `managed-settings.d`）、`~/.claude/settings.json`、项目的 `.claude/settings.json` 和
`.claude/settings.local.json`，以及应用传入的 `--settings`，只取 `--setting-sources` 列出的来源。
`disableAllHooks`（也包括 `--settings` 里的，比如 Orca 起对话标题时传的）以及 managed 的
`allowManagedHooksOnly` 和 `strictPluginOnlyCustomization` 与 Claude Code 中的作用相同（这时 `--settings`
里的钩子不算 managed）。cc-remote 把每个 command 和 http 钩子作为单独的
钩子交给 claude，所以 claude 会把它们和其他钩子并行运行并合并结果。为 `Bash` 或 `Edit|Write` 写的
matcher 也能匹配本地工具，`Bash(git *)`、`Edit(*.ts)` 这样的 `if` 条件在本机判断。command 钩子从 stdin
读取输入，在 shell 当前所在的目录里、以和 Bash 相同的登录 shell 环境运行，`CLAUDE_PROJECT_DIR` 指向
项目目录；到了 `timeout`（Claude Code 的默认值：600 秒，UserPromptSubmit 上 30 秒）先收到 SIGTERM，
再收到 SIGKILL。输入里的 `cwd` 和 `transcript_path` 都是本机路径：会话记录就是本地镜像，在 claude
调用钩子的那一刻之前的内容都已写入。退出码、JSON 输出、作为上下文的纯文本输出以及 `onFailure` 都遵循
Claude Code 的钩子文档，所以 PreToolUse 钩子可以拒绝、询问或改写一次调用，Stop 钩子可以让 Claude
继续工作，UserPromptSubmit 或 SessionStart 钩子可以补充上下文。SessionStart 钩子写进 `CLAUDE_ENV_FILE`
的内容会在每条本地 Bash 命令之前执行。async 钩子在后台运行，它留给 Claude 的内容会随你的下一条提示
送达。钩子的 `allow` 不能让命令越过你的 deny 规则：cc-remote 自己的检查仍然会拒绝，Bash 执行前也会
再拒绝一次。prompt 和 MCP 工具钩子需要模型或 claude 自己的 MCP 连接，所以它们放进服务器上 claude 启动时
的设置里交给它运行，matcher 也同样放宽。服务器自己的钩子和插件的钩子照旧在服务器上运行。从设置里删掉
或用 `disableAllHooks` 关掉的钩子立即停止；新加的钩子从下一个会话开始生效。

**搜索。** 装了 ripgrep 时，Glob 和 Grep 一样会遵守你的忽略文件。Grep 默认最多返回 250 条结果
（`head_limit: 0` 返回全部），够数就停止搜索。

**会话。** 每个会话都会镜像到本机的 `~/.claude/projects/`，也就是本地 Claude Code 存放会话的位置。
客户端可以从那里列出、回放、加载和 fork 会话。如果恢复一个服务器没见过的会话（比如 fork 出来的），
cc-remote 会先把它复制到服务器。在服务器上，每个本地目录都有一个独立的工作目录，位于
`~/.cc-remote/ws/<你的主机名>/<本地路径>/`。

用 Agent SDK 的 `forkSession` 做出的 fork（Orca 的“从某条消息分支”）是父会话在分支点之前的记录的副本，
每条记录都有新的 id。服务器上已经有父会话时，cc-remote 不会整份发送 fork，而是发一份计划，由服务器上的
python3 用它自己那份父记录重建：每条记录里没变的部分取自服务器的父记录，其余的由计划原样带去。只有当
每一行和整体都与本应发送的内容逐字节一致（开启脱敏时，指脱敏后本应发送的内容），重建结果才会保留，并
按上传同样的方式落盘：服务器上已有的会话记录不会被覆盖，所以在服务器上已经继续对话的 fork 不会被动到。
某一行对不上（服务器上的父记录在那里不同）时，那一行只补发一次；仍然对不上，或者无法尝试（两边缺父会话、
服务器没有 python3、fork 不足 1 MiB、根本不是 fork），就和以前一样整份上传。每次启动都会说明走了哪条路、
发了多少，只含 id、数量和大小：

```
cc-remote: fork history <id>: rebuilt on the host from <parent>, 7.9 MiB sent instead of 70.8 MiB [path=rebuilt rounds=2 sent=… whole=… reused=7190]
cc-remote: fork history <id>: sending the whole transcript (70.8 MiB): the host has no transcript of the parent [path=whole rounds=1 …]
```

`CC_REMOTE_FORK_REBUILD=0` 可关闭这一功能，`CC_REMOTE_FORK_REBUILD_MIN`（字节）可调整 1 MiB 的门槛。

**启动会话。** claude 启动之前，会在服务器上做一次检查，看会话需要的东西在不在：要恢复的会话记录、
客户端传来的插件，以及项目的 `.claude/commands`、`.claude/skills` 和 `.claude/agents`（见[限制](#限制)）。
插件可以通过 `--plugin-dir` 传来；SDK 用 `pluginDelivery: 'initialize'` 时则放在它的第一个请求里，
这时 cc-remote 会先读这个请求，再启动 claude，并把请求里的插件路径换成服务器上副本的路径再转过去，
插件是否加载成功由 claude 自己回报。
通常它们都在，这时会话只用一个 ssh 通道就能启动。缺了什么，cc-remote 就只上传缺的部分，然后重新启动。
这期间客户端发来的内容不会丢失，也不会重复。

**连接断开。** 会话中的 claude 在 ssh 连接断开后会继续运行。服务器上有 `python3` 3.6 或更高版本时，
cc-remote 会在一个小的中继下启动 claude，中继会被复制到服务器的 `~/.cc-remote/bin/`（每个版本一个文件；其他版本的文件一周没用过、
也没有正在运行的会话在用时会被删掉）：它运行 claude，
保存 claude 的输出直到你的机器收到，并等待 cc-remote 回来。cc-remote 每 10 秒发一次心跳；链路 45 秒
没有任何消息（`CC_REMOTE_LINK_TIMEOUT`）或 ssh 退出时，它会用单独的连接重连，先立即重试，之后每隔几秒
一次，数据流从断开的地方接着走。客户端和 claude 发出的内容都不会丢失，也不会重复，所以进行中的回合、
正在运行的 Bash 命令或打开着的权限确认都会照常继续。没有连接时，服务器会保留 claude 30 分钟
（`CC_REMOTE_RECONNECT_GRACE`，单位秒；设为 `0` 关闭此功能），之后将其停止；超过这个时间，或者服务器
重启过，会话会像以前一样结束，下一条消息会恢复它。停止 cc-remote 或关闭聊天会停止服务器上的 claude；
恢复会话时，会停止之前那个已失联的 cc-remote 留下的同一会话的 claude。服务器上没有 python3 时，会话照旧
启动，cc-remote 会提示一次：连接断开会结束会话。claude 在中继下运行时，服务器自己的文件（计划文件、记忆、
保存下来的工具结果）会走会话的连接，而不是每次单独执行一条 ssh 命令。

**服务器上的 claude。** 每个会话启动时都会检查服务器上 claude 的版本，低于[前置条件](#前置条件)里的
版本就拒绝启动。版本号会记住十分钟，所以有些应用每开一个聊天都要先查一次版本，这不会多花 ssh 往返；
`cc-remote doctor` 则每次都会去服务器上查。Agent Teams 已关闭，因为队友会在服务器上运行，用不到你机器上的工具。
cc-remote 还把这一项写进 claude 启动时的 settings，服务器自己的设置也无法再开启它，并会去掉
`--agent-teams` 参数。claude-agent-acp 在每个会话启动时会多次查询 `claude auth status`，结果按服务器
缓存一分钟；通过 `cc-remote --cli auth login` 或 `logout` 登录登出时清空缓存。

**MCP 服务器。** 除了客户端传来的服务器，cc-remote 还会启动本地 Claude Code 会加载的那些：
`~/.claude.json` 里的用户级服务器、为当前目录添加的服务器，以及项目 `.mcp.json` 中你已批准的服务器
（在 `~/.claude/settings.json`、`.claude/settings.local.json` 中批准，或在本地 `claude` 中批准过）。
它们在本机运行，和客户端的服务器以同样方式接到 claude。名字冲突时，客户端的服务器优先于本地配置的，
两者都优先于服务器上同名的服务器。
客户端的服务器可以通过 `--mcp-config` 传来；SDK 用 `mcpServersDelivery: 'initialize'` 时
（Orca 1.4.304 及以后，claude 为 2.1.326 及以后时），则放在它的第一个请求里。cc-remote 会把它们从这个请求里取出来，
所以它们的命令、环境变量和请求头都不会发到服务器，并替 claude 回报已读取。
和 claude 一样，cc-remote 会用会话的环境变量展开服务器配置里的 `${VAR}` 和 `${VAR:-default}`（Orca 用 `${ORCA_MCP_TOKEN}` 指代它的 MCP 令牌）。需要 OAuth 的 http 或 sse 服务器在你登录前会提供一个 `authenticate` 工具。
调用它会在本机浏览器打开登录页，在 `localhost` 接收回调，之后服务器真正的工具就会出现。
令牌保存在 `~/.config/cc-remote/mcp-auth/`，与 Claude Code 自己的分开。

**ssh。** 默认所有会话共享一个连接（`ControlMaster`），最后一个会话结束后再保持一小时
（`CC_REMOTE_CONTROL_PERSIST`，可以填任何 `ControlPersist` 接受的值）。数据流会压缩（`Compression=yes`），
链路慢时更快。每个连接都会设置 `ServerAliveInterval=15`，连续五分钟没有响应才放弃
（`CC_REMOTE_KEEPALIVE_TIMEOUT`，单位秒），所以短暂断网不会让聊天中断，真正断开的连接也会报错而不是一直卡住。
建立连接最多等 20 秒（`ConnectTimeout=20`），服务器不可达时很快就会报错。`IPQoS=none` 让流量的 DSCP 标记
交给操作系统决定：上游 OpenSSH 会把这种不带终端的会话标成批量流量（`cs1`），在启用了 QoS 的网络和 Wi-Fi
里会被排在其他流量后面。
如果 `CC_REMOTE_SSH` 里更早出现了同名的 `-o`，则以那个为准。服务器拒绝在共享连接上再开会话时
（sshd 的 `MaxSessions`，默认 10），这个会话会改用自己单独的连接重试。Windows 的 OpenSSH 不能共享连接，
所以在 Windows 上每个会话各开一个连接。

在中继下运行的会话靠自己的心跳更快发现断开的链路。重连使用单独的连接（`ControlPath=none`、
`ConnectTimeout=10`、`BatchMode=yes`），所以卡在断开链路上的共享连接不会拖住它。会话的链路没有响应时，
cc-remote 还会用一次快速的 `ssh <your-server> true` 检查共享连接；如果没有回应，就让它不再接受新会话
（`ssh -O stop`），新的会话会建立新的连接，而不是一直卡到 keepalive 放弃。同时发起的版本探测（Orca 每个
新聊天会发两次）共用一次 ssh。

**脱敏。** 默认关闭；`cc-remote setup` 会问一次，`cc-remote setup --redact on|off` 随时可以改。开启后，
cc-remote 发往服务器的所有内容里，本机的主机名（短名和完整域名）、IP、你的用户名（连带 home 目录路径）和机器 ID 都会被换成
`ccr-host-1a2b3c4d` 这样的占位符：包括 claude 的消息流（你的提问、工具结果、提示里的环境信息和
`CLAUDE.md`）、远程命令、上传的 transcript、插件和项目文件、Monitor 的输出，以及访问服务器端文件的工具。
JSON 按字符串逐个过滤：字段名、协议位置上的协议用词（消息的 role、JSON-RPC 的 method、钩子和权限回复里的决定）、
数字和布尔值都按原文保留，即使某个名字恰好和它们相同。JSON 文件则全部当作数据：里面的每个字符串都过滤，键也一样。
`cc-remote --cli` 是例外：它把你的终端直接接到服务器上，只有启动 claude 的命令会过滤，你输入或粘贴的内容
不会，claude 显示的内容也不会还原。
回来的内容会还原，所以工具执行和 Orca 显示的都是真实值，而服务器上的 claude、它的 transcript 和模型只看到
占位符。用 `--redact-names`（或 `~/.config/cc-remote/redact.json` 里的 `names`）可以再加名字：内部域名
（`corp.example.com` 也覆盖它的子域名）、其他主机、IP、项目代号。占位符是一个 HMAC，密钥只存在本机的
`~/.config/cc-remote/` 里，所以每个会话都一样，恢复的聊天也能读回来。服务器上的工作目录名同样用占位符，
claude 拿不到服务器端那几个含你 IP 的 ssh 变量，setup 写到服务器的机器标记和 ssh 密钥注释也用占位符。
时区、时间戳和 locale 保持原样。匹配不区分大小写，并且只在词的边界处匹配；短于三个字符的值（比如两个字母的
用户名）不会替换，`cc-remote doctor` 会列出来。设置开着但文件不可用时，会话不会启动。关掉之后，之前的
占位符仍会还原。这是尽力而为的过滤，不是安全边界：图片等二进制数据、编码过的形式（base64、URL 编码）、
没告诉它的名字，以及模型从上下文推断出来的信息，都会原样通过。

**Windows。** shell 工具是 PowerShell 而不是 Bash，和 Windows 上的 Claude Code 一致。PATH 里有
PowerShell 7（`pwsh`）时用它，否则用 Windows PowerShell 5.1。Grep 需要 PATH 里有
[ripgrep](https://github.com/BurntSushi/ripgrep)（`rg`）。在服务器上，像 `C:\Users\me\app` 这样的本地目录
对应的工作目录是 `~/.cc-remote/ws/<你的主机名>/C/Users/me/app/`。

### 限制

- 项目的 `.claude/` 目录里，只有 `commands/`、`skills/` 和 `agents/` 会发送到服务器（有变化时复制到
  对应的工作目录；最多 1000 个文件，单个 1 MiB，总共 8 MiB）。settings 留在本机，cc-remote 在本机
  应用其中的 shell 规则、运行其中的钩子。服务器上用户级的设置、钩子、skills 和 MCP 服务器仍然生效。
- CwdChanged、FileChanged、ConfigChange、InstructionsLoaded、DirectoryAdded、WorktreeCreate 和
  WorktreeRemove 上的钩子不会运行：服务器上的 claude 从不切换目录，监视和加载的是它自己的文件，worktree
  也已关闭。agent 钩子也不运行，因为它的子代理会在服务器的文件上工作。cc-remote 每个会话会在 stderr 上
  说明一次哪些钩子没有运行。新会话的 SessionStart 钩子在发出第一条提示时运行，因为 claude 在知道
  cc-remote 的钩子之前就已运行了自己的；它们输出的内容随这条提示送达 Claude，而它们的
  `initialUserMessage`、`sessionTitle` 和 `watchPaths` 不起作用。claude 自己回调它们时，就在那时运行。
  PostToolUse 钩子输入里的 `tool_response` 是本地工具的文本结果，而不是内置
  工具的结构化结果。指向本地工具（`Bash(...)`、`Edit(...)`）的 `if` 条件写在 prompt 钩子上永远不会匹配，
  因为 prompt 钩子在服务器上运行。`asyncRewake` 钩子无法唤醒空闲的 Claude：它留下的内容要等你的下一条
  提示。`statusMessage` 不会显示。Windows 上 command 钩子在 Git Bash 里运行（没有 Git Bash 时用
  PowerShell），且不支持 `CLAUDE_ENV_FILE`。
- 文件检查点和回退记录在服务器上，因此看不到你本地的修改。
- 从客户端桥接的 MCP 服务器只暴露工具，不暴露 resources 和 prompts。
- LSP 和 worktree 相关工具已关闭。Monitor 在 Windows 上、一次性的 `claude -p` 里以及关闭重连
  （`CC_REMOTE_RECONNECT_GRACE=0`）时也会关闭；服务器上没有 python3 3.6 或更高版本时，它会拒绝运行，
  并提示改用后台 Bash。WebSocket 监视收到含多行的文本帧时，会作为一行送到 Claude，换行写成 `\n`；
  服务器落后超过 1 MiB 时，新的帧会被丢弃，并用一行说明丢了多少。
  开着 Monitor 的会话里，比 cc-remote 新的内置工具不会出现（见"Monitor"一节）。
- 脱敏不处理二进制数据、编码过的形式和没列出的名字；服务器上已经装好的、注释里写着本机名字的 ssh 密钥
  不会改（见"脱敏"一节）。
- 重连需要服务器上有 `python3` 3.6 或更高版本。链路断开期间 claude 写到 stderr 的内容会被保留（最多
  1 MiB），但断开那一刻正在传输的部分可能丢失；会话的数据流本身不会丢。如果服务器的 systemd-logind 会在
  ssh 会话结束时杀掉该用户的进程（`KillUserProcesses=yes`），claude 就无法在连接断开后继续运行。
- 一次性的 `claude -p`（例如 Orca 给聊天起标题）和 `cc-remote --cli` 不会重连，也不会运行你本机的钩子。
- claude 留在服务器上的自用文件只有 Read、Write、Edit 和 Glob 能访问，Bash 和 Grep 看不到。服务器上的
  skills 和插件不走这条路：skill 指向它旁边的文件时，读到的是你本机的同名文件（如果有）。不支持服务器
  设置里的 `plansDirectory`。

## 工作原理

Claude Agent SDK 通过 stdin 和 stdout 与 `claude` 通信。claude-agent-acp 在你本机运行 SDK，
cc-remote 通过 `ssh -T` 启动 `claude`，于是同一条数据流就跨过了网络。

服务器上内置的文件和 shell 工具被关闭，cc-remote 换上名字和参数都相同的本地版本，
`claude` 通过 SDK 的工具通道调用它们，就像调用任何进程内 MCP 工具一样。客户端的 MCP 服务器也走同一通道。
数据流上的一个代理会把工具名改回内置名，这样客户端能照常渲染 diff 和终端；它还会把服务器上的路径映射回本地路径，
写下会话记录镜像，并把你本机设置里的钩子作为回调钩子加进 SDK 的 `initialize` 请求，由它自己在你本机运行并应答。

claude-agent-acp 只打了一处补丁（`patches/`）：一个改写每个会话 `query()` 选项的钩子。

在 Orca 下，数据流另一端是 Orca 自己的 SDK，它对 cc-remote 一无所知。`cc-remote claude` 会像选项钩子
那样调整 claude 的命令行，把本地工具加进 SDK 的 `initialize` 请求，并自己应答 claude 对这些工具的请求，
这些请求不会到达 Orca。它还会打开 claude 的会话记录镜像，并把镜像写到本地。数据流上的其他内容，
包括 Orca 自己的工具和权限确认，都照常经过同一个代理。

## 开发

```sh
bun install
bun test
bun src/main.ts --host <your-server>     # 在 stdio 上提供 ACP
bun run compile                   # dist/cc-remote，当前机器
bun run build                     # dist/cc-remote-{linux-x64,linux-arm64,darwin-arm64,windows-x64,windows-arm64}
```

`test/e2e/` 里有一个最小的 ACP 客户端和一个假的 ssh，它会在本机用独立的 `HOME` 运行"远端"那一侧。
设 `FAKE_HOST_ISOLATED=1`（Linux，需要非特权 user namespace）后，假服务器在文件层面就是另一台机器：它的
home、临时目录和 claude 的会话目录都是私有的，Claude 登录仍然共用。用法见 `test/e2e/client.ts` 和
`test/e2e/fakessh` 的文件头。`test/e2e/sdk.ts` 扮演内嵌 Agent SDK 的应用（例如 Orca），在回合进行中
弄断链路（正在运行的 Bash 调用、打开着的权限确认、冻结的链路），用来演示回合会照常继续；用法见文件头。

把某个 Orca Server 版本加进 `src/setup/orca.ts` 的 `VERIFIED` 之前，先用
`scripts/verify-orca.sh <新 bundle> [<上一个 bundle>]` 做一次真实验证，参数是 Orca 桌面端推到
`~/.orca-remote/` 下的 orcad bundle（例如 `~/.orca-remote/orcad-0.1.0+<build>`）。脚本会复制 bundle，
在 `/tmp` 下的临时 profile 上、本机一个空闲端口启动 orcad，把 Claude Command 设成这份代码的
cc-remote（连接隔离的假服务器），再通过 Orca 的 RPC 驱动一个对话：本地 Bash 和 Read、经 Orca 回答的
权限确认、Orca 生成标题的调用、重启后对话继续，给了上一个版本时还有从它升级后继续，以及 fork。Orca
传入的任何 cc-remote 还没审过的参数（`test/live/orca.test.ts` 里的 `REVIEWED`）都会让它失败，最后
打印应加进 `VERIFIED` 的内容。这些对话是真实的 claude 回合，用本机的 Claude 登录：四个用 Haiku 的
小回合，加上 Orca 让 Claude 生成的对话标题。需要 1 GB 可用内存，结束时（包括失败时）会停掉它启动的一切。测试在 `test/live/`，
直接运行 `bun test` 会跳过它。
