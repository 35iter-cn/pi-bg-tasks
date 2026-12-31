# pi-bg-tasks

[English](README.md)

[pi coding agent](https://github.com/badlogic/pi-mono) 的后台任务工具:长命令不阻塞会话,任务结束时结果自动推送回来。

## 亮点

- **三个核心工具共 ~800 token 静态注入。** 按 snippet + guidelines + description + 参数 schema 计,4 字符算 1 token。其中约一半是系统提示 Rules 段里的 guidelines——就是阻止模型把服务丢进前台 bash 的那部分;`bg_list` 只占一小段描述。
- **四个工具,三个是主力。** 日常循环用 `bg_run` + `bg_tail` + `bg_stop`;查看本会话任务用 `bg_list`。没有 slash 命令、没有 widget、没有配置面。
- **零依赖,单文件。** 一个 TypeScript 文件,`typebox` 和 pi API 都是 pi 内置打包——复制到扩展目录就能用,连包管理都不需要。
- **所有模式同一套生命周期。** 任务归属于启动它的 pi 会话,会话关闭时一起清理,TUI、`--print`、`json`、`rpc` 没有区别。
- **即发即忘,但服务除外。** 描述只给模型一条判断规则(~10 秒及以上放后台),并说明完成结果会作为独立消息回来——每个模式都一样。服务永不退出,所以就绪以日志为准:`bg_tail` 读一次,只有日志里没有就绪行时才补一次有界端口探测;也明确禁止把启动放一个调用、把检查放另一个调用(同批串行,检查根本不会启动)。

## 这是什么?

pi 内置 `bash` 工具会阻塞 agent 直到命令退出。对 dev server、构建、watcher 这类长任务,要么干等,要么逼着模型轮询。

`pi-bg-tasks` 加四个自定义工具:

| 工具 | 用途 |
|---|---|
| `bg_run` | 后台启动命令,立即返回任务 id 和日志路径 |
| `bg_tail` | (兜底)读取任务状态和输出尾部 |
| `bg_stop` | 停止本会话的任务(整组击杀) |
| `bg_list` | 列出本会话启动的任务 |

任务退出时,扩展把最后 4 KB 输出作为消息推进会话并触发 turn——模型不用被问就知道结果。

## 安装

```bash
pi install git:github.com/35iter-cn/pi-bg-tasks
```

重启 pi 后 `bg_run` / `bg_tail` / `bg_stop` / `bg_list` 四个工具自动可用。

**免安装试用:**

```bash
pi -e git:github.com/35iter-cn/pi-bg-tasks
```

仅当前会话加载,不写入 settings。

**手动(单文件):**

不想引入包管理的话,把
[`extensions/bg-run.ts`](extensions/bg-run.ts)
复制到 `~/.pi/agent/extensions/` 即可。零依赖——`typebox` 与 pi API 均由 pi 内置。

后续更新:

```bash
pi update --extensions
```

## 工具说明

### `bg_run`

| 参数 | 类型 | 说明 |
|---|---|---|
| `command` | string,必填 | 要后台执行的 shell 命令(经解析到的 shell `-c`) |
| `name` | string,可选 | 任务短名;缺省取命令前几个词 |
| `timeoutSeconds` | number,可选 | 超时秒数,到点强杀。默认 1800,上限 86400(要活过会话的服务传 86400——默认值是失控保底,不是寿命) |

立即返回任务 id、pid、shell 和日志路径。

### `bg_tail`

| 参数 | 类型 | 说明 |
|---|---|---|
| `id` | string,必填 | 任务 id(或无歧义前缀) |
| `bytes` | number,可选 | 日志尾部最大字节数。默认 4096,上限 65536 |

重复读取只返回上次读之后新增的内容,没有新增就直接说。

### `bg_stop`

| 参数 | 类型 | 说明 |
|---|---|---|
| `id` | string,必填 | 任务 id(或无歧义前缀) |

杀掉整个进程组(`SIGTERM`,1 秒宽限后 `SIGKILL`),并清除任务记录。

### `bg_list`

| 参数 | 类型 | 说明 |
|---|---|---|
| `id` | string,可选 | 只返回这一个任务,而不是列表 |

按时间倒序列出本会话启动的任务,带状态、存活时长和日志路径。列表上限 20 行。

## 工作原理

- 输出写入 `~/.pi/agent/bg-tasks/<timestamp>-<id>.log`;会话启动时自动清理 7 天前的旧日志。
- 每个任务以 detached 方式跑在独立进程组里,方便 `bg_stop`、超时或会话关闭时整组击杀(`SIGTERM`,1 秒宽限后 `SIGKILL`),连孙进程一起收。`timeout` 自身带 `--foreground`,留在同一个进程组;`timeout` 不支持该选项时任务不包 `timeout`,改由进程内定时器兜底。
- 每个任务都有硬 deadline。命令跑在 `timeout --foreground -k 5 <timeoutSeconds>` 之下,即使起它的 pi 进程已经没了,到点照样死。超时强杀会在完成消息里明确说明;若为常驻服务,模型会被提示用更大的 `timeoutSeconds` 重启。
- `session_shutdown` 在所有模式下都会杀掉本会话启动的全部任务。任务状态只保存在进程内存里,磁盘上只有日志。
- 任务退出时,把带 4 KB 输出尾部的完成消息以 `triggerTurn` 的 steering 消息送达。

## FAQ

**和内置 bash 工具有什么区别?**
`bash` 阻塞整个 turn;`bg_run` 立即返回、结果后推,agent 保持响应,不烧轮询 turn。

**支持 Windows 吗?**
不支持。命令经 POSIX shell 执行,仅 POSIX 系统。

**安全吗?**
它以你的用户权限运行任意 shell 命令,和 pi 内置 bash 一致。pi 扩展通用安全提醒同样适用:安装前审阅源码。

**会撑大上下文吗?**
实测每请求静态注入约 800 token(snippet + guidelines + description + schema),即三个紧凑的工具定义;`bg_list` 是一小段。见[亮点](#亮点)。

**pi 退出后任务还活着吗?**
不。任务归属于会话:会话关闭时在任意模式下都会连带杀掉本会话启动的全部任务。若 pi 被 SIGKILL/断电这类无法走清理路径的场景杀掉,硬 `timeout` deadline 仍会让任务到点结束,日志保留在磁盘。

**任务可能永远不死吗?**
不会。deadline 由任务进程组里的 `timeout` 强制执行,不依赖 pi 是否存活。

## License

[MIT](LICENSE)
