// 画师串（提示词预设）：整仓搬运 RBQ 的 _promptPresets，独立于分镜管线。
// 结构对齐 RBQ：{id,name,positive,negative,positiveSuffix}，另加全局前缀/后缀/负面与前置后置位置。
// 为什么单独一个模块：它只是「往 scene 前面/后面拼一串 tag」，和分镜/选帧/tag 合成没有任何耦合，
// 混进 pipeline 会让「换画师串」看起来像改了规划逻辑。

/** cfg.artistPresets 里存的是 JSON 字符串（227 条，几万字符），这里做一次解析缓存。 */
let cacheRaw = null;
let cacheList = [];

/** @returns {Array<{id:string,name:string,positive:string,negative:string,positiveSuffix:string}>} */
export function presetList(cfg) {
  const raw = String((cfg && cfg.artistPresets) || '');
  if (raw === cacheRaw) return cacheList;
  cacheRaw = raw;
  let list = [];
  if (raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) list = parsed;
      else if (parsed && Array.isArray(parsed.presets)) list = parsed.presets;
    } catch {
      list = [];
    }
  }
  cacheList = list
    .filter((p) => p && (p.positive || p.positiveSuffix))
    .map((p, i) => ({
      id: String(p.id || 'p' + i),
      name: String(p.name || ('未命名 ' + (i + 1))),
      positive: String(p.positive || ''),
      negative: String(p.negative || ''),
      positiveSuffix: String(p.positiveSuffix || ''),
    }));
  return cacheList;
}

export function presetCount(cfg) {
  return presetList(cfg).length;
}

/** 当前选中的画师串；activeId 失效时回落到第一条（空列表则 null）。 */
export function activePreset(cfg) {
  const list = presetList(cfg);
  if (!list.length) return null;
  const id = String((cfg && cfg.artistActiveId) || '');
  return list.find((p) => p.id === id) || list[0];
}

/** 把 RBQ 的一份 _promptPresets 摊平成我们 cfg 里的字段。 */
export function bundleFromRbq(src) {
  const presets = Array.isArray(src && src.presets) ? src.presets : [];
  const list = presets
    .filter((p) => p && (p.positive || p.positiveSuffix))
    .map((p, i) => ({
      id: String(p.id || 'p' + i),
      name: String(p.name || ('未命名 ' + (i + 1))),
      positive: String(p.positive || ''),
      negative: String(p.negative || ''),
      positiveSuffix: String(p.positiveSuffix || ''),
    }));
  return {
    presets: list,
    activeId: String((src && src.activeId) || (list[0] && list[0].id) || ''),
    position: src && src.position === 'append' ? 'append' : 'prepend',
    prefix: String((src && src.globalPositivePrefix) || ''),
    suffix: String((src && src.globalPositiveSuffix) || ''),
    negative: String((src && src.globalNegative) || ''),
  };
}

/** 从宿主 RBQ 扩展里读一份；RBQ 不在就返回 null（不猜、不降级）。 */
export function importFromRbq() {
  try {
    const api = window.RBQ && window.RBQ.api;
    const st = api && typeof api.getSettings === 'function' ? api.getSettings() : null;
    const src = st && st._promptPresets;
    if (!src || !Array.isArray(src.presets) || !src.presets.length) return null;
    return bundleFromRbq(src);
  } catch {
    return null;
  }
}

/** 画师串拼装：返回 {scene, negative}。position=append 时串在 scene 之后。 */
export function applyArtist(cfg, scene) {
  const text = String(scene || '');
  if (!cfg || cfg.artistEnabled === false) return { scene: text, negative: '' };
  const preset = activePreset(cfg);
  const prefix = String(cfg.artistPrefix || '').trim();
  const suffix = String(cfg.artistSuffix || '').trim();
  const artist = preset ? String(preset.positive || '').trim() : '';
  const tail = preset ? String(preset.positiveSuffix || '').trim() : '';
  const negs = [String(cfg.artistNegative || '').trim(), preset ? String(preset.negative || '').trim() : '']
    .filter(Boolean)
    .join(', ');
  if (!prefix && !suffix && !artist && !tail) return { scene: text, negative: negs };
  const middle = cfg.artistPosition === 'append' ? [text, artist] : [artist, text];
  const parts = [prefix, ...middle, tail, suffix].filter(Boolean);
  return { scene: parts.join(', '), negative: negs };
}

/** 面板上展示用的一行摘要。 */
export function presetSummary(cfg) {
  const list = presetList(cfg);
  const cur = activePreset(cfg);
  if (!list.length) return '未导入画师串';
  return '已导入 ' + list.length + ' 条 · 当前：' + (cur ? cur.name : '无') +
    ' · ' + (cfg.artistPosition === 'append' ? '后置' : '前置');
}
