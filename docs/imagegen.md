# 出图接入（BYOC：自带算力）

本站**不提供**出图算力。想用「写到场景自动出图」，你得自己有一台跑着 ComfyUI 的机器，
并把地址填进设置里。下面是从零到能出图的完整路径。

---

## 一、先搞清楚你在哪种场景

| 场景 | 地址填什么 | 需要开跨域吗 |
|---|---|---|
| 本机开发（`pnpm dev`） | `/comfyui`（默认值，走开发代理） | 不需要 |
| ComfyUI 在你自己电脑，页面也在本机 | `http://127.0.0.1:8188` | **需要** |
| ComfyUI 在局域网另一台机器 | `http://192.168.x.x:8188` | **需要** |
| 通过 Cloudflare Tunnel 公网暴露 | `https://xxx.trycloudflare.com` | **需要** |

「需要开跨域」指的是启动 ComfyUI 时加 `--enable-cors-header`。原因见第四节。

---

## 二、启动 ComfyUI

### 本机直接连（最简单）

```bash
python main.py --enable-cors-header
```

Windows 的 ComfyUI Desktop 用户：找到启动脚本或快捷方式，在参数里加这一项；
或者用命令行进到 ComfyUI 目录手动启动。

启动后确认能访问：浏览器打开 `http://127.0.0.1:8188` 能看到界面就行。

### ComfyUI Desktop 怎么开跨域

Desktop 版没有命令行可以敲参数，要改它的配置文件：

    %APPDATA%\Comfy Desktop\installations.json

找到你自己那个实例（status 是 installed、installPath 指向你的安装目录），
改它的 launchArgs 字段，末尾加上 --enable-cors-header：

    "launchArgs": "--enable-manager --lowvram --use-sage-attention --enable-cors-header"

改完**完全退出 Desktop 再重新打开**（托盘图标右键退出，不是关窗口）。

验证：

    curl -s http://127.0.0.1:8188/system_stats

看返回里的 argv 数组，有 --enable-cors-header 就对了。
建议先备份这个 json，Desktop 更新时可能重写它。

### 走代理（不需要开跨域）

如果你把 ComfyUI 挂在反向代理后面（nginx / Caddy），并且**页面和 ComfyUI 同源**
（比如都在 `https://yourdomain.com` 下的不同路径），那就不用开 `--enable-cors-header`。

这时候填代理后的地址，例如 `https://yourdomain.com/comfyui`。

---

## 三、公网暴露：Cloudflare Tunnel

> ⚠️ 先把第四节的安全警告读完再动手。

### 1. 装 cloudflared

Windows：

```powershell
winget install --id Cloudflare.cloudflared
```

macOS：

```bash
brew install cloudflared
```

Linux：去 [Cloudflare 的下载页](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/)
按发行版选包，或者用官方源。

### 2. 临时隧道（不用域名，最省事）

```bash
cloudflared tunnel --url http://127.0.0.1:8188
```

输出里会给你一个随机域名，形如：

```
https://random-words-here.trycloudflare.com
```

把它填进设置里的 Endpoint。**这个域名每次重启都会变**，只适合临时试用。

### 3. 固定域名隧道（长期用）

需要一个自己的域名托管在 Cloudflare：

```bash
cloudflared tunnel login
cloudflared tunnel create comfy
cloudflared tunnel route dns comfy comfy.yourdomain.com
cloudflared tunnel run --url http://127.0.0.1:8188 comfy
```

这样就有了固定地址 `https://comfy.yourdomain.com`。

### 4. 还要开跨域

隧道转发的是服务端请求，浏览器仍然是从 `本站域名` 跨域访问 `trycloudflare.com`。
所以 ComfyUI 那边还是要 `--enable-cors-header`：

```bash
python main.py --enable-cors-header
cloudflared tunnel --url http://127.0.0.1:8188
```

---

## 四、⚠️ 安全警告

**把 ComfyUI 裸奔到公网极度危险。** 这不是客套话，具体风险如下：

### 别人能用你的什么

| 接口 | 风险 |
|---|---|
| `POST /prompt` | 任何人都能提交任意工作流，把你的显卡跑满 |
| `GET /view` | 能读到你 output 目录里的所有历史文件 |
| `/history`、`/queue` | 能看到你生成的每一张图和每一条提示词 |
| 装了自定义节点的实例 | 部分节点能读写本地文件、拉取远程 URL，等于给了别人半个 shell |

### 至少做到这几条

1. **配鉴权**。设置面板里的「API Token / 鉴权 Header」就是干这个的：
   - 填纯文本 → 发 `Authorization: Bearer <值>`
   - 填 JSON → `{"X-Api-Key":"你的密钥"}`
   
   然后让 ComfyUI 前面的反向代理校验这个头。**注意：ComfyUI 本身不校验自定义头**，
   你需要 nginx / Caddy / Cloudflare Access 在它前面挡一道。

2. **不要分享地址**。临时隧道域名一旦泄露就等于把机器交出去。

3. **用完就关**。`Ctrl+C` 停掉 cloudflared 是最有效的防护。

4. **自己用就别开公网**。如果只是想在手机上用，用 Tailscale 建私有网络，
   或者干脆就在同一台机器上用。只有你要给别人访问时才值得开隧道。

5. **只放行 ComfyUI 端口**，别顺手把整个机器暴露出去。

### 一个必须知道的限制

**`<img src>` 无法携带自定义 Header。** 这是浏览器规范，不是实现缺陷。

所以如果你靠 Header 做鉴权，**能出图但看不到图**——图片请求不带鉴权头会被拦。

正确做法是把鉴权放在**穿透层**（Cloudflare Access、VPN、Basic Auth），
让浏览器发起的静态资源请求也能通过。前端 Header 只覆盖了 `/prompt` 和 `/history` 这类
程序发起的请求。

---

## 五、准备 ComfyUI 工作流

出图需要一份**API 格式**的工作流 JSON。

### 导出

1. 在 ComfyUI 界面里搭好一个能正常出图的工作流
2. 打开设置 → 找到「开发者模式」（Dev Mode），打开它
3. 回到画布，菜单里会多出「导出（API）」
4. 存成 JSON

**必须用 API 格式**，不是「导出」或「导出工作流」那种界面格式。
区别看顶层结构：

```json
// API 格式（要的这个）
{ "3": { "class_type": "KSampler", "inputs": { ... } } }

// 界面格式（不对）
{ "nodes": [...], "links": [...] }
```

### 找到提示词节点 ID

打开导出的 JSON，找 `class_type` 是 `CLIPTextEncode` 的节点：

```json
{
  "10": {
    "class_type": "CLIPTextEncode",
    "inputs": { "text": "原来的提示词", "clip": ["2", 0] }
  }
}
```

这里的 `"10"` 就是要填进「提示词节点」的值，字段名一般是 `text`。

方形（正面）那个填「提示词节点」，负面那个填「负面节点」。
找到输出图片的节点（`SaveImage`），把它的 id 填进「保存节点」。

### 填进设置

把 JSON 整段粘进「API 格式 JSON」，填好三个节点号，旁边的校验会立刻告诉你对不对：

- ✅ `共 N 个节点，提示词将写入节点 10`
- ❌ `找不到节点 "10"` / `节点 "10" 里没有字段 "text"`

### 用内置预设

设置里有「填入 MOSS-Image 预设」按钮，会带上一套 4 步加速的 MOSS 工作流
和对应的节点号。前提是你有这三个模型：

| 位置 | 文件 |
|---|---|
| `models/diffusion_models/` | `moss_image_sft_int8_convrot.safetensors` |
| `models/text_encoders/` | `qwen3.5_9b_w4a8_gptq.safetensors` |
| `models/vae/` | `flux2-vae_small.safetensors` |

---

## 六、测试与排错

填完地址点「测试连接」，它会请求 `{endpoint}/system_stats`。失败时按提示动作：

| 提示 | 含义 | 怎么办 |
|---|---|---|
| **被拒绝（403）** | 服务端的跨域检查拦下了 | 用 `--enable-cors-header` 重启 ComfyUI |
| **被拒绝（401）** | 鉴权不对 | 检查 Token / Header |
| **超时** | 8 秒没响应 | 查网络、查隧道是否还活着 |
| **连不上** | 域名解析不到 / 服务没起 | 地址写错，或 ComfyUI 没运行 |
| **地址有误** | 格式问题 | 必须以 `http://` 或 `https://` 开头 |
| **不是 ComfyUI** | 能访问但不是 ComfyUI | 地址指向了别的服务 |

---

## 七、提示词的结构化输出

模型被要求输出七个字段的 JSON：

```json
{
  "subject": "主体：外貌、服装",
  "action": "动作或姿态",
  "environment": "环境：地点、背景、天气",
  "lighting": "光线方向与性质",
  "camera": "镜头与构图",
  "style": "画风与质感",
  "prompt": "把以上合成的一句通顺英文，真正送进 ComfyUI"
}
```

`prompt` 是实际送给 ComfyUI 的那句，其余字段用于：

- **推导负面提示词**：识别到 `portrait` / `close-up` 就去掉 `group shot`、`crowd`；
  反过来识别到 `crowd` / `group` 也不挡 `group shot`
- **调试**：点开图片能看到七个字段，画歪了能定位是哪一步没描述对
- **本地兜底**：模型挂了时按同一套字段拼接

点开任意一张图，灯箱里会显示所有非空字段和提示词的来源
（模型结构化 / 模型原文兜底 / 本地拼接）。

### 格式不对时

模型经常不听话：套代码块、加前言、少给字段、干脆输出一段散文。三种情况都接住：

1. 整段是合法 JSON → 走结构化
2. 能从混杂文本里挖出 JSON 片段 → 走结构化
3. 都不行 → **整段原文当 prompt 用**，不会让出图失败

字段少于两个时会判为解析失败，因为一两个字段拼不出有意义的画面。

## 八、故事卡的角色外观会接管 subject

如果当前对话绑定了故事卡，且角色卡里填了 **appearance**，出图时会用那段外貌**替换**模型写的 subject。

### 为什么

模型只看得见当前这一段正文，它写的是「这一轮提到了什么」，不是「这个角色长什么样」。
结果同一个角色每张图长得都不一样。故事卡里的 appearance 是玩家自己写的稳定设定，
比正文里任何一句临时描写都可信。

### 怎么判断用谁的外貌

| 情况 | 用谁 |
|---|---|
| 正文里提到了某个角色 | 用被提到的人 |
| 正文里提到多个 | 按顺序拼接进 subject |
| 正文里一个人都没提到 | 退回主角 |
| 故事卡里没有外貌描述 | 不注入，保持模型原样 |

名字是直接字符串匹配，不做代称推断——「他」「她」在中文里指向太模糊，猜错比不猜更糟。

### 旧外貌会被剔除

模型写的 prompt 里通常也带着它自己编的外貌。**实测过**：两套并存的后果是
出图变成「黑底夹白丝」——黑发底色上飘几缕白发，模型把两套外貌平均掉了。

所以现在会把旧的 subject 从 prompt 开头整段摘掉再换成故事卡的外貌。只处理开头命中，
不做全文替换（避免误伤场景里合法出现的同类描述）。

### 界面上怎么看

点开图片，灯箱里 subject 那一行会带 **源自故事卡 · 角色名** 的标签。
玩家需要知道这一处不是模型写的，而是自己的设定生效了。

### 注意

只覆盖 subject，不动 action / environment / lighting / camera / style。
那些该由当前这段正文决定，强行覆盖会让画面变成「摆设」而不是「发生的事」。

## 九、运行机制

不是每轮都画，触发逻辑是：

1. 从回复正文里认出「镜头」（`走进` / `窗外` 这类线索词 + 地点名词）
2. 跟上一次的场景做相似度比对，低于阈值才算「换了场景」
3. 让主对话的模型把中文场景写成英文提示词
4. 提交工作流，轮询到出图
5. 图片挂在回复下方

设置里可以改触发时机（场景变化 / 每轮 / 只手动）、每轮张数、最小间隔。

---

### 点了「再画一张」没反应怎么办

先打开设置的**调试日志**开关，再点一次，然后连控制台看输出：

- iOS Safari：设置 → Safari → 高级 → 打开「Web 检查器」，用数据线连 Mac
- Android Chrome：电脑打开 chrome://inspect，手机开 USB 调试

日志会打印：

    [imagegen] POST https://xxx.trycloudflare.com/prompt
    [imagegen] 工作流: { ... }
    [imagegen] 正面提示词: ...
    [imagegen] /history 完成，图片地址: https://xxx.trycloudflare.com/view?...

按停在哪一步判断：

| 停在哪 | 原因 |
|---|---|
| 没有 POST 那行 | 地址没填、开关没开，或点的是历史消息上的按钮 |
| 有 POST 但立刻失败 | 403 跨域 / 401 鉴权 / 网络不通，看 toast 提示 |
| 提交成功但一直没 /history | 工作流卡住，或隧道断了 |
| 有地址但图不显示 | 隧道断了，或该地址需要鉴权（img 不带 Header） |

失败时界面同时做三件事：按钮转圈、弹 toast 说明原因、
在图片位置留一条带「重试」的错误记录。

如果触发时机设成了「只手动」，「再画一张」必须能用——
那是唯一的手动入口，该路径已绕开触发判定，不受冷却与模式影响。

## 十、已知限制

**图片只记文件名，不存二进制。** 原件在你 ComfyUI 的 output 目录，本站只记了引用。
你的 ComfyUI 清理了 output，历史图片就会失效。要保留请点「下载原图」。

**改地址会清空本地的出图记录。** 因为记录指向的是旧服务器的文件名，留着也取不到。
不会动你 ComfyUI 那边的文件。

**场景识别是字面规则。** 靠线索词判断，不理解语义。误判表现为「该画没画」或
「同一场景画两次」，调「最少间隔」能压住后者。

**提示词写手用主对话的同一个 Key。** 不支持单独配便宜模型。

**显存决定速度。** 文本编码器和主模型如果装不下两份，每张图都要换入换出，
4 步也可能要七八秒，这不是算法问题。

---

## 十一、关掉它

设置 → 出图 → 取消勾选「启用出图」，或把地址清空。之后不会发出任何请求。

要彻底移除代码：删 `src/services/imagegen/` 与 `src/components/imagegen/`，
回退 `store.ts` 的 `streamReply` finally 块、`AssistantMessage.tsx` 的面板挂载、
设置对话框的分区项。主程序不依赖这些。
