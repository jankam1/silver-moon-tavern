# 验证

跑团扩展的测试。全部是纯函数与内存级集成，不联网、不需要浏览器。

## 运行

```sh
node verify/run-all.mjs          # 全部
node verify/run-all.mjs check    # 只跑名字带 check 的套件
```

第一次跑会先用 esbuild 把 `unit/*.ts` 编译到 `dist/`，之后源码没改就复用。

## 布局

```
verify/
  run-all.mjs        唯一入口：编译、逐个跑、汇总
  upgrade-check.mjs  数据库升级检查（自己掌控 DB 生命周期，单独一个文件）
  unit/              测试源码（*.ts）
  dist/              编译产物（gitignore，跑一次自动生成）
```

## 套件

| 名字 | 内容 |
| --- | --- |
| `story` | 故事卡创建、读写、绑定、清理 |
| `check` | `[[check:]]` 解析、属性键容错、2d6 档位、标记截断 |
| `state` | `[[state:]]` / `[[clock:]]` / `[[attitude:]]` 解析与落地 |
| `prompt` | 系统提示拼装、技能装备渲染、世界书注入、态度行 |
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

## 说明

测试源码放在 `unit/` 而不是 `src/`：它们不参与打包，也不该和业务代码混在一起。
`src/` 里没有任何 `*-verify` 或 `probe` 文件。
