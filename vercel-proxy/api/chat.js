/**
 * Vercel Serverless Function —— AI 代理（把 API Key 留在服务端）
 * ------------------------------------------------------------------
 * 端点：POST /api/chat   （vercel.json 已把 / 也重写到这里，只填域名也能用）
 * 环境变量（Vercel 项目 → Settings → Environment Variables）：
 *   ZHIPU_API_KEY       智谱 BigModel      → glm-4.7-flash
 *   SILICONFLOW_API_KEY 硅基流动 SiliconFlow → Qwen/Qwen3-8B
 *
 * 安全：
 *  - 只放行白名单 Origin（你的 GitHub Pages 站点），别的网站调不动
 *  - 只允许白名单模型，被要求调收费模型时强制回退默认免费模型
 *  - 限制消息条数/单条长度/总长度/max_tokens，防刷
 *  - 按 IP 简单限流（Serverless 实例内存级，best-effort）
 *  - Key 只在服务端使用，绝不回传前端
 */

const ALLOW_ORIGINS = [
  'https://sinan-wan.github.io',   // GitHub Pages 站点（Origin 不含仓库路径）
  'http://localhost:8080',          // 本地调试
  'http://127.0.0.1:8080'
];

const PROVIDERS = {
  zhipu: {
    label: '智谱',
    endpoint: 'https://open.bigmodel.cn/api/paas/v4/chat/completions',
    secret: 'ZHIPU_API_KEY',
    models: ['glm-4.7-flash']
  },
  siliconflow: {
    label: '硅基流动',
    endpoint: 'https://api.siliconflow.cn/v1/chat/completions',
    secret: 'SILICONFLOW_API_KEY',
    models: ['Qwen/Qwen3-8B']
  }
};

const ALLOWED_MODELS = new Set(Object.values(PROVIDERS).flatMap(p => p.models));
const DEFAULT_MODEL = 'glm-4.7-flash';
const RATE_LIMIT_PER_MIN = 20;   // 每 IP 每分钟最多请求次数
const UPSTREAM_TIMEOUT_MS = 25000;

const buckets = new Map(); // IP -> { n, reset }
const providerOf = model => Object.values(PROVIDERS).find(p => p.models.includes(model)) || PROVIDERS.zhipu;

function applyCors(res, origin) {
  res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Access-Control-Max-Age', '86400');
  res.setHeader('Vary', 'Origin');
}

function send(res, status, obj, origin) {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  if (origin) applyCors(res, origin);
  res.status(status).json(obj);
}

function pickContent(j) {
  const m = j && j.choices && j.choices[0] && j.choices[0].message;
  if (!m) return '';
  const strip = s => String(s || '').replace(/<think>[\s\S]*?<\/think>/g, '').trim();
  return strip(m.content) || strip(m.reasoning_content);
}

module.exports = async function handler(req, res) {
  const origin = req.headers.origin || '';
  const allowed = ALLOW_ORIGINS.includes(origin);

  console.log('REQUEST RECEIVED', req.method, req.url);
  console.log('ORIGIN', origin || '(no origin)', allowed ? 'allowed' : 'not-allowed');
  console.log('KEY_EXISTS:', !!process.env.ZHIPU_API_KEY, 'SILICONFLOW_KEY_EXISTS:', !!process.env.SILICONFLOW_API_KEY);

  // 预检
  if (req.method === 'OPTIONS') {
    if (!allowed) { console.log('PREFLIGHT rejected: origin not allowed'); res.status(403).end(); return; }
    applyCors(res, origin);
    res.status(204).end();
    return;
  }
  if (req.method !== 'POST') {
    console.log('REJECT method:', req.method);
    send(res, 405, { error: { message: 'Method Not Allowed' } }, allowed ? origin : '');
    return;
  }
  if (!allowed) {
    console.log('REJECT origin not allowed:', origin);
    send(res, 403, { error: { message: 'Origin not allowed' } }, '');
    return;
  }

  // 简单限流
  const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.headers['x-real-ip'] || 'unknown';
  const now = Date.now();
  let b = buckets.get(ip);
  if (!b || now > b.reset) { b = { n: 0, reset: now + 60000 }; buckets.set(ip, b); }
  b.n++;
  if (b.n > RATE_LIMIT_PER_MIN) {
    console.log('RATE LIMITED ip:', ip, 'count:', b.n);
    send(res, 429, { error: { message: '请求过于频繁，请稍后再试' } }, origin);
    return;
  }
  if (buckets.size > 5000) buckets.clear();

  // 解析请求体（Vercel 对 JSON 会自动解析；容错字符串/空值）
  let body = req.body;
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch (e) { body = null; } }
  if (!body || typeof body !== 'object') {
    console.log('BAD JSON body');
    send(res, 400, { error: { message: '请求体不是合法 JSON' } }, origin);
    return;
  }
  if (!Array.isArray(body.messages) || !body.messages.length) {
    console.log('BAD REQUEST: empty messages');
    send(res, 400, { error: { message: 'messages 不能为空' } }, origin);
    return;
  }

  // 白名单模型，其余一律回退默认免费模型（防止被要求调收费模型）
  const model = ALLOWED_MODELS.has(body.model) ? body.model : DEFAULT_MODEL;
  const prov = providerOf(model);
  console.log('KEY_EXISTS:', !!process.env[prov.secret], 'MODEL:', model);
  const apiKey = process.env[prov.secret];
  if (!apiKey) {
    console.log('ERROR: missing env', prov.secret);
    send(res, 500, { error: { message: '服务端未配置 ' + prov.secret } }, origin);
    return;
  }

  const messages = body.messages.slice(-10).map(m => ({
    role: ['system', 'user', 'assistant'].includes(m && m.role) ? m.role : 'user',
    content: String((m && m.content) || '').slice(0, 4000)
  }));
  const totalLen = messages.reduce((s, m) => s + m.content.length, 0);
  if (totalLen > 12000) {
    console.log('REJECT too long:', totalLen);
    send(res, 400, { error: { message: '对话内容过长，请精简后重试' } }, origin);
    return;
  }

  // 组装上游请求
  const payload = { model, messages, temperature: 0.7, max_tokens: 1024, stream: false };
  if (prov === PROVIDERS.siliconflow) {
    payload.max_tokens = 2048;
    payload.enable_thinking = false; // Qwen3 关闭思考模式，直接给结论
  }

  const t0 = Date.now();
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), UPSTREAM_TIMEOUT_MS);
  let upstream, text;
  try {
    upstream = await fetch(prov.endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + apiKey },
      body: JSON.stringify(payload),
      signal: ctl.signal
    });
    text = await upstream.text();
  } catch (e) {
    clearTimeout(timer);
    console.log('UPSTREAM FETCH FAILED', e && e.message);
    send(res, 502, { error: { message: e && e.name === 'AbortError' ? '上游响应超时，请稍后重试' : '上游请求失败：' + (e && e.message) } }, origin);
    return;
  }
  clearTimeout(timer);
  console.log('UPSTREAM RESPONSE', prov.label, upstream.status, 'in', Date.now() - t0, 'ms', 'model:', model);

  if (!upstream.ok) {
    let msg = (text || '').slice(0, 300) || ('HTTP ' + upstream.status);
    try {
      const j = JSON.parse(text);
      msg = (j.error && (j.error.message || j.error.code)) || j.message || msg;
    } catch (e) {}
    console.log('UPSTREAM ERROR', upstream.status, String(msg).slice(0, 200));
    send(res, upstream.status, { error: { message: String(msg) } }, origin);
    return;
  }

  let j;
  try { j = JSON.parse(text); } catch (e) {
    console.log('UPSTREAM BAD JSON');
    send(res, 502, { error: { message: '上游返回非 JSON' } }, origin);
    return;
  }
  // 思考型模型兜底：content 为空时用 reasoning_content
  const content = pickContent(j);
  if (!content) {
    send(res, 502, { error: { message: '上游返回空内容' } }, origin);
    return;
  }
  if (j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content !== content) {
    j.choices[0].message.content = content;
  }
  send(res, 200, j, origin);
};
