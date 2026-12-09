// UI 层：悬浮球 + 控制台。RBQ 的交互长得就是这个样子（点球出面板），
// 不塞进「扩展设置」是因为那里有几十个折叠块，生图按钮要滑半天才找到。
// 这一层只管搭 DOM 与布局，配置读写由 index.js 传进来的 builders 负责。

const FAB_ID = 'tt-agent-draw-fab';
const CONSOLE_ID = 'tt-agent-draw-console';
const POS_KEY = 'ttAgentDrawFabPos';

function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text != null) node.textContent = text;
  return node;
}

/** 悬浮球：可拖动、记住位置、点击开控制台，长按拖动不误触打开。 */
function createFab(onOpen) {
  const fab = el('button', 'ttad-fab');
  fab.id = FAB_ID;
  fab.type = 'button';
  fab.title = 'TT Agent Draw：点开控制台，拖动可换位置';
  fab.setAttribute('aria-label', 'TT Agent Draw 控制台');
  fab.innerHTML =
    '<svg viewBox="0 0 24 24" aria-hidden="true" width="22" height="22">' +
    '<path fill="currentColor" d="M12 3a9 9 0 100 18 9 9 0 000-18zm0 2a7 7 0 017 7h-4a3 3 0 00-6 0H5a7 7 0 017-7z"/>' +
    '</svg><span class="ttad-fab-dot"></span>';

  const saved = (() => {
    try { return JSON.parse(localStorage.getItem(POS_KEY) || 'null'); } catch { return null; }
  })();
  const place = (left, top) => {
    const w = fab.offsetWidth || 48;
    const h = fab.offsetHeight || 48;
    const maxL = Math.max(4, window.innerWidth - w - 4);
    const maxT = Math.max(4, window.innerHeight - h - 4);
    fab.style.left = Math.min(maxL, Math.max(4, left)) + 'px';
    fab.style.top = Math.min(maxT, Math.max(4, top)) + 'px';
  };
  if (saved && Number.isFinite(saved.x) && Number.isFinite(saved.y)) {
    requestAnimationFrame(() => place(saved.x, saved.y));
  }

  let dragging = false;
  let moved = false;
  let startX = 0;
  let startY = 0;
  let originX = 0;
  let originY = 0;

  fab.addEventListener('pointerdown', (ev) => {
    if (ev.button !== 0 && ev.pointerType === 'mouse') return;
    dragging = true;
    moved = false;
    const rect = fab.getBoundingClientRect();
    startX = ev.clientX;
    startY = ev.clientY;
    originX = rect.left;
    originY = rect.top;
    fab.setPointerCapture(ev.pointerId);
    ev.preventDefault();
  });

  fab.addEventListener('pointermove', (ev) => {
    if (!dragging) return;
    const dx = ev.clientX - startX;
    const dy = ev.clientY - startY;
    if (Math.abs(dx) + Math.abs(dy) > 4) moved = true;
    place(originX + dx, originY + dy);
  });

  const stop = (ev) => {
    if (!dragging) return;
    dragging = false;
    try { fab.releasePointerCapture(ev.pointerId); } catch { /* 指针已释放 */ }
    if (!moved) { onOpen(); return; }
    const rect = fab.getBoundingClientRect();
    try { localStorage.setItem(POS_KEY, JSON.stringify({ x: rect.left, y: rect.top })); } catch { /* 隐私模式 */ }
  };
  fab.addEventListener('pointerup', stop);
  fab.addEventListener('pointercancel', () => { dragging = false; });
  // 键盘/读屏激活走 click（detail === 0），指针点击已经在 pointerup 里处理过，别再开两次。
  fab.addEventListener('click', (ev) => { if (ev.detail === 0) onOpen(); });

  window.addEventListener('resize', () => {
    const rect = fab.getBoundingClientRect();
    place(rect.left, rect.top);
  });
  return fab;
}

/**
 * 控制台：左导航 + 右内容（PC），窄屏变全屏抽屉 + 顶部横滑标签。
 * @param {{sections: Array<{id:string,title:string,icon:string,render:Function}>}} opts
 */
function createConsole(sections) {
  const wrap = el('div', 'ttad-console-wrap');
  wrap.id = CONSOLE_ID;
  wrap.hidden = true;

  const backdrop = el('div', 'ttad-backdrop');
  const dialog = el('div', 'ttad-console');
  dialog.setAttribute('role', 'dialog');
  dialog.setAttribute('aria-modal', 'true');
  dialog.setAttribute('aria-label', 'TT Agent Draw 控制台');

  const head = el('div', 'ttad-head');
  const title = el('div', 'ttad-title');
  title.innerHTML = '<b>TT Agent Draw</b><span class="ttad-ver"></span>';
  const headRight = el('div', 'ttad-head-right');
  const statusPill = el('span', 'ttad-status', '就绪');
  const closeBtn = el('button', 'ttad-icon-btn', '✕');
  closeBtn.type = 'button';
  closeBtn.title = '关闭（Esc）';
  headRight.append(statusPill, closeBtn);
  head.append(title, headRight);

  const body = el('div', 'ttad-body');
  const nav = el('div', 'ttad-nav');
  const paneHost = el('div', 'ttad-panes');

  const panes = new Map();
  const navBtns = new Map();
  const activate = (id) => {
    for (const [key, pane] of panes) pane.hidden = key !== id;
    for (const [key, btn] of navBtns) btn.classList.toggle('active', key === id);
    try { localStorage.setItem('ttAgentDrawTab', id); } catch { /* ignore */ }
  };
  for (const sec of sections) {
    const btn = el('button', 'ttad-nav-btn');
    btn.type = 'button';
    btn.innerHTML = '<span class="ttad-nav-icon">' + sec.icon + '</span><span>' + sec.title + '</span>';
    btn.addEventListener('click', () => activate(sec.id));
    nav.appendChild(btn);
    navBtns.set(sec.id, btn);

    const pane = el('section', 'ttad-pane');
    pane.dataset.pane = sec.id;
    const node = sec.render();
    if (node) pane.appendChild(node);
    paneHost.appendChild(pane);
    panes.set(sec.id, pane);
  }

  body.append(nav, paneHost);
  dialog.append(head, body);
  wrap.append(backdrop, dialog);

  const open = () => {
    wrap.hidden = false;
    document.body.classList.add('ttad-open');
    let last = 'overview';
    try { last = localStorage.getItem('ttAgentDrawTab') || 'overview'; } catch { /* ignore */ }
    activate(panes.has(last) ? last : 'overview');
  };
  const close = () => {
    wrap.hidden = true;
    document.body.classList.remove('ttad-open');
  };
  closeBtn.addEventListener('click', close);
  backdrop.addEventListener('click', close);
  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape' && !wrap.hidden) close();
  });

  return { wrap, dialog, statusPill, verEl: title.querySelector('.ttad-ver'), open, close, activate, panes };
}

/**
 * 挂载整套 UI。
 * @param {object} cfg 扩展状态对象（含 cfg / logs / panel / statusEl / logBox 等字段）
 * @param {object} b    field builders：checkbox/numberInput/selectInput/textInput/textArea/hint/grid
 * @param {object} handlers { run, dryRun, abort, replay, wipe, clearLog, version }
 */
export function mountUI({ state, b, handlers }) {
  const overview = () => {
    const box = el('div', 'ttad-stack');

    const row = el('div', 'ttad-actions');
    const mk = (text, fn, cls) => {
      const btn = el('button', 'menu_button' + (cls ? ' ' + cls : ''), text);
      btn.type = 'button';
      btn.addEventListener('click', fn);
      row.appendChild(btn);
      return btn;
    };
    const runBtn = mk('对最新消息生图', () => handlers.run(), 'ttad-primary');
    const dryBtn = mk('仅规划（不出图）', () => handlers.dryRun());
    const abortBtn = mk('中止', () => handlers.abort(), 'ttad-abort');
    abortBtn.style.display = 'none';
    abortBtn.disabled = true;
    const replayBtn = mk('重放已有图片', () => handlers.replay());
    const wipeBtn = mk('清空本消息图片', () => handlers.wipe());

    state.actionBtns = [runBtn, dryBtn, replayBtn, wipeBtn];
    state.abortBtn = abortBtn;
    state.statusEl = el('div', 'ttad-statusline', state.statusText || '就绪');

    const quick = el('div', 'ttad-chips');
    quick.append(
      b.checkbox('enabled', '启用管线'),
      b.checkbox('autoRun', '新消息自动运行'),
      b.checkbox('interceptTrigger', '接管 RBQ 按钮'),
      b.checkbox('showDebug', '详细日志'),
    );

    const logHead = el('div', 'ttad-row-between');
    logHead.append(el('span', 'ttad-label', '运行日志'));
    const logBtns = el('div', 'ttad-actions');
    const clearBtn = el('button', 'menu_button', '清空日志');
    clearBtn.type = 'button';
    clearBtn.addEventListener('click', () => handlers.clearLog());
    const copyBtn = el('button', 'menu_button', '复制日志');
    copyBtn.type = 'button';
    copyBtn.addEventListener('click', () => {
      const text = (state.logs || []).map((l) => l.message).join('\n');
      navigator.clipboard?.writeText(text).catch(() => {});
    });
    logBtns.append(clearBtn, copyBtn);
    logHead.append(logBtns);

    state.logBox = el('div', 'tt-agent-draw-log ttad-log');
    for (const line of state.logs || []) {
      const item = el('div', 'tt-agent-draw-log-line tt-agent-draw-log-' + line.level,
        (line.level === 'error' ? '⛔ ' : line.level === 'warn' ? '⚠️ ' : '• ') + line.message);
      state.logBox.appendChild(item);
    }

    box.append(row, state.statusEl, quick, logHead, state.logBox);
    return box;
  };

  const pipeline = () => {
    const g = el('div', 'tt-agent-draw-grid');
    g.append(
      b.numberInput('contextMessages', '上下文条数', 1, 30),
      b.numberInput('maxSegments', '规划镜头上限', 1, 12),
      b.numberInput('minDrawsPerRun', '最少出图张数', 1, 10),
      b.numberInput('maxDrawsPerRun', '最多出图张数', 1, 12),
      b.numberInput('criticRounds', '质检回炉轮数', 0, 5),
      b.selectInput('pickMode', '取图逻辑', [
        ['scenes', '分镜归纳后选帧（连贯，推荐）'],
        ['paragraphs', '按正文段落切分（同 RBQ 原逻辑）'],
      ]),
      b.checkbox('insertAtQuote', '卡片插到正文对应段落'),
      b.checkbox('redrawReplaces', '重规划时整组替换旧图'),
      b.checkbox('aspectPerPick', '按选帧画幅出图（临时改尺寸后还原）'),
      b.numberInput('lorebookTopK', '标签模板命中数', 0, 20),
      b.numberInput('debounceMs', '自动触发去抖(ms)', 200, 20000, 100),
      b.numberInput('brainTemperature', '取样温度', 0, 1.5, 0.05),
    );
    const g2 = el('div', 'tt-agent-draw-grid');
    g2.append(
      b.checkbox('useWorldInfo', '注入世界书'),
      b.checkbox('useLorebook', '注入 RBQ 标签模板'),
      b.checkbox('usePersona', '注入 persona'),
      b.checkbox('applyCharCaptions', '使用多角色 char_captions'),
      b.checkbox('useCharMemory', '继承角色外貌记忆'),
      b.checkbox('autoWeight', '自动配权（主角加强，配角不加）'),
      b.numberInput('autoWeightMax', '每个角色最多加权 tag 数', 0, 20),
      b.textInput('drawReason', '出图来源标记'),
    );
    // 画风预设：卡片上的「🎨 换画风」按这个列表轮换。打样只为看风格，
    // 用固定主体 + 缩略图，不写聊天记录，所以随便点都不会把记录搞乱。
    const styleBox = el('div', 'ttad-styles');
    state.styleBox = styleBox;
    const styleField = b.textArea('stylePresets', '画风预设（一行「名称|tags」，第一条是默认）', 5);
    const rerenderStyles = () => {
      try { handlers.renderStyles?.(styleBox); } catch (err) { console.warn('[tt-agent-draw] 画风区渲染失败', err); }
    };
    styleField.querySelector('textarea')?.addEventListener('change', rerenderStyles);
    queueMicrotask(rerenderStyles);

    const box = el('div', 'ttad-stack');
    box.append(
      el('div', 'ttad-label', '上下文与镜头'), g,
      el('div', 'ttad-label', '注入内容'), g2,
      el('div', 'ttad-label', '画风预设'), styleField, styleBox,
    );
    return box;
  };

  // 画师串单独一页：它只是「往 scene 前后拼 tag」，和分镜管线没关系，
  // 放在管线页里会让人以为改了它就跑的是另一套规划逻辑。
  const artists = () => {
    const box = el('div', 'ttad-stack');
    state.presetBox = box;
    queueMicrotask(() => {
      try { handlers.renderPresets?.(box); } catch (err) { console.warn('[tt-agent-draw] 画师串页渲染失败', err); }
    });
    return box;
  };

  const channel = () => {
    const engineBox = el('div', 'tt-agent-draw-grid');
    engineBox.append(
      b.selectInput('engine', '出图引擎', [
        ['native', '内建直连 NAI（推荐，不依赖 RBQ）'],
        ['rbq', '交给 SillyTavern-RBQ-Draw'],
      ]),
      b.textInput('naiBaseUrl', 'NAI 地址（留空复用 RBQ）', 'https://gnai.rbq.my'),
      b.textInput('naiApiKey', 'NAI API Key（留空复用 RBQ）'),
      b.textInput('naiModel', 'NAI 模型'),
      b.textInput('naiSizePreset', '默认画幅（宽x高）', '1216x832'),
      b.numberInput('naiSteps', '步数', 1, 50),
      b.textInput('naiSampler', '采样器'),
      b.numberInput('naiScale', 'CFG Scale', 0, 10, 0.5),
      b.numberInput('naiTimeoutMs', '单图超时(ms)', 10000, 600000, 5000),
    );
    const g = el('div', 'tt-agent-draw-grid');
    g.append(
      b.textInput('llmBaseUrl', 'LLM Base URL', 'https://api.example.com/v1'),
      b.textInput('llmModel', 'LLM 主模型'),
      b.textInput('llmApiKey', 'LLM API Key（留空复用 RBQ）'),
      b.textArea('llmModels', '备用模型（逗号分隔，拒答时轮换）', 2),
      b.textArea('llmProviders', '多通道（名字|Base URL|Key|模型1, 模型2；一行一个）', 4),
      b.textArea('jailbreak', '系统提示破甲后缀', 4),
      b.checkbox('useRbqJailbreak', '复用 RBQ 破甲预设（非 Claude 通道）'),
      b.checkbox('prefillJson', 'assistant 预填 JSON（压思维链）'),
    );
    const box = el('div', 'ttad-stack');
    box.append(
      el('div', 'ttad-label', '出图通道'),
      b.hint('内建通道自己 POST /ai/generate-image、自己解 zip、自己存图，装不装 RBQ 都能出图；NAI 字段留空时自动复用 RBQ 的配置。'),
      engineBox,
      el('div', 'ttad-label', '文字通道（分镜 / 选帧 / tag / 质检）'),
      b.hint('三条通道按「直连 → RBQ 内置 → ST 原生」降级；被拒答或返回非 JSON 时自动换下一个模型。'),
      g,
    );
    return box;
  };

  const review = () => {
    const g = el('div', 'tt-agent-draw-grid');
    g.append(
      b.checkbox('vlmReview', '启用 VLM 视觉复核'),
      b.numberInput('vlmRounds', '复核回炉次数', 0, 3),
      b.textInput('vlmModel', '视觉复核模型'),
      b.textArea('vlmModels', '视觉复核备用模型（逗号分隔）', 2),
      b.textInput('vlmBaseUrl', '视觉复核 Base URL（留空复用主通道）'),
      b.textInput('vlmApiKey', '视觉复核 Key（留空复用主通道）'),
    );
    const adv = el('details', 'tt-agent-draw-advanced');
    adv.appendChild(el('summary', null, '高级：质量前缀 / 负面词 / 预算'));
    const ag = el('div', 'tt-agent-draw-grid');
    ag.append(
      b.textArea('qualityPrefix', '质量前缀', 2),
      b.textArea('baseNegative', '基础负面词', 3),
      b.textArea('charUcDefault', '默认角色负面词', 2),
      b.numberInput('maxTagBudget', '单图 tag 上限', 10, 200),
      b.numberInput('worldInfoChars', '世界书字符预算', 0, 40000, 500),
      b.numberInput('lorebookChars', '标签模板字符预算', 0, 40000, 500),
      b.numberInput('characterCardChars', '角色卡字符预算', 0, 20000, 250),
    );
    adv.appendChild(ag);
    const box = el('div', 'ttad-stack');
    box.append(b.hint('① 视觉复核：出图后交给多模态模型验收（人数/外观/服装/体位/崩坏），不合格自动回炉。关闭时不额外调用任何 API。'), g, adv);
    return box;
  };

  const ui = createConsole([
    { id: 'overview', title: '概览', icon: '◎', render: overview },
    { id: 'pipeline', title: '管线', icon: '≈', render: pipeline },
    { id: 'artist', title: '画师串', icon: '✎', render: artists },
    { id: 'channel', title: '通道', icon: '⇄', render: channel },
    { id: 'review', title: '复核·高级', icon: '◍', render: review },
  ]);
  ui.verEl.textContent = 'v' + (handlers.version || '');
  document.body.appendChild(ui.wrap);

  const fab = createFab(() => ui.open());
  document.body.appendChild(fab);

  // 悬浮球右上角小点：跑起来就亮，收起状态也能看出在干活。
  state.fab = fab;
  state.panel = ui.dialog;
  const setStatus = (text) => {
    state.statusText = text;
    if (state.statusEl) state.statusEl.textContent = text;
    ui.statusPill.textContent = text;
    fab.classList.toggle('ttad-fab-busy', !!state.busy);
  };
  return { ...ui, setStatus, fab };
}
