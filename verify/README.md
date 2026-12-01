# 验证

跑团扩展的测试。默认全部是纯函数与内存级集成，不联网、不需要浏览器。

## 运行

```sh
node verify/run-all.mjs          # 全部
node verify/run-all.mjs check    # 只跑名字带 check 的套件
```

第一次跑会先用 esbuild 把 `unit/*.ts` 编译到 `dist/`，之后源码没改就复用。
判断「源码有没有改」时会同时看 `unit/` 与 `src/` 的 mtime——只盯 `unit/` 的话，
改了业务代码不会触发重编译，测试会静默地跑旧代码。

## 布局

```
verify/
  run-all.mjs         唯一入口：编译、逐个跑、汇总
  upgrade-check.mjs   数据库升级检查（自己掌控 DB 生命周期，单独一个文件）
  live-cache.mjs      真实 API 命中率验证（要 Key、要联网，不进 run-all）
  live-cache-body.ts  上一个的正文，由它现场编译执行
  unit/               测试源码（*.ts）
  dist/               编译产物（gitignore，跑一次自动生成）
```

## 套件

| 名字 | 内容 |
| --- | --- |
| `story` | 故事卡创建、读写、绑定、清理 |
| `check` | `[[check:]]` 解析、属性键容错、2d6 档位、标记截断 |
| `state` | `[[state:]]` / `[[clock:]]` / `[[attitude:]]` 解析与落地 |
| `prompt` | 系统提示拼装、技能装备渲染、世界书注入、态度行 |
| `cache-layout` | 缓存优先布局：System 纯静态、两轮前缀逐字节一致、命中率统计 |
| `search` | 智能搜索：结果拼装位置、不进 System/历史、两家服务商映射、降级 |
| `search-providers` | 多 Provider：四模式路由、Key 分存、三条互斥红线、请求计划 |
| `search-todos` | 互斥守护、none 模式按钮状态、DeepSeek 模型约束、Serper 响应夹具回归 |
| `model-thinking` | 模型 × 思考 × 搜索模式三维组合、hasTools 穷举、reasoning 分流、read_url 裁剪与迁移 |
| `b2` | 触发器匹配、存档往返与回滚 |
| `e2e` | 请求组装：system 里有什么、历史裁剪 |
| `llm` | provider 抽象层（OpenAI / Anthropic 兼容） |
| `abort` | 中止传播 |
| `dice` | 骰子随机与边界 |
| `opening` | 开局消息生成 |
| `hint` | 判定与态度提醒的启发式 |
| `library` | 设定库的新建、编辑、重开、删除 |
| `modules` | 内置模组的完整性与渲染 |
| `memory` | 记忆压缩的切分、滚动合并、事实提取 |
| `card-transfer` | 故事卡导入导出与格式校验 |
| `adapter-check` | 判定适配层 |
| `upgrade` | IndexedDB 11 → 12 升级 |

## 实机验证缓存命中率

```sh
DEEPSEEK_API_KEY=sk-... node verify/live-cache.mjs
# 可选：CACHE_SETTLE_MS=10000 控制轮间等待，CACHE_DEBUG=1 打印原始 usage
```

它会用真实的组装链路连玩 5 轮，每轮之间让状态真的变化（时间、HP、时钟、记忆），
然后报告两个指标。要跑它是因为前缀缓存的行为只能在真实接口上确认，
单测只能保证「我们发出去的字节稳定」，保证不了「服务端确实命中了」。

**两个指标回答的是不同的问题，别只看一个：**

- **前缀覆盖率**：本轮 hit 覆盖了上一轮全部输入的比例。这是「前缀稳不稳」的
  直接判据，正常应在 95% 以上（64 token 块对齐会有几十 token 的损耗）。
  实机测得 96.9% / 97.3%。
- **命中率**：本轮实际省了多少。它会被「本轮新增的模型回复」稀释——上一轮的
  回复在这一轮第一次进上下文，对它自己那一轮必然是 miss。回复越长、System
  越短，这个数字越低。实测 System 约 1800 token、回复 500~800 字时约 78%。

所以命中率不到 80% 不等于缓存坏了。判断代码对不对，看覆盖率。
（早先曾把 provider 的 `inputTokens`（**总输入**）当成未命中来算，
命中率凭空腰斩到 47%，覆盖率也一起失真——两套字段名语义不同，踩过一次。）

## 说明

测试源码放在 `unit/` 而不是 `src/`：它们不参与打包，也不该和业务代码混在一起。
`src/` 里没有任何 `*-verify` 或 `probe` 文件。
`live-cache*` 放在 `verify/` 根目录而不是 `unit/`：它需要真实 Key 与网络，
不该被 `run-all` 扫进去。
