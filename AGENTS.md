# AGENTS.md

`pi-bg-tasks` 的 agent 配置仓：五个自定义工具，加一段注入系统提示词的文本。

## 结构

| 路径 | 用途 |
| --- | --- |
| `extensions/bg-run.ts` | 五个工具的唯一真源：`bg_run` / `bg_tail` / `bg_stop` / `bg_list` / `bg_gc`，以及注入提示词的 snippet、guideline、description |
| `test/bg-run.test.ts` | 每个场景起一个 bun 子进程跑真实扩展，断言轨迹而不是结论 |
| `README.md` / `README.zh-CN.md` | 面向使用者的文档，两份都要跟着改 |

```bash
bun test test/bg-run.test.ts     # 全量，约 90 秒
```

## 提示词的四个字段

pi 把同一个工具的说明拆成四个字段送到两个不同的位置。写错位置比写错内容更难发现，因为工具照样能跑。

| 字段 | 送到哪 | 写什么 |
| --- | --- | --- |
| `promptSnippet` | 系统提示 `<tools>` 段的一行 | 这个工具干什么，一句话说完 |
| `description` | 工具声明本身，跟 `name`、`parameters` 一起作为 `tools[]` 的一项发给 provider | **机械**：它是什么、返回什么、上限多少、进程组怎么杀 |
| `promptGuidelines` | 系统提示 `<rules>` 段，**平铺**成 bullet | **政策**：什么时候该用、什么时候不该用、用完怎么收尾 |
| `parameters` 里每个字段的 `description` | 工具声明的 schema | 拼参数那一刻要读的信息 |

机制在 pi 侧：`dist/core/system-prompt.js` 的 `buildRules()` 遍历 `selectedTools`，把各工具的 `promptGuidelines` 逐条 `addRule` 拼成一段，最后补两条固定规则。

## 写 guideline

**每条必须点名自己管的是哪个工具。** guidelines 平铺时不带工具名前缀，模型看不出「this tool」指谁。写「Never start a server in foreground bash」，不写「Never start a server with this tool」。`test/bg-run.test.ts` 的 `every guideline names the tool it governs` 会拦住漏网的。

**一条只放一个意思。** `addRule` 按 trim 后的整句去重，差一个字就是两条；同一个意思写两遍不会合并，只会把这个意思在列表里的权重撑大。判据只能有一条——`bg_run` 曾经同时按时长（`> ~10 seconds`）和「结果何时有意义」划线，一条 60 秒、输出要用来决定下一步的命令两条规则给出相反答案，模型只能挑一条。现在的写法是单条判据 + 枚举情形：

```
Foreground bash is for reading output you need before your next decision.
Anything else — a duration over ~10 seconds, an unknown duration, or a
result that only matters once the command has finished — goes to bg_run.
```

**禁令要点名它接下来会用的那个变通。** 「不要用前台 bash」拦不住「那我用 `timeout 900` 包一层」。点破变通的那条要带上变通失败的理由，其它条不要重复这个理由：

```
Never wrap long work in a foreground `timeout`: it blocks the turn, and a
turn that ends takes the work with it.          ← 变通 + 它的失败方式
Never start a server or watcher in foreground bash: bg_tail can only read
a task bg_run started, so a foreground server has no log and no readiness check.   ← 另一个后果，不是同一个理由
```

**新增之前先找有没有能改的既有那条。** 平铺结构下新增一条重复的，等于把同一句话在模型眼前放两次。

## 写 description

description 回答「这是什么、会返回什么」，不回答「什么时候该用」。

反例（曾经的 `bg_gc`）：

```
… mark vanished processes as lost. Session start already reaps what it can,
so this is for what that sweep could not reach.      ← 这是「什么时候该用」
```

第二句搬进 `promptGuidelines`，description 只留机械。`test/bg-run.test.ts` 里 `assert.doesNotMatch(r.desc, /session start/i)` 把这条线钉住。

唯一的例外是**参数**的 `description`：`timeoutSeconds` 上那句「要活过会话的服务传 86400——默认值是失控保底，不是寿命」是建议不是机械，但它出现在模型拼参数的时刻，正是需要它的时刻，且 `assert.match(r.schema, /outlive the session/)` 是有意的。

## 改完

1. `bun test test/bg-run.test.ts` 全绿。
2. 两份 README 的工具表和参数表同步。
3. 提示词的每一句都是**每一轮都在付账**的：新增一条 guideline 前问一句「没有它，agent 会做错吗」。不会就删整句。