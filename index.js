// TT Agent Draw — a multi-round agent pipeline that decides image tags before
// RBQ's NAI channel ever sees them. SillyTavern/TauriTavern third-party extension.

import { EXT_ID, DEFAULTS, readConfig } from './agent/config.js';
import { loadST, getRBQ, waitForRBQ, waitForHost, sleep } from './agent/env.js';
import { runAgentDraw, retagSegment as retagOne } from './agent/pipeline.js';
import { toRBQSegment, drawSegment, renderCard, replayCards, setRetagImpl, clearMessageDraws, parseStyles, styleSegment, drawPreview, imageToDataUrl } from './agent/render.js';
import { mountUI } from './agent/ui.js';
import { presetList, presetCount, activePreset, presetSummary, importFromRbq } from './agent/presets.js';

const VERSION = '0.6.0';
const LOG_LIMIT = 400;
const state = {
  busy: false,
  lastRun: null,
  logs: [],
  cfg: null,
  st: null,
  ext: null,
  settings: null,
  panel: null,
  logBox: null,
  statusEl: null,
  autoTimer: null,
  abort: false,
  abortBtn: null,
  actionBtns: [],
  statusText: '就绪',
};

function log(message, level = 'info') {
  const line = { t: Date.now(), level, message: String(message) };
  state.logs.push(line);
  if (state.logs.length > LOG_LIMIT) state.logs.shift();
  const prefix = level === 'error' ? '⛔' : level === 'warn' ? '⚠️' : '•';
  if (level === 'error') console.error('[tt-agent-draw]', message);
  else if (level === 'warn') console.warn('[tt-agent-draw]', message);
  else console.log('[tt-agent-draw]', message);
  if (state.logBox) {
    const row = document.createElement('div');
    row.className = 'tt-agent-draw-log-line tt-agent-draw-log-' + level;
    row.textContent = prefix + ' ' + message;
    state.logBox.appendChild(row);
    while (state.logBox.childElementCount > LOG_LIMIT) state.logBox.firstElementChild.remove();
    state.logBox.scrollTop = state.logBox.scrollHeight;
  }
  return line;
}

// 卡片上的「重画」需要按该段正文重写 tag：render.js 与 pipeline.js 互相 import 会成环，
// 所以在这里把实现注入过去（只此一处，别在 render.js 里再 import pipeline）。
setRetagImpl((cfg, messageId, seg, cb) => retagOne(cfg, messageId, seg, (m) => { log(m); if (cb) cb(m); }));

function setStatus(text) {
  state.statusText = text;
  if (state.statusEl) state.statusEl.textContent = text;
  if (state.uiSetStatus) state.uiSetStatus(text);
}

/** 忙碌时把跑不动的按钮置灰、把「中止」点亮：点了没反应是这类扩展最容易被骂的地方。 */
function syncBusy() {
  for (const btn of state.actionBtns || []) btn.disabled = state.busy;
  if (state.abortBtn) {
    state.abortBtn.disabled = !state.busy;
    state.abortBtn.style.display = state.busy ? '' : 'none';
  }
  if (state.panel) state.panel.classList.toggle('tt-agent-draw-running', !!state.busy);
  if (state.fab) state.fab.classList.toggle('ttad-fab-busy', !!state.busy);
  if (state.abortBtn) state.abortBtn.style.display = state.busy ? '' : 'none';
}

/** getContext lives on the extensions.js module, not on script.js. */
function ctxOf() {
  return state.ext ? state.ext.getContext() : null;
}

function saveCfg() {
  try {
    if (state.settings) state.settings[EXT_ID] = state.cfg;
    state.st?.saveSettingsDebounced?.();
  } catch (err) {
    console.warn('[tt-agent-draw] saveSettings failed', err);
  }
}

function lastTargetIndex() {
  const ctx = ctxOf() || {};
  const chat = Array.isArray(ctx.chat) ? ctx.chat : [];
  for (let i = chat.length - 1; i >= 0; i--) {
    const m = chat[i];
    if (!m) continue;
    if (m.is_system) continue;
    return { index: i, message: m };
  }
  return { index: null, message: null };
}

async function runOnce({ messageId = null, dryRun = false, force = false } = {}) {
  if (state.busy) {
    log('已有任务在跑，忽略本次触发', 'warn');
    return null;
  }
  state.abort = false;
  const st = state.st;
  if (!st) {
    log('SillyTavern 上下文尚未就绪', 'error');
    return null;
  }
  const target = messageId == null ? lastTargetIndex() : { index: messageId, message: ctxOf()?.chat?.[messageId] };
  if (target.index == null) {
    log('没有可处理的消息', 'error');
    return null;
  }
  state.busy = true;
  syncBusy();
  setStatus(dryRun ? '规划中…' : '运行中…');
  const started = Date.now();
  const tick = setInterval(() => {
    if (!state.busy) return;
    setStatus(state.statusText + ' · ' + Math.round((Date.now() - started) / 1000) + 's');
  }, 1000);
  try {
    // 整组替换：同一段正文再规划一次，旧的那一组必须先撤掉，否则卡片越叠越多。
    // force = 用户从卡片上点「重规划」：明确要求重排这一条，所以不受 redrawReplaces 开关限制。
    if (!dryRun && (force || state.cfg.redrawReplaces)) {
      const cleared = await clearMessageDraws(state.cfg, target.index);
      if (cleared) log('整组替换：先撤掉这条消息上 ' + cleared + ' 张旧图');
    }
    const result = await runAgentDraw({
      cfg: state.cfg,
      messageId: target.index,
      dryRun,
      log: (m, lvl) => log(m, lvl),
      onProgress: (t) => setStatus(t),
      shouldStop: () => state.abort,
    });
    state.lastRun = result;
    if (!dryRun && target.message && target.message.extra) {
      const key = 'ttAgentDrawDone';
      const list = Array.isArray(target.message.extra[key]) ? target.message.extra[key] : [];
      list.push({ at: Date.now(), plan: result.plan?.segments?.length || 0, ok: !!result.ok });
      target.message.extra[key] = list.slice(-20);
      await st.saveChat?.();
    }
    setStatus(result.ok ? '完成（' + (result.draws?.length || 0) + ' 张，' + Math.round((Date.now() - started) / 1000) + 's）' : '出图失败，见日志');
    return result;
  } catch (err) {
    const msg = err && err.message ? err.message : String(err);
    log('任务失败：' + msg, 'error');
    setStatus(/已中止/.test(msg) ? '已中止' : '失败：' + msg);
    window.toastr?.error?.('tt-agent-draw：' + msg);
    return null;
  } finally {
    clearInterval(tick);
    state.busy = false;
    syncBusy();
  }
}

function scheduleAuto(messageId) {
  if (!state.cfg || !state.cfg.enabled || !state.cfg.autoRun) return;
  if (state.autoTimer) clearTimeout(state.autoTimer);
  state.autoTimer = setTimeout(() => {
    state.autoTimer = null;
    const st = state.st;
    if (!st) return;
    const msg = ctxOf()?.chat?.[messageId];
    if (!msg || msg.is_user || msg.is_system) return;
    const done = Array.isArray(msg.extra?.ttAgentDrawDone) ? msg.extra.ttAgentDrawDone : [];
    if (done.length) {
      log('该消息已处理过，跳过自动触发');
      return;
    }
    runOnce({ messageId });
  }, Math.max(200, Number(state.cfg.debounceMs) || 1500));
}

function field(labelText, control) {
  const wrap = document.createElement('label');
  wrap.className = 'tt-agent-draw-field';
  const span = document.createElement('span');
  span.textContent = labelText;
  wrap.append(span, control);
  return wrap;
}

function hint(text) {
  const div = document.createElement('div');
  div.className = 'tt-agent-draw-hint';
  div.textContent = text;
  return div;
}

function checkbox(key, labelText) {
  const input = document.createElement('input');
  input.type = 'checkbox';
  input.checked = !!state.cfg[key];
  input.addEventListener('change', () => {
    state.cfg[key] = input.checked;
    saveCfg();
  });
  return field(labelText, input);
}

function numberInput(key, labelText, min, max, step = 1) {
  const input = document.createElement('input');
  input.type = 'number';
  input.min = String(min);
  input.max = String(max);
  input.step = String(step);
  input.value = String(state.cfg[key]);
  input.addEventListener('change', () => {
    const v = Number(input.value);
    state.cfg[key] = Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : DEFAULTS[key];
    input.value = String(state.cfg[key]);
    saveCfg();
  });
  return field(labelText, input);
}

function selectInput(key, labelText, options) {
  const select = document.createElement('select');
  for (const [value, text] of options) {
    const opt = document.createElement('option');
    opt.value = value;
    opt.textContent = text;
    if (String(state.cfg[key]) === value) opt.selected = true;
    select.appendChild(opt);
  }
  select.addEventListener('change', () => {
    state.cfg[key] = select.value;
    saveCfg();
  });
  return field(labelText, select);
}

function textInput(key, labelText, placeholder = '') {
  const input = document.createElement('input');
  input.type = 'text';
  input.value = String(state.cfg[key] ?? '');
  input.placeholder = placeholder;
  input.addEventListener('change', () => {
    state.cfg[key] = input.value;
    saveCfg();
  });
  return field(labelText, input);
}

function textArea(key, labelText, rows = 3) {
  const input = document.createElement('textarea');
  input.rows = rows;
  input.value = String(state.cfg[key] ?? '');
  input.addEventListener('change', () => {
    state.cfg[key] = input.value;
    saveCfg();
  });
  return field(labelText, input);
}

const builders = { checkbox, numberInput, selectInput, textInput, textArea, hint };

// 打样缩略图存 localStorage：只是给面板看画风用的，丢了重打一张就行，不值得进 IndexedDB。
const THUMB_PREFIX = 'ttAgentDrawStyleThumb::';
const PREVIEW_SEG = {
  scene: '1girl, solo, upper body, looking at viewer, simple background',
  negative: 'lowres, bad anatomy, extra digits',
  characters: [],
  label: 'style-preview',
  quote: '',
  aspect: 'square',
  pov: '',
  framing: 'upper body',
  focus: '',
};

function readThumb(label) {
  try { return localStorage.getItem(THUMB_PREFIX + label) || ''; } catch { return ''; }
}
function writeThumb(label, dataUrl) {
  try { localStorage.setItem(THUMB_PREFIX + label, dataUrl); } catch { /* 配额满了就算了 */ }
}

/** 「管线」页的画风列表：每条一行 缩略图 + 名称 + 打样。打样不写聊天记录、不进卡片。 */
function renderStyleBox(box) {
  if (!box) return;
  box.replaceChildren();
  const styles = parseStyles(state.cfg);
  if (!styles.length) {
    const tip = document.createElement('div');
    tip.className = 'ttad-hint';
    tip.textContent = '还没有画风预设。上面每行写一条「名称|tags」。';
    box.appendChild(tip);
    return;
  }
  for (const style of styles) {
    const row = document.createElement('div');
    row.className = 'ttad-style-row';
    const thumb = document.createElement('img');
    thumb.className = 'ttad-style-thumb';
    thumb.alt = style.label;
    thumb.src = readThumb(style.label);
    const name = document.createElement('span');
    name.className = 'ttad-style-name';
    name.textContent = style.label;
    name.title = style.tags;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'menu_button';
    btn.textContent = '打样';
    btn.addEventListener('click', async () => {
      if (btn.disabled) return;
      btn.disabled = true;
      const original = btn.textContent;
      btn.textContent = '出图中…';
      try {
        const seg = styleSegment(state.cfg, PREVIEW_SEG, style.tags);
        const out = await drawPreview(state.cfg, seg, (p) => { if (p) btn.textContent = String(p).slice(0, 12); });
        // imageToDataUrl 只认 blob / cacheId；缩不下来就退回 blob URL 先看着（刷新会失效，无所谓）。
        const dataUrl = await imageToDataUrl(out, 220, 0.7);
        const src = dataUrl || out.url || '';
        if (src) {
          thumb.src = src;
          if (dataUrl) writeThumb(style.label, dataUrl);
        }
      } catch (err) {
        log('打样失败（' + style.label + '）：' + (err && err.message ? err.message : err), 'error');
      } finally {
        btn.disabled = false;
        btn.textContent = original;
      }
    });
    row.append(thumb, name, btn);
    box.appendChild(row);
  }
}

function mountConsole() {
  const ui = mountUI({
    state,
    b: builders,
    handlers: {
      version: VERSION,
      run: () => runOnce({}),
      dryRun: () => runOnce({ dryRun: true }),
      abort: () => {
        state.abort = true;
        setStatus('中止中…（等当前这一步 API 返回）');
        log('收到中止指令：本阶段结束后停止', 'warn');
      },
      replay: () => replayAll(),
      wipe: async () => {
        const ctx = ctxOf();
        const last = ctx && ctx.chat ? ctx.chat.length - 1 : -1;
        if (last >= 0) await clearMessage(last);
      },
      clearLog: () => {
        state.logs = [];
        if (state.logBox) state.logBox.replaceChildren();
      },
      renderStyles: (box) => renderStyleBox(box),
      renderPresets: (box) => renderPresetBox(box),
    },
  });
  state.uiSetStatus = ui.setStatus;
  // 扩展设置里只留一个入口按钮：真正干活的界面在悬浮球里，这里再堆一遍配置只会更难找。
  const root = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');
  if (root) {
    const card = document.createElement('div');
    card.className = 'tt-agent-draw-panel';
    const head = document.createElement('div');
    head.className = 'tt-agent-draw-header';
    const title = document.createElement('b');
    title.textContent = 'TT Agent Draw · 多轮生图';
    const badge = document.createElement('span');
    badge.className = 'tt-agent-draw-badge';
    badge.textContent = 'v' + VERSION;
    head.append(title, badge);
    const openBtn = document.createElement('button');
    openBtn.className = 'menu_button';
    openBtn.type = 'button';
    openBtn.textContent = '打开控制台';
    openBtn.addEventListener('click', () => ui.open());
    card.append(head, hint('生图按钮、日志与全部配置都在右下角悬浮球里（可拖动位置）。这里只留入口，避免和几十个扩展折叠块抢地方。'), openBtn);
    root.appendChild(card);
  }
  return ui;
}

async function registerSlash() {
  try {
    const mod = await import('/scripts/slash-commands/SlashCommandParser.js');
    const parser = mod.SlashCommandParser || mod.default;
    if (!parser || typeof parser.addCommandObject !== 'function') return;
    const named = (name) => ({
      name,
      aliases: [],
      helpString: '用 TT Agent Draw 对最新消息执行多轮生图',
      callback: () => {
        const job = runOnce({});
        return job ? '' : 'tt-agent-draw busy';
      },
      returns: 'the run result',
    });
    parser.addCommandObject(named('ttdraw'));
    parser.addCommandObject({
      name: 'ttplan',
      aliases: [],
      helpString: 'TT Agent Draw：只规划 tag，不出图',
      callback: () => { runOnce({ dryRun: true }); return ''; },
      returns: '',
    });
    log('已注册 /ttdraw 与 /ttplan');
  } catch (err) {
    log('斜杠命令注册跳过：' + (err?.message || err), 'warn');
  }
}

/**
 * 一次性把 RBQ 的 NAI 连接配置抄进本扩展的 cfg。
 * 目的：出图不再"借" RBQ 的运行时设置，抄完之后卸载 RBQ 也能出图。
 * 只填空字段，用户自己填过的值绝不覆盖。
 */
function adoptNaiSettings() {
  const cfg = state.cfg;
  const rbq = getRBQ();
  if (!cfg || !rbq || !rbq.api || typeof rbq.api.getSettings !== 'function') return false;
  let src = null;
  try { src = rbq.api.getSettings(); } catch (err) { return false; }
  if (!src) return false;
  // openaiApiKey 是 RBQ 文字通道的 Key：抄过来，关掉 RBQ 之后分镜/选帧/tag 才不会因为「没 Key」直接断。
  const map = [
    ['naiBaseUrl', 'naiUrl'],
    ['naiApiKey', 'naiApiKey'],
    ['naiModel', 'naiModel'],
    ['naiSizePreset', 'naiSizePreset'],
    ['llmApiKey', 'openaiApiKey'],
  ];
  const adopted = [];
  for (const [mine, theirs] of map) {
    const value = src[theirs];
    if (cfg[mine] || !value) continue;
    cfg[mine] = String(value);
    adopted.push(mine);
  }
  if (!adopted.length) return false;
  saveCfg();
  log('已把 RBQ 的连接配置抄进本扩展（' + adopted.join('/') + '），之后可脱离 RBQ 运行');
  return true;
}

/**
 * 把 RBQ smart-draw 的 OpenAI 兼容连接配置抄进本扩展。
 * 来源是 settings.json 里的 st_scene_trigger._smartDrawTriggerSettings —— 那是**持久化**的，
 * 所以关掉/卸掉 RBQ 之后这些值仍在。不抄这一步，「只剩一个插件」时文字通道会因为没 Key 全线失败。
 */
function adoptLlmSettings() {
  const cfg = state.cfg;
  const store = (state.settings && state.settings.st_scene_trigger && state.settings.st_scene_trigger._smartDrawTriggerSettings) || {};
  const adopted = [];
  if (!cfg.llmApiKey && store.openaiApiKey) {
    cfg.llmApiKey = String(store.openaiApiKey);
    adopted.push('llmApiKey');
  }
  if (!cfg.llmBaseUrl && store.openaiBaseUrl) {
    cfg.llmBaseUrl = String(store.openaiBaseUrl);
    adopted.push('llmBaseUrl');
  }
  if (!adopted.length) return false;
  saveCfg();
  log('已把 RBQ smart-draw 的文字通道配置抄进本扩展（' + adopted.join('/') + '），关掉 RBQ 也能跑');
  return true;
}

/**
 * 画师串整仓导入：把 RBQ 的提示词预设（实测 227 条）连同前置/后置/负面一起抄进 cfg。
 * 抄完就是本地数据，RBQ 卸了也照常生效——这正是「只留一个插件」的前提。
 */
function importArtistPresets({ silent = false } = {}) {
  const bundle = importFromRbq();
  if (!bundle || !bundle.presets.length) {
    if (!silent) log('RBQ 里没有可导入的提示词预设（或 RBQ 未加载）', 'warn');
    return 0;
  }
  const cfg = state.cfg;
  cfg.artistPresets = JSON.stringify(bundle.presets);
  cfg.artistActiveId = bundle.activeId;
  cfg.artistPosition = bundle.position;
  cfg.artistPrefix = bundle.prefix;
  cfg.artistSuffix = bundle.suffix;
  cfg.artistNegative = bundle.negative;
  saveCfg();
  const cur = activePreset(cfg);
  log('画师串已导入：' + bundle.presets.length + ' 条 · 当前「' + (cur ? cur.name : '无') + '」· '
    + (bundle.position === 'append' ? '后置' : '前置'));
  return bundle.presets.length;
}

/** 画师串页：选择/导入/全局前后缀，全部落 cfg，出图时由 presets.applyArtist 拼进 scene。 */
function renderPresetBox(box) {
  const cfg = state.cfg;
  box.replaceChildren();

  const head = document.createElement('div');
  head.className = 'ttad-row-between';
  const info = document.createElement('span');
  info.className = 'ttad-label';
  info.textContent = presetSummary(cfg);
  const importBtn = document.createElement('button');
  importBtn.className = 'menu_button';
  importBtn.type = 'button';
  importBtn.textContent = '从 RBQ 导入';
  importBtn.addEventListener('click', () => {
    if (importArtistPresets()) renderPresetBox(box);
  });
  head.append(info, importBtn);
  box.appendChild(head);

  const enabled = checkbox('artistEnabled', '启用画师串（关掉则只用质量前缀）');
  box.appendChild(enabled);

  if (!presetCount(cfg)) {
    box.appendChild(hint('本机还没有画师串。点「从 RBQ 导入」会把 RBQ 的提示词预设整仓抄过来'
      + '（含每条的正面/负面/后缀，以及全局前置、后置、负面），之后关掉 RBQ 也照常生效。'));
    return;
  }

  const list = presetList(cfg);
  const select = document.createElement('select');
  for (const p of list) {
    const opt = document.createElement('option');
    opt.value = p.id;
    opt.textContent = p.name;
    select.appendChild(opt);
  }
  const cur = activePreset(cfg);
  if (cur) select.value = cur.id;
  select.addEventListener('change', () => {
    cfg.artistActiveId = select.value;
    saveCfg();
    renderPresetBox(box);
  });
  box.appendChild(field('当前画师串（' + list.length + ' 条）', select));

  box.appendChild(selectInput('artistPosition', '拼接位置', [
    ['prepend', '前置：串在最前（RBQ 默认）'],
    ['append', '后置：串在场景之后'],
  ]));
  box.appendChild(textArea('artistPrefix', '全局前缀（每张图都会加，放最前）', 2));
  box.appendChild(textArea('artistSuffix', '全局后缀（放最后）', 2));
  box.appendChild(textArea('artistNegative', '全局负面（并进每段 negative）', 2));

  const preview = document.createElement('textarea');
  preview.className = 'ttad-preset-preview';
  preview.readOnly = true;
  preview.rows = 6;
  preview.value = cur
    ? [cur.positive || '(空)', cur.positiveSuffix ? '后缀：' + cur.positiveSuffix : '', cur.negative ? '负面：' + cur.negative : '']
      .filter(Boolean).join('\n')
    : '';
  box.appendChild(hint('当前这条的原始 tag（只读）'));
  box.appendChild(preview);
}

async function bootstrap() {
  await waitForHost(30000);
  const { st, ext } = await loadST();
  state.st = st;
  state.ext = ext;
  const ctx = ext.getContext();
  const settings = ext.extension_settings;
  if (!settings) {
    log('extension_settings 不可用', 'error');
    return;
  }
  state.settings = settings;
  settings[EXT_ID] = Object.assign({}, DEFAULTS, settings[EXT_ID] || {});
  state.cfg = readConfig(settings);

  adoptLlmSettings();
  log('已加载，等待 RBQ 就绪…');
  const rbq = await waitForRBQ(90000);
  if (!rbq) {
    log('RBQ 90s 内未就绪；出图会失败，但设置面板仍可用', 'warn');
  } else {
    log('RBQ 就绪：version ' + (rbq.version || '?') + '，generationContextVersion ' + rbq.api.generationContextVersion);
    adoptNaiSettings();
  }
  // 画师串只在本地为空时自动抄一次；之后以本地为准（用户可能自己改过前缀/选择）。
  if (state.cfg.autoImportArtist && !presetCount(state.cfg)) importArtistPresets({ silent: true });

  mountConsole();

  const events = st.eventTypes || ctx.eventTypes || {};
  const source = ctx.eventSource;
  for (const name of ['MESSAGE_RECEIVED', 'MESSAGE_SWIPED']) {
    const type = events[name];
    if (!type || !source) continue;
    source.on(type, (messageId) => {
      const id = Number.isInteger(messageId) ? messageId : ((ctxOf()?.chat?.length || 1) - 1);
      scheduleAuto(id);
    });
  }
  log('事件钩子已挂载');

  registerSlash();

  const chatChanged = events.CHAT_CHANGED;
  if (chatChanged && source) {
    source.on(chatChanged, () => {
      setTimeout(() => { replayAll().catch((err) => console.warn('[tt-agent-draw] 重放失败', err)); }, 1200);
    });
  }
  // 接管 RBQ 子插件「📷 开始解析/生成 tag」：捕获阶段拦截，直接走本扩展的六段管线。
  // 该按钮由 RBQ 的 smart-draw-trigger 绑定，不拦的话它会用单次 LLM 判定出图。
  document.addEventListener('click', (ev) => {
    const btn = ev.target instanceof Element ? ev.target.closest('.st-scene-trigger-generate') : null;
    if (!btn || btn.closest('.tt-agent-draw-card')) return;
    if (!state.cfg.enabled || !state.cfg.interceptTrigger) return;
    const mes = btn.closest('.mes');
    const raw = mes && mes.getAttribute('mesid');
    const messageId = Number(raw);
    if (!Number.isInteger(messageId)) return;
    ev.preventDefault();
    ev.stopPropagation();
    ev.stopImmediatePropagation();
    log('已接管「开始解析/生成 tag」→ 改走六段管线（消息 ' + messageId + '）');
    runOnce({ messageId }).catch((err) => log('管线失败：' + err.message, 'error'));
  }, true);

  // 页面刷新不会触发 CHAT_CHANGED，聊天是直接恢复的；这里补一次首屏重放。
  setTimeout(() => {
    replayAll().catch((err) => console.warn('[tt-agent-draw] 首屏重放失败', err));
  }, 2500);
  window.__TT_AGENT_DRAW__ = { state, runOnce, drawFromLast, replayAll, clearMessage, version: VERSION };
  log('初始化完成');
}

/** 复用上一次规划结果直接出图，跳过全部模型调用（验收 / 调渠道用）。 */
async function drawFromLast(index = 0) {
  const run = state.lastRun;
  if (!run || !run.plan || !run.plan.segments) throw new Error('还没有可复用的规划结果，先跑一次规划');
  const source = run.plan.segments[index];
  if (!source) throw new Error('规划里没有第 ' + (index + 1) + ' 段');
  const messageId = run.ctx ? run.ctx.messageId : (ctxOf()?.chat?.length || 1) - 1;
  const seg = toRBQSegment(state.cfg, source);
  log('复用第 ' + (index + 1) + ' 段出图：' + seg.scene);
  const result = await drawSegment(state.cfg, messageId, seg, (p) => { if (p) log('出图：' + p); });
  const card = await renderCard(state.cfg, messageId, seg, result);
  log('出图完成 ' + Math.round((result.durationMs || 0) / 100) / 10 + 's / seed ' + result.seed + (card ? '，已插入内联卡片' : '，内联卡片插入失败'));
  return { messageId, segment: seg, result, card };
}

/** 清掉一条消息里本扩展留下的所有卡片与记录（位置乱、试跑留下的垃圾卡都靠它收拾）。 */
async function clearMessage(messageId) {
  const ctx = ctxOf();
  const msg = ctx && ctx.chat ? ctx.chat[messageId] : null;
  if (!msg) return 0;
  const records = (msg.extra && msg.extra.rbq_images) || [];
  const keep = records.filter((r) => !r || r.reason !== state.cfg.drawReason);
  const removed = records.length - keep.length;
  if (msg.extra) {
    msg.extra.rbq_images = keep;
    if (msg.extra.rbq_image && msg.extra.rbq_image.reason === state.cfg.drawReason) delete msg.extra.rbq_image;
  }
  const mes = document.querySelector('.mes[mesid="' + messageId + '"]');
  if (mes) mes.querySelectorAll('.tt-agent-draw-card').forEach((el) => el.remove());
  try {
    if (typeof ctx.saveChat === 'function') await ctx.saveChat();
  } catch (err) {
    console.warn('[tt-agent-draw] 清空卡片后保存失败', err);
  }
  log('已清空消息 ' + messageId + ' 的 ' + removed + ' 条记录');
  return removed;
}

/** 聊天重渲染后，把已存在的图片记录重新画回内联卡片（blob URL 会随页面失效）。 */
async function replayAll(limit = 40) {
  const ctx = ctxOf();
  if (!ctx || !ctx.chat) return 0;
  let total = 0;
  const start = Math.max(0, ctx.chat.length - limit);
  for (let i = start; i < ctx.chat.length; i++) {
    const msg = ctx.chat[i];
    const records = (msg?.extra?.rbq_images) || [];
    if (!records.some((r) => r && r.reason === state.cfg.drawReason)) continue;
    if (!document.querySelector('.mes[mesid="' + i + '"]')) continue;
    total += await replayCards(state.cfg, i);
  }
  if (total) log('已重放 ' + total + ' 张图片卡片');
  return total;
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => { bootstrap(); }, { once: true });
} else {
  bootstrap();
}
