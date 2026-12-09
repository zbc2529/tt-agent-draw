// TT Agent Draw — a multi-round agent pipeline that decides image tags before
// RBQ's NAI channel ever sees them. SillyTavern/TauriTavern third-party extension.

import { EXT_ID, DEFAULTS, readConfig } from './agent/config.js';
import { loadST, getRBQ, waitForRBQ, waitForHost, sleep } from './agent/env.js';
import { runAgentDraw, retagSegment as retagOne } from './agent/pipeline.js';
import { toRBQSegment, drawSegment, renderCard, replayCards, setRetagImpl, clearMessageDraws } from './agent/render.js';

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
}

/** 忙碌时把跑不动的按钮置灰、把「中止」点亮：点了没反应是这类扩展最容易被骂的地方。 */
function syncBusy() {
  for (const btn of state.actionBtns || []) btn.disabled = state.busy;
  if (state.abortBtn) {
    state.abortBtn.disabled = !state.busy;
    state.abortBtn.style.display = state.busy ? '' : 'none';
  }
  if (state.panel) state.panel.classList.toggle('tt-agent-draw-running', !!state.busy);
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

async function runOnce({ messageId = null, dryRun = false } = {}) {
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
    if (!dryRun && state.cfg.redrawReplaces) {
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

function buildPanel(st) {
  const root = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');
  if (!root) {
    log('找不到扩展设置容器，稍后重试', 'warn');
    return null;
  }
  const details = document.createElement('div');
  details.className = 'tt-agent-draw-panel';
  details.id = 'tt-agent-draw-panel';

  const header = document.createElement('div');
  header.className = 'tt-agent-draw-header';
  const title = document.createElement('b');
  title.textContent = 'TT Agent Draw · 多轮生图';
  const badge = document.createElement('span');
  badge.className = 'tt-agent-draw-badge';
  badge.textContent = 'RBQ 智能生图';
  header.append(title, badge);

  const actions = document.createElement('div');
  actions.className = 'tt-agent-draw-actions';

  const runBtn = document.createElement('button');
  runBtn.className = 'menu_button';
  runBtn.textContent = '对最新消息生图';
  runBtn.addEventListener('click', () => runOnce({}));

  const dryBtn = document.createElement('button');
  dryBtn.className = 'menu_button';
  dryBtn.textContent = '仅规划（不出图）';
  dryBtn.addEventListener('click', () => runOnce({ dryRun: true }));

  const clearBtn = document.createElement('button');
  clearBtn.className = 'menu_button';
  clearBtn.textContent = '清空日志';
  clearBtn.addEventListener('click', () => {
    state.logs = [];
    if (state.logBox) state.logBox.replaceChildren();
  });

  const replayBtn = document.createElement('button');
  replayBtn.className = 'menu_button';
  replayBtn.textContent = '重放已有图片';
  replayBtn.addEventListener('click', () => replayAll());

  const wipeBtn = document.createElement('button');
  wipeBtn.className = 'menu_button';
  wipeBtn.type = 'button';
  wipeBtn.textContent = '清空本消息图片';
  wipeBtn.title = '删掉最新一条消息里本扩展的卡片与记录（位置乱的旧卡用它收拾）';
  wipeBtn.addEventListener('click', async () => {
    const ctx = ctxOf();
    const last = ctx && ctx.chat ? ctx.chat.length - 1 : -1;
    if (last < 0) return;
    wipeBtn.disabled = true;
    try { await clearMessage(last); } finally { wipeBtn.disabled = false; }
  });

  const abortBtn = document.createElement('button');
  abortBtn.className = 'menu_button tt-agent-draw-abort';
  abortBtn.type = 'button';
  abortBtn.textContent = '中止';
  abortBtn.title = '当前这一步停不下来，但下一个阶段不再出发（最多等到本次 API 返回）';
  abortBtn.style.display = 'none';
  abortBtn.disabled = true;
  abortBtn.addEventListener('click', () => {
    state.abort = true;
    setStatus('中止中…（等当前这一步 API 返回）');
    log('收到中止指令：本阶段结束后停止', 'warn');
  });

  state.actionBtns = [runBtn, dryBtn, replayBtn, wipeBtn];
  state.abortBtn = abortBtn;
  actions.append(runBtn, dryBtn, abortBtn, replayBtn, wipeBtn);

  state.statusEl = document.createElement('div');
  state.statusEl.className = 'tt-agent-draw-status';
  state.statusEl.textContent = '就绪';

  state.logBox = document.createElement('div');
  state.logBox.className = 'tt-agent-draw-log';

  const grid = document.createElement('div');
  grid.className = 'tt-agent-draw-grid';
  grid.append(
    checkbox('enabled', '启用管线'),
  checkbox('interceptTrigger', '接管「开始解析/生成 tag」按钮'),
    checkbox('autoRun', '新消息自动运行'),
    checkbox('useWorldInfo', '注入世界书'),
    checkbox('useLorebook', '注入 RBQ 标签模板'),
    checkbox('usePersona', '注入 persona'),
    checkbox('applyCharCaptions', '使用多角色 char_captions'),
    checkbox('showDebug', '详细日志'),
    numberInput('contextMessages', '上下文条数', 1, 30),
    numberInput('maxSegments', '规划段数上限', 1, 12),
    numberInput('minDrawsPerRun', '最少出图张数', 1, 10),
    numberInput('maxDrawsPerRun', '最多出图张数', 1, 12),
    numberInput('criticRounds', '质检回炉轮数', 0, 5),
    selectInput('pickMode', '取图逻辑', [
      ['scenes', '分镜归纳后选帧（连贯，推荐）'],
      ['paragraphs', '按正文段落切分（同 RBQ 原逻辑）'],
    ]),
    checkbox('drawAllSegments', '每入选一幕各出一张（多图）'),
    checkbox('insertAtQuote', '卡片插到正文对应段落'),
    checkbox('redrawReplaces', '重规划时整组替换旧图'),
    checkbox('aspectPerPick', '按选帧画幅出图（临时改尺寸后还原）'),
    numberInput('imagesPerRun', '非「每幕一张」时的张数', 1, 4),
    numberInput('lorebookTopK', '标签模板命中数', 0, 20),
    numberInput('debounceMs', '自动触发去抖(ms)', 200, 20000, 100),
    numberInput('brainTemperature', '取样温度', 0, 1.5, 0.05),
    textInput('drawReason', '出图来源标记'),
    textInput('llmBaseUrl', 'LLM Base URL', 'https://api.example.com/v1'),
    textInput('llmModel', 'LLM 主模型', '[enterprise]gemini-4-argon'),
    textInput('llmApiKey', 'LLM API Key（留空复用 RBQ）'),
    textArea('llmModels', '备用模型（逗号分隔，拒答时轮换）', 2),
    textArea('llmProviders', '多通道（名字|Base URL|Key|模型1, 模型2；一行一个，按顺序降级）', 4),
    textArea('jailbreak', '系统提示破甲后缀', 4),
    checkbox('useRbqJailbreak', '复用 RBQ 破甲预设（中文视觉解析引擎，非 Claude 通道）'),
    checkbox('prefillJson', 'assistant 预填 JSON（跳过开场白/拒答，压制思维链）'),
    checkbox('useCharMemory', '继承 RBQ 角色外貌记忆（baseTags + 当前服装）'),
    checkbox('autoWeight', '② 自动配权（主角加强，配角与环境不加）'),
    numberInput('autoWeightMax', '每个角色最多加权 tag 数', 0, 20),
  );

  const vlmGrid = document.createElement('div');
  vlmGrid.className = 'tt-agent-draw-grid';
  const vlmHint = document.createElement('div');
  vlmHint.className = 'tt-agent-draw-hint';
  vlmHint.textContent = '① 视觉复核：出图后把图交给多模态模型验收（人数/外观/服装/体位/崩坏），不合格自动回炉重画一次。关闭时不额外调用任何 API。';
  vlmGrid.append(
    checkbox('vlmReview', '启用 VLM 视觉复核'),
    numberInput('vlmRounds', '复核回炉次数', 0, 3),
    textInput('vlmModel', '视觉复核模型', '[官逆]gemini-4-argon'),
    textArea('vlmModels', '视觉复核备用模型（逗号分隔）', 2),
    textInput('vlmBaseUrl', '视觉复核 Base URL（留空复用主通道）'),
    textInput('vlmApiKey', '视觉复核 Key（留空复用主通道）'),
  );

  const advanced = document.createElement('details');
  advanced.className = 'tt-agent-draw-advanced';
  const summary = document.createElement('summary');
  summary.textContent = '高级：质量前缀 / 负面词 / 预算';
  const advGrid = document.createElement('div');
  advGrid.className = 'tt-agent-draw-grid';
  advGrid.append(
    textArea('qualityPrefix', '质量前缀', 2),
    textArea('baseNegative', '基础负面词', 3),
    textArea('charUcDefault', '默认角色负面词', 2),
    numberInput('maxTagBudget', '单图 tag 上限', 10, 200),
    numberInput('worldInfoChars', '世界书字符预算', 0, 40000, 500),
    numberInput('lorebookChars', '标签模板字符预算', 0, 40000, 500),
    numberInput('characterCardChars', '角色卡字符预算', 0, 20000, 250),
  );
  advanced.append(summary, advGrid);

  details.append(header, actions, state.statusEl, grid, advanced, vlmHint, vlmGrid, state.logBox);
  root.appendChild(details);
  state.panel = details;
  return details;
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

  log('已加载，等待 RBQ 就绪…');
  const rbq = await waitForRBQ(90000);
  if (!rbq) {
    log('RBQ 90s 内未就绪；出图会失败，但设置面板仍可用', 'warn');
  } else {
    log('RBQ 就绪：version ' + (rbq.version || '?') + '，generationContextVersion ' + rbq.api.generationContextVersion);
  }

  buildPanel(st);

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
  window.__TT_AGENT_DRAW__ = { state, runOnce, drawFromLast, replayAll, clearMessage, version: '0.3.9' };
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
