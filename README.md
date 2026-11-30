# chat-demo · 文字游戏扩展

基于 [deepseek-ai/chat-demo](https://github.com/deepseek-ai/chat-demo) 的文字游戏（跑团）平台。纯前端，没有应用后端，浏览器直连模型 API。

在一张「故事卡」的约束下玩：世界观、规则集、角色、事件、状态、叙事风格、系统提示、存档八个模块，把普通聊天改造成一局能持续几十轮的文字游戏。

## 玩法

**故事卡**是整局的骨架。填好之后绑定到会话，模型每轮都按这张卡的世界观、规则和角色来演。

**判定**：需要判定时，模型会写出 `[[check: 属性键|难度|动作]]` 然后停下。前端拦下这一行，弹出骰子面板，掷骰后把结果回填给模型继续写。骰子永远在本地，模型不参与出点数。

三套规则集，判定方式不同：

| 规则集 | 掷骰 | 结算 |
| --- | --- | --- |
| 自由叙事 | 不掷 | 三档：会成功 / 要付出代价 / 做不到 |
| 轻规则（2d6） | 2d6 + 修正 | 按档位：10+ 完全成功、7–9 有代价的成功、6- 失败 |
| D20 | d20 + 修正 | 对照 DC 阶梯（5 到 30） |

**状态**：模型用 `[[state:]]` / `[[clock:]]` / `[[attitude:]]` 改数值、推时钟、调 NPC 对玩家的态度。输入框上方有一行状态条实时显示，数值变化会闪一下。

**时钟**是推进力：填满就出事。没有时钟，故事会原地打转。

**触发器**在每轮请求前做一次字符串或数值条件匹配，命中就把预设提示注入。

**世界书**按关键词触发：玩家提到「闸门」，那条设定才进上下文。省 token，也避免模型被一大堆无关设定淹没。

**记忆压缩**：超过 8 轮之后，更早的轮次不再发原文，而是静默压成摘要写进故事的长期记忆。长线玩不会让 token 线性膨胀。

## 本地启动

需要 Node.js 22.12+ 与 pnpm。

```sh
pnpm install
pnpm dev
```

打开 http://localhost:8090。

首次进入会在欢迎页看到「三步开始」引导。想直接玩，点「从故事卡开局」，里面有内置模组「银月城异闻录」——D20 规则、5 个 NPC、3 个时钟、2 个触发器，填满了，点开就能玩。

## 配置 API Key

首次进入会弹出设置，填入 DeepSeek API Key 即可。Key 存在浏览器 localStorage，不会上传到任何除模型服务之外的地方。

想换模型服务：设置 → 模型服务，支持 OpenAI 兼容（`POST /chat/completions`）与 Anthropic 兼容（`POST /anthropic/v1/messages`）两种协议。默认走 OpenAI 兼容 + `deepseek-chat`。

## 构建与部署

```sh
pnpm build
```

产物在 `dist/`，是一个纯静态站点。

**Vercel / Netlify / 任意静态托管**：把 `dist/` 部署上去即可。本项目是单页应用，所有路径要 rewrite 到 `index.html`。

Vercel（`vercel.json`）：

```json
{
  "rewrites": [{ "source": "/(.*)", "destination": "/index.html" }]
}
```

Netlify（`netlify.toml`）：

```toml
[build]
  command = "pnpm build"
  publish = "dist"

[[redirects]]
  from = "/*"
  to = "/index.html"
  status = 200
```

也可以直接打开 `dist/index.html`（需要浏览器允许 `file://` 页面使用存储，且 API 服务允许跨域）。

**部署时注意**：`manifest.json` 与 `sw.js` 必须能被浏览器按固定路径取到（`/manifest.json`、`/sw.js`），别被 rewrite 规则吞掉。Service Worker 的作用域是根目录，所以它要么放在站点根，要么加 `Service-Worker-Allowed` 响应头。

## 安装到桌面（PWA）

部署之后可以直接装成本地应用，手机和桌面都行。

**Android / Chrome**：地址栏右侧会出现安装图标，或者菜单里「安装应用」。装完从桌面图标启动，没有地址栏。

**iOS / Safari**：底部「分享」→「添加到主屏幕」。iOS 不读 manifest 的 `display`，靠的是页面里的 `apple-mobile-web-app-capable`。启动后状态栏是半透明的，顶部没有浏览器 UI。

**桌面 / Chrome、Edge**：地址栏右侧的安装图标，装完是一个独立窗口。

### 关于缓存

Service Worker 只缓存**同源 GET 静态资源**（图标、manifest、JS、CSS），策略是 Cache-First。

它**不拦截**任何 POST 请求，也**不拦截**跨域请求。这条不是保守，是必需：这个应用的正文靠流式接口（SSE）逐段返回，一旦把 `POST /chat/completions` 也塞进 Service Worker，响应的流就会被缓冲，表现成「等很久，然后一大段突然蹦出来」，或者直接挂住。

离线时能打开界面，但没有模型就没有内容——这是设计如此，不是 bug。

改了前端代码重新部署后，如果发现还是旧界面，是 Service Worker 在缓存旧的 JS。DevTools → Application → Service Workers 点「Update」，或者勾上「Update on reload」。构建产物里的 JS 文件名带 contenthash，正常情况下新版本会自动换新，不用手动清。

## 数据

API Key 与设置在 localStorage。会话、故事卡、存档在 IndexedDB。换浏览器或清缓存会丢，重要的卡记得用设定库里的「导出故事卡」存一份 JSON。

## 命令

| 命令 | 说明 |
| --- | --- |
| `pnpm dev` | 开发服务器（:8090） |
| `pnpm build` | 生产构建到 `dist/` |
| `pnpm type` | TypeScript 类型检查 |
| `pnpm lint` | oxlint |
| `pnpm format` | oxfmt |

验证脚本在 `verify/`，见 [verify/README.md](verify/README.md)。纯函数用例（几十秒，不联网不需要浏览器）：

```sh
node verify/build-all.mjs
node verify/check-run.mjs && node verify/state-run.mjs && node verify/prompt-run.mjs
node verify/modules-run.mjs && node verify/card-transfer-run.mjs
```

## 目录

```text
src/
  app/                 应用外壳、主题、视口
  components/
    story/             故事卡编辑器、判定面板、状态条、设定库
    chatInput/         输入框、附件、语音
    messages/          消息渲染与分支切换
  services/
    story/             故事卡：类型、默认值、提示拼装、判定、状态解析、
                       触发器、存档、记忆压缩、内置模组
    chat/              会话、分支、存储、历史归档
    llm/               provider 抽象（OpenAI / Anthropic 兼容）
    api/               原始 API 通道与协议类型
  utils/
```

## 与上游的差异

- 新增 `services/story/` 整个模块（八环数据与逻辑）与对应的 `components/story/`
- 默认 provider 改为 OpenAI 兼容，以便接任何 OpenAI 协议的模型
- 请求组装层加入判定拦截、状态注入、世界书触发、记忆压缩

## License

[MIT](LICENSE)。构建会把许可证复制到 `dist/LICENSE`，分发时请一并保留。上游项目与三方依赖各自遵循其许可证。
