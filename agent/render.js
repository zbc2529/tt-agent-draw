// Stage 7: hand a finished segment to the image engine (内建 NAI 直连，RBQ 作为可选回落)
// and render the result into the chat message as an inline card.

import { getRBQ, loadST } from './env.js';
import { nativeDraw } from './native.js';
import { getImage, deleteImage } from './store.js';
import { applyArtist } from './presets.js';

/** 出图引擎：'native' = 本扩展直连 NAI；'rbq' = 交给 SillyTavern-RBQ-Draw。 */
export function engineOf(cfg) {
  const value = String((cfg && cfg.engine) || 'native').toLowerCase();
  return value === 'rbq' ? 'rbq' : 'native';
}

/** NAI ignores A1111-style 1.2::tag:: weights; rewrite them as brace emphasis. */
export function normalizeEmphasis(text) {
  let s = String(text == null ? '' : text);
  // 画师串里大量出现 -3::artist collaboration:: / 1.5::namaonpa:: 这种 A1111 权重，
  // tag 本身还可能带冒号（artist:ronna），所以这里用 [\s\S]*? 而非 [^:]+?。
  s = s.replace(/(-?\d+(?:\.\d+)?)::([\s\S]*?)::/g, (all, weight, tag) => {
    const w = Number(weight);
    const body = tag.trim();
    if (!body) return '';
    // NAI 的支持面只有花括号（增强）与方括号（削弱），没有数字权重；
    // 负数权重（画师串常用来"压掉某画风"）必须转成方括号，否则会被当成普通词画进去。
    // 一个权重组里可能塞了多个 tag（0.8::wolrero, artist:ronna::），
    // NAI 仍按逗号切分，所以必须逐个包，否则括号会跨逗号断掉。
    const parts = body.split(',').map((x) => x.trim()).filter(Boolean);
    return parts.map((t) => {
      if (w < 0) {
        const n = Math.min(3, Math.max(1, Math.round(Math.abs(w))));
        return '['.repeat(n) + t + ']'.repeat(n);
      }
      return w >= 1.3 ? '{{' + t + '}}' : '{' + t + '}';
    }).join(', ');
  });
  s = s.replace(/::([^:]+?)::/g, (all, tag) => {
    const body = tag.trim();
    return body ? '{' + body + '}' : '';
  });
  return s;
}

export function dedupeTags(text, limit = 80) {
  const seen = new Set();
  const out = [];
  for (const piece of normalizeEmphasis(text).split(',')) {
    const tag = piece.trim().replace(/\s+/g, ' ');
    if (!tag) continue;
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(tag);
    if (out.length >= limit) break;
  }
  return out.join(', ');
}

const QUALITY_WORDS = /^(best quality|amazing quality|very aesthetic|absurdres|highres|high quality|masterpiece|latest|newest)$/i;
const ANATOMY_RE = /(hair|bangs|ponytail|twin ?tails?|braid|eyes?|iris|skin|breasts?|nipples?|areola|thighs?|waist|hips?|stomach|abs|collar ?bone|tattoo|scar|freckles?|horns?|ears?|tail|wings?|muscle)/i;
const ACTION_RE = /(hand|hands|finger|fingers|holding|grip|grabbing|straddling|kneeling|sitting|lying|on back|on side|all fours|cowgirl|missionary|fellatio|cunnilingus|paizuri|handjob|riding|spread|bent|arch|leaning|embracing|hugging|kissing|licking|sucking|penetrat|insertion|thrust|climaxing)/i;
// 白色/浅色衣料在浅色背景上最容易被 NAI 画成"没有衣服"，主角的衣服词也给一层加权，
// 让模型把衣料当成主体画出来（配角不加，避免整幅图全是高权重的衣服）。
const OUTFIT_RE = /(robe|dress|hanfu|kimono|qipao|cheongsam|skirt|shirt|clothing|clothes|outfit|garment|silk)/i;

function stripBrace(tag) {
  return String(tag == null ? '' : tag).replace(/^\{+/, '').replace(/\}+$/, '').trim();
}

/** 质量词永远不加权：模型常自作主张写 {best quality}，会把画面质量拉爆。 */
function stripQualityBraces(text) {
  return String(text == null ? '' : text)
    .split(',')
    .map((piece) => {
      const tag = piece.trim();
      const core = stripBrace(tag);
      if (!core) return '';
      return QUALITY_WORDS.test(core) ? core : tag;
    })
    .filter(Boolean)
    .join(', ');
}

/**
 * ② 权重自动配权：主角的外形/动作 tag 上花括号，配角与环境保持裸 tag。
 * 只做轻加权（单层花括号），因为 NAI 对 caption 内的多重加权很敏感，过重会崩。
 */
export function autoWeightCaption(caption, isMain, max = 6) {
  const base = dedupeTags(caption, 60);
  if (!isMain) return base;
  const budget = Math.max(0, Number(max) || 0);
  let used = 0;
  let anatomy = 0;
  const out = base.split(',').map((piece) => {
    const tag = stripBrace(piece);
    if (!tag) return '';
    if (used >= budget) return tag;
    if (QUALITY_WORDS.test(tag)) return tag;
    if (ANATOMY_RE.test(tag) && anatomy < 3) {
      anatomy += 1;
      used += 1;
      return '{' + tag + '}';
    }
    if (ACTION_RE.test(tag) || OUTFIT_RE.test(tag)) {
      used += 1;
      return '{' + tag + '}';
    }
    return tag;
  }).filter(Boolean);
  return out.join(', ');
}

// NAI V5 的 centers 用 5x5 网格（A-E × 1-5，A1 左上、C3 中心）；V4 的 API 要 0-1 浮点。
const GRID_X = { A: 0.1, B: 0.3, C: 0.5, D: 0.7, E: 0.9 };

/** 解析 "C3" / {x,y} / "0.5,0.4" / "auto"；解析不出来返回 null，交给布局兜底。 */
export function parseCenter(value) {
  if (!value) return null;
  if (typeof value === 'object') {
    const x = Number(value.x);
    const y = Number(value.y);
    if (Number.isFinite(x) && Number.isFinite(y)) return clamp01({ x, y });
    return null;
  }
  const text = String(value).trim();
  const grid = text.toUpperCase().match(/^([A-E])\s*([1-5])$/);
  if (grid) return { x: GRID_X[grid[1]], y: (Number(grid[2]) - 1) * 0.2 + 0.1 };
  const parts = text.split(/[,，\s]+/).map(Number).filter(Number.isFinite);
  if (parts.length >= 2) return clamp01({ x: parts[0], y: parts[1] });
  return null;
}

function clamp01(pt) {
  return { x: Math.min(0.95, Math.max(0.05, pt.x)), y: Math.min(0.95, Math.max(0.05, pt.y)) };
}

/**
 * 多人在一张图里崩掉的头号原因不是 tag 写得不好，而是**所有 Char 挤在同一个 center**：
 * NAI V5 的 use_coords 一旦拿到重合坐标，就会把几个角色当成一个主体糊在一起。
 * 所以这里做确定性布局：模型给的位置只要互不重叠就信它，重叠/缺失就整组按人数重排。
 */
export function normalizeCenters(list) {
  const count = list.length;
  if (!count) return [];
  const spread = (a, b) => Math.abs(a.x - b.x) >= 0.15 || Math.abs(a.y - b.y) >= 0.2;
  let ok = list.every(Boolean);
  if (ok) {
    for (let i = 0; i < count && ok; i++) {
      for (let j = i + 1; j < count; j++) {
        if (!spread(list[i], list[j])) { ok = false; break; }
      }
    }
  }
  if (ok) return list;
  const presets = {
    1: [[0.5, 0.5]],
    2: [[0.3, 0.5], [0.7, 0.5]],
    3: [[0.24, 0.5], [0.5, 0.5], [0.76, 0.5]],
    4: [[0.2, 0.45], [0.4, 0.58], [0.6, 0.45], [0.8, 0.58]],
    5: [[0.15, 0.5], [0.35, 0.54], [0.52, 0.42], [0.68, 0.54], [0.85, 0.5]],
    6: [[0.2, 0.32], [0.42, 0.36], [0.64, 0.32], [0.86, 0.36], [0.33, 0.72], [0.66, 0.72]],
  };
  const layout = presets[Math.min(6, count)] || presets[6];
  return list.map((_, i) => {
    const [x, y] = layout[i % layout.length];
    return { x, y };
  });
}

/** Convert one agent segment into the shape RBQ's buildNaiCharData expects. */
const COUNT_RE = /^\s*(?:\d+\s*(?:girl|boy|other)s?|multiple\s+(?:girls|boys)|solo|no\s+humans)\b/i;

/**
 * 中文名在 NAI 里是纯噪声（token 化后什么都不是），还会挤掉真正的外观词；
 * 只有 ASCII 名才留，且标成 (original)，避免被当成同人角色去套别人的原设。
 */
function asciiName(c) {
  const raw = String((c && (c.name_tag || c.name)) || "").replace(/[*_`]/g, "").trim();
  if (!raw || !/^[\x20-\x7e]+$/.test(raw)) return "";
  const clean = raw.replace(/\s+/g, " ").slice(0, 40);
  if (/\(/.test(clean)) return clean;
  return clean + " (original)";
}

/**
 * V5 要求每个 char_caption 自带人数与性别（1girl / 1boy）。
 * 缺了它 NAI 无法把描述绑定到具体人物，多人图就串角色、多手多脚。
 */
export function ensureCountTag(caption, uc) {
  const text = String(caption || "").trim();
  if (!text || COUNT_RE.test(text)) return text;
  const femaleHint = /1girl|\bgirl\b|breasts|pussy|vagina|nipples/i.test(text);
  const maleHint = /1boy|\bboy\b|\bmale\b|penis|testicle|scrotum/i.test(text) || /1girl/i.test(String(uc || ""));
  const tag = !femaleHint && maleHint ? "1boy" : "1girl";
  return tag + ", " + text;
}

/** 分镜给的视角/景别是中文或英文，这里统一映射到 NAI 认的构图词。 */
const POV_TAGS = {
  first: 'pov, first-person view',
  '第一人称': 'pov, first-person view',
  '主观': 'pov, first-person view',
  over_shoulder: 'over the shoulder, pov',
  '过肩': 'over the shoulder, pov',
  third: 'third-person view',
  '第三人称': 'third-person view',
};
const FRAMING_TAGS = {
  'close-up': 'close-up, face visible',
  closeup: 'close-up, face visible',
  '特写': 'close-up, face visible',
  'upper body': 'upper body, cowboy shot, face visible',
  '半身': 'upper body, cowboy shot, face visible',
  'full body': 'full body, head to toe, standing, face visible',
  '全身': 'full body, head to toe, standing, face visible',
  wide: 'full body, head to toe, wide shot, standing, face visible',
  '广角': 'full body, head to toe, wide shot, standing, face visible',
  '全景': 'full body, head to toe, wide shot, standing, face visible',
};
// 一旦景别要求"全身"，NAI 仍可能为了画性器官把上半身裁掉，负面词再兜一层。
const HEAD_SAFE_NEG = 'cropped head, head out of frame, out of frame, faceless, no face';
// NAI v5 只要 caption 里出现 "pussy" / "spread pussy" 这类特写词，就会把镜头拉到胯部、
// 连人在哪都看不清。全景镜头里把这些词去掉，只留"掀袍、湿、法器挂链"这类可读线索，
// 特写交给 close-up 镜头去画。
const ZOOM_TAGS = /(^|,\s*)(spread pussy|pussy|vagina|labia|clitoris|urethra|anus|asshole|anal|close-up on (the )?(pussy|penis)|cum in pussy)(?=,|$)/gi;
function dropZoomTags(text) {
  return String(text || '')
    .split(',')
    .map((t) => t.trim())
    .filter((t) => !/^(spread pussy|pussy|vagina|labia|clitoris|urethra|anus|asshole|anal)$/i.test(t))
    .join(', ');
}

function needHeadSafe(seg) {
  const framing = String(seg.framing || '').toLowerCase();
  return /full body|全身|wide|广角|全景/.test(framing);
}

// NAI 收到「pov, first-person view, ..., third-person view」这种自相矛盾的 tag 时会自己挑一个，
// 实测经常挑成第三人称——用户看到的「重写后不是第一人称了」一半来自这里。
// 视角词只允许由一个地方给：shotTags()。scene 里模型自己写的视角词先清掉。
const VIEW_TOKENS = new Set([
  'pov', 'first-person view', 'first person view', 'third-person view', 'third person view',
  'from behind', 'from above', 'from below', 'over the shoulder', 'pov hands', 'pov crotch',
]);
function dropViewTokens(text) {
  return String(text || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .filter((t) => !VIEW_TOKENS.has(t.toLowerCase()))
    .join(', ');
}

// 兽耳守卫：只在**这一段正文/角色里没有任何兽类/妖类线索**时才加。
// 不做全局负面 tag——用户以后要玩狐妖，全局加 animal ears 会把狐妖一起打死。
const FURRY_RE = /(animal ears|cat ears|fox ears|wolf ears|kemonomimi|fluffy tail|fox tail|cat tail|兽耳|狐耳|猫耳|狐妖|妖狐|半妖|兽人|兽化|狐仙|猫妖|kitsune|furry)/i;
const NON_FURRY_NEG = 'animal ears, animal ear fluff, cat ears, fox ears, wolf ears, kemonomimi, tail';

/** 去掉某个 tag（用于 headSafe 分支里避免 "head to toe" 与 "from head to toe" 同时出现）。 */
function dropTag(text, tag) {
  const key = String(tag || '').toLowerCase();
  return String(text || '')
    .split(',')
    .map((t) => t.trim())
    .filter((t) => t && t.toLowerCase() !== key)
    .join(', ');
}

function shotTags(seg) {
  const pov = POV_TAGS[String(seg.pov || '').toLowerCase().trim()] || POV_TAGS[String(seg.pov || '').trim()] || '';
  const framing = FRAMING_TAGS[String(seg.framing || '').toLowerCase().trim()] || FRAMING_TAGS[String(seg.framing || '').trim()] || '';
  return [pov, framing].filter(Boolean).join(', ');
}
export function toRBQSegment(cfg, seg) {
  // NAI v5 对开头的构图词不敏感，会为了画性器官把上半身裁掉；
  // 景别要求全身/广角时，把构图词挪到末尾（末尾权重更高）并显式要求 zoomed out。
  const headSafe = needHeadSafe(seg);
  const views = shotTags(seg);
  // 只有我们自己给出了视角词时才清 scene 里的（否则等于把模型唯一一次视角表达也删了）。
  const rawScene = views ? dropViewTokens(seg.scene) : String(seg.scene || '');
  const source = Array.isArray(seg.characters) ? seg.characters : [];
  const hasPerson = source.length > 0;
  const rawComposed = stripQualityBraces(
      headSafe
        ? [
            cfg.qualityPrefix,
            // scene 里模型常自己写 "full body, head to toe"，末尾再补一句就重复了，先剥掉。
            dropTag(rawScene, 'head to toe'),
            dropTag(views, 'head to toe') + ', zoomed out, from head to toe',
          ].filter(Boolean).join(', ')
        : [cfg.qualityPrefix, views, rawScene, hasPerson ? '' : 'no humans, scenery'].filter(Boolean).join(', '),
  );
  // 画师串整仓来自 RBQ：199/226 条带 A1111 风格「-3::tag:: / 1.5::tag::」权重，
  // NAI 不认这种语法，会原样当成乱码 token 画进图里。所以先拼装、再由 dedupeTags
  // 走一遍 normalizeEmphasis（顺带把重复的质量词、重复画师名去掉）。
  const composed = applyArtist(cfg, rawComposed);
  const scene = dedupeTags(composed.scene, Number(cfg.maxTagBudget || 60) + 40);
  const artistNeg = dedupeTags(composed.negative || '', 40);
  const hasMain = source.some((c) => c && c.main === true);
  // 全景镜头关掉 use_coords：char_caption 的坐标框会把每个角色各自"框"成一张胸像，
  // 于是四女同框时头全被裁掉。让 NAI 按整幅构图自己排。
  const centers = headSafe ? [] : normalizeCenters(source.map((c) => parseCenter(c && c.center)));
  const characters = source.map((c, index) => {
    const rawBody = [c.base || "", c.outfit || "", c.action || ""].filter(Boolean).join(", ");
    const body = dedupeTags(headSafe ? dropZoomTags(rawBody) : rawBody, cfg.maxTagBudget);
    const raw = dedupeTags([asciiName(c), ensureCountTag(body, c.uc)].filter(Boolean).join(", "), cfg.maxTagBudget);
    const isMain = cfg.autoWeight ? (hasMain ? c.main === true : index === 0) : false;
    const caption = cfg.autoWeight ? autoWeightCaption(raw, isMain, cfg.autoWeightMax) : raw;
    return {
      name: String(c.name || c.name_tag || 'Character'),
      _rawName: String(c.name || ''),
      focus: Boolean(c.main),
      name_tag: String(c.name_tag || ''),
      // 保留原始分项，重画/单段重写要靠它复原人物外观，不能只有拼好的 caption。
      base: String(c.base || ''),
      outfit: String(c.outfit || ''),
      caption,
      uc: c.uc ? dedupeTags(c.uc, 40) : cfg.charUcDefault,
      center: centers.length ? centers[index] || { x: 0.5, y: 0.5 } : null,
      action: String(c.action || ''),
      main: isMain,
    };
  }).filter((c) => c.caption);

  // 兽耳守卫只在「这一段没有任何兽类线索」时生效：本段或者角色档案提到狐妖/兽耳就自动放行。
  const furryText = [rawScene, seg.quote || '', ...source.map((c) => [c.base, c.outfit, c.action].join(' '))].join(', ');
  const furryGuard = cfg.guardNonFurry !== false && !FURRY_RE.test(furryText) ? NON_FURRY_NEG : '';

  return {
    scene,
    negative: dedupeTags([
      seg.negative,
      needHeadSafe(seg) ? HEAD_SAFE_NEG : '',
      hasPerson ? '' : 'people, solo, 1girl, 1boy',
      furryGuard,
      artistNeg,
      cfg.baseNegative,
    ].filter(Boolean).join(', '), 60),
    characters: cfg.applyCharCaptions ? characters : [],
    label: String(seg.label || ""),
    quote: String(seg.quote || ""),
    aspect: String(seg.aspect || "landscape"),
    // 视角/景别必须跟着段一起存：卡片存档(slimSeg)与「重写」都靠它复原第一人称。
    pov: String(seg.pov || ""),
    framing: String(seg.framing || ""),
    focus: String(seg.focus || ""),
  };
}

export function buildDrawPrompt(seg) {
  return seg.scene;
}

/**
 * 画风预设解析：一行一条「名称|tags」。格式错的行直接跳过，不让一条脏数据毁掉整张列表。
 */
export function parseStyles(cfg) {
  return String((cfg && cfg.stylePresets) || '')
    .split(/\r?\n/)
    .map((line) => String(line || '').trim())
    .filter(Boolean)
    .map((line) => {
      const at = line.indexOf('|');
      const label = at > 0 ? line.slice(0, at).trim() : line;
      const tags = at > 0 ? line.slice(at + 1).trim() : line;
      return { label, tags };
    })
    .filter((s) => s.tags);
}

/**
 * 存档里的 scene 已经拼过 qualityPrefix；换画风前必须先把旧画风词剥掉，
 * 否则每换一次就叠一层画风，最后变成一锅粥。
 */
export function stripQualityPrefix(cfg, scene) {
  const tokens = String((cfg && cfg.qualityPrefix) || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);
  let out = String(scene || '');
  for (const token of tokens) out = out.split(token).join(',');
  return out.replace(/(,\s*){2,}/g, ', ').replace(/^[\s,]+|[\s,]+$/g, '').trim();
}

/**
 * 换画风重绘：只替换 qualityPrefix（画师串/风格词），其余 tag 原样保留。
 * 这样"同一张图换个画风"和"重写 tag"是两件事，不会互相污染。
 */
export function styleSegment(cfg, seg, styleTags) {
  return toRBQSegment({ ...cfg, qualityPrefix: String(styleTags || cfg.qualityPrefix || '') }, seg);
}

/**
 * 打样：用固定主体出 1 张图，只为看画风。不写进聊天记录、不进 IndexedDB 卡片，
 * 只把缩略图给面板用，所以不需要 messageId。
 */
export async function drawPreview(cfg, seg, onProgress = () => {}) {
  const prompt = buildDrawPrompt(seg);
  if (engineOf(cfg) === 'native') {
    const out = await nativeDraw(cfg, { ...seg, aspect: 'landscape' }, prompt, onProgress);
    return out;
  }
  const api = getRBQ()?.api;
  if (!api) throw new Error('出图引擎设为 RBQ，但 RBQ 未加载');
  const restore = cfg.aspectPerPick ? await applyAspect(api, 'landscape') : null;
  let result = null;
  try {
    if (typeof api.generateSdtImage === 'function') {
      result = await api.generateSdtImage(seg, prompt, cfg.drawReason, {}, (p) => onProgress(typeof p === 'string' ? p : ''));
    } else if (typeof api.generateImage === 'function') {
      result = await api.generateImage(prompt, cfg.drawReason, {}, (p) => onProgress(typeof p === 'string' ? p : ''));
    } else {
      throw new Error('RBQ 没有可用的生图入口');
    }
  } finally {
    if (restore) restore();
  }
  if (!result || !result.cacheId) throw new Error('生图未返回图片');
  const url = await resolveImageUrl(api, result);
  return { ...result, prompt, url };
}

const ASPECT_SIZE = { landscape: [1216, 832], portrait: [832, 1216], square: [1024, 1024] };

function aspectSize(aspect) {
  const key = String(aspect || "").toLowerCase().trim();
  if (ASPECT_SIZE[key]) return ASPECT_SIZE[key];
  const m = key.match(/^(\d{2,5})x(\d{2,5})$/);
  return m ? [Number(m[1]), Number(m[2])] : null;
}

/**
 * 画幅无法通过 segment 传给 RBQ（实测 seg.size 被忽略，payload 只认 settings），
 * 所以这里临时改 settings 再还原：竖构图的人像/全身像质量明显好于把横图硬裁出来。
 * 返回 restore()，调用方必须放在 finally 里，否则一次竖图会把后面所有图都变竖。
 */
async function applyAspect(api, aspect) {
  const size = aspectSize(aspect);
  if (!size) return null;
  let st = null;
  try { st = api.getSettings ? api.getSettings() : null; } catch (err) { return null; }
  if (!st) return null;
  const preset = size[0] + "x" + size[1];
  const prev = new Map();
  const put = (key, value) => {
    if (!(key in st)) return;
    if (!prev.has(key)) prev.set(key, st[key]);
    st[key] = value;
  };
  if ("naiWidth" in st) {
    put("naiWidth", size[0]);
    put("naiHeight", size[1]);
    put("naiSizePreset", preset);
  } else {
    put("width", size[0]);
    put("height", size[1]);
    put("sizePreset", preset);
  }
  const save = () => { try { api.saveSettings?.(); api.saveSettingsNow?.(); } catch (err) { /* 内存改动已生效 */ } };
  save();
  return () => {
    for (const [key, value] of prev) st[key] = value;
    save();
  };
}

/** 重画替换了卡片：旧 cacheId 的记录必须一起删，否则刷新后同一段会冒出两张卡。 */
export async function dropImageRecord(cfg, messageId, cacheId) {
  if (!cacheId || !Number.isInteger(messageId)) return false;
  try { await deleteImage(cacheId); } catch (err) { console.warn('[tt-agent-draw] 删除图片缓存失败', err); }
  const { ext } = await loadST();
  const ctx = ext.getContext();
  const message = ctx && ctx.chat ? ctx.chat[messageId] : null;
  if (!message || !message.extra) return false;
  const list = Array.isArray(message.extra.rbq_images) ? message.extra.rbq_images : [];
  const next = list.filter((r) => !r || String(r.cacheId) !== String(cacheId));
  if (next.length === list.length) return false;
  message.extra.rbq_images = next;
  if (message.extra.rbq_image && String(message.extra.rbq_image.cacheId) === String(cacheId)) {
    message.extra.rbq_image = next.length ? next[next.length - 1] : null;
  }
  try { if (typeof ctx.saveChat === 'function') await ctx.saveChat(); } catch (err) { console.warn('[tt-agent-draw] 删除旧记录后保存失败', err); }
  return true;
}

/**
 * 整组替换：重新规划一条消息之前，先把这条消息上本扩展画过的记录与卡片全撤掉。
 * 不这么做的话每点一次「重规划」就往上叠一组，同一条正文挂十几张卡，还分不清哪张是新的。
 * 只删 reason 等于本扩展标记的记录，RBQ 自己画的、别的插件的图都不动。
 */
export async function clearMessageDraws(cfg, messageId) {
  if (!Number.isInteger(messageId)) return 0;
  const reason = String((cfg && cfg.drawReason) || 'tt-agent-draw');
  const container = findTextContainer(messageId);
  if (container) container.querySelectorAll('.tt-agent-draw-card').forEach((n) => n.remove());
  const { ext } = await loadST();
  const ctx = ext.getContext();
  const message = ctx && ctx.chat ? ctx.chat[messageId] : null;
  if (!message || !message.extra) return 0;
  const list = Array.isArray(message.extra.rbq_images) ? message.extra.rbq_images : [];
  const next = list.filter((r) => !r || String(r.reason || '') !== reason);
  const removed = list.length - next.length;
  if (!removed) return 0;
  for (const rec of list) {
    if (rec && String(rec.reason || '') === reason && rec.cacheId) {
      try { await deleteImage(String(rec.cacheId)); } catch (err) { console.warn('[tt-agent-draw] 清理图片缓存失败', err); }
    }
  }
  message.extra.rbq_images = next;
  if (message.extra.rbq_image && String(message.extra.rbq_image.reason || '') === reason) {
    message.extra.rbq_image = next.length ? next[next.length - 1] : null;
  }
  try { if (typeof ctx.saveChat === 'function') await ctx.saveChat(); } catch (err) { console.warn('[tt-agent-draw] 整组替换后保存失败', err); }
  return removed;
}

export async function drawSegment(cfg, messageId, seg, onProgress = () => {}) {
  const prompt = buildDrawPrompt(seg);
  const started = Date.now();

  // 内建通道：自己发请求、自己解 zip、自己存字节，不碰 RBQ 的任何接口。
  if (engineOf(cfg) === 'native') {
    const result = await nativeDraw(cfg, seg, prompt, onProgress);
    const persisted = await persistImageRecord(cfg, messageId, seg, result);
    return { ...result, prompt, persisted: !!persisted };
  }

  const rbq = getRBQ();
  const api = rbq && rbq.api;
  if (!api) throw new Error("出图引擎设为 RBQ，但 RBQ 未加载");

  const meta = { messageId: Number.isInteger(messageId) ? messageId : undefined };
  if (seg.negative) meta.negative_prompt = seg.negative;

  const restore = cfg.aspectPerPick ? await applyAspect(api, seg.aspect) : null;
  let result;
  try {
    if (typeof api.generateSdtImage === "function") {
      result = await api.generateSdtImage(seg, prompt, cfg.drawReason, meta, (p) => {
        onProgress(typeof p === "string" ? p : "");
      });
    } else if (typeof api.generateImage === "function") {
      result = await api.generateImage(prompt, cfg.drawReason, meta, (p) => onProgress(typeof p === "string" ? p : ""));
    } else {
      throw new Error("RBQ 没有可用的生图入口");
    }
  } finally {
    if (restore) restore();
  }
  if (!result || !result.cacheId) throw new Error('生图未返回图片');
  const persisted = await persistImageRecord(cfg, messageId, seg, { ...result, prompt });
  return {
    ...result,
    prompt,
    persisted: !!persisted,
    durationMs: result.durationMs || Date.now() - started,
  };
}

/**
 * RBQ 只把图片字节写进 IndexedDB，消息元数据里的 rbq_images 需要我们自己补。
 * 缺了它：刷新后卡片消失（DOM 被重建），重放按钮也扫不到记录。
 */
function slimSeg(seg) {
  if (!seg) return null;
  return {
    label: String(seg.label || ''),
    scene: String(seg.scene || ''),
    negative: String(seg.negative || ''),
    quote: String(seg.quote || ''),
    aspect: String(seg.aspect || 'landscape'),
    pov: String(seg.pov || ''),
    framing: String(seg.framing || ''),
    focus: String(seg.focus || ''),
    characters: (Array.isArray(seg.characters) ? seg.characters : []).map((c) => ({
      name: String(c.name || ''),
      name_tag: String(c.name_tag || ''),
      // 老记录里 characters 只有拼好的 caption，没有分项；用它兜底，否则重画会丢人。
      base: String(c.base || c.caption || ''),
      outfit: String(c.outfit || ''),
      action: String(c.action || ''),
      uc: String(c.uc || ''),
      center: c.center || null,
    })),
  };
}

function reviveSeg(result) {
  const raw = result && (result.ttSeg || (result.extra && result.extra.ttSeg));
  if (!raw) return null;
  try {
    const seg = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!seg || !seg.scene) return null;
    seg.characters = Array.isArray(seg.characters) ? seg.characters : [];
    return seg;
  } catch (err) {
    return null;
  }
}

export async function persistImageRecord(cfg, messageId, seg, result) {
  if (!Number.isInteger(messageId) || !result || !result.cacheId) return null;
  const { ext } = await loadST();
  const ctx = ext.getContext();
  const message = ctx && ctx.chat ? ctx.chat[messageId] : null;
  if (!message) return null;
  if (!message.extra || typeof message.extra !== 'object') message.extra = {};

  const prompt = String(result.prompt || (seg && seg.scene) || '');
  let model = result.model || '';
  let mode = result.mode || '';
  const api = getRBQ()?.api;
  if ((!model || !mode) && api && typeof api.getCachedImageRecord === 'function') {
    try {
      const cached = await api.getCachedImageRecord(result.cacheId);
      if (cached) {
        model = model || cached.model || '';
        mode = mode || cached.mode || '';
      }
    } catch (err) {
      console.warn('[tt-agent-draw] 读取缓存记录失败', err);
    }
  }

  const record = {
    cacheId: String(result.cacheId),
    url: 'null',
    serverUrl: 'null',
    serverPreviewUrl: 'null',
    serverOriginalUrl: 'null',
    prompt,
    sourcePrompt: prompt,
    model: model || 'nai-diffusion-5-full',
    mode: mode || 'nai',
    reason: cfg.drawReason,
    createdAt: String(Date.now()),
    // 重放时 DOM 是重建的，靠这两个字段才能把卡插回原来的段落
    ttQuote: String((seg && seg.quote) || ''),
    ttAspect: String((seg && seg.aspect) || ''),
    ttLabel: String((seg && seg.label) || ''),
    ttDurationMs: Number((result && (result.durationMs || result.ttDurationMs)) || 0) || 0,
    ttSeed: Number((result && result.seed) || 0) || 0,
    // 重放出来的卡只有记录没有段对象；不存 seg，重画时会退化成「只有背景、没有角色」的图。
    ttSeg: JSON.stringify(slimSeg(seg)),
  };

  const list = Array.isArray(message.extra.rbq_images) ? message.extra.rbq_images : [];
  const at = list.findIndex((r) => r && String(r.cacheId) === record.cacheId);
  if (at >= 0) list[at] = { ...list[at], ...record };
  else list.push(record);
  message.extra.rbq_images = list;
  message.extra.rbq_image = record;

  try {
    if (typeof ctx.saveChat === 'function') await ctx.saveChat();
    else if (typeof ctx.saveMetadata === 'function') ctx.saveMetadata();
  } catch (err) {
    console.warn('[tt-agent-draw] saveChat 失败', err);
  }
  return record;
}

/**
 * ① 视觉复核需要真实像素：先从 RBQ 的 IndexedDB 记录里取 blob，再缩到 VLM 友好的尺寸。
 * 缩小是必须的——原图 1216x832 走 data URL 会吃掉几万 token，且没有额外信息量。
 */
export async function imageToDataUrl(result, maxSide = 768, quality = 0.82) {
  const api = getRBQ()?.api;
  let blob = result && result.blob instanceof Blob ? result.blob : null;
  if (!blob && result && result.cacheId) {
    try {
      const own = await getImage(String(result.cacheId));
      if (own && own.blob instanceof Blob) blob = own.blob;
      else if (own && own.thumbnailBlob instanceof Blob) blob = own.thumbnailBlob;
    } catch (err) {
      console.warn('[tt-agent-draw] 读取自建图片缓存失败', err);
    }
  }
  if (!blob && api && result && result.cacheId && typeof api.getCachedImageRecord === 'function') {
    try {
      const rec = await api.getCachedImageRecord(result.cacheId);
      if (rec && rec.blob instanceof Blob) blob = rec.blob;
      else if (rec && rec.thumbnailBlob instanceof Blob) blob = rec.thumbnailBlob;
    } catch (err) {
      console.warn('[tt-agent-draw] 视觉复核取图失败', err);
    }
  }
  if (!blob) return '';
  try {
    const bitmap = await createImageBitmap(blob);
    const scale = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height));
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const g = canvas.getContext('2d');
    if (!g) return '';
    g.drawImage(bitmap, 0, 0, width, height);
    if (typeof bitmap.close === 'function') bitmap.close();
    return canvas.toDataURL('image/jpeg', quality);
  } catch (err) {
    console.warn('[tt-agent-draw] 视觉复核缩图失败', err);
    return '';
  }
}

/** Locate the DOM text container of one message (RBQ uses .mes[mesid] attributes). */
function findTextContainer(messageId) {
  const mes = document.querySelector('.mes[mesid="' + messageId + '"]');
  if (!mes) return null;
  return mes.querySelector('.mes_text') || mes;
}

/**
 * RBQ keeps image bytes in IndexedDB (store 'images', key = cacheId) and only
 * resolves a displayable URL lazily. getCachedImageRecord() returns a Promise
 * whose record carries { id, blob, thumbnailBlob, prompt, mode, model }.
 */
function usableUrl(value) {
  const text = String(value == null ? '' : value).trim();
  return text && text !== 'null' && text !== 'undefined' ? text : '';
}

async function resolveImageUrl(api, result) {
  const direct = usableUrl(result && result.url);
  if (direct) return direct;
  if (result && result.blob instanceof Blob) return URL.createObjectURL(result.blob);
  const cacheId = String((result && result.cacheId) || '');
  // 自建通道的图存在我们自己的库里；RBQ 的库只在引擎设为 rbq 时才有意义。
  if (cacheId) {
    try {
      const own = await getImage(cacheId);
      if (own && own.blob instanceof Blob) return URL.createObjectURL(own.blob);
    } catch (err) {
      console.warn('[tt-agent-draw] 读取自建图片缓存失败', err);
    }
  }
  if (!api || !cacheId || typeof api.getCachedImageRecord !== 'function') return '';
  try {
    const rec = await api.getCachedImageRecord(cacheId);
    if (!rec) return '';
    const cached = usableUrl(rec.url) || usableUrl(rec.displayUrl);
    if (cached) return cached;
    if (rec.blob instanceof Blob) return URL.createObjectURL(rec.blob);
  } catch (err) {
    console.warn('[tt-agent-draw] 解析缓存图片失败', err);
  }
  return '';
}

function fillCardManually(wrapper, url) {
  const slot = wrapper.querySelector('.st-scene-trigger-inline-result');
  if (!slot) return false;
  slot.replaceChildren();
  const img = document.createElement('img');
  img.src = url;
  img.className = 'st-scene-trigger-inline-image tt-agent-draw-image';
  img.title = '点击查看原图';
  img.addEventListener('click', () => {
    try {
      window.open(url, '_blank');
    } catch { /* ignore */ }
  });
  slot.appendChild(img);
  return true;
}

function squashChars(text) {
  const keep = [];
  const map = [];
  const raw = String(text || "");
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (/[\s\p{P}\p{S}]/u.test(ch)) continue;
    keep.push(ch);
    map.push(i);
  }
  return { text: keep.join(""), map };
}

/** 把容器里的文本节点平铺成一条带偏移的串，才能跨 <em>/<p> 边界找 quote。 */
function flattenText(container) {
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT, null);
  const parts = [];
  let total = 0;
  let node = walker.nextNode();
  while (node) {
    const value = node.nodeValue || "";
    parts.push({ node, start: total, value });
    total += value.length;
    node = walker.nextNode();
  }
  return { parts, full: parts.map((p) => p.value).join("") };
}

/**
 * 按 sourceQuote 把卡片插到正文对应位置。
 *
 * 早期实现用 createRange 把块从 quote 中间切开（extractContents + clone），
 * 第二张卡插进来时，tail 会把上一张卡一起搬走 —— 用户看到的就是"最后一张跑错位置"。
 * 现在只在**块边界**插入：定位 quote 结尾所在的块，插到该块之后，绝不动已有结构。
 * 找不到或出现多次 → 返回 false，由调用方退回追加，绝不猜位置。
 */
function insertAtQuote(container, wrapper, quote) {
  const needle = squashChars(quote).text.slice(0, 40);
  if (needle.length < 6) return false;
  const { parts, full } = flattenText(container);
  if (!parts.length) return false;
  const hay = squashChars(full);
  const at = hay.text.indexOf(needle);
  if (at >= 0 && hay.text.indexOf(needle, at + 1) < 0) {
    const endIndex = hay.map[at + needle.length - 1];
    const part = parts.find((p) => endIndex >= p.start && endIndex < p.start + p.value.length);
    if (part) {
      let block = part.node.parentElement;
      while (block && block.parentElement !== container) block = block.parentElement;
      if (block && block !== container) {
        block.after(wrapper);
        wrapper.classList.add("tt-agent-draw-inline-at-quote");
        return true;
      }
    }
  }
  return insertBySimilarity(container, wrapper, needle);
}

/**
 * 模型给的 sourceQuote 经常是概括或带省略，逐字找不到。此时按"字面重合度"挑最像的段落，
 * 只在明显像（>= 0.28）时才插，避免把卡片塞进错误位置。
 */
function insertBySimilarity(container, wrapper, needle) {
  const blocks = [];
  for (const child of container.children) {
    const text = squashChars(child.textContent || "").text;
    if (text.length >= 10 && !child.classList.contains("tt-agent-draw-card")) blocks.push({ child, text });
  }
  if (!blocks.length) return false;
  const grams = new Set();
  for (let i = 0; i + 2 <= needle.length; i++) grams.add(needle.slice(i, i + 2));
  let best = null;
  for (const block of blocks) {
    let hit = 0;
    for (const gram of grams) if (block.text.includes(gram)) hit += 1;
    const score = hit / grams.size;
    if (!best || score > best.score) best = { ...block, score };
  }
  if (!best || best.score < 0.28) return false;
  best.child.after(wrapper);
  wrapper.classList.add("tt-agent-draw-inline-at-quote");
  return true;
}

// 每张卡的段数据留在这里，重画时需要（DOM dataset 存不下对象）。
const cardState = new Map();

// pipeline.js 已经 import 本文件，直接互相 import 会成环；由 index.js 在启动时注入。
let retagImpl = null;
export function setRetagImpl(fn) { retagImpl = typeof fn === 'function' ? fn : null; }
async function retagSegment(cfg, messageId, seg, log) {
  if (!retagImpl) throw new Error('重写 tag 未就绪（扩展还没完成初始化）');
  return retagImpl(cfg, messageId, seg, log);
}

/**
 * 给卡片挂操作条。RBQ 自带的按钮我们一直是隐藏的（它走的是它自己的 tagger），
 * 所以"重画"必须由我们自己提供：同一段、同一条 prompt、只换种子重出。
 */
function attachCardActions(cfg, messageId, seg, wrapper, result) {
  if (wrapper.querySelector('.tt-agent-draw-actions')) return;
  // 重放/刷新后 DOM 是重建的，卡片没有段对象。先解记录里的 ttSeg（含角色 caption），
  // 解不出来才退回「只有 scene 的裸段」——那种段重画出来只有背景，用户会以为和文段无关。
  if (!seg || !(seg.characters || []).length) seg = reviveSeg(result) || seg;
  if (!seg && result && result.prompt) {
    seg = { scene: String(result.prompt), negative: '', characters: [], label: '', quote: '', aspect: 'landscape' };
  }
  if (!seg) return;
  cardState.set(wrapper.dataset.ttCardId, { messageId, seg });
  const bar = document.createElement('div');
  bar.className = 'tt-agent-draw-actions';

  // 四个按钮四种语义，别混：
  //   重绘 = 同一套 tag 换种子（便宜、只变随机性）
  //   重写 = 回到正文重跑这一段的 tag（改内容，不改画风）
  //   换画风 = 同一套内容 tag 换画师串（改风格，不改内容）
  //   重规划 = 整条管线重来（分镜/选帧/质检全重算，最贵）
  let cursor = 0; // 这一张卡自己的画风轮换位置，从当前预设开始

  const mkBtn = (text, cls, title) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'tt-agent-draw-btn ' + cls;
    btn.textContent = text;
    btn.title = title;
    return btn;
  };

  const applyResult = async (target, out) => {
    const replaced = String(wrapper.dataset.ttCacheId || '');
    if (replaced && out.cacheId && replaced !== String(out.cacheId)) {
      await dropImageRecord(cfg, messageId, replaced);
    }
    const url = await resolveImageUrl(getRBQ()?.api, out);
    if (!url) return false;
    fillCardManually(wrapper, url);
    wrapper.dataset.ttCacheId = String(out.cacheId || '');
    cardState.set(wrapper.dataset.ttCardId, { messageId, seg: target, cacheId: out.cacheId });
    const stamp = wrapper.querySelector('.tt-agent-draw-meta');
    if (stamp) stamp.textContent = 'seed ' + (out.seed || '-') + ' · ' + Math.round(out.durationMs || 0) + 'ms';
    return true;
  };

  const runDraw = async (btn, busy, pick) => {
    if (btn.disabled) return;
    btn.disabled = true;
    const original = btn.textContent;
    btn.textContent = '⏳ ' + busy;
    try {
      const target = await pick();
      if (!target || !target.scene) return;
      seg = target;
      const out = await drawSegment(cfg, messageId, target, () => {});
      await applyResult(target, out);
    } catch (err) {
      console.warn('[tt-agent-draw] 重画失败', err);
      window.toastr?.error?.('重画失败：' + (err && err.message ? err.message : err));
    } finally {
      btn.disabled = false;
      btn.textContent = original;
    }
  };

  const reseed = mkBtn('🔄 重绘', 'tt-agent-draw-redraw', '同一套 tag 只换随机种子（不会更贴正文）');
  reseed.addEventListener('click', (ev) => {
    ev.preventDefault(); ev.stopPropagation();
    runDraw(reseed, '换种子', async () => seg);
  });

  const retag = mkBtn('✍️ 重写', 'tt-agent-draw-retag', '回到这片卡对应的正文，重新跑这一段 tag 合成（视角/画风不变）');
  retag.addEventListener('click', (ev) => {
    ev.preventDefault(); ev.stopPropagation();
    runDraw(retag, '重写 tag', async () => {
      const fresh = await retagSegment(cfg, messageId, seg, (m) => console.log('[tt-agent-draw] ' + m));
      return fresh && fresh.scene ? fresh : seg;
    });
  });

  const restyle = mkBtn('🎨 换画风', 'tt-agent-draw-restyle', '保持内容 tag 不动，只换画师串/风格词，再出一张');
  restyle.addEventListener('click', (ev) => {
    ev.preventDefault(); ev.stopPropagation();
    const styles = parseStyles(cfg);
    if (styles.length < 2) {
      window.toastr?.warning?.('先在控制台「管线」页填两条以上画风预设');
      return;
    }
    cursor = (cursor + 1) % styles.length;
    const style = styles[cursor];
    restyle.title = '当前：' + style.label + '（再点换下一个）';
    window.toastr?.info?.('换画风：' + style.label);
    runDraw(restyle, '换画风', async () => styleSegment(cfg, { ...seg, scene: stripQualityPrefix(cfg, seg.scene) }, style.tags));
  });

  const replan = mkBtn('🎬 重规划', 'tt-agent-draw-replan', '整条管线重来：分镜→选帧→锚点→tag→质检→出图（最贵）');
  replan.addEventListener('click', async (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    const root = window.__TT_AGENT_DRAW__;
    if (!root || typeof root.runOnce !== 'function') return;
    replan.disabled = true;
    const original = replan.textContent;
    replan.textContent = '⏳ 重规划';
    try { await root.runOnce({ messageId, force: true }); } finally { replan.disabled = false; replan.textContent = original; }
  });

  bar.append(reseed, retag, restyle, replan);
  wrapper.appendChild(bar);
}

/** 没装 RBQ 时的自绘卡片：只保证「图片槽 + 元信息 + 操作条」三件套，样式走 style.css。 */
function buildOwnCard(result, seg) {
  if (typeof document === 'undefined') return null;
  const wrap = document.createElement('div');
  wrap.className = 'tt-agent-draw-card tt-agent-draw-card-own';
  const slot = document.createElement('div');
  slot.className = 'st-scene-trigger-inline-result tt-agent-draw-slot';
  const caption = document.createElement('div');
  caption.className = 'tt-agent-draw-caption';
  const text = String((result && result.prompt) || (seg && seg.label) || '');
  caption.textContent = (seg && seg.label ? seg.label + ' · ' : '') + text.slice(0, 90);
  caption.title = text;
  wrap.append(slot, caption);
  return wrap;
}

/** Render the generated image into the chat message as an inline card. */
export async function renderCard(cfg, messageId, seg, result) {
  const rbq = getRBQ();
  const api = rbq && rbq.api;
  if (!Number.isInteger(messageId)) return null;

  const container = findTextContainer(messageId);
  if (!container) {
    console.warn('[tt-agent-draw] 找不到消息 ' + messageId + ' 的文本容器，跳过内联渲染');
    return null;
  }

  const cacheId = String((result && result.cacheId) || '');
  const cardId = 'tt-agent-draw:' + (cacheId || (result && result.seed) || Date.now());
  const selector = '.tt-agent-draw-card[data-tt-card-id="' + cardId.replace(/"/g, '') + '"]';
  const existing = container.querySelector(selector);
  if (existing) return existing;

  // RBQ 在就用它的卡片（样式与它自己的图一致）；没装 RBQ 时用本扩展自绘的卡，
  // 两条路径都只产出 .tt-agent-draw-card + 图片槽，下面的重绘/重写按钮完全复用。
  let wrapper = null;
  if (api && typeof api.createPromptCard === 'function') {
    try {
      wrapper = api.createPromptCard({
        messageId,
        prompt: (result && result.prompt) || (seg && seg.scene) || 'tt-agent-draw',
        raw: '[tt-agent-draw]',
        id: cardId + ':' + Math.random().toString(36).slice(2, 7),
        label: 'tt-agent-draw',
      });
    } catch (err) {
      console.warn('[tt-agent-draw] createPromptCard 失败，改自绘卡片', err);
      wrapper = null;
    }
  }
  if (!(wrapper instanceof HTMLElement)) wrapper = buildOwnCard(result, seg);
  if (!(wrapper instanceof HTMLElement)) return null;

  wrapper.classList.add('tt-agent-draw-card');
  wrapper.dataset.ttCardId = cardId;
  if (cacheId) wrapper.dataset.ttCacheId = cacheId;
  const quote = (seg && seg.quote) || (result && result.ttQuote) || '';
  const quoted = cfg.insertAtQuote ? insertAtQuote(container, wrapper, quote) : false;
  if (!quoted) container.appendChild(wrapper);

  const url = await resolveImageUrl(api, result);
  let rendered = false;
  if (url && api && typeof api.renderInlineGeneratedImage === 'function') {
    try {
      api.renderInlineGeneratedImage(wrapper, { ...(result || {}), url });
      rendered = !!wrapper.querySelector('img');
    } catch (err) {
      console.warn('[tt-agent-draw] renderInlineGeneratedImage 失败，回退手写图片', err);
    }
  }
  if (!rendered && url) rendered = fillCardManually(wrapper, url);
  if (!rendered) console.warn('[tt-agent-draw] 图片 URL 解析失败，卡片无图（cacheId=' + cacheId + '）');

  const raw = wrapper.querySelector('.st-scene-trigger-inline-raw');
  const button = wrapper.querySelector('.st-scene-trigger-generate');
  if (raw) raw.textContent = '';
  if (button) button.style.display = 'none';

  // 卡片底部留一行元信息，重画后能就地看到新种子。
  const hasMeta = !!(result && (result.prompt || result.durationMs || result.ttSeed));
  if (hasMeta && !wrapper.querySelector('.tt-agent-draw-meta')) {
    const seed = result.seed || result.ttSeed || '-';
    const ms = Math.round(result.durationMs || result.ttDurationMs || 0);
    const meta = document.createElement('div');
    meta.className = 'tt-agent-draw-meta';
    meta.textContent = 'seed ' + seed + (ms ? ' · ' + ms + 'ms' : '');
    wrapper.appendChild(meta);
  }
  attachCardActions(cfg, messageId, seg, wrapper, result);
  return wrapper;
}

/** Re-create inline cards for a message from the image records RBQ stored on it. */
export async function replayCards(cfg, messageId) {
  const { ext } = await loadST();
  const ctx = ext.getContext();
  const message = ctx && ctx.chat ? ctx.chat[messageId] : null;
  if (!message) return 0;
  const records = (message.extra && message.extra.rbq_images) || [];
  let count = 0;
  for (const rec of records) {
    if (!rec || rec.reason !== cfg.drawReason) continue;
    const wrapper = await renderCard(cfg, messageId, null, rec);
    if (wrapper) count += 1;
  }
  return count;
}
