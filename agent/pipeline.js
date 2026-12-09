// The agent loop: 分镜 → 选帧 → 角色锚点 → tag 合成 → 自检回炉 → 出图

import { buildSceneContext, saveCharSheet } from './context.js';
import { callBrain, callVision } from './llm.js';
import { SCHEMAS, buildStoryboardPrompt, buildFramePrompt, buildAssetsPrompt, buildTagPrompt, buildCriticPrompt, buildVlmPrompt } from './prompts.js';
import { toRBQSegment, drawSegment, renderCard, imageToDataUrl } from './render.js';

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

function clip(text, max) {
  const t = String(text == null ? '' : text);
  return t.length <= max ? t : t.slice(0, max) + '…';
}

function squash(text) {
  return String(text == null ? '' : text).replace(/[\s\u3000]+/g, '').replace(/[，。！？、；：""''「」『』（）()…—\-~～"'.,!?;:]/g, '');
}

// sourceQuote 必须能在这段正文里逐字找到；找不到说明模型把前情当成了本段，直接丢弃。
// 预填 '{' + json_object 组合下，部分模型（实测 gemini 系经中转）会忽略外壳，
// 直接把单幕字段摊平到顶层：{scene, location, characters[], acts[]}。这里把它折回 scenes[]。
function flatEnv(json) {
  const s = json && typeof json.scene === 'object' && json.scene ? json.scene : json;
  return {
    location: String(s?.location || s?.scene || ''),
    time: String(s?.time || ''),
    weather: String(s?.weather || ''),
  };
}

function flatChars(json) {
  return asArray(json.characters).map((c) => ({
    name: String(c?.name || ''),
    role: String(c?.gender || c?.age_appearance || c?.role || ''),
    emotion: asArray(c?.expression).join(', ') || String(c?.emotion || ''),
    action: asArray(c?.state).join(', ') || String(c?.action || ''),
    pose: String(c?.pose || ''),
    facing: String(c?.facing || ''),
    focus: asArray(c?.body).join(', ') || String(c?.appearance || ''),
  })).filter((c) => c.name);
}

// deepseek 常把整段拆成 actions[]（一条动作一幕）而不是 scenes[]。
// 一拍一幕正好就是我们要的分镜粒度，所以按 actions 展开，而不是压成一幕丢掉多图。
function flatToScenes(json, limit) {
  const env = flatEnv(json);
  const chars = flatChars(json);
  const mood = asArray(json.atmosphere).join(', ') || String(json.mood || '');
  const shot = typeof json.camera === 'object' && json.camera ? JSON.stringify(json.camera) : String(json.camera || json.shot || '');
  const acts = asArray(json.actions).length ? asArray(json.actions) : asArray(json.acts);
  const mk = (beats, i) => ({
    id: 'scene-' + (i + 1),
    title: String(json.title || env.location || '场景 ' + (i + 1)),
    beats: String(beats || ''),
    participants: chars,
    environment: env,
    mood,
    shot,
    nudity: '',
    sourceQuote: '',
  });
  if (acts.length > 1) {
    return acts.slice(0, Math.max(1, limit)).map((a, i) => mk(typeof a === 'string' ? a : JSON.stringify(a), i));
  }
  return [mk(acts.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join('；'), 0)];
}

function sceneList(json, limit, log = () => {}) {
  if (Array.isArray(json?.scenes) && json.scenes.length) return json.scenes;
  if (json && (json.characters || json.location || json.scene || json.actions || json.acts)) {
    const list = flatToScenes(json, limit);
    log('模型未给 scenes[]，已按顶层字段摊平成 ' + list.length + ' 幕', 'warn');
    return list;
  }
  return [];
}

/**
 * 漏拍检查：把正文按句切开，逐句看有没有被某个镜头的 coverage / sourceQuote 逐字覆盖。
 * 这是确定性的，不靠模型自觉——它只负责把"这段没安排镜头"这件事指出来。
 */
/** 镜头数 = 按字数估的动作数，夹在 [1, maxSegments] 之间。长文不该被 3 段上限压成 3 张。 */
/**
 * 一幕一张时镜头可能有八九个，全出太贵。首尾必留（开场与收束），
 * 其余按 coverage 信息量从多到少补，最后恢复正文时间顺序。
 */
function pickTargets(list, limit) {
  if (!limit || list.length <= limit) return list;
  const keep = new Set([0, list.length - 1]);
  const scored = list
    .map((seg, i) => ({
      i,
      score: ((seg.coverage || []).length) * 2 + String(seg.beats || seg.quote || '').length / 60,
    }))
    .filter((x) => !keep.has(x.i))
    .sort((a, b) => b.score - a.score || a.i - b.i);
  for (const row of scored) {
    if (keep.size >= limit) break;
    keep.add(row.i);
  }
  return list.filter((_, i) => keep.has(i));
}

function drawShotLimit(cfg, text) {
  const cap = Math.max(1, Number(cfg.maxSegments) || 10);
  const per = Math.max(200, Number(cfg.shotCharsPer) || 700);
  const chars = squash(text || '').length;
  // 下限是「最少几张图」而不是「正文多长」：短正文也要画满 minDrawsPerRun（立绘/空镜/第二视角补位）。
  const floor = Math.min(cap, Math.max(1, Number(cfg.minDrawsPerRun) || 1));
  return Math.min(cap, Math.max(floor, Math.ceil(chars / per)));
}
// 这段正文常常是人设/世界书/剧情推进指令的混合体，不是纯叙事。
// 这些句子永远不该参与漏拍统计，否则补拍会把指令当成剧情去画。
const NON_NARRATIVE = /(系统|提示|用户|指令|要求|输出|字数|推进|场外|设定|规则|格式|JSON|json|【|】|\{\{|\}\}|<|>|^[-*#>]|：$)/;

function splitSentences(text) {
  return String(text || '')
    .split(/[。！？!?\n]+/)
    .map((x) => x.trim())
    .filter((x) => x.length >= 10)
    .filter((x) => (x.match(/[一-龥]/g) || []).length >= 6)
    .filter((x) => !NON_NARRATIVE.test(x));
}

/** 句子是否被某个镜头覆盖：用 8 字滑窗匹配，模型引用半句也算覆盖。 */
function coveredBy(line, haystack) {
  const key = squash(line);
  if (!key) return true;
  if (haystack.includes(key.slice(0, 24))) return true;
  const win = 8;
  for (let i = 0; i + win <= key.length; i += win) {
    if (haystack.includes(key.slice(i, i + win))) return true;
  }
  return haystack.includes(key.slice(-win));
}

function checkCoverage(targetText, scenes) {
  const rows = splitSentences(targetText);
  const quoted = squash(scenes.map((s) => [s.sourceQuote, ...(s.coverage || []), s.beats].filter(Boolean).join(' ')).join(' '));
  const missing = rows.filter((line) => !coveredBy(line, quoted));
  return { missing, total: rows.length, covered: rows.length - missing.length };
}
// 剧情性动作：这类段落里「我」是镜头本体，而不是旁观者，
// 所以不能用「首镜先交代空间」那条规则把它改成第三人称。
const SEXUAL_RE = /(插入|插进|挺入|进入|抽插|抽送|肏|干她|干你|操|骑乘|跨坐|坐在.{0,4}上|口交|含住|吞吐|深喉|舔|吸吮|乳交|颜射|内射|射精|高潮|后入|交合|性交|交媾|肉棒|阴茎|龟头|阳具|花穴|后穴|肛门|乳房|乳尖|精液|爱液|淫水|penetrat|thrust|blowjob|fellatio|deepthroat|paizuri|creampie|insertion|riding|missionary)/i;
// 只有「口/手/骑」这种两个人围着一个人的构图才必须第一人称：
// 第三人称画出来必然是「两个人侧视 + 举着一根悬空的」。
const ORAL_RE = /(口交|含住|吞吐|深喉|舔|吸吮|乳交|blowjob|fellatio|deepthroat|paizuri|licking)/i;
const INSERT_RE = /(插入|插进|挺入|进入|抽插|抽送|肏|干|操|骑乘|跨坐|后入|交合|性交|insertion|penetrat|thrust|riding)/i;

/** 选帧没给 pov 时按动作类型推定：口/插入类镜头默认第一人称（用户口径）。 */
function inferPov(scene, pick) {
  const text = [pick?.emphasis, scene?.beats, scene?.focus].join(' ');
  if (ORAL_RE.test(text) || INSERT_RE.test(text)) return 'first';
  return '';
}

function sceneIndexOf(scenes, id) {
  const idx = scenes.findIndex((s) => String(s.id) === String(id));
  return idx < 0 ? scenes.length : idx;
}

function normalizeStoryboard(json, targetText, limit, log = () => {}) {
  const haystack = squash(targetText);
  const scenes = sceneList(json, limit, log).map((s, i) => ({
    id: String(s?.id || 'scene-' + (i + 1)),
    title: String(s?.title || '场景 ' + (i + 1)),
    beats: String(s?.beats || ''),
    participants: asArray(s?.participants).map((p) => ({
      name: String(p?.name || ''),
      role: String(p?.role || ''),
      emotion: String(p?.emotion || ''),
      action: String(p?.action || ''),
      pose: String(p?.pose || ''),
      facing: String(p?.facing || ''),
      focus: String(p?.focus || ''),
    })).filter((p) => p.name),
    environment: s?.environment && typeof s.environment === 'object' ? s.environment : {},
    mood: String(s?.mood || ''),
    shot: String(s?.shot || ''),
    pov: String(s?.pov || ''),
    focus: String(s?.focus || ''),
    framing: String(s?.framing || ''),
    angle: String(s?.angle || '').trim().toUpperCase().slice(0, 1),
    coverage: asArray(s?.coverage).map((x) => String(x || '')).filter(Boolean),
    nudity: String(s?.nudity || ''),
    sourceQuote: String(s?.sourceQuote || ''),
  })).filter((s) => s.participants.length || s.beats);

  const kept = scenes.filter((s) => !s.sourceQuote || haystack.includes(squash(s.sourceQuote)));
  const dropped = scenes.length - kept.length;
  const usable = kept.length ? kept : scenes;
  if (!usable.length) throw new Error('分镜结果为空，模型没有产出可用场景');
  // 首镜禁主观 POV / 禁侧面：这两条模型口头答应、实际照旧（实测第一镜仍是 E）。
  // 只改 angle 等于没改——出图读的是 pov/framing，三样必须一起改，否则开场就糊在半身侧脸上。
  // 但这条规则是「开场先交代空间」的补丁，不是通用规则：正文只有一段动作、
  // 高潮镜头排在第一个时，强行改成第三人称全景，画面就变成「两个人侧视在搞，我没有身体」。
  const head = usable[0];
  const headIsSexual = head ? SEXUAL_RE.test([head.beats, head.focus, head.title, head.nudity].join(' ')) : false;
  if (head && !headIsSexual && ['A', 'E', 'F'].includes(String(head.angle || ''))) {
    log('首镜改写：' + String(head.angle || '?') + ' → C（「' + head.title + '」改成第三人称全景，开场先交代空间）', 'warn');
    head.angle = 'C';
    head.pov = 'third';
    head.framing = 'wide';
  }
  return { scenes: usable, dropped };
}

function normalizePicks(json, scenes, cfg) {
  const minPicks = Math.max(1, Number(cfg && cfg.minDrawsPerRun) || 1);
  const maxPicks = Math.max(minPicks, Number(cfg && cfg.maxDrawsPerRun) || minPicks);
  const picks = asArray(json?.picks).map((p) => ({
    sceneId: String(p?.sceneId || scenes[0].id),
    reason: String(p?.reason || ''),
    aspect: String(p?.aspect || 'landscape'),
    shot: String(p?.shot || ''),
    characterCount: Number(p?.characterCount) || 0,
    pov: String(p?.pov || ''),
    emphasis: String(p?.emphasis || ''),
  })).filter((p) => scenes.some((s) => s.id === p.sceneId));
  if (!picks.length) {
    picks.push({ sceneId: scenes[0].id, reason: '默认取第一个场景', aspect: 'landscape', shot: scenes[0].shot, characterCount: scenes[0].participants.length, pov: '', emphasis: scenes[0].beats });
  }
  // 张数下限：选帧模型经常只给 2–3 个 pick，导致「一跑只有两张图」。
  // 这里确定性地补到 minDrawsPerRun：先用没被选过的场景，再用同一场景的第二机位（竖构图立绘）。
  let guard = 0;
  while (picks.length < minPicks && scenes.length && guard < 40) {
    guard += 1;
    const used = new Set(picks.map((x) => x.sceneId));
    const fresh = scenes.find((s) => !used.has(s.id));
    const target = fresh || scenes[picks.length % scenes.length];
    const variant = picks.filter((x) => x.sceneId === target.id).length;
    picks.push({
      sceneId: target.id,
      reason: fresh ? '补位：这一幕还没被画过' : '补位：同一幕的第 ' + (variant + 1) + ' 机位',
      aspect: variant ? 'portrait' : 'landscape',
      shot: target.shot || '',
      characterCount: asArray(target.participants).length,
      pov: variant === 1 ? 'first' : (target.pov || 'third'),
      emphasis: target.beats || '',
    });
  }
  // 视角兜底：模型经常不给 pov，走过去只剩空串，出图就按 NAI 自己的手感来。
  for (const p of picks) {
    if (p.pov) continue;
    const scene = scenes.find((s) => String(s.id) === String(p.sceneId));
    p.pov = inferPov(scene, p);
  }
  // 出图顺序 = 正文顺序。以前直接按模型输出顺序画，用户看到「顺序乱飞」
  // （第一张是最后一段的高潮、最后一张才是开场）。这里按 sourceQuote 在 scenes 里的位置稳定排序，
  // 同一场景的多机位保持原始相对顺序（Array.prototype.sort 在现代引擎里是稳定排序）。
  const ordered = picks
    .map((p, i) => ({ p, i }))
    .sort((a, b) => (sceneIndexOf(scenes, a.p.sceneId) - sceneIndexOf(scenes, b.p.sceneId)) || (a.i - b.i))
    .map((x) => x.p);
  return { picks: ordered.slice(0, maxPicks) };
}

/** 机位分布统计：全特写 / 全是同一个视角时，这里会先报出来，而不是等画歪了才发现。 */
function checkShotMix(scenes) {
  const counts = {};
  for (const s of scenes) {
    const key = String(s.angle || '?');
    counts[key] = (counts[key] || 0) + 1;
  }
  const kinds = Object.keys(counts).length;
  const first = scenes[0] && String(scenes[0].angle || '');
  const problems = [];
  if (kinds < 3 && scenes.length >= 5) problems.push('机位只覆盖 ' + kinds + ' 类');
  if (first === 'E') problems.push('第一镜用了侧面');
  if (first === 'A') problems.push('第一镜用了主观POV');
  const povs = scenes.filter((s) => String(s.pov || '') === 'first').length;
  if (scenes.length && povs / scenes.length > 0.4) problems.push('POV 占 ' + Math.round((povs / scenes.length) * 100) + '%');
  return { text: Object.keys(counts).sort().map((k) => k + '×' + counts[k]).join(' '), problems };
}

/**
 * 主角不许被省略：正文写「我/你」在动作里，但 tag 只列了两个女角色 → 画面上主角消失。
 * 这里按分镜的 participants 确定性补回主角条目（外观从锚点/外貌记忆取）。
 */
// 第一人称段里，镜头本体就是主角的身体：NAI 需要一条明确的 cha_caption 才会画出他的躯干，
// 否则它只画「一根悬空的」。所以这里给的是躯干词，人脸交给 head out of frame（POV 本来也看不到自己的头）。
const MALE_BODY_TAGS = 'male focus, muscular male, penis, testicles, male pubic hair, thighs';
const ALIAS_RE = /^(我|你|自己|本人|主角|男主|主人|他|对方)$/;

function ensureProtagonist(plan, storyboard, picks, assets, ctx, log = () => {}) {
  const raw = String((ctx && (ctx.persona || ctx.name1)) || '');
  const personaName = raw.split(/[：:，,]/)[0].trim();
  const anchor = personaName
    ? asArray(assets && assets.characters).find((a) => String(a.name || a.nameTag || '').includes(personaName))
    : null;
  const memo = personaName
    ? asArray(ctx && ctx.charMemory && ctx.charMemory.list).find((m) => String(m.name || '') === personaName)
    : null;
  let added = 0;
  plan.segments.forEach((seg, i) => {
    const pick = picks.picks[i] || picks.picks[picks.picks.length - 1] || {};
    const scene = storyboard.scenes.find((s) => String(s.id) === String(pick.sceneId)) || storyboard.scenes[i];
    const pov = String(pick.pov || seg.pov || (scene && scene.pov) || '').toLowerCase();
    const firstPerson = pov === 'first' || pov === '第一人称' || pov === '主观';
    // 以前只看「participants 里有没有 persona 名字」，而正文写的是「我/你/她」，
    // 名字一个都对不上 → 一张都没补。现在按「这一段是不是他在动」判定：
    // POV 镜头、剧情性动词、参与者里出现「我/你/他」、或者正文点名他，任一条成立就算他在场。
    const text = [scene && scene.beats, pick.emphasis, seg.scene, seg.label, seg.quote].filter(Boolean).join(' ');
    const aliasHit = scene
      ? asArray(scene.participants).some((x) => ALIAS_RE.test(String(x.name || '').trim()))
      : false;
    const named = personaName ? text.includes(personaName) : false;
    const involvesHim = firstPerson || aliasHit || named || SEXUAL_RE.test(text);
    if (!involvesHim) return;
    const existing = seg.characters.find((c) => personaName && String(c.name || '').includes(personaName));
    if (existing) {
      // 主角已经在 tag 里时也要补解剖词：角色卡通常只写「黑发/束发/年轻」，
      // 没有 male focus / penis，NAI 就只画对面的人，画面里「没有我」。
      if (!firstPerson) return;
      existing.base = dedupeList([existing.base, MALE_BODY_TAGS, 'head out of frame']);
      existing.action = dedupeList([existing.action, 'pov, own hands in frame']);
      existing.center = existing.center || { x: 0.5, y: 0.86 };
      if (seg.scene && /third-person|第三人称/i.test(seg.scene)) {
        seg.scene = String(seg.scene).replace(/\bthird-person view\b|第三人称/g, '').replace(/,\s*,/g, ',').replace(/^,\s*|,\s*$/g, '');
      }
      added += 1;
      return;
    }
    const anchorBase = anchor ? [anchor.nameTag, anchor.hair, anchor.eyes, anchor.body].filter(Boolean).join(', ') : '';
    const memoBase = memo ? String(memo.baseTags || '') : '';
    const extraBase = firstPerson ? MALE_BODY_TAGS + ', head out of frame' : MALE_BODY_TAGS;
    const action = firstPerson ? 'pov, own hands in frame, holding' : 'in frame, interacting';
    seg.characters.push({
      name: personaName || '我',
      name_tag: (anchor && (anchor.nameTag || anchor.name_tag)) || '',
      base: dedupeList([anchorBase, memoBase, extraBase]),
      outfit: firstPerson ? '' : String((anchor && anchor.outfit) || (memo && memo.outfit) || ''),
      action,
      center: firstPerson ? { x: 0.5, y: 0.86 } : null,
      uc: '',
      main: false,
    });
    // 视角词只由 shotTags 统一给，但段里自己写"第三人称"会与第一人称打架，这里先剥掉。
    if (firstPerson && seg.scene && /third-person|第三人称/i.test(seg.scene)) {
      seg.scene = String(seg.scene).replace(/\bthird-person view\b|第三人称/g, '').replace(/,\s*,/g, ',').replace(/^,\s*|,\s*$/g, '');
    }
    added += 1;
  });
  if (added) log('补回主角：' + added + ' 张（' + (personaName || '我') + ' 在这一段参与动作，但 tag 里没列他）', 'warn');
  return added;
}

/** 选帧定的视角要落到段上：tag 模型经常不写 pov，出图就只能吃默认值。 */
function applyPicksPov(plan, picks) {
  let n = 0;
  plan.segments.forEach((seg, i) => {
    const pick = picks.picks[i];
    if (!pick) return;
    if (!seg.pov && pick.pov) { seg.pov = pick.pov; n += 1; }
    if (!seg.framing && pick.shot) seg.framing = String(pick.shot);
  });
  return n;
}

/** 逗号拼接 + 去重（保留顺序）。 */
function dedupeList(list) {
  const seen = new Set();
  const out = [];
  for (const chunk of list) {
    for (const tag of String(chunk || '').split(',')) {
      const t = tag.trim();
      if (!t) continue;
      const key = t.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(t);
    }
  }
  return out.join(', ');
}

/**
 * 第一人称口/手镜头：两个人都在镜头外两侧，
 * 模型给的坐标经常把她们排成"并排站着的侧面像"，于是画面成了两人侧视举着一根。
 * 这里强制左右下角，各自面对镜头。
 */
function layoutFirstPerson(plan, picks) {
  let fixed = 0;
  plan.segments.forEach((seg, i) => {
    const pick = picks.picks[i] || {};
    const pov = String(pick.pov || seg.pov || '').toLowerCase();
    if (pov !== 'first' && pov !== '第一人称' && pov !== '主观') return;
    const women = asArray(seg.characters).filter((c) => !/1boy|male focus/i.test(String(c.base || '')));
    if (women.length === 2) {
      women[0].center = 'B4';
      women[1].center = 'D4';
      fixed += 1;
    }
    if (!seg.framing) seg.framing = 'close-up';
  });
  return fixed;
}

function normalizePlan(json) {
  const segments = asArray(json?.segments).map((s, i) => ({
    label: String(s?.label || 'segment-' + (i + 1)),
    scene: String(s?.scene || ''),
    negative: String(s?.negative || ''),
    characters: asArray(s?.characters).map((c) => ({
      name: String(c?.name || c?.name_tag || ''),
      name_tag: String(c?.name_tag || ''),
      base: String(c?.base || ''),
      outfit: String(c?.outfit || ''),
      action: String(c?.action || ''),
      center: c?.center,
      uc: String(c?.uc || ''),
    })).filter((c) => c.name || c.base),
  })).filter((s) => s.scene || s.characters.length);
  if (!segments.length) throw new Error('tag 合成结果为空');
  return { shouldDraw: json?.shouldDraw !== false, segments };
}

/**
 * tag 合成经常「少给段」：明明 picks 有 8 个，模型只回 3 段（输出长度/惰性）。
 * 以前的对齐逻辑直接用 picks[i] 配 segments[i]，于是 3 段对应的是**最前面 3 个镜头**，
 * 后半段正文一张没画——用户看到的「后两张跟内容差别很大」就是这么来的。
 * 这里做确定性补齐：缺的镜头再单独要一次，最多补一次，补不到就照实说。
 */
async function topUpPlan(cfg, ctx, storyboard, picks, assets, plan, log) {
  const all = asArray(picks?.picks);
  const cap = Math.max(1, Number(cfg.maxDrawsPerRun) || all.length);
  const want = Math.min(all.length, cap);
  if (!want || plan.segments.length >= want) return plan;
  const missing = all.slice(plan.segments.length);
  const ids = new Set(missing.map((p) => String(p.sceneId || '')));
  const scenes = storyboard.scenes.filter((s) => ids.has(String(s.id || '')));
  if (!scenes.length) return plan;
  log('tag 合成只给了 ' + plan.segments.length + ' 段，还差 ' + missing.length + ' 段，单独补一轮', 'warn');
  try {
    const prompt = buildTagPrompt(cfg, ctx, { scenes }, { picks: missing }, assets,
      '上一轮段数不够。这一轮**必须**逐段输出 ' + missing.length + ' 段，与本次 picks 一一对应，一段都不能少。');
    const extra = normalizePlan(await callBrain(cfg, 4, prompt.system, prompt.user, SCHEMAS.segment, log));
    plan.segments = plan.segments.concat(extra.segments).slice(0, cap);
    log('补段后共 ' + plan.segments.length + ' 段');
  } catch (e) {
    log('补段失败（按已有段出图）：' + (e && e.message ? e.message : e), 'warn');
  }
  return plan;
}

/**
 * 段里没有角色 = 把构图权交给 NAI，它会自己塞人（这次塞了个兽耳路人）。
 * 分镜里明明写了参与者，说明是 tag 模型漏了——按锚点补回来，别让画面空着。
 */
function ensureCharacters(plan, storyboard, picks, assets, log) {
  const pool = asArray(assets?.characters);
  if (!pool.length) return 0;
  let added = 0;
  plan.segments.forEach((seg, i) => {
    if (asArray(seg.characters).length) return;
    const pick = picks.picks[i] || {};
    const scene = storyboard.scenes.find((s) => String(s.id) === String(pick.sceneId)) || storyboard.scenes[i] || {};
    const names = asArray(scene.participants).map((p) => String(p.name || '')).filter(Boolean);
    const picked = names
      .map((n) => pool.find((a) => String(a.name || a.nameTag || '').includes(n) || n.includes(String(a.name || ''))))
      .filter(Boolean);
    const list = picked.length ? picked : [];
    if (!list.length) return;
    seg.characters = list.map((a, ci) => ({
      name: String(a.name || a.nameTag || ''),
      name_tag: String(a.nameTag || ''),
      base: [a.nameTag, a.hair, a.eyes, a.body, a.accessories].filter(Boolean).join(', '),
      outfit: String(a.outfit || ''),
      action: '',
      center: ['C3', 'B3', 'D3', 'A3', 'E3'][ci] || 'C3',
      uc: '',
    })).filter((c) => c.base || c.outfit);
    if (seg.characters.length) added++;
  });
  if (added) log('补角色：' + added + ' 段没有角色（空镜会被塞路人），已按锚点补上');
  return added;
}

/**
 * ② 权重自动配权需要知道"这一帧谁才是主角"：分镜里的 focus 字段 + 选帧的 emphasis
 * 就是导演给的答案，交给代码判定，不让 tag 模型自己拍脑袋决定谁被加强。
 */
function annotateMain(plan, storyboard, picks) {
  plan.segments.forEach((seg, index) => {
    const pick = picks.picks[index] || picks.picks[picks.picks.length - 1] || {};
    const scene = storyboard.scenes.find((s) => s.id === pick.sceneId);
    const emphasis = String(pick.emphasis || '');
    const focused = new Set();
    if (scene && scene.focus) focused.add(String(scene.focus));
    for (const p of asArray(scene?.participants)) {
      if (p.focus || /主角|主体|主动方|受方|施|被/.test(String(p.role || ''))) focused.add(p.name);
    }
    seg.characters.forEach((c, ci) => {
      c.main = focused.has(c.name) || (emphasis && c.name && emphasis.includes(c.name))
        || (ci === 0 && focused.size === 0);
    });
    if (!seg.characters.some((c) => c.main) && seg.characters.length) seg.characters[0].main = true;
  });
  return plan;
}

/**
 * 段落模式：完全照 RBQ 智能触发的原始逻辑——正文按行/段切开，每段独立写 tag、各出一张。
 * 与「分镜模式」的差别是它不做跨段归纳，所以画面严格跟随段落，不会把后文才发生的事画进前一张。
 */
const JUNK_LINE = /^(<|#|\||\*\*|\[|\{|>|-\s|\d+[.、)]\s)/;

function isNarrativeLine(line) {
  if (line.length < 12) return false;
  if (JUNK_LINE.test(line)) return false;
  if (/[<>]/.test(line)) return false;              // 夹带 HTML / 标签
  const ascii = (line.match(/[A-Za-z0-9_]/g) || []).length / line.length;
  if (ascii > 0.45) return false;                   // 英文 / 代码 / JSON 片段
  return true;
}

function paragraphScenes(text, limit) {
  const units = String(text || '').split(/\n+/).map((line) => line.trim()).filter(isNarrativeLine);
  const rows = units.length ? units : [String(text || '')];
  const max = Math.max(1, Number(limit) || 3);
  const per = Math.ceil(rows.length / max);
  const groups = [];
  for (let i = 0; i < rows.length; i += per) groups.push(rows.slice(i, i + per).join('\n'));
  return groups.slice(0, max).map((group, index) => ({
    id: 'p' + (index + 1),
    title: group.slice(0, 18).replace(/\s+/g, ' '),
    beats: group.slice(0, 260),
    participants: [],
    environment: '',
    mood: '',
    shot: 'medium shot',
    sourceQuote: group.slice(0, 40),
  }));
}

/**
 * tag 模型经常只给动作、把外观字段留空（base/outfit 空 → 出图人物没发色没衣服，
 * 看着就像和正文无关）。这里用角色锚点与外貌记忆把空字段补齐，属于确定性兜底。
 */
function enrichBases(plan, assets, ctx) {
  const anchors = new Map();
  for (const a of asArray(assets && assets.characters)) {
    const key = String(a.name || a.nameTag || a.name_tag || '');
    if (key) anchors.set(key, a);
  }
  const memory = new Map();
  for (const m of asArray(ctx && ctx.charMemory && ctx.charMemory.list)) {
    if (m && m.name) memory.set(String(m.name), m);
  }
  let filled = 0;
  for (const seg of plan.segments) {
    for (const c of seg.characters) {
      const a = anchors.get(String(c.name || '')) || anchors.get(String(c.name_tag || '')) || null;
      const m = memory.get(String(c.name || '')) || null;
      if (!c.base) {
        // 锚点表的字段是 hair/eyes/body/accessories/signatureTags，不是 base；
        // 直接按顺序拼成 NAI 吃的 base，缺哪段就跳过哪段。
        const parts = a ? [a.nameTag, a.hair, a.eyes, a.body, a.accessories].filter(Boolean) : [];
        const base = parts.length ? parts.join(', ') : ((m && m.baseTags) || '');
        if (base) { c.base = String(base); filled += 1; }
      }
      if (!c.outfit) {
        const outfit = (a && a.outfit) || (m && m.outfit) || '';
        if (outfit) c.outfit = String(outfit);
      }
      if (!c.name_tag && a && (a.nameTag || a.name_tag)) c.name_tag = String(a.nameTag || a.name_tag);
    }
  }
  return filled;
}
/**
 * 单段重写：卡片上的「重画」走这里。
 * 复用第 5 段 tag 合成的 prompt，只喂这一张卡所在的那段正文 + 角色锚点，
 * 于是画面会跟着正文重新判断，而不是把上一轮的 prompt 再画一遍。
 */
export async function retagSegment(cfg, messageId, seg, log = () => {}) {
  if (!seg) return null;
  const ctx = await buildSceneContext(cfg, messageId, (m) => log(m));
  const full = String(ctx.targetText || '');
  const needle = squash(seg.quote || '');
  let paragraph = '';
  if (needle) {
    // 按空行/换行切段，找包含 quote 的那一段（quote 可能只是段落的一小截）
    const blocks = full.split(/\n+/).map((x) => x.trim()).filter(Boolean);
    paragraph = blocks.find((b) => squash(b).includes(needle)) || '';
    if (!paragraph) {
      const at = squash(full).indexOf(needle);
      if (at >= 0) paragraph = full.slice(Math.max(0, at - 120), at + needle.length + 120);
    }
  }
  if (!paragraph) paragraph = full.slice(-800);
  const chars = Array.isArray(seg.characters) ? seg.characters : [];
  const one = {
    id: 'redo1',
    title: String(seg.label || '重画'),
    beats: paragraph.slice(0, 420),
    participants: chars.map((c) => ({ name: c.name, role: '主角', focus: true })),
    environment: '',
    mood: '',
    shot: '',
    // 视角必须带进来：不带的话重写出来的段 pov 为空，shotTags 什么都不加，
    // 模型就按正文自己瞎挑——这就是「重写之后口交变第三人称」的根因。
    pov: String(seg.pov || ''),
    framing: String(seg.framing || ''),
    focus: String(seg.focus || ''),
    sourceQuote: paragraph.slice(0, 40),
  };
  const storyboard = { scenes: [one] };
  const picks = { picks: [{ sceneId: 'redo1', emphasis: String(seg.label || ''), aspect: String(seg.aspect || 'landscape'), pov: String(seg.pov || '') }] };
  const assets = { characters: chars.map((c) => ({ name: c.name, name_tag: c.name_tag || '', base: c.base || '' })) };
  const tagPrompt = buildTagPrompt(cfg, ctx, storyboard, picks, assets, '');
  const plan = normalizePlan(await callBrain(cfg, 4, tagPrompt.system, tagPrompt.user, SCHEMAS.segment, log));
  enrichBases(plan, assets, ctx);
  const fresh = plan.segments[0];
  if (!fresh) return null;
  // 单段重写常丢掉外观字段（模型只回名字 + 动作）：用原卡的角色资料补齐，
  // 否则重画出来的人物没发色没服装，看起来就像和文段无关。
  const byName = new Map(chars.map((c) => [String(c.name || ''), c]));
  fresh.characters = (fresh.characters || []).map((c) => {
    const old = byName.get(String(c.name || ''));
    if (!old) return c;
    return {
      ...c,
      base: c.base || old.base || '',
      outfit: c.outfit || old.outfit || '',
      action: c.action || old.action || '',
      uc: c.uc || old.uc || '',
      center: c.center || old.center || undefined,
    };
  });
  const out = toRBQSegment(cfg, {
    ...fresh,
    quote: one.sourceQuote,
    aspect: picks.picks[0].aspect,
    // 模型不会返回 pov（它只回 tag），视角一律沿用原卡，不允许重写时被改掉。
    pov: String(seg.pov || ''),
    framing: String(seg.framing || ''),
    focus: String(seg.focus || ''),
  });
  log('单段重写：' + out.scene.slice(0, 60) + (out.characters.length ? ' / ' + out.characters.map((c) => c.name).join(', ') : ' / 无角色'));
  return out;
}
export async function runAgentDraw(options) {
  const { cfg, messageId, log = () => {}, onProgress = () => {}, dryRun = false, shouldStop = null } = options;
  const trace = { startedAt: Date.now(), rounds: [] };
  // 阶段边界检查「用户点了中止」：一个阶段内部是单次 HTTP，掐不断，但下一阶段不再出发。
  const halt = () => {
    if (shouldStop && shouldStop()) throw new Error('已中止（用户取消）');
  };

  onProgress('1/6 收集上下文');
  const ctx = await buildSceneContext(cfg, messageId, (m, lvl) => log(m, lvl));
  log('上下文：' + ctx.messages.length + ' 条消息 / ' + ctx.cards.length + ' 张角色卡 / '
    + ctx.worldInfo.entries.length + ' 条世界书 / ' + ctx.lorebook.length + ' 条标签模板');
  halt();

  const paragraphMode = String(cfg.pickMode || 'scenes') === 'paragraphs';
  let storyboard;
  let picks;
  if (paragraphMode) {
    onProgress('2/6 段落切分（RBQ 兼容模式）');
    storyboard = { scenes: paragraphScenes(ctx.targetText, cfg.maxSegments) };
    picks = { picks: storyboard.scenes.map((sc) => ({ sceneId: sc.id, emphasis: '', aspect: 'landscape' })) };
    trace.rounds.push({ stage: 'paragraphs', out: storyboard });
    log('段落模式：正文切成 ' + storyboard.scenes.length + ' 段，每段独立出图（不做跨段归纳）');
  } else {
    const shotLimit = drawShotLimit(cfg, ctx.targetText);
    onProgress('2/6 分镜拆解（镜头 ≤' + shotLimit + '）');
    const storyboardPrompt = buildStoryboardPrompt(ctx, null, shotLimit, Number(cfg.minDrawsPerRun) || 0);
    const storyboardRaw = await callBrain(cfg, 1, storyboardPrompt.system, storyboardPrompt.user, SCHEMAS.storyboard, log);
    storyboard = normalizeStoryboard(storyboardRaw, ctx.targetText, shotLimit, log);
    trace.rounds.push({ stage: 'storyboard', out: storyboard });
    log('分镜：' + storyboard.scenes.map((sc) => (sc.focus ? sc.focus + '@' : '') + sc.title).join(' / ')
      + (storyboard.dropped ? '（丢弃 ' + storyboard.dropped + ' 个不在本段正文中的场景）' : ''));
    const mix = checkShotMix(storyboard.scenes);
    log('机位分布：' + mix.text + (mix.problems.length ? '（' + mix.problems.join('；') + '）' : ''), mix.problems.length ? 'warn' : 'info');

    // 漏拍检查：分镜模型最常犯的错不是画错，而是漏掉半段动作（于是几个动作挤进一张图）。
    let cover = checkCoverage(ctx.targetText, storyboard.scenes);
    log('镜头覆盖：' + cover.covered + '/' + cover.total + ' 句'
      + (cover.missing.length ? '，漏拍 ' + cover.missing.length + ' 句' : ''));
    const missingRatio = cover.total ? cover.missing.length / cover.total : 0;
    const worthRetry = cover.missing.length >= 2 && missingRatio >= 0.35;
    if (worthRetry && cfg.autoCoverRetry) {
      onProgress('2/6 补拍分镜（漏 ' + cover.missing.length + ' 句）');
      log('补拍：' + cover.missing.slice(0, 3).map((x) => clip(x, 26)).join(' / '), 'warn');
      try {
        const gapPrompt = buildStoryboardPrompt(ctx, cover.missing, Math.min(shotLimit + 2, Math.max(2, Number(cfg.maxSegments) || 10)), Number(cfg.minDrawsPerRun) || 0);
        const gapRaw = await callBrain(cfg, 1, gapPrompt.system, gapPrompt.user, SCHEMAS.storyboard, log);
        const merged = normalizeStoryboard(gapRaw, ctx.targetText, Math.min(shotLimit + 2, Math.max(2, Number(cfg.maxSegments) || 6)), log);
        // 择优标准是「覆盖到多少句正文」，不是「出了多少个镜头」：
        // 实测 8 镜 39/106 → 补拍合并成 10 镜反而掉到 21/106，镜头变多但画的东西更少。
        const mergedCover = checkCoverage(ctx.targetText, merged.scenes);
        if (mergedCover.covered > cover.covered) {
          storyboard = merged;
          cover = mergedCover;
          log('补拍后覆盖：' + cover.covered + '/' + cover.total + ' 句 / ' + storyboard.scenes.length + ' 个镜头');
        } else {
          log('补拍没提升覆盖（' + mergedCover.covered + ' ≤ ' + cover.covered + ' 句），保留原分镜', 'warn');
        }
      } catch (e) {
        log('补拍失败（忽略）：' + (e && e.message ? e.message : e), 'warn');
      }
    }

    halt();
  onProgress('3/6 选帧与构图');
    const framePrompt = buildFramePrompt(cfg, ctx, storyboard);
    const picksRaw = await callBrain(cfg, 2, framePrompt.system, framePrompt.user, SCHEMAS.frame, log);
    picks = normalizePicks(picksRaw, storyboard.scenes, cfg);
    trace.rounds.push({ stage: 'frame', out: picks });
    log('选帧：' + picks.picks.map((p) => p.sceneId + '(' + p.aspect + ')').join(', '));
  }

  halt();
  onProgress('4/6 角色外观锚点');
  const assetsPrompt = buildAssetsPrompt(ctx, storyboard, picks);
  const assets = await callBrain(cfg, 3, assetsPrompt.system, assetsPrompt.user, SCHEMAS.assets, log);
  trace.rounds.push({ stage: 'assets', out: assets });
  log('角色锚点：' + asArray(assets?.characters).map((c) => c?.name || c?.nameTag).filter(Boolean).join(' / '));

  halt();
  onProgress('5/6 tag 合成 + 自检');
  let feedback = '';
  let plan = null;
  let critic = null;
  const maxRounds = Math.max(0, Number(cfg.criticRounds) || 0);
  for (let round = 0; round <= maxRounds; round++) {
    const tagPrompt = buildTagPrompt(cfg, ctx, storyboard, picks, assets, feedback);
    plan = normalizePlan(await callBrain(cfg, 4, tagPrompt.system, tagPrompt.user, SCHEMAS.segment, log));
    const filled = enrichBases(plan, assets, ctx);
    if (filled) log('补齐外观：' + filled + ' 个角色（tag 模型漏了 base，用锚点/记忆填）');
    trace.rounds.push({ stage: 'tags', round, out: plan });

    if (round === maxRounds) break;
    const emphasis = picks.picks.map((p) => p.sceneId + '：' + p.emphasis).join('\n');
    const criticPrompt = buildCriticPrompt(cfg, ctx, plan, emphasis);
    critic = await callBrain(cfg, 5, criticPrompt.system, criticPrompt.user, SCHEMAS.critic, log);
    trace.rounds.push({ stage: 'critic', round, out: critic });
    const verdict = String(critic?.verdict || '').toLowerCase();
    log('质检第 ' + (round + 1) + ' 轮：' + verdict + ' / ' + (critic?.score ?? '?') + ' 分'
      + (asArray(critic?.issues).length ? ' — ' + asArray(critic.issues).slice(0, 3).join('；') : ''));
    if (verdict === 'approve') break;
    feedback = ['评分：' + (critic?.score ?? '?'), '问题：' + asArray(critic?.issues).join('；'), '修改指令：' + String(critic?.instructions || '')].join('\n');
  }

  plan = await topUpPlan(cfg, ctx, storyboard, picks, assets, plan, log);
  ensureCharacters(plan, storyboard, picks, assets, log);
  annotateMain(plan, storyboard, picks);
  const povFilled = applyPicksPov(plan, picks);
  if (povFilled) log('视角落段：' + povFilled + ' 段（选帧给了 pov，tag 没写）');
  ensureProtagonist(plan, storyboard, picks, assets, ctx, log);
  const laid = layoutFirstPerson(plan, picks);
  if (laid) log('POV 布局：' + laid + ' 张（双人口/手镜头改成左右两角，避免侧视并排）');
  // 外观档：把这一轮定下来的发色/体型/服装按聊天存下来，下次同一角色直接沿用，不必每章重猜。
  await saveCharSheet(cfg, ctx, assets, plan, log);
  trace.plan = plan;
  trace.critic = critic;

  // 只出一张的误会要先在日志里杀掉：dry-run 也要说清这次会画几张。
  log('本次计划出图 ' + plan.segments.length + ' 张（入选镜头 ' + plan.segments.length + '，上限 ' + (Number(cfg.maxDrawsPerRun) || 0) + '）');
  if (dryRun) {
    onProgress('dry-run：跳过出图');
    // 只规划时把最终会发给 NAI 的 segment 一并回传：centers/caption 是多人崩坏的现场，
    // 不带出来就只能靠猜。
    const preview = plan.segments.map((s, i) => {
      const pick = picks.picks[i] || picks.picks[picks.picks.length - 1] || null;
      const scene = pick ? storyboard.scenes.find((x) => x.id === pick.sceneId) : null;
      return toRBQSegment(cfg, { ...s, quote: (scene && scene.sourceQuote) || '', aspect: (pick && pick.aspect) || 'landscape' });
    });
    return { ok: true, dryRun: true, ctx, storyboard, picks, assets, plan, critic, preview, trace };
  }

  // 每一幕各自带 location（sourceQuote）与画幅：卡要插回正文对应位置，竖构图给单人特写。
  const decorated = plan.segments.map((segment, index) => {
    const pick = picks.picks[index] || picks.picks[picks.picks.length - 1] || null;
    const scene = pick ? storyboard.scenes.find((s) => s.id === pick.sceneId) : null;
    return {
      ...segment,
      quote: String((scene && scene.sourceQuote) || ""),
      aspect: String((pick && pick.aspect) || "landscape"),
      pov: String((scene && scene.pov) || (pick && pick.pov) || ""),
      framing: String((scene && scene.framing) || ""),
      focus: String((scene && scene.focus) || ""),
    };
  });
  // 段落模式下一段只能配一个 segment：模型多写的那几段直接丢，否则卡片会配错段落。
  const aligned = storyboard.scenes.length && decorated.length > storyboard.scenes.length
    ? decorated.slice(0, storyboard.scenes.length)
    : decorated;
  // 一张图对应一个入选镜头：这里不再有「只画一张」的分支。
  // 以前 cfg.drawAllSegments 为 false 时会把 10 个镜头砍成 imagesPerRun（默认 1），
  // 用户看到的就是「明明分了镜，只出一张」。
  const targets = pickTargets(aligned, Number(cfg.maxDrawsPerRun) || 0);
  if (targets.length !== plan.segments.length) {
    log('实际出图 ' + targets.length + ' 张（段落对齐后从 ' + plan.segments.length + ' 段收敛）');
  }
  const draws = [];
  const vlmRounds = cfg.vlmReview ? Math.max(0, Number(cfg.vlmRounds) || 0) : 0;

  for (let i = 0; i < targets.length; i++) {
    halt();
    const label = (i + 1) + '/' + targets.length;
    let seg = toRBQSegment(cfg, targets[i]);
    onProgress('6/6 出图 ' + label + '：' + seg.scene.slice(0, 40));
    log('出图 prompt：' + seg.scene + (seg.characters.length > 1 ? ' / ' + seg.characters.map((c) => (c.main ? '*' : '') + c.name).join(', ') : ''));
    try {
      let result = await drawSegment(cfg, ctx.messageId, seg, (p) => {
        if (p) onProgress('6/6 出图 ' + label + '：' + p);
      });
      log('出图完成 ' + Math.round((result.durationMs || 0) / 100) / 10 + 's / seed ' + result.seed);

      // ① 视觉复核（开关）：拿真实像素验，不合格就把问题丢回 tag 合成再画一次。
      let review = null;
      for (let round = 0; round < vlmRounds; round++) {
        let dataUrl = '';
        try {
          dataUrl = await imageToDataUrl(result);
          if (!dataUrl) {
            log('视觉复核跳过：拿不到图片字节', 'warn');
            break;
          }
          onProgress('6/6 视觉复核 ' + label + '（第 ' + (round + 1) + ' 次）');
          const vlmPrompt = buildVlmPrompt(cfg, ctx, targets[i], picks.picks[i]?.emphasis || '');
          review = await callVision(cfg, vlmPrompt.system, vlmPrompt.user, dataUrl, SCHEMAS.vlm, log);
          const issues = asArray(review?.issues);
          log('视觉复核：' + String(review?.verdict || '?') + ' / ' + (review?.score ?? '?') + ' 分 / 可见 '
            + (review?.people ?? '?') + ' 人' + (issues.length ? ' — ' + issues.slice(0, 3).join('；') : ''));
          if (String(review?.verdict || '').toLowerCase() === 'approve') break;
          if (!issues.length) break;

          const fb = [
            '评分：' + (review?.score ?? '?'),
            '画出来的样子：' + String(review?.observed || '（未描述）'),
            '可见问题：' + issues.join('；'),
            '修改指令：' + String(review?.instructions || ''),
          ].join('\n');
          const rePrompt = buildTagPrompt(cfg, ctx, storyboard, picks, assets, fb);
          const replanned = normalizePlan(await callBrain(cfg, 4, rePrompt.system, rePrompt.user, SCHEMAS.segment, log));
          const next = replanned.segments[i] || replanned.segments[0];
          if (!next) break;
          // 回炉重写常常只返新的 scene/negative，把 characters 丢掉；角色锚点是上一轮
          // 花了几万 token 才定下来的（发型/胸围/衣饰），丢了就等于重画一张陌生人。
          if (!asArray(next.characters).length) next.characters = targets[i].characters;
          if (!String(next.negative || '').trim()) next.negative = targets[i].negative;
          if (!String(next.quote || '').trim()) next.quote = targets[i].quote;
          if (!String(next.aspect || '').trim()) next.aspect = targets[i].aspect;
          next.main = true;
          annotateMain({ segments: [next] }, storyboard, { picks: [picks.picks[i] || picks.picks[0] || {}] });
          targets[i] = next;
          seg = toRBQSegment(cfg, next);
          onProgress('6/6 视觉复核回炉出图 ' + label + '：' + seg.scene.slice(0, 40));
          log('视觉复核回炉，重画 prompt：' + seg.scene);
          result = await drawSegment(cfg, ctx.messageId, seg, (p) => {
            if (p) onProgress('6/6 回炉出图 ' + label + '：' + p);
          });
          log('回炉出图完成 ' + Math.round((result.durationMs || 0) / 100) / 10 + 's / seed ' + result.seed);
        } catch (err) {
          log('视觉复核失败（不阻塞出图）：' + err.message, 'warn');
          break;
        }
      }

      const card = await renderCard(cfg, ctx.messageId, seg, result);
      draws.push({ ok: true, result, segment: seg, card: !!card, review });
      log('出图完成 ' + Math.round((result.durationMs || 0) / 100) / 10 + 's / seed ' + result.seed
        + (card ? '，已插入内联卡片' : '，内联卡片插入失败'));
    } catch (err) {
      draws.push({ ok: false, error: err.message, segment: seg });
      log('出图失败：' + err.message, 'error');
    }
  }
  trace.draws = draws;
  trace.finishedAt = Date.now();
  return { ok: draws.some((d) => d.ok), ctx, storyboard, picks, assets, plan, critic, draws, trace };
}
