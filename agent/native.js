// 内建 NAI 出图通道：直接 POST {base}/ai/generate-image，不经过 RBQ。
//
// 为什么自己走这一层：RBQ 的 generateSdtImage 是它内部的工作流，我们只能拿到 cacheId，
// 它没装、版本变了、或者它的 settings 改了，我们就一起瞎。请求体其实很小，
// 返回是「一个 zip，里面一张 png」，用浏览器原生 DecompressionStream 就能解，不需要任何依赖。

import { makeThumb, putImage, newCacheId } from './store.js';

const SIZE_PRESETS = {
  landscape: [1216, 832],
  portrait: [832, 1216],
  square: [1024, 1024],
};

/** 有人把整条接口地址填进 Base URL（RBQ 允许），这里两种都认。 */
export function normalizeBase(url) {
  return String(url || '')
    .trim()
    .replace(/\/+$/, '')
    .replace(/\/ai\/generate-image$/i, '')
    .replace(/\/+$/, '');
}

function sizeOf(cfg, seg) {
  const aspect = String((seg && seg.aspect) || '').toLowerCase().trim();
  if (cfg.aspectPerPick && SIZE_PRESETS[aspect]) return SIZE_PRESETS[aspect];
  const m = String(cfg.naiSizePreset || '').match(/^(\d{2,5})x(\d{2,5})$/);
  if (m) return [Number(m[1]), Number(m[2])];
  return SIZE_PRESETS.landscape;
}

/**
 * 连接参数：优先面板里的字段，空了回落到 RBQ 的 NAI 配置。
 * 回落是为了「装了 RBQ 的老用户一次都不用改」；一个 key 都没有时直接报错，
 * 而不是悄悄用空 key 打出一个 401 让人猜。
 */
export function nativeConfig(cfg, seg) {
  let rbq = null;
  try { rbq = window.RBQ && window.RBQ.api && window.RBQ.api.getSettings ? window.RBQ.api.getSettings() : null; } catch { rbq = null; }
  const base = normalizeBase(cfg.naiBaseUrl || (rbq && rbq.naiUrl) || 'https://gnai.rbq.my');
  const key = String(cfg.naiApiKey || (rbq && rbq.naiApiKey) || '').trim();
  const model = String(cfg.naiModel || (rbq && rbq.naiModel) || 'nai-diffusion-5-full').trim();
  const [width, height] = sizeOf(cfg, seg);
  return {
    base,
    key,
    model: model.replace(/-inline$/i, ''),
    width,
    height,
    steps: Math.max(1, Math.min(50, Number(cfg.naiSteps) || 28)),
    sampler: String(cfg.naiSampler || 'k_euler_ancestral'),
    scale: Math.max(0, Math.min(10, Number(cfg.naiScale) || 5)),
    timeoutMs: Math.max(10000, Number(cfg.naiTimeoutMs) || 180000),
  };
}

/** zip 目录在文件尾（EOCD），流式 zip 的本地头里 size 是 0，所以只能从中央目录读。 */
export function readZipEntries(buffer) {
  const buf = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let eocd = -1;
  const floor = Math.max(0, buf.length - 0x10000 - 22);
  for (let i = buf.length - 22; i >= floor; i--) {
    if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('响应不是 zip（找不到中央目录）');
  const count = dv.getUint16(eocd + 10, true);
  let off = dv.getUint32(eocd + 16, true);
  const out = [];
  for (let n = 0; n < count; n++) {
    if (dv.getUint32(off, true) !== 0x02014b50) break;
    const method = dv.getUint16(off + 10, true);
    const csize = dv.getUint32(off + 20, true);
    const nlen = dv.getUint16(off + 28, true);
    const elen = dv.getUint16(off + 30, true);
    const clen = dv.getUint16(off + 32, true);
    const lho = dv.getUint32(off + 42, true);
    const name = new TextDecoder().decode(buf.slice(off + 46, off + 46 + nlen));
    out.push({ name, method, csize, lho });
    off += 46 + nlen + elen + clen;
  }
  return { buf, dv, entries: out };
}

async function inflateEntry(zip, entry) {
  const { buf, dv } = zip;
  const lhLen = 30 + dv.getUint16(entry.lho + 26, true) + dv.getUint16(entry.lho + 28, true);
  const data = buf.slice(entry.lho + lhLen, entry.lho + lhLen + entry.csize);
  if (entry.method === 0) return data;
  if (typeof DecompressionStream !== 'function') throw new Error('运行时缺少 DecompressionStream，无法解压 zip');
  const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

// 与 render.js 的 normalizeCenters 同一套网格，缺坐标时在这里兜一层。
const LAYOUTS = {
  1: [[0.5, 0.5]],
  2: [[0.3, 0.5], [0.7, 0.5]],
  3: [[0.24, 0.5], [0.5, 0.5], [0.76, 0.5]],
  4: [[0.2, 0.45], [0.4, 0.58], [0.6, 0.45], [0.8, 0.58]],
  5: [[0.15, 0.5], [0.35, 0.54], [0.52, 0.42], [0.68, 0.54], [0.85, 0.5]],
  6: [[0.2, 0.32], [0.42, 0.36], [0.64, 0.32], [0.86, 0.36], [0.33, 0.72], [0.66, 0.72]],
};

/** NAI v5 的 caption 结构：base_caption 管场景，char_captions 管人，use_coords 决定用不用坐标。 */
export function buildNaiPayload(cfg, seg, prompt, conf) {
  const characters = Array.isArray(seg && seg.characters) ? seg.characters : [];
  const withCaption = characters.filter((c) => c && c.caption);
  // 缺坐标不再「整体关掉 use_coords」：关掉等于把「谁站在哪」交给 NAI 猜，
  // 两个人就并排、三个就叠在一起（实测就是两个侧面像举着一根）。
  // 这里按人数补一套互不重叠的默认布局，坐标永远有值。
  const layout = LAYOUTS[Math.min(6, withCaption.length)] || LAYOUTS[6];
  const placed = withCaption.map((c) => (c.center && Number.isFinite(Number(c.center.x)) && Number.isFinite(Number(c.center.y))
    ? { x: Number(c.center.x), y: Number(c.center.y) }
    : null));
  const charCaptions = withCaption.map((c, i) => {
    const center = placed[i] || { x: layout[i % layout.length][0], y: layout[i % layout.length][1] };
    return { char_caption: String(c.caption), centers: [center] };
  });
  const useCoords = charCaptions.length > 0;
  // 多人镜头必须由 base_caption 出「2girls, 1boy」这种计数：
  // NAI v4 靠 base 的人口统计决定画几个人，只靠 char_captions 数量它经常会少画一个人
  // （实测就是「只有两个女的，没有男主」）。
  const girls = withCaption.filter((c) => /(?:^|,\s*)\d+girl/i.test(String(c.caption))).length;
  const boys = withCaption.filter((c) => /(?:^|,\s*)\d+boy/i.test(String(c.caption))).length;
  const counts = withCaption.length > 1
    ? [girls ? (girls === 1 ? '1girl' : girls + 'girls') : '', boys ? (boys === 1 ? '1boy' : boys + 'boys') : ''].filter(Boolean).join(', ')
    : '';
  const baseCaption = counts ? counts + ', ' + String(prompt || '') : String(prompt || '');
  const negative = String((seg && seg.negative) || cfg.baseNegative || '');
  return {
    input: baseCaption,
    model: conf.model,
    action: 'generate',
    parameters: {
      params_version: 4,
      width: conf.width,
      height: conf.height,
      scale: conf.scale,
      sampler: conf.sampler,
      steps: conf.steps,
      seed: Math.floor(Math.random() * 4294967295),
      n_samples: 1,
      ucPreset: 0,
      qualityToggle: true,
      negative_prompt: negative,
      v4_prompt: {
        caption: { base_caption: baseCaption, char_captions: charCaptions },
        use_coords: useCoords,
        use_order: true,
        legacy_uc: false,
      },
      v4_negative_prompt: {
        caption: { base_caption: negative, char_captions: [] },
        use_coords: false,
        use_order: false,
        legacy_uc: false,
      },
    },
  };
}

async function requestImage(conf, payload) {
  if (!conf.key) throw new Error('没有 NAI API Key：在「通道」页填写，或保留 RBQ 的 NAI 配置');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), conf.timeoutMs);
  try {
    const res = await fetch(conf.base + '/ai/generate-image', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + conf.key },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    if (!res.ok) {
      let detail = '';
      try { detail = (await res.text()).slice(0, 300); } catch { detail = ''; }
      throw new Error('NAI ' + res.status + ' ' + (detail || res.statusText));
    }
    return new Uint8Array(await res.arrayBuffer());
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 出图主入口。返回形状与 RBQ 的 generateSdtImage 对齐（cacheId/prompt/model/mode/seed/durationMs），
 * 这样上层 drawSegment / renderCard / 重放逻辑一行都不用改。
 */
export async function nativeDraw(cfg, seg, prompt, onProgress = () => {}) {
  const conf = nativeConfig(cfg, seg);
  const payload = buildNaiPayload(cfg, seg, prompt, conf);
  onProgress('NAI ' + conf.width + 'x' + conf.height);
  const started = Date.now();
  const bytes = await requestImage(conf, payload);
  const zip = readZipEntries(bytes);
  const entry = zip.entries.find((e) => /\.(png|jpe?g|webp)$/i.test(e.name));
  if (!entry) throw new Error('NAI 返回的 zip 里没有图片（' + zip.entries.map((e) => e.name).join(', ') + '）');
  const png = await inflateEntry(zip, entry);
  const blob = new Blob([png], { type: 'image/png' });
  const cacheId = newCacheId();
  const thumbnailBlob = await makeThumb(blob);
  await putImage({
    id: cacheId,
    blob,
    thumbnailBlob,
    prompt: String(prompt || ''),
    model: conf.model,
    mode: 'native',
    seed: payload.parameters.seed,
    createdAt: Date.now(),
  });
  return {
    cacheId,
    blob,
    thumbnailBlob,
    prompt: String(prompt || ''),
    model: conf.model,
    mode: 'native',
    seed: payload.parameters.seed,
    width: conf.width,
    height: conf.height,
    durationMs: Date.now() - started,
  };
}
