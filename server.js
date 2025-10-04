// server.js
// Run: node server.js
// .env needed: GEMINI_API_KEY=... , optional PORT (defaults 8084)

const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
require('dotenv').config();
const { GoogleGenerativeAI } = require('@google/generative-ai');

const app = express();
app.use(cors({ origin: true, credentials: true }));
app.use(express.json());

// ---- Load policy JSON ----
const policyPath = path.join(__dirname, 'prompt-policy.json');
const policy = JSON.parse(fs.readFileSync(policyPath, 'utf8'));

// ---- Helpers ----
function normalize(text) {
  let t = text;
  for (const n of policy.normalizers || []) {
    if (n.type === 'trim') t = t.trim();
    else if (n.type === 'squash_whitespace') t = t.replace(/\s+/g, ' ');
  }
  return t;
}

function applyRewrites(text) {
  let t = text;
  for (const rw of policy.rewrites || []) {
    const re = new RegExp(rw.match_regex, 'gi');
    t = t.replace(re, rw.replace);
  }
  return t;
}

function maskProfanity(text) {
  if (!policy.profanity?.soften) return text;
  const bad = /\b(fuck|shit|bitch|putain|merde)\b/gi;
  return text.replace(bad, (m) => (policy.profanity.mask_char || '*').repeat(m.length));
}

function matchesAnyRegex(text, arr = []) {
  for (const r of arr) {
    const re = new RegExp(r.regex, 'i');
    if (re.test(text)) return r.id || true;
  }
  return null;
}

function roleSpecificBlock(text, role) {
  const rule = (policy.role_rules || []).find(r => r.role === role);
  if (!rule) return null;
  return matchesAnyRegex(text, rule.deny_patterns);
}

function inferIntent(text) {
  const intents = policy.intents || [];
  for (const it of intents) {
    const joined = (it.examples || []).join(' ').toLowerCase();
    const tokens = joined.split(/[^\p{L}\p{N}#-]+/u).filter(Boolean);
    if (tokens.length && tokens.some(k => text.includes(k))) return it.id;
  }
  return 'general';
}

function fillTemplate(tpl, vars) {
  return String(tpl || '').replace(/\$\{([^}]+)\}/g, (_, expr) => {
    try {
      if (expr.includes('?`')) {
        const [cond, rest] = expr.split('?`');
        const [thenVal, elsePart] = rest.split('`:');
        const elseVal = (elsePart || '').replace(/`$/, '');
        return vars[cond.trim()] ? thenVal : elseVal;
      }
      return String(vars[expr.trim()] ?? '');
    } catch { return ''; }
  });
}

// ---- Filter middleware (NO 428) ----
function filterPrompt(req, res, next) {
  const { message } = req.body || {};
  const role = String(req.headers['x-user-role'] || 'USER').toUpperCase();

  if (typeof message !== 'string' || !message.trim()) {
    return res.status(400).json({ error: 'message is required' });
  }

  if (policy.deny?.max_length && message.length > policy.deny.max_length) {
    return res.status(400).json({ error: policy.ui_messages?.too_long || 'Message too long' });
  }

  let text = normalize(message);

  const blocked = matchesAnyRegex(text, policy.deny?.blocked_patterns);
  if (blocked) {
    return res.status(400).json({
      error: fillTemplate(policy.ui_messages?.blocked_by_policy || 'Blocked: ${code}', { code: blocked })
    });
  }

  const roleBlocked = roleSpecificBlock(text, role);
  if (roleBlocked) {
    return res.status(403).json({
      error: fillTemplate(policy.ui_messages?.blocked_by_role || 'Not allowed for role ${role}', { role })
    });
  }

  text = applyRewrites(text);
  const masked = maskProfanity(text);
  const softened = masked !== text;

  const intent = inferIntent(masked);

  req.filteredMessage = masked;
  req.intent = intent;
  req.userRole = role;
  req._softened = softened;
  next();
}

// ---- Health ----
app.get('/', (_, res) => res.json({ ok: true, policy: policy.meta?.version || 'na' }));

// ---- Gemini ----
const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);
const MODEL_ID = process.env.GEMINI_MODEL_ID || 'gemini-2.5-flash';

// ---- Chat route ----
app.post('/api/chat', filterPrompt, async (req, res) => {
  try {
    const { history = [] } = req.body ?? {};
    const message = req.filteredMessage;
    const role = req.userRole || 'USER';

    // Map history
    const geminiHistory = (Array.isArray(history) ? history : []).map(m => ({
      role: m.role === 'user' ? 'user' : 'model',
      parts: [{ text: String(m.text || '') }]
    }));

    // System prompt → forcé FR
    const sysTpl = policy.system_prompt_template || 'Tu es un assistant.';
    let systemInstruction = fillTemplate(sysTpl, { role });
    systemInstruction += " Réponds toujours en français, de façon concise et claire.";

    const model = genAI.getGenerativeModel({ model: MODEL_ID, systemInstruction });

    const result = await model.generateContent({
      contents: [
        ...geminiHistory,
        { role: 'user', parts: [{ text: message }] }
      ]
    });

    const reply = result.response.text();

    res.json({
      reply,
      intent: req.intent,
      softened: !!req._softened,
      routingHint: (policy.routing_hints || {})[req.intent] || null
    });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e?.message || 'Server error' });
  }
});

// ---- Start ----
const port = Number(process.env.PORT) || 8084;
app.listen(port, () => {
  console.log(`[AI] listening on http://localhost:${port} (policy v${policy.meta?.version || 'na'})`);
});
