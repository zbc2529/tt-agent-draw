# 单体插件规划：tt-unified（暂名）——把 RBQ 引擎 + agent 分镜合成一个扩展

> 结论先给：**一个插件可以做，但不是「把 RBQ 抄进来」，而是「把 RBQ 当库调用，逐块替换，最后自己不再需要它」**。
> RBQ 的 388KB 是 esbuild 产物，没有源码。所以路线是「先寄生（今天是）→ 再盖壳（自己出面板、自己出卡片）→ 最后摘引擎（只剩它 3 个纯函数级的活，自己写）」。

## 一、为什么不能直接 merge 进 fork

| 现状 | 后果 |
| --- | --- |
| `index.js` 388,881 B 单文件 minified，无源码目录 | 每次改动都是 patch 压缩产物，无法 review、无法测试 |
| 它是 `TTWParty/SillyTavern-RBQ-Draw` 的 fork（`0.3.124-local.1`） | 上游发版要三方合并压缩产物 |
| `autoUpdatePlugins` 会静默覆盖本地改动 | 你的改动会某天自己消失 |

所以单体的正确形状是：**自有源码 + 自有面板 + 自有缓存/记录格式，只在上游不可替代处保留一层薄适配**。

## 二、目标架构（四个包）

```
tt-unified/
  index.js                 # 入口：设置面板、事件挂载、斜杠命令
  core/
    ir.js                  # 中间表示：Shot / Frame / Segment（全链路唯一数据结构）
    plan.js                # 分镜规划（镜头级：pov / framing / focus / coverage）
    tag.js                 # tag 合成（NAI/Comfy/Grok 三种目标方言）
    critic.js              # 质检回炉
    coverage.js            # 漏拍检测（NON_NARRATIVE 过滤 + 滑窗匹配）
  render/
    nai.js                 # NAI 出图（HTTP 直连，自有签名/重试）
    comfy.js               # ComfyUI（workflow JSON 提交 + 轮询）
    openai-image.js        # Grok / 其他 OpenAI 兼容出图
  store/
    records.js             # chat extra 记录格式（ttShots[]）
    cache.js               # IndexedDB 图像库（自有库名，与 RBQ 并存不打架）
    card.js                # 内联卡片渲染 + 刷新重放 + 重画按钮
  ui/
    panel.js / style.css
  compat/
    rbq.js                 # 可选：检测到 RBQ 就复用它的 lorebook/记忆（不改它）
```

关键点：**`core/ir.js` 一个数据结构贯穿到底**。现在是 plan.segments（数组套对象）一路变形到 RBQ segment，字段丢了才出 v0.3.4 那些 bug。

## 三、RBQ 能力盘点（请你勾选要保留的）

### A. 出图引擎（真正难替代，建议全要）
- [ ] NAI 直连（`naiUrl / naiApiKey / naiModel / naiSizePreset / sampler / steps / scale / noiseSchedule / varietyPlus`）
- [ ] NAI 官方反代模式 `naiEndpointMode = official|custom`
- [ ] NAI Vibe（`naiVibes` 参考图编码）
- [ ] NAI 角色参照 `naiPreciseRefs`（角色一致性，多人像救星）
- [ ] ComfyUI（`comfyuiWorkflowJson / comfyuiWorkflows / 采样器 / 步数 / 尺寸`）
- [ ] Grok / OpenAI 兼容出图（`freeUrl / freeApiKey / grokAspectRatio / grokResolution`）
- [ ] 出图队列与进度回调 `onProgress(pollMs)`
- [ ] 种子控制（`seed` / 重画换种子）

### B. 提示词工程（建议只留数据，不留逻辑）
- [ ] 标签模板库（`getLorebookSources / getLorebookEntries`，你现在 topK 拉的就是这个）
- [ ] 角色记忆 `_globalProfiles / _characterWorkshop`（baseTags / currentOutfit / wardrobe）—— **tt-agent-draw 已读，但写要靠它**
- [ ] 提示词预设 `_promptPresets`（可存多套画师串/质量前缀）
- [ ] multiCharComposer（多角色拼装 UI）
- [ ] 正则 `customRegex / startTag / endTag / prefix / suffix`
- [ ] 智能触发 smart-draw（**你已被接管，逻辑不要，但破甲预设要抄**）

### C. 卡片 / 缓存 / 记录（必须重写，但功能要平替）
- [ ] 内联卡片 `createPromptCard + renderInlineGeneratedImage`
- [ ] 刷新恢复 `restoreSdtImageCards`
- [ ] 重画 `redrawSdtImageCard`
- [ ] 缓存清理 `clearCacheOlderThanDays / cacheRetentionDays / getImageCacheUsage`
- [ ] 导出 `exportChatImagesZip`
- [ ] 大图查看器 `openImageViewer`
- [ ] 手机端布局（他已改过，值得抄）

### D. 面板 / 运维
- [ ] 控制台（模式切换 nai/comfy/free）
- [ ] 浮动按钮 `showFloatingButton / floatingButtonX/Y`
- [ ] 主题 `theme`
- [ ] 子插件管理器（`_plugins / _pluginRepoUrl / autoUpdatePlugins`）—— **建议砍，你自己就是插件**
- [ ] SDT / 剧情条 `openStoryboardDrawer`（角色 workshop 那一套）—— 你用得少就砍

## 四、施行路线（三步，每步都可回滚）

1. **盖壳（1~2 天）**：tt-agent-draw 长出 `render/nai.js`，自己直连 NAI 出图，卡片仍用 RBQ 的渲染（视觉不变）。此时出图已经不依赖 RBQ 的 smart-draw。
2. **接管记录（半天）**：自有 `store/records.js` 写 `chat[i].extra.ttShots[]`，同时继续写 RBQ 的 `rbq_images`（双写，兼容他原来的控制台）。
3. **摘引擎（按勾选表）**：把要保留的 A 组逐项自实现，C 组重写，B 组只读它数据。摘完删 RBQ 目录，聊天记录里老图靠双写字段仍可显示。

**风险点**：NAI 签名/反代（`naiEndpointMode`）若中途改协议，自有实现要跟；ComfyUI workflow 版本兼容；IndexedDB 换库名会导致旧图不显示 → 双写期解决。

## 五、下一步可以立刻做的
- 镜头级分镜已在 0.3.5 上线（pov / framing / focus / coverage）。
- 待定：`imagesPerRun` 从 1 提到 3（9 个镜头只出 1 张是浪费），要不要默认自动跟随镜头数的一半。
