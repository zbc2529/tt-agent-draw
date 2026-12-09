// Stage 1: materialize everything the model may need BEFORE any LLM call.
// Pure JS, no network except local TauriTavern endpoints and the RBQ lorebook cache.

import { loadST, getHostApi, getRBQ } from './env.js';

const worldCache = new Map();

// 宿主只在"真实生成"后产出激活批次，页面刷新后不会复播历史。这里订阅一次并缓存，
// 让同一次页面会话里后续的规划都能用上最新的导演通告单。
let lastActivationBatch = null;
let activationFeedReady = false;

// 世界书条目在 prompt 里的落位（position）决定它有多靠前，这里给个稳定顺序。
const POSITION_RANK = { before: 0, an_top: 1, an_bottom: 2, em_top: 3, em_bottom: 4, depth: 5, after: 6, outlet: 7 };
const POSITION_FALLBACK = 8;

async function ensureActivationFeed(host, log) {
  if (activationFeedReady) return;
  activationFeedReady = true;
  const api = host && host.worldInfo;
  if (!api) return;
  try {
    if (typeof api.getLastActivation === 'function') {
      const got = await Promise.resolve(api.getLastActivation());
      if (got && Array.isArray(got.entries) && got.entries.length) lastActivationBatch = got;
    }
  } catch (err) {
    log('读取最近一次世界书激活失败：' + err.message, 'warn');
  }
  try {
    if (typeof api.subscribeActivations === 'function') {
      await api.subscribeActivations((batch) => {
        if (batch && Array.isArray(batch.entries)) lastActivationBatch = batch;
      });
    }
  } catch (err) {
    log('世界书激活订阅不可用：' + err.message, 'warn');
  }
}

function clip(text, max) {
  const s = String(text == null ? '' : text);
  if (!max || s.length <= max) return s;
  return s.slice(0, max) + '…';
}

function splitKeys(entry) {
  const raw = [];
  const push = (v) => {
    if (v == null) return;
    if (Array.isArray(v)) v.forEach(push);
    else String(v).split(/[,，;；\n]+/).forEach((t) => {
      const s = t.trim();
      if (s) raw.push(s);
    });
  };
  push(entry.key);
  push(entry.keysecondary);
  return raw;
}

function hitScore(haystack, needle) {
  if (!needle) return 0;
  const h = haystack.toLowerCase();
  const n = needle.toLowerCase();
  if (n.length < 2) return 0;
  return h.includes(n) ? n.length : 0;
}

// RBQ smart-draw 的「角色外貌记忆」是按聊天存档的（key = <角色名> - <时间戳>），
// 每条记录 {displayName, baseTags, currentOutfit, wardrobe[]}。继承它，让 tag 合成
// 不必每轮重新猜外貌，也避免同一角色跨图换脸。
function latestOf(bucket) {
  let max = 0;
  for (const v of Object.values(bucket || {})) max = Math.max(max, Number(v && v.updatedAt) || 0);
  return max;
}

function nonEmpty(bucket) {
  return Boolean(bucket) && Object.keys(bucket).length > 0;
}

// RBQ 把人数/构图词也塞在 baseTags 开头（"1girl, solo, …"）。多人图里这些词会和
// 其他角色 caption 打架（两个 1girl 互相覆盖），所以只保留外貌本身。
const COUNT_TOKENS = /^(?:\d+\+?(?:girl|boy|other)s?|solo|multiple_girls|multiple_boys|group)$/i;

function sanitizeBase(text) {
  // 人名在前、人数词在中间时只砍开头是不够的，整体过滤。
  return String(text || '').split(',').map((s) => s.trim()).filter((s) => s && !COUNT_TOKENS.test(s)).join(', ');
}

const SHEETS_KEY = 'ttAgentDrawSheets';

/** 本扩展自己写的外观档（按聊天分档）：一次定下来的发色/体型/服装，下一章直接沿用。 */
function readOwnSheet(ext, chatKey) {
  try {
    const all = ext && ext.extension_settings && ext.extension_settings[SHEETS_KEY];
    const sheet = all && chatKey ? all[chatKey] : null;
    if (!sheet || typeof sheet !== 'object') return [];
    return Object.entries(sheet).map(([key, v]) => ({
      name: String((v && v.name) || key),
      baseTags: sanitizeBase(String((v && v.baseTags) || '')),
      outfit: String((v && v.outfit) || ''),
      locked: true,
    })).filter((x) => x.baseTags || x.outfit);
  } catch {
    return [];
  }
}

/**
 * 把这一轮定下来的外观与服装落进外观档。
 * 不落库的话每章都重新猜一遍发色/胸围/衣饰，同一个人在不同图里越长越不像。
 */
export async function saveCharSheet(cfg, ctx, assets, plan, log = () => {}) {
  if (!cfg || !cfg.useCharMemory) return 0;
  const chatKey = String((ctx && ctx.chatId) || '').replace(/\.jsonl$/i, '');
  if (!chatKey) return 0;
  const anchors = Array.isArray(assets && assets.characters) ? assets.characters : [];
  if (!anchors.length) return 0;
  const outfits = new Map();
  for (const seg of (plan && plan.segments) || []) {
    for (const c of (seg && seg.characters) || []) {
      const name = String(c.name || '');
      const outfit = String(c.outfit || '');
      if (name && outfit && !outfits.has(name)) outfits.set(name, outfit);
    }
  }
  try {
    const { st, ext } = await loadST();
    const settings = ext.extension_settings;
    if (!settings) return 0;
    if (!settings[SHEETS_KEY] || typeof settings[SHEETS_KEY] !== 'object') settings[SHEETS_KEY] = {};
    const bucket = settings[SHEETS_KEY][chatKey] || (settings[SHEETS_KEY][chatKey] = {});
    let saved = 0;
    for (const a of anchors) {
      const name = String(a.name || '');
      if (!name) continue;
      // 锚点的字段是 nameTag/hair/eyes/body/accessories，没有 base。
      const baseTags = sanitizeBase([a.nameTag || a.name_tag, a.hair, a.eyes, a.body, a.accessories].filter(Boolean).join(', '));
      const outfit = String(a.outfit || outfits.get(name) || '');
      const prev = bucket[name] || {};
      if (!baseTags && !outfit && !prev.baseTags) continue;
      bucket[name] = {
        name,
        baseTags: baseTags || prev.baseTags || '',
        outfit: outfit || prev.outfit || '',
        updatedAt: Date.now(),
      };
      saved += 1;
    }
    st && st.saveSettingsDebounced && st.saveSettingsDebounced();
    if (saved) log('外观档已更新：' + saved + ' 人');
    return saved;
  } catch (err) {
    log('外观档写入失败：' + (err && err.message ? err.message : err), 'warn');
    return 0;
  }
}

function readRbqMemory(ext, ctx) {
  try {
    const store = ext && ext.extension_settings && ext.extension_settings.st_scene_trigger
      && ext.extension_settings.st_scene_trigger._smartDrawTriggerSettings;
    const profiles = store && store.characterProfiles;
    if (!profiles || typeof profiles !== 'object') return { source: '', approx: false, list: [] };

    const groups = Object.keys(profiles).filter((k) => k !== '_global');
    // ctx.chatId 形如 "合欢蜀山 - 2026-12-08@20h28m56s019ms.jsonl"，
    // 存档 key 是去掉扩展名的同一串 —— 唯一可信的精确匹配。
    const chatKey = String(ctx.chatId || '').replace(/\.jsonl$/i, '');
    const name = String(ctx.name || '');

    let pickedKey = '';
    let picked = null;
    let approx = false;

    // ① 本聊天存档（可能为空对象：建过档但没存人物，那就继续往下找）
    if (chatKey && nonEmpty(profiles[chatKey])) {
      pickedKey = chatKey;
      picked = profiles[chatKey];
    }
    // ② 同名角色的最近一次存档
    if (!picked) {
      const byName = groups
        .filter((k) => (name && k.startsWith(name + ' - ')) || (chatKey && k.startsWith(chatKey.split(' - ')[0] + ' - ')))
        .filter((k) => nonEmpty(profiles[k]))
        .sort((a, b) => latestOf(profiles[b]) - latestOf(profiles[a]));
      if (byName.length) {
        pickedKey = byName[0];
        picked = profiles[byName[0]];
      }
    }
    // ③ 按 displayName 命中角色卡/正文：只当参考，服装不可信（属于别的剧情线）
    if (!picked) {
      const hay = String(ctx.recentText || '') + ' ' + (ctx.cards || []).map((x) => x.name + ' ' + x.description).join(' ');
      let best = 0;
      for (const key of groups) {
        if (!nonEmpty(profiles[key])) continue;
        const hits = Object.keys(profiles[key])
          .filter((n) => hay.includes(n) || hay.includes(String(profiles[key][n] && profiles[key][n].displayName || '')))
          .length;
        if (hits > best) { best = hits; pickedKey = key; picked = profiles[key]; }
      }
      approx = Boolean(picked);
    }
    // ④ 全局档
    if (!picked && nonEmpty(profiles._global)) {
      pickedKey = '_global';
      picked = profiles._global;
    }
    if (!picked) return { source: '', approx: false, list: [] };

    const list = Object.entries(picked).map(([key, v]) => ({
      name: String((v && v.displayName) || key),
      baseTags: sanitizeBase(String((v && v.baseTags) || '')),
      // 近似匹配拿到的服装属于别的剧情，留空让模型按正文重新判断。
      outfit: approx ? '' : String((v && v.currentOutfit) || ''),
    })).filter((x) => x.baseTags || x.outfit);

    return { source: pickedKey, approx, list };
  } catch {
    return { source: '', approx: false, list: [] };
  }
}

/**
 * RBQ 档案只是素材之一：本扩展自己写的外观档优先覆盖（它来自真实正文 + 质检回合），
 * 两者按角色名合并，本档有值就盖掉 RBQ 的值。
 */
function readCharMemory(ext, ctx) {
  const base = readRbqMemory(ext, ctx) || { source: '', approx: false, list: [] };
  const chatKey = String((ctx && ctx.chatId) || '').replace(/\.jsonl$/i, '');
  const own = readOwnSheet(ext, chatKey);
  if (!own.length) return base;
  const list = (base.list || []).slice();
  const byName = new Map(list.map((x) => [x.name, x]));
  for (const o of own) {
    const cur = byName.get(o.name);
    if (cur) {
      cur.baseTags = o.baseTags || cur.baseTags;
      cur.outfit = o.outfit || cur.outfit;
      cur.locked = true;
    } else {
      list.push(o);
      byName.set(o.name, o);
    }
  }
  const source = base.source ? base.source + ' + 外观档' : '外观档';
  return { source, approx: base.approx, list };
}

export async function buildSceneContext(cfg, messageId, log = () => {}) {
  const { st, ext } = await loadST();
  const ctx = ext.getContext();
  const chat = Array.isArray(ctx.chat) ? ctx.chat : [];
  if (!chat.length) throw new Error('当前没有打开的聊天');

  const lastIdx = typeof messageId === 'number' && messageId >= 0 ? Math.min(messageId, chat.length - 1) : chat.length - 1;
  const from = Math.max(0, lastIdx - Math.max(1, cfg.contextMessages) + 1);
  const messages = chat.slice(from, lastIdx + 1).map((m, i) => ({
    index: from + i,
    isUser: Boolean(m.is_user),
    name: String(m.name || (m.is_user ? ctx.name1 : 'Character')),
    text: String(m.mes || ''),
  }));
  const targetText = messages[messages.length - 1]?.text || '';
  const recentText = messages.map((m) => m.text).join('\n');

  // ── character card(s) ─────────────────────────────────────────────
  const cards = [];
  const collectCard = (ch) => {
    if (!ch) return;
    const data = ch.data || {};
    cards.push({
      name: String(ch.name || data.name || ''),
      description: clip(ch.description || data.description || '', cfg.characterCardChars),
      personality: clip(ch.personality || data.personality || '', 600),
      scenario: clip(ch.scenario || data.scenario || '', 600),
      firstMes: clip(ch.first_mes || data.first_mes || '', 400),
      mesExample: clip(ch.mes_example || data.mes_example || '', 800),
      tags: Array.isArray(data.tags) ? data.tags.slice(0, 12).join(', ') : '',
      creatorNotes: clip(data.creator_notes || '', 400),
      world: data.extensions?.world || '',
      book: Array.isArray(data.character_book?.entries)
        ? data.character_book.entries.filter((e) => e && e.enabled !== false).slice(0, 12).map((e) => ({
            keys: Array.isArray(e.keys) ? e.keys.join(', ') : String(e.keys || ''),
            content: clip(e.content || '', 700),
          }))
        : [],
    });
  };

  try {
    if (ctx.groupId != null) {
      const group = (ctx.groups || []).find((g) => String(g.id) === String(ctx.groupId));
      for (const member of group?.members || []) {
        const idx = (ctx.characters || []).findIndex((c) => c && c.avatar === member || c && c.name === member);
        if (idx >= 0) collectCard(ctx.characters[idx]);
      }
    } else if (ctx.characterId != null) {
      collectCard((ctx.characters || [])[Number(ctx.characterId)]);
    }
  } catch (err) {
    log('角色卡读取失败：' + err.message, 'warn');
  }

  // ── persona ───────────────────────────────────────────────────────
  let persona = '';
  if (cfg.usePersona) {
    try {
      const name1 = ctx.name1 || '';
      const pu = ctx.power_user || {};
      const personaEntry = Object.values(pu.personas || {}).find((p) => p && p.name === name1);
      persona = clip([name1, personaEntry?.description || pu.persona_description || ''].filter(Boolean).join('：'), 900);
    } catch { /* ignore */ }
  }

  // ── world info (real entry bodies) ────────────────────────────────
  let worldInfo = { sources: [], entries: [], chars: 0 };
  if (cfg.useWorldInfo) {
    worldInfo = await collectWorldInfo(cfg, ctx, st, cards, recentText, log);
  }

  // ── RBQ smart-draw lorebook retrieval ─────────────────────────────
  let lorebook = [];
  if (cfg.useLorebook) {
    lorebook = retrieveLorebook(cfg, recentText, cards);
  }

  // ── RBQ 角色外貌记忆（跨图保持同一套外观/服装）───────────────
  let charMemory = { source: '', list: [] };
  if (cfg.useCharMemory) {
    charMemory = readCharMemory(ext, { name: ctx.name, chatId: ctx.chatId || '', recentText, cards });
    if (charMemory.list.length) {
      log('外貌记忆：' + charMemory.list.length + ' 人（' + charMemory.source + '）');
    }
  }

  return {
    messages,
    targetText,
    recentText,
    cards,
    persona,
    worldInfo,
    lorebook,
    charMemory,
    chatId: ctx.chatId || null,
    characterId: ctx.characterId ?? null,
    messageId: lastIdx,
  };
}

async function fetchWorld(st, name) {
  if (worldCache.has(name)) return worldCache.get(name);
  const res = await fetch('/api/worldinfo/get', {
    method: 'POST',
    headers: st.getRequestHeaders(),
    body: JSON.stringify({ name }),
  });
  if (!res.ok) throw new Error('世界书 ' + name + ' 读取失败 HTTP ' + res.status);
  const data = await res.json();
  worldCache.set(name, data);
  return data;
}

async function collectWorldInfo(cfg, ctx, st, cards, recentText, log) {
  const host = getHostApi();
  const names = new Set();
  cards.forEach((c) => c.world && names.add(c.world));
  try {
    const selected = (ctx.worldInfoSettings?.globalSelect || ctx.worldInfoSettings?.global) ?? [];
    (Array.isArray(selected) ? selected : [selected]).forEach((w) => w && names.add(String(w)));
  } catch { /* ignore */ }

  // TT 记录了"这次回复实际激活了哪些世界书条目、按什么顺序进 prompt"。
  // 这个顺序就是导演的通告单：先用它，别拿关键词去 98 本书里瞎搜。
  await ensureActivationFeed(host, log);
  const activation = lastActivationBatch;

  const activationOrder = new Map(); // world -> Map(uid -> 排序键)
  if (activation && Array.isArray(activation.entries)) {
    activation.entries.forEach((e, index) => {
      if (!e || !e.world) return;
      names.add(e.world);
      const bucket = activationOrder.get(e.world) || new Map();
      const uid = String(e.uid);
      const rank = POSITION_RANK[String(e.position || '')] ?? POSITION_FALLBACK;
      if (!bucket.has(uid)) bucket.set(uid, rank * 100000 + index);
      activationOrder.set(e.world, bucket);
    });
  }
  const hasActivation = [...activationOrder.values()].some((m) => m.size > 0);

  const activated = [];
  const fallback = [];
  for (const name of names) {
    let book = null;
    try {
      book = await fetchWorld(st, name);
    } catch (err) {
      log(err.message, 'warn');
      continue;
    }
    const order = activationOrder.get(name);
    for (const [uid, entry] of Object.entries(book?.entries || {})) {
      if (!entry || entry.disable === true) continue;
      const keys = splitKeys(entry);
      const orderIdx = order ? order.get(String(uid)) : undefined;
      const isActive = orderIdx !== undefined;
      let score = 0;
      for (const k of keys) score += Math.min(6, hitScore(recentText, k));
      const item = {
        world: name,
        uid: String(uid),
        comment: String(entry.comment || keys[0] || ''),
        keys: keys.slice(0, 6).join(', '),
        active: isActive,
        content: clip(entry.content || '', 1200),
        order: isActive ? orderIdx : Number.MAX_SAFE_INTEGER,
        score,
      };
      if (isActive) activated.push(item);
      else if (entry.constant || score > 0) fallback.push(item);
    }
  }

  // 激活顺序 = 优先级：越早进 prompt 的越靠前；不在激活表里的只在预算没用完时兜底。
  activated.sort((a, b) => a.order - b.order);
  fallback.sort((a, b) => b.score - a.score);

  const picked = [];
  let chars = 0;
  const take = (item, why) => {
    if (picked.length >= 40) return false;
    if (chars + item.content.length > cfg.worldInfoChars && picked.length > 0) return false;
    chars += item.content.length;
    picked.push({ ...item, why });
    return true;
  };
  activated.forEach((e) => take(e, 'activation'));
  if (!hasActivation || picked.length < 3) {
    for (const e of fallback) {
      if (picked.length >= 12) break;
      take(e, hasActivation ? 'fill' : 'keyword');
    }
  }

  const actCount = picked.filter((e) => e.why === 'activation').length;
  log('世界书取样 ' + picked.length + ' 条（激活 ' + actCount + ' / 兜底 ' + (picked.length - actCount)
    + ' / 共 ' + names.size + ' 本' + (hasActivation ? '，按激活顺序' : '，无激活表→关键词') + '）');
  return {
    sources: [...names],
    entries: picked,
    chars,
    usedActivation: hasActivation,
    activatedCount: actCount,
  };
}

function retrieveLorebook(cfg, recentText, cards) {
  const rbq = getRBQ();
  const api = rbq && rbq.api;
  if (!api || typeof api.getLorebookSources !== 'function') return [];
  let sources = [];
  try {
    sources = api.getLorebookSources() || [];
  } catch { return []; }
  const cardNames = cards.map((c) => c.name).filter(Boolean);
  const scored = [];
  for (const source of sources) {
    if (source && source.enabled === false) continue;
    let list = [];
    try {
      list = api.getLorebookEntries(source.id) || [];
    } catch { continue; }
    for (const entry of list) {
      if (!entry || entry.disabled) continue;
      let score = 0;
      const comment = String(entry.comment || '');
      for (const token of comment.split(/[\s/、,，()（）\[\]【】]+/)) {
        if (token.length >= 2) score += Math.min(4, hitScore(recentText, token));
      }
      for (const k of splitKeys(entry)) score += Math.min(6, hitScore(recentText, k));
      for (const n of cardNames) if (comment.includes(n)) score += 6;
      if (score <= 0) continue;
      scored.push({ score, entry, source });
    }
  }
  scored.sort((a, b) => b.score - a.score);
  const picked = [];
  let budget = cfg.lorebookChars;
  for (const item of scored) {
    if (picked.length >= cfg.lorebookTopK || budget <= 0) break;
    const content = clip(item.entry.content || '', 1600);
    budget -= content.length;
    picked.push({
      source: item.source.name,
      type: item.source.type || '',
      comment: String(item.entry.comment || ''),
      content,
      score: item.score,
    });
  }
  return picked;
}
