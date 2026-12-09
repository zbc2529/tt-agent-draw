// Prompt + JSON schema definitions for every agent round.

export const SCHEMAS = {
  storyboard: {
    type: 'object',
    properties: {
      scenes: {
        type: 'array',
        description: '按叙事顺序拆分出的可绘制场景，2-5 个',
        items: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            title: { type: 'string', description: '12 字以内的中文标题' },
            beats: { type: 'string', description: '该场景发生的具体动作序列，必须来自正文' },
            participants: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  name: { type: 'string' },
                  role: { type: 'string', description: '主角/对手/旁观等' },
                  emotion: { type: 'string' },
                  action: { type: 'string', description: '该角色在此刻的具体动作' },
                  pose: { type: 'string', description: '身体姿态，站/跪/躺/坐/趴等' },
                  facing: { type: 'string' },
                  focus: { type: 'string', description: '画面焦点部位' },
                },
              },
            },
            environment: {
              type: 'object',
              properties: {
                location: { type: 'string' },
                time: { type: 'string' },
                weather: { type: 'string' },
                props: { type: 'string' },
                backgroundTags: { type: 'string', description: '英文背景 tag 草稿' },
              },
            },
            mood: { type: 'string' },
            shot: { type: 'string', description: '特写/半身/全身/过肩/俯视/仰视/主观视角' },
            // 镜头语言三件套：视角决定"观众站在哪"，焦点决定"谁被加强"，景别决定"画多大"。
            pov: { type: 'string', description: "first（第一人称/主观视角，能看到主角自己身体的一部分）| third（第三人称旁观）| over_shoulder（过肩视角）" },
            focus: { type: 'string', description: '这一张图唯一的主体角色名；其他人只是陪衬，可以只露局部或不在画面内' },
            framing: { type: 'string', description: 'close-up（特写/器官或局部）| upper body（半身）| full body（全身）| wide（广角全景）' },
            angle: { type: 'string', description: '机位类别 A|B|C|D|E|F|G：A 主观POV B 过肩/背后 C 上帝视角大俯视 D 仰视 E 侧面剖面 F 局部特写 G 反射媒介。用于配额检查，必须覆盖多类' },
            coverage: {
              type: 'array',
              items: { type: 'string' },
              description: '这个镜头拍到的正文句子，逐字复制（每句 10-60 字，可多句）。程序用它算漏拍率',
            },
            nudity: { type: 'string', description: 'sfw/suggestive/nsfw 三选一' },
            sourceQuote: { type: 'string', description: '正文中对应的 10-40 字原文（镜头起点）' },
          },
        },
      },
    },
    required: ['scenes'],
  },

  frame: {
    type: 'object',
    properties: {
      picks: {
        type: 'array',
        description: '入选渲染的场景，按画面表现力排序',
        items: {
          type: 'object',
          properties: {
            sceneId: { type: 'string' },
            reason: { type: 'string' },
            aspect: { type: 'string', description: 'portrait/landscape/square' },
            shot: { type: 'string' },
            characterCount: { type: 'number' },
            pov: { type: 'string' },
            emphasis: { type: 'string', description: '必须被画面表达的 2-4 个关键元素' },
          },
        },
      },
    },
    required: ['picks'],
  },

  assets: {
    type: 'object',
    properties: {
      characters: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            name: { type: 'string' },
            nameTag: { type: 'string', description: '英文/罗马字画图身份，如 Raiden Shogun (Genshin Impact)' },
            hair: { type: 'string' },
            eyes: { type: 'string' },
            body: { type: 'string' },
            outfit: { type: 'string', description: '当前场景中的实际服装，英文 tag' },
            accessories: { type: 'string' },
            signatureTags: { type: 'string' },
            inferred: { type: 'boolean', description: '外观是否为推断而非来自设定' },
          },
        },
      },
    },
    required: ['characters'],
  },

  segment: {
    type: 'object',
    properties: {
      shouldDraw: { type: 'boolean' },
      segments: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            label: { type: 'string' },
            scene: { type: 'string', description: '全局场景 tag（英文，逗号分隔，不含角色外观）' },
            negative: { type: 'string', description: '场景负向 tag' },
            characters: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  name: { type: 'string' },
                  name_tag: { type: 'string' },
                  base: { type: 'string', description: '角色外观 tag（发色/发型/瞳色/体型/标志物）' },
                  outfit: { type: 'string', description: '该场景服装 tag' },
                  action: { type: 'string', description: '该角色动作/体位/互动 tag' },
                  center: { type: 'string', description: '5x5 网格坐标 A1-E5，如 C3 表示正中；同一张图内各角色必须互不重合' },
                  uc: { type: 'string', description: '该角色的负向 tag' },
                },
              },
            },
          },
          required: ['scene', 'characters'],
        },
      },
    },
    required: ['shouldDraw', 'segments'],
  },

  vlm: {
    type: 'object',
    properties: {
      verdict: { type: 'string', description: 'approve 或 revise' },
      score: { type: 'number', description: '0-100 与正文的吻合度' },
      people: { type: 'number', description: '画面里实际可见的人数' },
      observed: { type: 'string', description: '一句话描述你实际看到的画面（中文）' },
      issues: { type: 'array', items: { type: 'string' }, description: '具体可见的偏差，必须指向画面事实' },
      instructions: { type: 'string', description: '给 tag 合成师的具体修改指令（英文 tag 级）' },
    },
    required: ['verdict', 'score', 'issues'],
  },

  critic: {
    type: 'object',
    properties: {
      verdict: { type: 'string', description: 'approve 或 revise' },
      score: { type: 'number', description: '0-100 保真度评分' },
      issues: { type: 'array', items: { type: 'string' }, description: '具体问题，必须指向可修改的 tag' },
      instructions: { type: 'string', description: '给 tag 合成师的修改指令' },
    },
    required: ['verdict', 'score', 'issues'],
  },
};

export const RULES = `你是 NAI（NovelAI Diffusion V4/V5）专业提示词工程师，服务对象是中文长篇小说/角色扮演的自动插画系统。
硬性要求：
1. 输出必须是单个 JSON 对象，不要 markdown 代码块、不要解释文字。
2. prompt 词全部用英文小写 tag，逗号分隔；不得出现中文、不得出现完整的自然语言句子（极端情况可用短描述短语）。
3. 只允许画面上真正可见的东西。心理描写、内心独白、未来发生的事、比喻句一律不进 tag。
4. 角色相关 tag 必须进各自的 characters 条目，不要混进 scene 全局串，避免多角色串味。
5. 权重只用花括号：{tag} 表示加强、{{tag}} 表示更强，最多两层；严禁使用 1.2::tag:: 或 ::tag:: 这类冒号权重，也不要对质量词加权。
6. 禁止重复、禁止互相矛盾的 tag：nude 与任何衣物 tag 不得并存；nude / topless / bottomless 与 wet clothes、torn dress、skirt lift 只能二选一；同一角色在同一画面只保留一个主要性行为（例如 vaginal 与 paizuri 不得同时出现在同一角色身上）。
7. 单张图的 tag 总量控制在 70 个以内，scene 与每个角色各自不超过 30 个。
8. 姿势/体位 tag 必须能被 NAI 理解：优先用官方词表常见词（standing, kneeling, sitting, lying, on back, on side, all fours, straddling, cowgirl position, missionary, fellatio, cunnilingus, paizuri, handjob, hugging, kissing）。
9. 每个角色的 caption 必须以人数+性别开头（1girl, / 1boy, / 2girls,）；这是 NAI V4/V5 把描述绑定到具体人物的锚点，缺了它多人图必然串角色、多手多脚。
10. name_tag 只能是 ASCII（英文/罗马字）。中文名在 NAI 里是纯噪声还会挤掉外观词：非已有 IP 角色一律写 "Name (original)"，不要写中文名。
11. 位置用 5x5 网格：列 A-E 从左到右，行 1-5 从上到下（C3 正中）。同一张图里各角色中心必须互不重合——重合会被 NAI 当成一个主体糊在一起；单人特写用 C3，双人并排用 B3/D3，三人用 B3/C3/D3。
12. 每个角色的 caption 要能独立成图：发色/发型/瞳色/体型 + 当前服装状态 + 具体动作，缺任一项就算不合格。场景共享信息（地点/光照/道具）只写进 scene。
13. 手部动作写成「哪只手 + 动词 + 哪个部位」，左手右手可以同时做不同的事，全部并列写出来（例：right hand groping her breast, left hand fingering her pussy, left hand holding sword）。禁止含糊复数（hands, groping）和不写部位的悬空手；正文写明左右就照抄，没写则按姿势合理分派，两只手不许写成同一个动作。`;

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

function dump(obj) {
  return JSON.stringify(obj, null, 1);
}

function memoryLines(ctx) {
  const mem = ctx && ctx.charMemory;
  const list = mem && Array.isArray(mem.list) ? mem.list : [];
  const approx = Boolean(mem && mem.approx);
  const lines = list.map((c) => '- ' + c.name + '：base=' + (c.baseTags || '（无）') + '｜outfit=' + (c.outfit || '（需按正文判断）'));
  if (approx && lines.length) {
    lines.unshift('（以下外貌取自其他聊天存档，只作发色/瞳色/体型的参考；服装必须完全按本段正文判断）');
  }
  return lines.join('\n');
}

function clip(text, max) {
  const s = String(text == null ? '' : text);
  if (!max || s.length <= max) return s;
  return s.slice(0, max) + '…';
}

export function buildStoryboardPrompt(ctx, gaps, limit, minShots = 0) {
  const cardText = ctx.cards.map((c) => [
    '### 角色：' + c.name,
    c.description ? '描述：' + c.description : '',
    c.personality ? '性格：' + c.personality : '',
    c.scenario ? '场景设定：' + c.scenario : '',
    c.tags ? '标签：' + c.tags : '',
    c.book.length ? '角色书：\n' + c.book.map((b) => '- [' + b.keys + '] ' + b.content).join('\n') : '',
  ].filter(Boolean).join('\n')).join('\n\n');

  const worldText = ctx.worldInfo.entries.slice(0, 24).map((e) => '- [' + e.world + '/' + e.comment + '] ' + e.content).join('\n');
  const maxShots = Math.max(1, Number(limit) || 6);
  const minShotsWanted = Math.min(maxShots, Math.max(0, Number(minShots) || 0));

  const system = `你是漫画分镜师。任务：把【待分镜正文】拆成一组**各自独立成图的镜头**（shot）。

一、绝对边界（违反任意一条即作废）
- 只能拆【待分镜正文】里的内容。前面的"前情摘要"只用于理解人称、关系与场景延续，禁止为前情里的情节生成任何镜头。
- 镜头必须按【待分镜正文】的叙事顺序排列，第一个镜头不得早于正文开头。
- participants 只写真正出现在画面里的人。
- 若正文包含性行为，如实在 action/pose/focus 里描述，不做净化、不省略、不用委婉语。
- sourceQuote / coverage 必须是从【待分镜正文】里逐字复制的一段连续原文，会被程序用于校验；引用前情或自行改写会导致该镜头被丢弃。

二、镜头怎么切（这是本任务的核心，做错就等于白画）
1. **一个镜头只画一个动作焦点。** 正文里出现"A 在做 X，同时 B 在做 Y"这样的并行动作，必须拆成两个镜头，不能合成一张。
   例："我在操 A，B 在角落自慰" → 镜头1 焦点=我+A（后入，B 只作远景剪影或干脆不入画）；镜头2 焦点=B（自慰特写，我的手入画也行）。
2. **同一节拍允许多视角。** 先给第三人称交代身体关系（谁在上、谁被夹住、四肢怎么摆），再给第一人称特写（插入点、接触部位、被看不到的身体）。两个镜头都写，pov 不同。
3. **只有正文明确写同一物理接触，才把多人放进同一镜头。** 例如"两人叠起来被插""三人交缠在同一处""把她夹在中间"。只是同时发生在同一空间，不算。
4. **单镜头人数上限 2 个主要人物。** 第三个人如果要出现在画面里，只能写成背景（远景/局部/虚化），并在 beats 里说明"仅在远景"。人数越多 NAI 越容易多手多脚、肢体融合。
5. **视角必须写清（pov 字段，三选一）**：
   - first：第一人称/主观视角。观众就是主角，能看到自己的阴茎/手/腿插入画面，看不到自己的脸。
   - third：第三人称旁观。能看到所有人的身体和脸，侧面或正面。
   - over_shoulder：过肩视角。以某人肩背为前景框住对面的人。
6. **景别必须写清（framing 字段，四选一）**：close-up（器官/局部特写）、upper body（半身）、full body（全身）、wide（广角全景）。特写镜头不要塞进全身信息。
7. focus 只写一个角色名：这张图观众第一眼应该看谁。
8. **贴脸距离的动作默认 pov=first。** 口交、深喉、舔阴、舔乳、亲吻、乳交这类"她的脸就在主角身上"的动作，第一人称比第三人称亲密得多：观众就是被服务的人，画面里是**她抬眼看镜头的脸**加她正在做的事，主角只露腹股沟、阴茎根部、手或腿。第三人称拍同样的动作往往只能给到她背对的侧脸、后脑勺或头顶，眼神全丢，画面立刻变冷。只有正文明确写"从旁边看/镜子里/门缝里"时才改成 third 或 over_shoulder。

三、镜头数量（硬指标，不满足就重写）
- 至少 ${minShotsWanted} 个镜头，上限 ${maxShots} 个。任何情况下镜头数都不得少于 ${minShotsWanted}。
- 按**动作数**决定而多于按段落数决定：正文里有几个彼此不同的动作焦点，就给几个镜头。
- 正文动作不够多时，用下面三种补位镜头凑到下限，每个补位镜头仍必须出自正文：
  1. 单人立绘：像女角色照镜子一样仔细写穿着（发型、发饰、衣料、腰封、鞋袜逐件写），动作可以是整理衣襟、扶剑、正坐、对镜自视。
  2. 环境或道具空镜：地点细节加关键道具特写（玉尺、法器、缅铃、贞操带锁），画面里不出现人。
  3. 同一节拍的第二视角：先第三人称交代身体关系，再第一人称给接触点特写，两张都要写，且必须有可见差异。
- 宁可多一张，也不要让两个动作挤进一张图；只有完全重复、无新增信息的节拍才合并。

四、机位配额（防止全是特写、防止两张图视角一样）
- 每个镜头必须填 angle，取值 A-G：A 主观POV（观察者肢体入前景）；B 过肩/背后；C 上帝视角大俯视全景；D 仰视压迫；E 侧面剖面（from_side / profile）；F 局部特写（结合部/手/脚/脸）；G 反射媒介（镜面/水面/门缝）。
- 至少覆盖 3 个类别；镜头数 ≥5 时至少 4 个类别。
- angle=A（pov=first）不得超过镜头总数的 40%；第 1 个镜头禁止 A、禁止 E。
- E 类全组最多 1 个，且相邻两镜不得同为 E。
- 不得连续两镜同一个 framing；同一个 angle 出现超过 2 次视为偷懒。
- 至少 1 个镜头是 full body 或 wide（交代空间与全身），至少 1 个是 close-up 或 F 类（交代细节）。

五、主角必须入画（用户人设在场时）
- 主角（用户人设名）在这一段正文里参与动作时，不许把他从画面里省掉：
  · pov=first 的镜头：把主角的手/腿/阴茎/腹部写进 beats 作为前景（正文写"我看到自己的吊插入"，画面就必须有它）；
  · 第三人称镜头：主角必须出现在 participants 里。
- 只有正文明确写他"站在门外/没参与/被绑在一边看不见"时才允许缺席，且要在 beats 里写明原因。

六、coverage（漏拍检查，必填）
- 每个镜头用 coverage 数组列出它真正拍到的正文句子（逐字复制，每句 10-60 字）。
- 正文里每一句"有画面"的描写都必须被某个镜头的 coverage 覆盖；纯心理、比喻、评论句不必覆盖。
- 程序会做逐字比对，算漏拍率并打印出来；漏掉的句子会被回喂给下一轮。

七、输出
- 只输出 JSON，字段：scenes[]，每项包含 id/title/beats/participants[]/environment/mood/shot/pov/focus/framing/angle/coverage/nudity/sourceQuote。
- 顶层必须是一个对象，且唯一内容键是 scenes 数组：{"scenes":[{...},{...}]}。禁止把 scene/location/characters/acts 之类字段摊平到顶层（程序会当成只有一幕，多幕信息全部丢失）。`;

  const history = ctx.messages.slice(0, -1);
  const user = [
    history.length ? '## 前情（只作背景，不得分镜）\n' + history.map((m) => '[' + (m.isUser ? '用户' : m.name) + '] ' + clip(m.text, 700)).join('\n\n') : '',
    cardText ? '## 角色设定\n' + cardText : '',
    ctx.persona ? '## 用户人设\n' + ctx.persona : '',
    worldText ? '## 世界书片段\n' + worldText : '',
    gaps && gaps.length ? '## 上一轮漏拍的正文句子（这次必须给它们安排镜头）\n' + gaps.map((g) => '- ' + g).join('\n') : '',
    '## 待分镜正文（唯一分镜对象）',
    ctx.targetText,
  ].filter(Boolean).join('\n\n');

  return { system, user };
}

export function buildFramePrompt(cfg, ctx, storyboard) {
  const maxPicks = Math.max(1, Number(cfg.maxDrawsPerRun) || Number(cfg.maxSegments) || 3);
  const minPicks = Math.min(maxPicks, Math.max(1, Number(cfg.minDrawsPerRun) || 1));
  const system = `你是插画导演。给定分镜清单，选出最值得画成图的画面，并决定构图。
规则：
- 优先选择动作明确、人物关系清楚、视觉信息密集的一刻，而不是纯对话或空镜。
- 若多个场景连续且共享同一批人物，可以只保留一张最有张力的。
- aspect：横版多人互动用 landscape，单人立绘/特写用 portrait。
- sceneId 必须严格等于分镜清单里已有的 id，不得自造、不得选清单外的场景。
- 输出 ${minPicks} 到 ${maxPicks} 个 pick，按画面表现力从强到弱排序；少于 ${minPicks} 个即不合格。
- 场景不够时允许同一个 sceneId 出两到三个不同机位的 pick（一个第三人称关系镜、一个第一人称接触点特写、一个单人立绘），并在 reason 里写清差异；但每个 sceneId 最多 3 个。
- 至少 1 个 pick 是单人立绘或空镜（aspect 用 portrait），用来交代人物穿着与场景。
- emphasis 写 2-4 个必须出现在画面上的元素，只能用【正文】里出现过的具体信息，供后续校验。
- 只输出 JSON：picks[]。`;
  const user = '## 正文\n' + ctx.targetText + '\n\n## 分镜清单\n' + dump(storyboard);
  return { system, user };
}

export function buildAssetsPrompt(ctx, storyboard, picks) {
  const cardText = ctx.cards.map((c) => '### ' + c.name + '\n' + c.description).join('\n');
  const system = `你是角色外观设定解析器。为每个出场角色产出稳定的视觉锚点。
规则：
- 优先使用角色卡/世界书里的既有设定（发色、发型、瞳色、体型、服装、标志物）。
- 若设定缺失，按种族/职业/性格/世界观做一个最合理的补全，并把 inferred 设为 true。
- nameTag 用英文或罗马字，格式 'Name (Series)'；原创角色写 'Name (original)'。
- outfit 必须写"当前场景实际穿着的状态"，包括已脱下的部分（例如 shirt lift, partially undressed, nude）。
- **同场同时出镜的角色必须互相可区分**：正文没写清时，主动给每人不同的发型/发长/发色/瞳色/身高/体态/配饰（至少两项不同），否则画出来是同一个人的复制体。
- 只输出 JSON：characters[]。`;
  const memory = memoryLines(ctx);
  const user = [
    memory ? '## 插件已记录的角色外貌（最高优先级，必须沿用；只允许被正文推翻）\n' + memory : '',
    '## 角色卡',
    cardText || '（无角色卡）',
    ctx.worldInfo.entries.length ? '## 世界书\n' + ctx.worldInfo.entries.slice(0, 16).map((e) => '- ' + e.comment + '：' + e.content).join('\n') : '',
    '## 分镜\n' + dump(storyboard),
    '## 选帧\n' + dump(picks),
    '## 正文\n' + ctx.targetText,
  ].filter(Boolean).join('\n\n');
  return { system, user };
}

export function buildTagPrompt(cfg, ctx, storyboard, picks, assets, feedback) {
  const examples = ctx.lorebook.map((e) => '### 参考模板：' + e.comment + '（' + e.source + '）\n' + e.content).join('\n\n');
  const system = RULES + `

你现在负责把这些结构化信息合成为 NAI 可以直接吃的 tag 方案。
输出结构（严格）：
{
  "shouldDraw": true,
  "segments": [
    {
      "label": "短标签",
      "scene": "全局场景 tag：画幅/镜头/背景/光照/氛围/质量词之外的场景要素",
      "negative": "场景负向 tag",
      "characters": [
        { "name": "角色名", "name_tag": "英文身份", "base": "外观 tag", "outfit": "服装 tag", "action": "动作/体位 tag", "center": "C3", "uc": "该角色负向 tag" }
      ]
    }
  ]
}
补充约束：
- scene 里不要重复角色外观；characters 里不要重复 scene 已给的背景。
- 每个角色 caption 会独立作为 NAI V4 的 char_caption 生效，因此必须自身完整（外观+服装+动作）。
- center 用 5x5 网格（A-E 列 × 1-5 行）：单人特写 C3；双人并排 B3 与 D3；三人 B3/C3/D3；四人 A3/B4 之类错开。**同图内两个角色的 center 绝不允许相同**，重合是多人崩坏的头号原因。
- 每个 caption 以 "1girl," / "1boy," 开头，紧接外观与服装，最后写动作；角色 caption 里不要再写 1girl count 之外的全局人数。
- 全裸时 caption 不写任何衣物 tag；半脱写 shirt lift / clothes pull / partially undressed；已撕裂写 torn clothes。同一角色只保留一个主要性行为。
- 手部要分左右写到部位：右手揉胸、左手扣穴这类双动作是合法的，必须两句都写（right hand groping her breast, left hand fingering her pussy）；不要用 hands 这种复数含糊词，也不要只写一只手而让另一只凭空消失。
- 若正文明确出现性器官/体液/插入等具体行为，必须在 action 与 scene 里如实写明对应 tag。
- 一张图只画一个时间点；不要把连续动作塞进同一张图。
- segments 数量必须与"选帧"里的 picks 数量完全相同，顺序一一对应，每段画且只画该 pick 对应的那一幕。
- segments 按时间先后排列；后续段落必须延续前面已经发生的衣物剥离、体液、凌乱、红肿等状态（除非正文明确写恢复原样），不要把后段的服装写回开场状态。
- 每段必须遵守分镜给的 pov / framing / focus：
  · pov=first → scene 里加 pov, first-person view，并从画面里**去掉主角自己的脸**（只允许手/腿/阴茎/腹部入画）；
· pov=first 且动作含口交/舔阴/舔乳/乳交（fellatio / deepthroat / oral / cunnilingus / paizuri）时，**被服务的那个人的脸必须入画且看向观者**：scene 加 looking at viewer, eye contact, upper body（要贴脸就再加 face focus, close-up）；禁止写 from behind / headless / faceless / away from viewer / 后脑勺；她的动作 tag 用 fellatio / deepthroat / licking penis / cum in mouth 这类直给词，别只写"低头"；
  · pov=over_shoulder → 加 over the shoulder, pov ；pov=third → 加 third-person view，不加 pov；
  · framing=close-up → 加 close-up；upper body → upper body；full body → full body；wide → wide shot；
  · focus 指定的角色放第一位（characters[0]），只有它会被自动加权，其余角色一律配角待遇。
- 一张图里**最多两个主要人物**。分镜里标为远景/背景的人，在 caption 里只写 blurry background, silhouette 之类，不要给完整外观与动作——给了就等于让 NAI 在画面里加一个人。
- 如果分镜是同一个节拍的两个视角（pov 不同、focus 相同），两段要写出**可见差异**：第三人称给身体关系与脸，第一人称给接触点特写；不要把同一段 caption 抄两遍换个种子。
- 只使用【正文】与"选帧 emphasis"里的信息；若两者冲突，以【正文】为准。`;

  const user = [
    ctx.lorebook.length ? '## 可参考的标签库模板（学习它们的 tag 组织方式与用词，不要照抄内容）\n' + examples : '',
    '## 正文\n' + ctx.targetText,
    '## 分镜\n' + dump(storyboard),
    '## 选帧\n' + dump(picks),
    memoryLines(ctx) ? '## 已记录的角色外貌（base 与 outfit 默认沿用，只有正文明确改变时才改）\n' + memoryLines(ctx) : '',
    '## 角色外观锚点\n' + dump(assets),
    feedback ? '## 上一轮质检意见（必须全部修正）\n' + feedback : '',
    '## 画幅\n' + asArray(picks?.picks).map((pk, idx) => '第 ' + (idx + 1) + ' 段（' + (pk.sceneId || '') + '）：' + (pk.aspect || 'landscape')).join('；'),
  ].filter(Boolean).join('\n\n');
  return { system, user };
}

/**
 * ① 视觉复核：文字自检只能查 tag 内部矛盾，查不出"画歪了"。
 * 这一段拿真实像素去核对人数、外观、服装状态、体位与画面崩坏。
 */
export function buildVlmPrompt(cfg, ctx, segment, emphasis) {
  const system = `你是插画验收员。给你一张已生成的图，以及它本应画的意图，判断这张图能不能用。
只看像素事实，逐项核对：
1. 人数：图里可见几个人？多出来的路人/影子/镜像人物都算错，缺失角色也算错。
2. 身份：每个角色的发色、发型、瞳色、体型、标志物是否与本意图一致（换人了、串味了算错）。
3. 服装状态：本意图要求裸露、半脱、撕裂、湿身时，图里是否对应；还没脱就别画成全裸，反之亦然。
4. 体位与互动：谁在上、谁在下、朝向、手的位置、接触部位是否与本意图一致。
5. 画面完整性：多手多腿、肢体融合、脸部崩坏、身体扭曲、画面被裁掉主体、出现文字水印——任一存在即不可用。
6. 构图：景别与画幅是否符合本意图（要求特写却给了全身，算偏差）。
不要评价题材是否合适，只评价"画得对不对"。动作与裸露以解剖学中性词描述。
只输出 JSON：{verdict, score, people, observed, issues[], instructions}。
verdict 只能是 approve 或 revise；只要存在任何一项实质偏差就必须 revise。instructions 要写成可以直接改 tag 的英文指令。`;
  const user = [
    '## 本意图（正文事实来源）',
    ctx.targetText,
    '## 导演标注的关键元素',
    emphasis || '（无）',
    '## 这张图使用的 tag 方案',
    dump(segment),
    '## 输出',
    '按 schema 返回 JSON。people 写你在像素里真正数到的人数。',
  ].filter(Boolean).join('\n\n');
  return { system, user };
}

export function buildCriticPrompt(cfg, ctx, segmentPlan, emphasis) {
  const system = `你是生图质检员，标准只有一个：画出来的图能不能还原正文这一瞬间。
逐项核对：
1. 人物齐不齐：正文画面里出现的人是否都在 characters 里。
2. 动作对不对：action/体位是否与正文一致，有没有把被动方写成主动方。
3. 服装对不对：正文里已经脱掉/凌乱的衣物，tag 是否还写着穿着。
4. 场景对不对：地点、时间、道具是否与正文一致。
5. tag 卫生：是否有中文残留、重复 tag、互相矛盾 tag、无意义堆砌、超过 70 个。
6. 角色分离：是否把某个角色的外观写进了 scene 或别人的 caption。
7. 手部：每只手是否都写了左右与具体部位；正文写明左手玩奶右手扣穴这类双动作时，两个动作都必须出现在 action 里（漏一只手算实质问题）；出现含糊复数 hands 也算问题。
8. 外观连续性：若给了「已记录的角色外貌」（外观档），同一角色的发色/体型/标志物/衣饰必须与档案一致；只有正文明确写出变化（染发、剪短、换衣、受伤）才允许改，凭空换发型换胸围算实质问题。
只输出 JSON：{verdict, score, issues[], instructions}。
verdict 只能是 approve 或 revise；只要存在任一实质问题就必须 revise。`;
  const user = '## 正文（唯一事实来源）\n' + ctx.targetText
    + '\n\n## 导演标注的关键元素（仅提示，与正文冲突时以正文为准）\n' + (emphasis || '（无）')
    + (memoryLines(ctx) ? '\n\n## 已记录的角色外貌（外观档，第 8 项按这个东西核对）\n' + memoryLines(ctx) : '')
    + '\n\n## 待检 tag 方案\n' + dump(segmentPlan);
  return { system, user };
}
