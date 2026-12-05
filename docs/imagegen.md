# 出图接入

把 ComfyUI 的 MOSS-Image 接进文字游戏的叙事流：每写一段，按场景自动出一张图。

## 它做什么

1. 一条回复写完 → 从正文里认出「镜头（场景）」和「主体（谁）」
2. 判断这一轮的场景有没有真的变化（相似度比对，不是每轮都画）
3. 让主对话的模型把这段中文场景写成一条英文提示词
4. 提交给 ComfyUI 的 MOSS-Image 工作流
5. 图片挂在回复下方，点开看大图、看提示词、下载

## 为什么需要代理

ComfyUI 有一个 origin 校验中间件（`server.py` 的 `create_origin_only_middleware`）：只要请求的 Host 与 Origin 域名不一致，直接返回 403。

页面跑在 `localhost:8090`、ComfyUI 在 `127.0.0.1:8188`，浏览器直连必然被拦。

所以 `rspack.config.ts` 里加了代理：

```
/comfyui/*  →  http://127.0.0.1:8188/*
```

设置里的地址默认填 `/comfyui`，走同源路径。

`changeOrigin` 必须关掉——开了会改写 Host，请求反而落进 403 分支。

**生产部署**：静态站点没有开发服务器，需要自己在反向代理（nginx / Caddy）里配同样的转发规则。或者启动 ComfyUI 时加 `--enable-cors-header` 并接受它放宽跨域检查。

## 配置

设置 → 出图。

| 项 | 说明 |
|---|---|
| 地址 | 默认 `/comfyui`，旁有「测试连接」 |
| 工作流 JSON | ComfyUI 里导出的 **API 格式**（不是界面版） |
| 提示词节点 | 正面提示词写进哪个节点的哪个字段 |
| 负面节点 | 可空；留空就不写负面 |
| 保存节点 | 从哪个 SaveImage 取图 |
| 提示词来源 | 模型写（贴合场景，多一次短请求） / 本地拼（不花钱，质量一般） |
| 触发时机 | 场景变化时 / 每轮都画 / 只手动 |

点「填入 MOSS-Image 预设」会自动带上当前这套 4 步加速工作流和对应节点号。

工作流 JSON 填进去后旁边会立刻显示校验结果（共几个节点、提示词会写进哪个节点），不用等第一次出图才发现节点号填错。

## 工作流要求

必须是 **API 格式**：

- ComfyUI 界面里：设置 → 开启开发者模式 → 菜单「导出（API）」。
- 顶层是节点 id 到 `{class_type, inputs}` 的映射，不是 `{nodes, links}` 那种界面格式。
- 两种包装都被识别：直接是节点表，或包在 `{"prompt": {...}}` 里。

## 已知限制

**图片只记文件名，不存二进制。** 原件在 ComfyUI 的 output 目录里，索引存在 IndexedDB 里。ComfyUI 那边清理了 output，历史图片就会失效。想长期保留请用「下载原图」。

**场景识别是字面规则。** 靠「走进 / 来到 / 窗外」这类线索词和地点名词判断镜头有没有动，不理解语义。误判的表现是「该画的时候没画」或「同一个场景画两次」。调「最少间隔（轮）」可以压住后者。

**提示词写手用的是主对话的同一个 Key。** 不支持单独配一个便宜的模型。

**冷却按会话轮数算，不是按时间。** 玩家连着点「再画一张」不会受冷却限制（那是手动路径，故意的）。

## 关掉它

设置 → 出图 → 取消勾选「启用出图」。之后不会发出任何请求，正文显示完全不受影响。

要彻底移除：删掉 `src/services/imagegen/` 和 `src/components/imagegen/`，再回退 `store.ts` 里 `streamReply` 的 finally 块、`AssistantMessage.tsx` 里的面板、设置对话框的分区项，以及 `rspack.config.ts` 的 proxy。这些改动都是独立的，主程序不依赖它们。

## 文件

| 位置 | 作用 |
|---|---|
| `src/services/imagegen/types.ts` | 配置与数据结构 |
| `src/services/imagegen/settings.ts` | 独立的 localStorage 存储（不污染主配置） |
| `src/services/imagegen/client.ts` | ComfyUI 提交 / 轮询 / 取图 |
| `src/services/imagegen/prompt.ts` | 场景与主体识别、本地提示词、LLM 指令 |
| `src/services/imagegen/store.ts` | 按消息 id 存图片记录（IndexedDB） |
| `src/services/imagegen/index.ts` | 编排：判断 → 写提示词 → 生成 |
| `src/components/imagegen/ImageGenSettingsPanel.tsx` | 设置面板 |
| `src/components/messages/GeneratedImagePanel.tsx` | 消息内的图片展示与灯箱 |
