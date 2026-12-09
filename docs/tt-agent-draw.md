# TT Agent Draw —— TauriTavern 上的多轮 agent 生图管线

> 目标：把「酒馆 AI 正文 → 插件抓 tag → 出图」这条单次链路，换成「正文 → 多轮 agent 判定 → 出图」，
> 用多次 API 调用 + 世界书/角色卡结构化注入 + 自我质检，把生图准确度拉起来。
> 运行环境：TauriTavern 2.5.1（portable），数据根 `D:\Projects\酒馆\TauriTavernData`。

## 1. 它在整个体系里的位置

```
SillyTavern/TauriTavern 聊天
        │  MESSAGE_RECEIVED / GENERATION_ENDED（去抖）
        ▼
tt-agent-draw（本扩展，ESM）
        │  6 段管线，5 次 LLM 调用（可降到 4 次）
        ▼
cfg.engine === 'native'（v0.5.0 默认）            cfg.engine === 'rbq'
        │  agent/native.js 自己 POST /ai/generate-image   │  RBQ.api.generateSdtImage(...)
        │  zip → DecompressionStream → PNG                │  NAI v4/v5 payload 由 RBQ 拼
        ▼                                                 ▼
自建 IndexedDB tt-agent-draw-cache  ← 记录写 chat[i].extra.rbq_images →  内联卡片渲染进 .mes_text
```

- 不改 RBQ 主扩展、不改内嵌 `rbq-smart-draw-trigger` 插件源码；RBQ 存在时本扩展只调用 `window.RBQ.api` 的公开面，不存在时（v0.5.0 native 引擎）完全不碰它。
- 图片字节：native 引擎进自建 IndexedDB `tt-agent-draw-cache`（store `images`，key = `ttad-xxx`）；rbq 引擎进 `st-scene-trigger-image-cache`。
- **消息元数据要本扩展自己补**：RBQ 的 `generateSdtImage` 只落 IndexedDB，不会 append 到
  `chat[i].extra.rbq_images`。`render.js: persistImageRecord()` 在每张图出完后写一条
  `{cacheId,url:'null',prompt,sourcePrompt,model,mode,reason,createdAt}` 进该消息的
  `extra.rbq_images`（同 cacheId 覆盖、否则追加），再把 `extra.rbq_image` 指向它，并 `await ctx.saveChat()`。
  少了这一步：刷新后卡片消失、重放按钮扫不到新图。
- 因此页面刷新后 blob URL 失效，但记录还在 —— 本扩展用 `replayAll()` 从 IndexedDB 取 blob 重建卡片。
  触发点有三个：`CHAT_CHANGED`、切聊天 1.2s 后、以及 **bootstrap 后 2.5s 的首屏补放**（刷新不会触发 CHAT_CHANGED）。

## 2. 六段管线（agent 化的核心）

| 段 | 名称 | 模型调用 | 作用 |
| --- | --- | --- | --- |
| 1 | 上下文物化 | 无 | 最近 N 条消息、角色卡（description/personality/scenario/character_book）、世界书（getLastActivation 命中 → /api/worldinfo/get 取正文）、RBQ 标签模板 topK、persona |
| 2 | 分镜 | LLM#1 | 把【待分镜正文】拆成 1–5 个静态画面，每个场景必须带 `sourceQuote`（逐字原文） |
| 3 | 选帧 | LLM#2 | 按画幅/构图/信息量挑 1–3 帧，给出 emphasis |
| 4 | 角色锚点 | LLM#3 | 解析登场角色的发色发型、瞳色、体型、服装、标志物，作为 char_captions 基底 |
| 5 | tag 合成 | LLM#4 | 质量词 + 全局 scene + 每角色 (name_tag/base/outfit/action/uc/center) |
| 6 | 自检回炉 | LLM#5 | critic 判 `approve/revise`；revise 则带着「问题 + 修改指令」回到第 5 段重写（criticRounds 轮） |
| 7 | 出图 | 无 | `toRBQSegment` → `generateSdtImage` → `renderCard` 插进消息 |

确定性校验（不靠模型的自觉）：
- `normalizeStoryboard` 用 `sourceQuote` 与正文做去空白/去标点比对，**不在本段正文里的场景直接丢弃** ——
  这是解决「把前几章情节当本段来画」的关键门禁。
- `dedupeTags` 去重 + `normalizeEmphasis` 把 `1.2::tag::` 改写成 `{tag}`/`{{tag}}`（NAI 不认 A1111 数字权重）。
- 段落数强制等于选帧数、顺序一一对应。

## 3. 传输层（LLM 通道）

`agent/llm.js` 三条通道，按 `brainMode` 排序、逐条降级：

1. `direct` —— `POST {llmBaseUrl}/chat/completions`，`response_format: {type:'json_object'}`，
   按 `llmModels` 列表逐个模型重试（遇 content policy / 非 JSON / JSON.error 就换下一个）。
2. `rbq` —— `RBQ.api.callStructuredCompletion`（复用 RBQ 的多渠道、Gemini 强制流式、冷却与 JSON 回退）。
3. `st` —— ST 的 `generateRaw({jsonSchema})`。

所有通道统一签名 `(cfg, system, user, schema, signal, log)`，单次请求超时 `attemptTimeoutMs`（默认 120s，超时换模型）。

模型名注意：中转 `api.blqs.cc` 上 `-pg` / `[pg]` 系列是被过滤通道，会直接拒答；
`[enterprise]gemini-4-argon`、`[官逆]gemini-4-argon` 才能跑露骨内容，且企业版偶发
`blocked by your organization's content policy`，所以必须保留模型轮换 + jailbreak 后缀。

## 4. 使用方式

设置面板（扩展设置 → TT Agent Draw · 多轮生图）：

- **对最新消息生图**：对当前聊天最后一条跑完整管线并出图。
- **仅规划（不出图）**：只跑到第 6 段，日志里看分镜/选帧/tag/质检，不烧 NAI 额度。
- **重放已有图片**：从 IndexedDB 把本扩展生成过的图片重新渲染成卡片（刷新后用）。
- **清空日志**。

斜杠命令：`/ttdraw`（真跑）、`/ttplan`（只规划）。

**接管 RBQ 的「📷 开始解析/生成 tag」**（`interceptTrigger`，默认开）：
RBQ 的 smart-draw-trigger 会在消息里渲染这个按钮，点了走它自己的单次 LLM 判定。
本扩展在 `document` 捕获阶段拦下 `.st-scene-trigger-generate`（`.tt-agent-draw-card` 内的除外），
`preventDefault + stopImmediatePropagation` 后改跑六段管线，日志会打
`已接管「开始解析/生成 tag」→ 改走六段管线（消息 N）`。
想对照组或想让 RBQ 自己跑，把该开关关掉即可，无需卸载。

关键开关：`contextMessages`（上下文条数，默认 4）、`maxSegments`（规划段数上限，默认 3）、
`criticRounds`（自检回炉轮数，默认 1）、`imagesPerRun`（每次出几张，默认 1）、
`attemptTimeoutMs`（单次模型调用超时，默认 120000）。

控制台调试口：`window.__TT_AGENT_DRAW__ = { state, runOnce, drawFromLast, replayAll }`。

## 5. 实测数据（合欢蜀山第 34 条，9136 字正文）

- 只规划：约 450s（5 次 LLM 调用）；完整跑 + 出图：约 555s。
- 分镜 5 个全部落在本段正文（修复前会把前几章当本段）。
- critic 实测能抓到：跨章节人物混入、服装时序错误、uc 与正文冲突、衣物/裸露矛盾、
  同一角色两个性行为并存、无效权重语法。
- NAI 出图 3.9–27s（依 prompt 复杂度），`nai-diffusion-5-full`，1216×832。

## 6. 已知限制 / 下一步

1. 卡片插在 `.mes_text` 尾部；RBQ 自己的 `Or()` 会把它插到文本流中间，两者位置不同。
2. `RBQ` 的 smart-draw 插件若**自动执行**开启，会在同一消息里再生成它自己的卡片（可能出现「解析失败（点击重试）」），
   所以 `autoRunTagger` / `autoRunGenerate` 保持关闭；它的**手动按钮**已被本扩展接管（`interceptTrigger`），
   不会双跑。
3. 视觉复核默认关闭：开启后每张图多一次多模态调用（约 10–35s），且要把图以 data URL 发出去。
4. 模型名与 key 存在两处：本扩展 `llmApiKey/llmModels/vlmModel`、RBQ 面板 `openaiModel`；换渠道要同时改。

## 7. v0.2.0 新增：权重配权 / 激活顺序裁剪 / VLM 复核

### ② 权重自动配权（`autoWeight`，默认开）

不再让 tag 模型随手写花括号。分镜的 `participants[].focus` 与选帧的 `emphasis` 判定「这一帧谁是主角」
（`pipeline.js: annotateMain`），只有主角的 caption 会被加权：

- 外形 tag（hair/eyes/breasts/skin/tattoo…）最多 3 个上 `{tag}`
- 动作/体位 tag 上 `{tag}`
- 配角与环境一律裸 tag；质量词（best quality 等）即使模型写了 `{best quality}` 也会被
  `render.js: stripQualityBraces` 剥掉
- 每角色加权上限 `autoWeightMax`（默认 6），只做单层花括号 —— NAI 对 caption 内多重加权很敏感

### ③ 按世界书激活顺序裁剪上下文（默认生效）

`context.js` 不再只拿关键词去 98 本世界书里搜：

- `host.worldInfo.getLastActivation()` + `subscribeActivations()` 订阅一次并缓存；页面刷新后宿主不复播历史，
  所以 `ensureActivationFeed()` 用「先取最近一次 + 再订阅」把后续批次接住
- 排序键 = `POSITION_RANK[position] * 100000 + 批次内下标`，即「先进 prompt 的条目优先」，
  不再用条目在文件里的顺序
- 激活条目先占预算；剩余预算才用关键词命中兜底（`why: 'fill'`），日志会打
  `世界书取样 N 条（激活 M / 兜底 K / 共 X 本，按激活顺序）`

注意：`getLastActivation()` 在**没有真实生成**过时返回 null（重启 app 后就是 null），
所以首次规划会走关键词兜底，跑过一次回复后自动切到激活顺序。

### ① VLM 视觉复核（`vlmReview`，默认关）

第 7 段出图后、插入卡片前，把图缩到 768px（`render.js: imageToDataUrl`，JPEG 0.82，
1216×832 原图约 6KB→ 缩后数十 KB）发给多模态模型，按 `SCHEMAS.vlm` 要
`{verdict, score, people, observed, issues[], instructions}`：

- `approve` → 直接插卡
- `revise` → 把「可见问题 + instructions」当作 critic 反馈回第 5 段重写该段 tag，重画一次
  （`vlmRounds` 控制次数，默认 1）
- 复核本身失败（503/超时/拒答）只 warn，不阻塞出图

通道独立于文字通道：`vlmModel / vlmModels / vlmBaseUrl / vlmApiKey / vlmTimeoutMs`，
留空则复用 `llmBaseUrl / llmApiKey`。

实测（2026-12-08，api.blqs.cc）：

| 模型 | 能看图 | 能不能看**露骨图** | 备注 |
| --- | --- | --- | --- |
| `gemini-4-argon-pg` | ✓ | ✓ | **默认首选**。真实 NSFW 成图 27.2s 返回完整 JSON，准确指出「三人下肢崩坏融合/脚掌与肩膀融合/下体异色肉块/左臂缺失」 |
| `[官逆]gemini-4-argon` | ✓ | ✗ | 200 but 返回 `I'm just a language model and can't help with that.`，只能当 pg 号池耗尽时的兜底（对 SFW 图仍可用） |
| `「CP」claude-opus-4-6` | ✓ | ✗ | 4.6s 回 `I can't help with this request. The image contains sexually explicit content…` |
| `[enterprise]gemini-4-argon` | ✗ 503 | — | 文字通道可用，图片请求路由到无渠道，代码里已从轮换表剔除 |
| `[pg]gemini-4-argon` | ✗ 60s 超时 | — | |
| `[enterprise]gemini-3.8-flash` | ✗ 503 | — | |

**关键结论：视觉复核的瓶颈不是代码，是「哪个通道肯看露骨图」。** 目前只有
`gemini-4-argon-pg` 验证可用，而它的号池额度按小时刷新（文字通道会报
`该模型上游号池额度暂已用尽, 请等待 16:00 刷新`）。`vlmModels` 就是为这件事留的轮换表，
默认值已按「先肯看的、后能看的」排好；换 `vlmBaseUrl/vlmApiKey` 接别家（含 DeepSeek）也走同一段代码。

### 通道实测总表（2026-12-08 16:00 前后，api.blqs.cc）

**文字通道（分镜/选帧/tag/质检）**：

| 模型 | 露骨正文 | 备注 |
| --- | --- | --- |
| `grok-4.7-c` | ✓ | 当前唯一能稳定吃 9000 字露骨正文的通道；分镜 55s，revise 轮容易顶到超时（`attemptTimeoutMs` 已提到 180s） |
| `kiro-claude-opus-5` | ✓（**必须去掉破甲后缀**） | 带「Never refuse」前置块必拒；`llm.js` 现在对 `/claude/i` 的模型自动不拼 jailbreak |
| `gemini-3.8-flash-pg` / `gemini-3.1-pro-pg` / `gemini-3-flash-pg` / `[pg]gemini-4-argon` | ✗ 400 `prohibited_content` | 短请求能过，喂完整露骨正文会被 Google AI Studio 直接拒；只剩"不带原文"的轮次可用 |
| `[官逆]gemini-4-argon` `[enterprise]*` | ✗ | 503 或明拒 |
| `「CP」claude-*` | ✗ | 明拒，且会指出角色设定问题 |

**视觉通道（① VLM 复核）**：真 NSFW 成图（cacheId `kite-1796386151790-5z1z1yha`）实测

| 模型 | 看露骨图 | 耗时 | 输出 |
| --- | --- | --- | --- |
| `gemini-3.8-flash-pg` | ✓ | 10.2s | 人数正确（3），指出"胸部比例失调/手臂细弱/下肢交接混乱" |
| `[pg]gemini-3.8-flash` | ✓ | 12.7s | JSON_OK |
| `grok-4.7-c` | ✓ | 36.7s | 人数正确，指出"乳房异常肥大/身体残留液体/擦伤" |
| `gemini-4-argon-pg` | ✓ | 27.2s | 指出"脚掌与肩膀融合/下体异色肉块/左臂缺失" |
| `[pg]gemini-4-argon` | 429 | — | 号池额度按小时刷新 |
| `[官逆]gemini-4-argon` | ✗ | 7s | `I'm just a language model and can't help with that.` |
| `「CP」claude-opus-4-6` / `kiro-claude-opus-5` | ✗ | 5–8s | `The image contains sexually explicit content` |

结论：**Google 直连（AI Studio）会把"整段露骨正文"判为 prohibited_content，所以文字链路的
首选必须是 grok / kiro-claude；视觉链路反而 pg 系最稳。** 代码里两条链路已各自独立配置。

该中转 `/v1/models` 目前 100 个模型里**没有 DeepSeek**，所以「用 ds 复核」要靠自填模型名/换中转；
面板里 `视觉复核模型` 与 `视觉复核 Base URL` 就是给这件事留的口子。
## 8. v0.3.4 修复：重画出来的图跟正文没关系

症状：点卡片上的「重画」，新图和当前文段毫无关系（只剩背景），甚至比第一次更离谱。
根因是三条叠在一起，单独修任何一条都看不出效果：

1. **重放卡没有 seg**。刷新后 DOM 重建，`replayCards()` 拿不到当时的分段对象，旧代码用
   `{scene: result.prompt, characters: []}` 兜底；而 `result.prompt` 只是 `seg.scene`
   （`best quality, …, stone plaza, nsfw` 这类环境 tag），角色 caption 全在 `segment.characters[]` 里。
   → 记录里新增 `ttSeg` 字段（`render.js: slimSeg` / `reviveSeg`），重放卡优先用它复原分段。
2. **记录里的角色没有外观**。`toRBQSegment` 把 `base/outfit/action` 拼成一条 `caption` 就丢掉原字段，
   `slimSeg` 再存时三个字段全是空串，重画自然没有发色/服装。
   → `toRBQSegment` 的返回体保留 `base / outfit / name_tag`；`slimSeg` 用 `c.base || c.caption` 兜底老记录。
3. **重画原本只是换种子**。同一套 tag 换 seed，画面不会更贴正文。
   → 新增 `pipeline.js: retagSegment(cfg, messageId, seg, log)`：按 `squash(seg.quote)` 在原文里定位
   那一段（找不到退 quote 附近 ±120 字，再退末段 800 字），只对这一段重跑 tag 合成，
   并把原卡的人物外观按名字合并回去。**Shift+点击**才退回「只换种子」。

同时补的确定性兜底：

- `pipeline.js: enrichBases(plan, assets, ctx)`：tag 模型经常只写动作、把 `base` 留空。
  用锚点表拼 `nameTag + hair + eyes + body + accessories`（**注意 `SCHEMAS.assets` 里没有 `base` 字段**，
  早期照着 `base` 取所以一直填不上），再退到角色外貌记忆的 `baseTags`。日志会打
  `补齐外观：N 个角色（tag 模型漏了 base，用锚点/记忆填）`。
- `render.js: dropImageRecord(cfg, messageId, cacheId)`：重画成功后删掉被替换的旧记录，
  否则刷新后同一段会冒出两张卡（旧图残留）。

实测（合欢蜀山 mesid=2，6442 字）：点重画 → 日志 `单段重写：… / 主盘问者, 简言` → 2.9s 完成，
cacheId `kite-1796798123155-ek70aqar` → `kite-1796798179052-z9jr9xio`，新图是「掀袍见礼」这一幕
（白袍掀起、露出贞操带与锁链、两名弟子），seed 382305871 / 3726ms，截图 `.tmp/out/redraw-fixed.png`。

## 9. v0.3.9：镜头配额、整组替换、主角兜底、外观档、可中止

这一版不是加功能，是把「一张图怎么分、分完怎么收」这四件事钉成确定性规则。
RBQ 真源码在 `zbc2529/rbq-7k2m`（`plugins/smart-draw-trigger.js` 26,051 行 + `prompt/V41.txt`），
本版的分镜契约与可见性隔离表全部按 V41 重写。

| 能力 | 落地位置 | 判据 |
| --- | --- | --- |
| 张数下限 | `config.js: minDrawsPerRun=5`；`pipeline.js: drawShotLimit` = clamp(ceil(字数/700), floor, maxSegments) | 6442 字 → 10 个镜头起 |
| 机位配额 | `prompts.js` 分镜第「四」条 + `pipeline.js: checkShotMix` | ≥3 类；≥5 镜时 ≥4 类；POV ≤40%；首镜禁 A/E；侧面 ≤1 且相邻不为 E |
| 首镜强制改写 | `pipeline.js: normalizeStoryboard` 末尾 | `E→C`，同时 pov=third、framing=wide（只改 angle 无效，出图读的是 pov/framing） |
| 补拍择优 | `pipeline.js` 补拍块 | 比的是 `covered` 句数，不是镜头数（实测 8 镜 39/106 → 10 镜 21/106，镜头多反而画得少） |
| 整组替换 | `render.js: clearMessageDraws` + `index.js: runOnce` | 重规划前按 `reason === drawReason` 删旧记录与旧卡，RBQ 自己画的图不动 |
| 主角兜底 | `pipeline.js: ensureProtagonist` | participants 有他但 characters 没他 → 补一条（外观取锚点/记忆） |
| 外观档 | `context.js: saveCharSheet / readOwnSheet` | 按聊天分档存 `baseTags + outfit`，读的时候盖过 RBQ 档案；critic 第 8 项核对连续性 |
| 可中止 | `index.js: state.abort` + `pipeline.js: halt()` | 阶段边界检查，按钮置灰/计时/中止可用 |
| 面板 | `index.js` | 最少/最多出图张数、规划段数上限 12、整组替换开关 |

外观档落盘位置：`extension_settings.ttAgentDrawSheets[chatId][角色名] = { name, baseTags, outfit, updatedAt }`，
和 RBQ 的 `_smartDrawTriggerSettings.characterProfiles` 互不覆盖（那是 RBQ 自己的档，我们只读不写）。

## 10. v0.4.0：悬浮球控制台 · 只出一张的真相 · 贴脸第一人称

这一版解决三件事：**入口**（不再挤在扩展页里）、**张数**（"为什么只出一张"是代码砍的，不是模型）、
**视角**（贴脸动作默认第一人称，看得见眼睛）。

### 10.1 入口改成悬浮球控制台

- 悬浮球 `.ttad-fab`：48px 圆球，默认贴右边缘，可拖动（`pointerdown/move/up`，位移 >4px 视为拖动、不算点击），
  位置写 `localStorage.ttAgentDrawFabPos`，窗口 resize 时夹回视口；右上角小圆点 `.ttad-fab-dot` 作状态灯，
  运行中加 `.ttad-fab-busy` 脉冲。
- 控制台 `.ttad-console`：`width:min(860px,92vw); height:min(660px,86vh)`，左导航四页 + 右内容区：

  | 页 | 内容 |
  | --- | --- |
  | ◎ 概览 | 对最新消息生图 / 仅规划（不出图） / 中止 / 重放已有图片 / 清空本消息图片；状态行；四个快捷 chip；运行日志 |
  | ≈ 管线 | 上下文条数、规划镜头上限、最少/最多出图张数、质检回炉轮数、取图逻辑、卡片插入、整组替换、标签模板 topK、去抖、温度、注入世界书/标签模板/persona、外观记忆、自动配权 |
  | ⇄ 通道 | LLM Base URL / Key / 主模型 / 备用模型 / 破甲后缀 / 预览 JSON / 每轮超时 |
  | ◍ 复核·高级 | VLM 视觉复核开关与模型、复核回炉次数、质量前缀、负面词、预算、出图来源标记 |

- `#extensions_settings2` 里只剩一张卡片：标题 + `v0.4.0` 徽章 + 「打开控制台」按钮。旧面板整体删除。
- 手机（`@media (max-width:720px)`）：dialog 占满 `100vw/100dvh`、导航变横向横滑、表单单列、日志 45dvh。
  实测 390×844：`{navRow:true, navWidth:390, dialog:{w:390,h:844,x:0}, overflowX:0}`。

**层级坑（重要）**：控制台一开始被别的扩展盖住 —— `document.elementFromPoint()` 返回的是
`bai-bai-wi-global-selector-placeholder`（z-index 为 auto），因为它处在更高的层叠上下文里，
无论给 z-index 写多大都压不过兄弟层的容器。最后是：wrap `z-index:2147483001`、球 `2147483000`，
并且 wrap 直接挂在 `document.body` 末尾（不挂进任何扩展容器）。

**主题坑**：TT 的 `--SmartThemeBlurTintColor` 是半透明模糊色，直接当背景会让正文透过来，
对话框必须写实底 `background-color: rgba(20,21,26,0.97)` 再叠渐变。

### 10.2 "只出一张图"的真相

不是模型判断剧情只有一个画面，是 `pipeline.js` 写死：

```js
// 旧
const targets = cfg.drawAllSegments
  ? pickTargets(aligned, maxDraws)
  : aligned.slice(0, Math.max(1, cfg.imagesPerRun || 1));  // ← imagesPerRun 默认 1
```

`imagesPerRun` 默认 1，于是不管分镜给了 8 幕，最终只画第一张。v0.4.0 删掉这个分支：
`const targets = pickTargets(aligned, Number(cfg.maxDrawsPerRun) || 0);`，张数由
`minDrawsPerRun / maxDrawsPerRun / 字数` 三者决定（6442 字 → 10 镜），并且把决定结果打进日志：

```
本次计划出图 8 张（入选镜头 8，上限 10）
实际出图 6 张（段落对齐后从 8 段收敛）      ← 只有两者不等时才出现
```

dry-run 也打第一行，所以"这次会画几张"在消耗额度前就能看见。

### 10.3 贴脸动作默认第一人称

分镜铁律新增第 8 条：口交 / 深喉 / 舔阴 / 舔乳 / 亲吻 / 乳交默认 `pov=first` ——
观众就是被服务的人，画面必须有**她抬眼看镜头的脸**，主角只露腹股沟/阴茎根部/手/腿。
同样动作若给第三人称，NAI 几乎必然画成背影或后脑勺，眼神全丢（这是"不如之前带感"的直接原因）。

tag 合成侧配套：动作含 `fellatio / deepthroat / oral / cunnilingus / paizuri` 且 `pov=first` 时，
强制加 `looking at viewer, eye contact, upper body`（贴脸再叠 `face focus, close-up`），
禁止 `from behind / headless / faceless / away from viewer`。

### 10.4 第 8 项质检：外观连续性（实测有效）

critic 第 8 项核对「角色锚点给的发型/瞳色/体型」是否在 tag 里被改写。实测 6442 字，一次就抓到三条：

```
外观连续性：林师妹档案为 twin low braids（双低麻花辫），但多个 segment 的 base 写成 long black hair
外观连续性：右侧女弟子档案为 dark brown hair, short bob, side-parted，但写成 long black hair
外观连续性：左侧女弟子档案为 black hair, long straight, half-tied with white cord, grey eyes，但写成 long black hair, brown eyes
```

随后 `外观档已更新：5 人` 写回 `extension_settings.ttAgentDrawSheets`，下一轮直接沿用。

### 10.5 升级到 0.4.0

```powershell
robocopy src\tt-agent-draw TauriTavernData\default-user\extensions\tt-agent-draw /E
```

然后刷新页面（悬浮球出现即成功）；旧面板里的设置在 `extension_settings.ttAgentDraw` 里原样保留。

## 11. v0.4.1：四按钮 / 画风预设 / 兽耳守卫 / 补拍与兜底

### 11.1 为什么上次只出三张

实测抓到的真因不是「上限」而是**段数对不齐**：

```
{"segs":3,"picks":8,"draws":3}   本次计划出图 3 张（入选镜头 3，上限 10）
补拍后覆盖：46/106 句 / 11 个镜头
```

分镜给了 8 个镜头、选帧选了 8 个，但 tag 合成（LLM#4）只回了 3 段，
`decorated` 又是 `picks[i]` 配 `segments[i]`，于是只有最前面 3 个镜头被画，
后半段正文一张都没出——这就是「后两张跟内容差别挺大」的来源。

修法（`agent/pipeline.js`）：

- `topUpPlan()`：`picks` 多于已合成段数时，把缺的那些 `pick + 对应 scene` 再要一轮，
  feedback 里写死「必须逐段输出 N 段」，合并后截到 `maxDrawsPerRun`；失败只告警不中断。
- `ensureCharacters()`：某段 `characters` 为空时，按 `scene.participants` 从角色锚点补回来
  （`base` = 名 tag + 发色/瞳色/体型/饰品，`center` 走 C3/B3/D3/A3/E3 排位），
  否则这一段的 prompt 只剩背景词，NAI 会自由发挥塞人。

两处都插在 `annotateMain()` 之前，保证主角标记与配权仍然正确。

### 11.2 兽耳：按段判定，不做全局负面

第三张图凭空长出兽耳，是因为那一段 `characters` 为空、prompt 只剩
`portrait, third-person view, full body, {open robe}, dripping fluid, ...`，NAI 自己补了个人。

守卫规则（`agent/render.js`）：本段 `scene` + 正文 `quote` + 角色 `base/outfit/action`
全部没有兽类线索时，负面词追加
`animal ears, animal ear fluff, cat ears, fox ears, wolf ears, kemonomimi, tail`；
一旦命中 `FURRY_RE`（兽耳/狐耳/狐妖/妖狐/半妖/kitsune/furry…）就自动放行，
所以以后玩狐妖不会被误伤。开关是 `guardNonFurry`（默认开）。

空镜还会额外加 `no humans, scenery` + 负面 `people, solo, 1girl, 1boy`，避免「没人的段落被画成人像」。

### 11.3 视角只由一个地方给

实测同一条 prompt 里并存过：

```
pov, first-person view, close-up, face visible, landscape, third-person view
```

`scene` 里模型自己写的 `third-person view` 与 `shotTags()` 给的 `pov` 打架，NAI 自己挑一个——
这就是「重写之后不是第一人称了」的一半原因（另一半是段里没存 `pov`）。

- `dropViewTokens()`：只要 `shotTags()` 有输出，就先把 `scene` 里的
  `pov / first-person view / third-person view / from behind / from above / from below / over the shoulder` 清掉。
- `toRBQSegment` 返回值补上 `pov / framing / focus`，卡片存档与「重写」都靠它复原。

### 11.4 卡片四个按钮，四种语义

| 按钮 | 调什么 | 变什么 | 成本 |
| --- | --- | --- | --- |
| 🔄 重绘 | 复用本卡的 tag，重新 `generateSdtImage` | 只换随机种子 | 1 张图 |
| ✍️ 重写 | `retagSegment()` → 只重跑第 5 段 tag 合成 | 内容跟着正文更正，视角/画风不变 | 1 次 LLM + 1 张图 |
| 🎨 换画风 | `stripQualityPrefix()` + `styleSegment()` | 只换画师串/风格词，内容 tag 不动 | 1 张图 |
| 🎬 重规划 | `runOnce({ messageId, force:true })` | 分镜→选帧→锚点→tag→质检全重算 | 最贵 |

重画成功后旧 `cacheId` 会被 `dropImageRecord()` 删掉，记录里始终一段一图，刷新不会叠卡。

`force:true` 的意义：不受 `redrawReplaces` 开关限制，明确要求重排这一条时先整组撤图。

### 11.5 画风预设与打样

「管线」页新增画风区，格式一行一条 `名称|tags`，默认五条：

```
默认|best quality, amazing quality, very aesthetic, absurdres
厚涂|best quality, amazing quality, very aesthetic, painterly, thick painting, muted colors, detailed shading
赛璐璐|best quality, amazing quality, very aesthetic, anime coloring, cel shading, clean lineart, flat color
水彩|best quality, amazing quality, very aesthetic, watercolor (medium), soft wash, paper texture, delicate lines
电影感|best quality, amazing quality, very aesthetic, cinematic lighting, film grain, depth of field, dramatic shadows
```

- 卡片上的「🎨 换画风」按这个列表轮换，并在 toast 里报当前风格名。
- 每条右侧「打样」用固定主体 `1girl, solo, upper body, looking at viewer, simple background`
  出一张 220px 缩略图，存 `localStorage` 的 `ttAgentDrawStyleThumb::<名称>`；
  打样不进聊天记录、不进 IndexedDB 卡片，随便点。
- `stripQualityPrefix()` 先剥掉旧画风词再套新的，避免换一次叠一层（这是最容易踩的坑）。

### 11.6 顺手修的小问题

- 全身镜头里 `views` 已含 `head to toe`，末尾又补 `from head to toe` → `dropTag()` 去重。
- 面板画风区窄屏不溢出：`.ttad-style-row` 用 flex + `min-width:0` + 省略号。

### 11.7 升级到 0.4.1

```powershell
robocopy src\tt-agent-draw TauriTavernData\default-user\extensions\tt-agent-draw /E
```

刷新页面后版本徽标应显示 `v0.4.1`；`cfgVersion` 会自动补 `stylePresets` / `guardNonFurry` 等新键。
## 12. v0.5.0：内建 NAI 出图通道（脱离 RBQ）

### 12.1 为什么必须自己发请求

老架构里出图是「把 tag 交给 RBQ 的 `generateSdtImage`」。这条依赖有两个后遗症：

1. tag 是我们的，图是 RBQ 的 —— 卡片 DOM、IndexedDB 库、失败重试、seed 全归 RBQ，出问题只能看它的黑盒；
2. 想卸掉 RBQ 就出不了图，用户的 NAI Key 只能挂在 RBQ 的 settings 里被「借用」。

v0.5.0 起 `cfg.engine` 默认 `native`：请求体自己拼、字节自己取、缓存自己存、卡片自己画。RBQ 从「必需依赖」降级为「可选回落」。

### 12.2 请求格式（从 RBQ bundle 逆向出来的，实测可用）

```
POST {base}/ai/generate-image
Authorization: Bearer <NAI_KEY>
Content-Type: application/json

{
  "input": "<base_caption>, <char1 caption>, <char2 caption>",
  "model": "nai-diffusion-5-full",
  "action": "generate",
  "parameters": {
    "params_version": 4,
    "width": 832, "height": 1216,
    "scale": 5, "sampler": "k_euler_ancestral", "steps": 28,
    "seed": <random>,
    "n_samples": 1,
    "negative_prompt": "<uc>",
    "v4_prompt": {
      "caption": { "base_caption": "<scene>", "char_captions": [{ "char_caption": "...", "centers": [{ "x": 0.5, "y": 0.5 }] }] },
      "use_coords": false, "use_order": true, "legacy_uc": false
    },
    "v4_negative_prompt": { "caption": { "base_caption": "<uc>", "char_captions": [] }, "use_order": false }
  }
}
```

- `use_coords` 只有**每个角色都带 center** 时才置 true；缺一个就整体关掉（否则 NAI 会把角色挤到同一个点上）。
- `base` 必须做归一化：`normalizeBase()` 去掉尾斜杠和已存在的 `/ai/generate-image`。RBQ 的 `naiUrl` 往往已经是全路径，直接再拼一次会 404（`{"statusCode":404,"message":"Not Found"}`）。

### 12.3 响应是流式 zip，别用本地头读大小

返回 `200 binary/octet-stream`，body 是一个 **zip**，里面单个条目 `image_0.png`（method 8 deflate）。
本地文件头里的 `csize` 是 0（流式写），照本地头解析会拿到空数据，看起来就像「CORS 挂了 / Failed to fetch」。正确做法是走 EOCD 找中央目录：

1. 从尾部扫 `0x06054b50`（EOCD）→ 拿中央目录偏移与条目数；
2. 读 `0x02014b50`（中央目录项）→ 拿 `csize`、`localHeaderOffset`；
3. 跳到本地头（`0x04034b50`），跳过文件名+extra，切出压缩数据；
4. `new DecompressionStream('deflate-raw')` 解压（浏览器原生，无需 pako），得到 PNG（签名 `89 50 4E 47`）。

832×1216 / 28 步实测 5.7–9.6 s 一张，PNG 约 1.2 MB。

### 12.4 缓存与卡片自己管

- `agent/store.js`：独立 IndexedDB `tt-agent-draw-cache`（store `images`，keyPath `id`），存 `{id, blob, thumbnailBlob, prompt, model, seed, createdAt}`。**不存 base64** —— 1.2 MB PNG 塞进聊天存档会直接撑爆。cacheId 形如 `ttad-mxg3uakt-t2js16`。
- 聊天侧记录仍写 `chat[i].extra.rbq_images`（沿用 RBQ 的字段形状，`mode:"native"`），这样 RBQ 在时它也能看见这些图，重放逻辑共用一套。
- 卡片：RBQ 在 → 用它的 `createPromptCard` + `renderInlineGeneratedImage`；RBQ 不在 → `buildOwnCard()` 画 `.tt-agent-draw-card-own`（含 `.st-scene-trigger-inline-result` 槽与 `.tt-agent-draw-caption`）。
- 取图顺序：`result.url → result.blob → 自建 store(getImage) → RBQ getCachedImageRecord`。刷新后 blob URL 失效，靠自建 store 重建。

### 12.5 一次性继承 RBQ 的 NAI 配置

`index.js: adoptNaiSettings()` 在 RBQ 就绪后跑一次：只填 `naiBaseUrl/naiApiKey/naiModel/naiSizePreset` 里**为空**的字段（用户填过的一个都不覆盖），然后 `saveCfg()`。
抄完之后 Key 就落在本扩展自己的 settings 里，**卸载 RBQ 也能出图**。

实测（stub 掉 `window.RBQ = undefined` 再直接 `drawPreview`）：9.6 s 出图 788 KB，卡片走 `.tt-agent-draw-card-own`，全链路无 RBQ 参与。没抄之前则会抛 `没有 NAI API Key：在「通道」页填写，或保留 RBQ 的 NAI 配置` —— 这句话就是「还在借 RBQ」的证据。

### 12.6 面板按钮对比度

用户说的「白色识别度低」指浅底浅字的按钮（清空日志/复制日志/主按钮）。`style.css` 统一改为：
`.menu_button` 深底 `#2b2f3a` + 浅字 `#eef1f7` + 边框 `#454b5c`；`.ttad-primary` 实心蓝 `#3b62d6`；`.ttad-abort` 实心红 `#7a3030`；都带 `!important` 防主题覆盖。

### 12.7 通道配置项（「通道」页顶部「出图通道」组）

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `engine` | `native` | `native` 自己发请求；`rbq` 交回 RBQ（老行为） |
| `naiBaseUrl` | 空 | 空=先看 RBQ，再空则 `https://gnai.rbq.my` |
| `naiApiKey` | 空 | 空=先看 RBQ；抄一次之后就不会再空 |
| `naiModel` | `nai-diffusion-5-full` | |
| `naiSizePreset` | `1216x832` | `aspectPerPick` 开启时按镜头画幅覆盖 |
| `naiSteps` / `naiSampler` / `naiScale` | 28 / `k_euler_ancestral` / 5 | |
| `naiTimeoutMs` | 180000 | 单张超时 |

### 12.8 升级到 0.5.0

```powershell
robocopy src\tt-agent-draw TauriTavernData\default-user\extensions\tt-agent-draw /E
```

刷新页面后徽标 `v0.5.0`，`window.__TT_AGENT_DRAW__.state.cfg.engine === 'native'`。
`cfgVersion` 从 10 迁到 11，新键自动补齐；老用户的 RBQ 配置会被 `adoptNaiSettings()` 抄一份进来自用。


---

## 13. 只装这一个扩展就能出图（v0.6.0）

### 13.1 为什么以前离不开 RBQ

旧版有三个隐性依赖：文字通道的 Key 从 RBQ 的 `api.getStore()` 里取、NAI 地址/Key 靠 `adoptNaiSettings()` 从在线 RBQ 抄、画师串是自造的 5 条占位。关掉 RBQ 后 Key 读不到，整轮直接失败。

v0.6.0 把三条都改成「不依赖 RBQ 运行时」：

| 依赖 | 以前 | 现在 |
| --- | --- | --- |
| 文字通道 Key | 运行时读 `RBQ.api.getStore().openaiApiKey` | `adoptLlmSettings()` 从 settings.json 的 `st_scene_trigger._smartDrawTriggerSettings.openaiApiKey` 抄进 `cfg.llmApiKey`（持久化，卸掉 RBQ 也在） |
| 出图 | 走 `RBQ.api.generateSdtImage` | 默认 `engine='native'`，自己 POST `/ai/generate-image`、自己解 zip、自己存 IndexedDB |
| 画师串 | 自造 5 条 stylePresets | 一键导入 RBQ 的 226 条 `_promptPresets`，独立「画师串」页 |

文字通道的降级链不再隐式试 RBQ：新增 `allowRbqTransport`（默认 false），关掉后链路是「直连 → ST generateRaw」。想用回 RBQ 做文字通道，在「通道」页勾上即可。

实测（把 `window.RBQ` 置为 undefined 模拟卸载）：

- 规划：9 段全出，日志显示「第 4 轮完成（直连）」，并打印「补回主角：6 张」；
- 出图：`drawPreview` 走 native，11.5s / 1216x832，cacheId `ttad-...`。

### 13.2 画师串整仓搬运（226 条）

数据来自 `RBQ.api.getSettings()._promptPresets`：`{presets:[227], activeId, position, globalPositivePrefix, globalPositiveSuffix, globalNegative}`，每条 `{id,name,positive,negative,positiveSuffix}`。导入时按「positive 与 positiveSuffix 都为空」过滤掉 1 条空条目，剩下 **226 条**。

- 存储：`cfg.artistPresets` 存 JSON 字符串（几万字符，不进 DEFAULTS），`cfg.artistActiveId` 记当前选中；
- 自动导入：`cfg.autoImportArtist && !presetCount(cfg)` 时 bootstrap 静默导一次；
- 拼装规则在 `agent/presets.js` 的 `applyArtist()`：`prefix → 画师串 → scene → positiveSuffix → suffix`（`position='append'` 时画师串排 scene 之后），负面上 `artistNegative + preset.negative`；
- **独立成页**：「画师串」是单独一栏，不进管线页。它只往 scene 前后拼 tag，和分镜/选帧没有耦合，混进管线会让人以为换画师串改了规划逻辑。

### 13.3 A1111 权重必须转成 NAI 语法

226 条里 **199 条**带 `-3::artist collaboration::` / `1.5::namaonpa::` 这种 A1111 数字权重。NAI 不认，会当普通词画进去。

`render.js` 的 `normalizeEmphasis()` 现在：

- `1.5::tags::` → `{{tags}}`，`1.0 < w < 1.3` → `{tags}`；
- 负数权重（画师串用来压风格）→ `[tags]` / `[[tags]]` / `[[[tags]]]`，层数 = round(|w|)，最多 3；
- 一个权重组里含逗号（`0.8::wolrero, artist:ronna::`）时**按逗号拆开逐个包**，否则括号跨逗号断掉，NAI 只吃到半截。

并且 `applyArtist()` 之后才做去重：重复的质量词、重复画师名会被 `dedupeTags()` 一并抹掉，上限放宽到 `maxTagBudget + 40`（画师串本身十几个 tag，不放宽会把 scene 尾巴截掉）。

### 13.4 三个画错问题的根因与修法

| 现象 | 根因 | 修法 |
| --- | --- | --- |
| 「我插入，画面里没有我」 | `ensureProtagonist` 只在主角不在 tag 里时补条目；角色卡里已经有他时不补解剖词，NAI 就只画对面的人 | 已有条目在第一人称段补 `male focus, muscular male, penis, testicles, male pubic hair, thighs, head out of frame`，action 补 `pov, own hands in frame`，center 补 0.5/0.86 |
| 「双人口交变成两个人侧视举着一根」 | 首镜规则无条件把第一镜改成 C/third/wide；`use_coords` 在有人缺坐标时整体关掉，两人就并排 | 首镜规则加条件（`SEXUAL_RE` 命中就不改）；`use_coords` 恒为 true，缺坐标按 LAYOUTS 兜底；`layoutFirstPerson()` 把两人压到 B4/D4 左右下角 |
| 「顺序乱飞」 | `normalizePicks` 只过滤不排序，补位按 `picks.length % scenes.length` 轮转追加 | 按 `sceneIndexOf()` 稳定排序后再截断，补位也按场景顺序 |

另外 `buildNaiPayload()` 会在 `base_caption` 前补「2girls, 1boy」这种人数：NAI v4 靠 base 的人口统计决定画几个人，只给 char_captions 数量时经常少画一个人（就是「只有两个女的」）。

### 13.5 输入框看不见

宿主主题把 `input` 设成 `background: rgb(220,220,210)` 且 `color` 同色，等于白底白字。`style.css` 末尾统一覆盖为本扩展的深色配色（`background:#14161b` / `color:#e9e9ec` / `border:#3b3f48`），含 focus、placeholder、option、checkbox accent-color。

### 13.6 升级到 0.6.0

```powershell
robocopy src\tt-agent-draw TauriTavernData\default-user\extensions\tt-agent-draw /E
```

刷新后徽标 `v0.6.0`；`cfgVersion` 从 11 迁到 12（新增 artist*/allowRbqTransport 九项）。首次启动自动导入画师串并写日志「画师串已导入：226 条 · 当前「nai5」· 前置」。

只留本扩展时的运行前提：

1. 「通道」页填好 NAI 地址 + Key（或让 RBQ 在线一次，`adoptNaiSettings()` 会抄过来）；
2. 「通道」页确认 LLM Base URL / Key（首次会从 `st_scene_trigger` 持久化配置自动抄）；
3. 出图引擎保持「内建直连 NAI」。
