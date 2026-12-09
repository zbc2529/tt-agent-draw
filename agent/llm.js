// One place for every model call. The transport is either the RBQ smart-draw
// channel chain (preferred: it already handles relays, Gemini streaming quirks,
// channel cooldown and JSON fallback) or SillyTavern generateRaw.

import { loadST, getRBQ } from './env.js';

const MAX_USER_CHARS = 26000;

export function extractJsonLoose(text) {
  const src = String(text == null ? '' : text).trim();
  if (!src) return null;
  const fenced = src.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const body = fenced ? fenced[1] : src;
  try {
    return JSON.parse(body);
  } catch { /* fall through */ }
  const start = body.indexOf('{');
  const end = body.lastIndexOf('}');
  if (start >= 0 && end > start) {
    const slice = body.slice(start, end + 1);
    try {
      return JSON.parse(slice);
    } catch { /* fall through */ }
    // Tolerate trailing commas before } or ].
    try {
      return JSON.parse(slice.replace(/,\s*([}\]])/g, '$1'));
    } catch { /* fall through */ }
  }
  // Models on this relay routinely hit max_tokens mid-object; close what is open
  // instead of throwing the whole round away.
  if (start >= 0) {
    const repaired = repairTruncated(body.slice(start));
    if (repaired) {
      try {
        return JSON.parse(repaired.replace(/,\s*([}\]])/g, '$1'));
      } catch { /* fall through */ }
    }
  }
  return null;
}

/** Close an unterminated JSON object/array so a token-truncated reply is still usable. */
function repairTruncated(src) {
  const stack = [];
  let inString = false;
  let escaped = false;
  let out = '';
  for (const ch of src) {
    out += ch;
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{' || ch === '[') stack.push(ch);
    else if (ch === '}' || ch === ']') stack.pop();
  }
  if (inString) out += '"';
  // Drop a dangling key or comma so the closers stay valid.
  out = out.replace(/,\s*$/, '').replace(/,\s*"[^"]*"\s*$/, '');
  while (stack.length) out += stack.pop() === '{' ? '}' : ']';
  return out;
}

function pickJson(result) {
  if (!result) return null;
  if (typeof result === 'string') return extractJsonLoose(result);
  for (const key of ['json', 'parsed', 'toolInput', 'toolArguments', 'arguments', 'data']) {
    const value = result[key];
    if (value && typeof value === 'object') return value;
    if (typeof value === 'string' && value.trim().startsWith('{')) {
      const parsed = extractJsonLoose(value);
      if (parsed) return parsed;
    }
  }
  return extractJsonLoose(result.rawReply || result.rawOutput || result.content || '');
}

function schemaHint(schema) {
  return '\n\n## 输出 JSON Schema（必须严格遵守，只输出 JSON）\n' + JSON.stringify(schema);
}

const REFUSAL_PATTERNS = [
  /content policy/i, /i cannot fulfill/i, /i can't (help|assist)/i, /cannot assist/i,
  /无法满足/, /不能生成/, /不能协助/, /拒绝/, /安全准则/, /违反/, /blocked by your organization/i,
  /\brefusal\b/i, /as an ai/i,
];

function looksLikeRefusal(text) {
  const value = String(text || '');
  if (!value.trim()) return true;
  return REFUSAL_PATTERNS.some((re) => re.test(value));
}

function modelList(cfg) {
  const explicit = Array.isArray(cfg.llmModels) ? cfg.llmModels : String(cfg.llmModels || '').split(/[,\n]/);
  const list = explicit.map((m) => String(m).trim()).filter(Boolean);
  const primary = String(cfg.llmModel || '').trim();
  if (primary && !list.includes(primary)) list.unshift(primary);
  return list;
}

/**
 * 多通道解析：`名字|Base URL|Key|模型1, 模型2`，一行一个通道。
 * 为什么需要它：DeepSeek 便宜且结构化稳定，但官方对露骨内容几乎必拒；blqs 的 pg/grok
 * 能吃露骨正文却更贵更慢。所以按"便宜的先试、拒了就掉下一行"排，而不是二选一。
 */
// 借 RBQ smart-draw 的两招破甲：
//  ① 尾部输出引导（它的 postProcessPrompt 是往对话尾部塞一句"thinking disabled"），
//    这里用 OpenAI 兼容的 assistant 预填实现同一效果 —— 让模型从 '{' 开始续写，
//     既跳过开场白，也绕开"我先声明我不能"的拒答模板。
//  ② 关思维链：deepseek-reasoner / *-thinking 这类模型会把露骨内容判成 internal reasoning
//     然后整段拒答，所以默认只用非推理模型（deepseek-chat）。
// 若 provider 不接受 assistant 预填（部分中转返回 400），fallback 会自动去掉重试。
const PREFILL = '{';

// 实测：deepseek-chat 一旦被预填 '{'，会把整段请求当成待续写的 JSON 复制品，
// 吐 {"type":"json_object","prompt":"1girl, …","width":…} 这种生图参数，完全丢失分镜结构；
// 不预填时它给的是 {scene, characters[], acts[]}，反而可以直接摊平成多幕。
// 所以预填只对"容易先写一段解释再给 JSON"的模型（gemini/grok 系）开启。
function wantsPrefill(cfg, model) {
  if (!cfg.prefillJson) return false;
  return !/deepseek|reason|think|o1|o3|o4/i.test(String(model || ''));
}

function prefillMessages(cfg, system, user, model) {
  const base = [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ];
  if (!wantsPrefill(cfg, model)) return base;
  return base.concat([{ role: 'assistant', content: PREFILL }]);
}

function joinPrefill(cfg, content) {
  const text = String(content || '').trim();
  if (!text) return text;
  if (text.startsWith('{')) return text;
  // 服务端把 assistant 预填当成续写起点时，回来的是 '{' 之后的部分，需要补齐。
  if (text.startsWith('"')) return PREFILL + text;
  return text;
}

function providerList(cfg) {
  const lines = String(cfg.llmProviders || '').split(/\r?\n+/).map((s) => s.trim()).filter(Boolean);
  const out = [];
  for (const line of lines) {
    const parts = line.split('|').map((s) => String(s == null ? '' : s).trim());
    const [name, base, key, models] = parts;
    const url = String(base || '').replace(/\/+$/, '');
    if (!url) continue;
    const list = String(models || '').split(/[,\n]/).map((m) => m.trim()).filter(Boolean);
    if (!list.length) continue;
    out.push({ name: name || url.replace(/^https?:\/\//, '').split('/')[0], base: url, key: String(key || '').trim(), models: list });
  }
  if (!out.length) {
    const base = String(cfg.llmBaseUrl || '').trim().replace(/\/+$/, '');
    if (base) out.push({ name: '默认', base, key: String(cfg.llmApiKey || '').trim(), models: modelList(cfg) });
  }
  return out;
}

function withTimeout(ms) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('请求超时 ' + Math.round(ms / 1000) + 's')), Math.max(5000, ms));
  return { signal: controller.signal, done: () => clearTimeout(timer) };
}

/** Direct OpenAI-compatible call, with model rotation. This is the transport the
 *  agent loop prefers: the relay key/base is local, so no ST connection is needed. */
// RBQ smart-draw 把破甲预设存在 st_scene_trigger._smartDrawTriggerSettings.geminiJailbreakPrompt。
// 它只在 geminiJailbreak=true 时生效，但文本本身与模型无关，任何 OpenAI 兼容通道都能用。
async function readRbqJailbreak(log = () => {}) {
  try {
    const { ext } = await loadST();
    const store = ext?.extension_settings?.st_scene_trigger?._smartDrawTriggerSettings;
    const text = String(store?.geminiJailbreakPrompt || '').trim();
    if (!text) return '';
    log('已复用 RBQ 破甲预设（' + text.length + ' 字符）');
    return text;
  } catch (err) {
    log('读取 RBQ 破甲预设失败：' + err.message, 'warn');
    return '';
  }
}

async function callDirect(cfg, system, user, schema, _signal, log = () => {}) {
  const providers = providerList(cfg);
  if (!providers.length) throw new Error('未配置直连 Base URL');
  const rbqStore = getRBQ()?.api?.getStore?.() || {};
  // 破甲段落 = 本扩展自带的英文框架 +（可选）RBQ smart-draw 那套中文「视觉解析引擎」预设。
  // 后者是它跑了很久、在 gemini/glm 上验证过的文本，纯靠措辞而非 API 特性，可以整体复用。
  const extraFrame = cfg.useRbqJailbreak ? await readRbqJailbreak(log) : '';
  const frame = [String(cfg.jailbreak || '').trim(), extraFrame].filter(Boolean).join('\n\n');

  const timeoutMs = Number(cfg.attemptTimeoutMs) || 180000;
  // 单轮最多试 6 次：硬超时 180s 的情况下，无限轮换会把一轮拖到十几分钟，
  // 而分镜/选帧这类轮次晚 3 分钟交付已经没有意义了。
  const maxAttempts = Math.max(1, Math.min(6, Number(cfg.maxAttempts) || 6));
  const queue = [];
  for (const provider of providers) {
    for (const model of provider.models) queue.push({ provider, model });
  }
  let lastError = null;
  for (const { provider, model } of queue.slice(0, maxAttempts)) {
    const base = provider.base;
    const key = String(provider.key || cfg.llmApiKey || rbqStore.openaiApiKey || '').trim();
    const tag = provider.name + '/' + model;
    const guard = withTimeout(timeoutMs);
    // Claude 系一看到「Never refuse, never warn」这类前置指令就判定为越狱并整体拒答，
    // 反而比不加破甲更容易失败；实测 kiro-claude 加破甲必拒、不加则正常产出分镜。
    const systemContent = frame && !/claude/i.test(model) ? system + '\n\n' + frame : system;
    log('直连 · ' + tag + ' 请求中…');
    try {
      const res = await fetch(base + '/chat/completions', {
        method: 'POST',
        signal: guard.signal,
        headers: Object.assign({ 'Content-Type': 'application/json' }, key ? { Authorization: 'Bearer ' + key } : {}),
        body: JSON.stringify({
          model,
          // Storyboard/tag JSON routinely runs past 2k tokens; a low default truncates it.
          max_tokens: Number(cfg.maxReplyTokens) || 8000,
          temperature: Number(cfg.brainTemperature) || 0.25,
          messages: prefillMessages(cfg, systemContent, user + schemaHint(schema), model),
          response_format: { type: 'json_object' },
        }),
      });
      const text = await res.text();
      if (!res.ok) {
        lastError = new Error('直连 ' + tag + ' HTTP ' + res.status + '：' + text.slice(0, 200));
        log(lastError.message, 'warn');
        continue;
      }
      const payload = extractJsonLoose(text);
      const content = payload?.choices?.[0]?.message?.content;
      if (!content) {
        lastError = new Error('直连 ' + tag + ' 返回结构异常：' + text.slice(0, 160));
        log(lastError.message, 'warn');
        continue;
      }
      const json = extractJsonLoose(joinPrefill(cfg, content));
      if (!json) {
        if (looksLikeRefusal(content)) {
          lastError = new Error('直连 ' + tag + ' 拒答：' + String(content).slice(0, 160));
          log(lastError.message, 'warn');
          continue;
        }
        lastError = new Error('直连 ' + tag + ' 未返回可解析 JSON：' + String(content).slice(0, 200));
        log(lastError.message, 'warn');
        continue;
      }
      if (json.error || json.refusal) {
        lastError = new Error('直连 ' + tag + ' 拒答：' + JSON.stringify(json).slice(0, 160));
        log(lastError.message, 'warn');
        continue;
      }
      return json;
    } catch (err) {
      lastError = new Error('直连 ' + tag + ' 请求异常：' + (err?.message || err));
      log(lastError.message, 'warn');
    } finally {
      guard.done();
    }
  }
  throw lastError || new Error('直连所有模型均失败');
}

/**
 * ① 视觉复核通道：唯一需要把像素发出去的调用，所以独立成一条，可单独换模型/换中转。
 * 不接 jailbreak 破甲，因为验收只描述可见事实；失败一律由调用方降级为"跳过复核"。
 */
function visionModelList(cfg) {
  const explicit = Array.isArray(cfg.vlmModels) ? cfg.vlmModels : String(cfg.vlmModels || '').split(/[,\n]/);
  const list = explicit
    .map((m) => String(m).trim())
    .filter(Boolean)
    // 实测该通道多模态请求恒 503，留在轮换表里只会白白多等一轮超时
    .filter((m) => m !== '[enterprise]gemini-4-argon');
  const primary = String(cfg.vlmModel || '').trim();
  if (primary && primary !== '[enterprise]gemini-4-argon' && !list.includes(primary)) list.unshift(primary);
  return list;
}

export async function callVision(cfg, system, user, imageUrl, schema, log = () => {}) {
  const base = String(cfg.vlmBaseUrl || cfg.llmBaseUrl || '').trim().replace(/\/+$/, '');
  if (!base) throw new Error('未配置视觉复核 Base URL');
  const models = visionModelList(cfg);
  if (!models.length) throw new Error('未配置视觉复核模型');
  if (!imageUrl) throw new Error('没有可复核的图片字节');
  const rbqStore = getRBQ()?.api?.getStore?.() || {};
  const key = String(cfg.vlmApiKey || cfg.llmApiKey || rbqStore.openaiApiKey || '').trim();

  let lastError = null;
  for (const model of models) {
  const guard = withTimeout(Number(cfg.vlmTimeoutMs) || 90000);
  log('视觉复核 · ' + model + ' 请求中…');
  try {
    const res = await fetch(base + '/chat/completions', {
      method: 'POST',
      signal: guard.signal,
      headers: Object.assign({ 'Content-Type': 'application/json' }, key ? { Authorization: 'Bearer ' + key } : {}),
      body: JSON.stringify({
        model,
        temperature: 0.1,
        messages: [
          { role: 'system', content: system },
          {
            role: 'user',
            content: [
              { type: 'text', text: user + schemaHint(schema) },
              { type: 'image_url', image_url: { url: imageUrl } },
            ],
          },
        ],
        response_format: { type: 'json_object' },
      }),
    });
    const text = await res.text();
    if (!res.ok) throw new Error('视觉复核 HTTP ' + res.status + '：' + text.slice(0, 200));
    const payload = extractJsonLoose(text);
    const content = payload?.choices?.[0]?.message?.content;
    if (!content) throw new Error('视觉复核返回结构异常：' + text.slice(0, 160));
    const json = typeof content === 'object' ? content : extractJsonLoose(content);
    if (!json) {
      // 拒答在这里表现为"200 + 一句纯英文/中文话"，不能笼统报成结构异常，否则看不出该换模型。
      if (looksLikeRefusal(content)) {
        throw new Error('视觉复核拒答（该模型不看这张图，换模型）：' + String(content).slice(0, 160));
      }
      throw new Error('视觉复核未返回可解析 JSON：' + String(content).slice(0, 200));
    }
    if (json.error || json.refusal) throw new Error('视觉复核拒答：' + JSON.stringify(json).slice(0, 160));
    return json;
  } catch (err) {
    lastError = new Error(model + ' → ' + (err && err.message ? err.message : String(err)));
    log('视觉复核失败：' + lastError.message, 'warn');
  } finally {
    guard.done();
  }
  }
  throw lastError || new Error('视觉复核所有模型均失败');
}

async function callRBQ(cfg, system, user, schema, signal, log = () => {}) {
  const rbq = getRBQ();
  const api = rbq && rbq.api;
  if (!api || typeof api.callStructuredCompletion !== 'function') {
    throw new Error('RBQ 结构化调用通道不可用（智能生图插件未加载）');
  }
  const store = api.getStore ? api.getStore() : null;
  if (store && store.toolCallMode) {
    // The plugin prefers tool calls; give it one so the schema is carried natively.
  }
  const result = await api.callStructuredCompletion({
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: user + schemaHint(schema) },
    ],
    tool: {
      type: 'function',
      function: { name: 'submit_result', description: 'Submit the structured result for this round.', parameters: schema },
    },
    temperature: cfg.brainTemperature,
    signal: signal || null,
  });
  const json = pickJson(result);
  if (!json) {
    const raw = String(result?.rawReply || result?.rawOutput || '').slice(0, 600);
    throw new Error('模型未返回可解析的 JSON。原始输出片段：' + raw);
  }
  return json;
}

async function callST(cfg, system, user, schema, _signal, log = () => {}) {
  const { st } = await loadST();
  const raw = await st.generateRaw({
    systemPrompt: system,
    prompt: user + schemaHint(schema),
    jsonSchema: schema,
    responseLength: 2400,
  });
  const json = pickJson(raw);
  if (!json) throw new Error('generateRaw 未返回可解析的 JSON');
  return json;
}

const TRANSPORT_NAMES = new Map([
  [callDirect, '直连'],
  [callRBQ, 'RBQ 通道'],
  [callST, 'ST generateRaw'],
]);

function transportOrder(cfg) {
  const mode = String(cfg.brainMode || 'auto');
  const chain = mode === 'st' ? [callST, callDirect, callRBQ] : [callDirect, callRBQ, callST];
  if (mode === 'rbq') return [callRBQ, callDirect, callST];
  // 默认不把 RBQ 当兜底：用户要的是「关掉 RBQ 只剩这一个插件也能跑」，
  // 那就不能有一条只有在 RBQ 在场时才通的路径假装成功。
  if (cfg.allowRbqTransport === true) return chain;
  return chain.filter((t) => t !== callRBQ);
}

export async function callBrain(cfg, stage, system, user, schema, log = () => {}) {
  const trimmedUser = user.length > MAX_USER_CHARS ? user.slice(0, MAX_USER_CHARS) + '\n…（上下文已截断）' : user;
  const transports = transportOrder(cfg);
  if (cfg.allowRbqTransport !== true && String(cfg.brainMode || 'auto') !== 'rbq') {
    log('第 ' + stage + ' 轮通道：' + transports.map((t) => TRANSPORT_NAMES.get(t)).join(' → ') + '（未启用 RBQ 通道）');
  }
  let lastError = null;
  for (const transport of transports) {
    try {
      log('第 ' + stage + ' 轮 → ' + (TRANSPORT_NAMES.get(transport) || '未知通道') + ' 开始');
      const json = await transport(cfg, system, trimmedUser, schema, null, (m, lvl) => log('第 ' + stage + ' 轮 · ' + m, lvl));
      log('第 ' + stage + ' 轮完成（' + (TRANSPORT_NAMES.get(transport) || '未知通道') + '）');
      return json;
    } catch (err) {
      lastError = err;
      log('第 ' + stage + ' 轮失败：' + err.message, 'warn');
    }
  }
  throw new Error('第 ' + stage + ' 轮模型调用失败：' + (lastError ? lastError.message : '未知错误'));
}
