// Admin helper: a Claude-powered assistant on the Moderation page. The owner types what they want
// ("make roses cost 8 tokens", "add a weekend banner") and Claude reads the current settings and proposes
// changes. Nothing is saved until the owner taps Apply on each proposal, which uses the normal admin endpoints.
//
// Needs ANTHROPIC_API_KEY (set it in the Render dashboard). Optional: ASSISTANT_MODEL.
const crypto = require('node:crypto');

const MODEL = process.env.ASSISTANT_MODEL || 'claude-opus-5-6';
const MAX_TURNS_PER_REQUEST = 8; // tool round-trips for one message
const CONVO_TTL_MS = 60 * 60 * 1000;
let client = null;
function getClient() {
  if (!process.env.ANTHROPIC_API_KEY) return null;
  if (!client) {
    const Anthropic = require('@anthropic-ai/sdk');
    client = new (Anthropic.default || Anthropic)();
  }
  return client;
}
const enabled = () => !!process.env.ANTHROPIC_API_KEY;

const SYSTEM = `You are the admin helper for an 18+ live video dating web app. You talk only with the site's owner, on their private Moderation page.

You can read the app's editable settings and its categories, and propose changes to them. Proposals are not saved: the owner sees each one with an Apply button. So when the owner asks for a change, look at the current values first, then propose exactly what they asked for, and tell them in a sentence or two what you proposed and that they need to tap Apply. Don't ask for confirmation in chat when the request is clear; just propose it. If it's ambiguous, ask one short question.

What you can change:
- Site text: app name, tagline, sign-up intro, home screen text, announcement banner, community rules (two fixed rules about being 18+ and reporting are always shown and can't be removed).
- Colours (main and second accent, hex).
- Token packages (tokens, price in USD from 0.50 to 999.99, optional tag). Keep each package's existing id when editing it.
- Gifts (emoji, name, token price). Keep existing ids. Leaving a gift out hides it.
- Premium (price in tokens, length in days).
- Live streaming: viewers per stream (1-50).
- Categories for video dates and live streams: add, edit, remove, restore. Each has an emoji, name, short description, section (group) and an 18+ Explicit flag. Extreme section categories are always explicit.

A settings proposal replaces the whole section, so always start from the current value from get_settings and change only what was asked.

Rules you must keep:
- Never propose anything involving minors or anyone who looks young (teen, barely legal, schoolgirl, age play), incest or step-family, non-consent, animals, drunk, drugged or sleeping people, scat, blood or extreme violence. The server also refuses these. Politely decline such requests.
- You don't write sexual content. Category names and short neutral descriptions of what a category is for are fine.
- You can't change code, layout, payouts, users, payments setup or the legal pages. For those, tell the owner to ask their developer.
- Keep replies short and plain: the owner is usually on their phone.`;

const TOOLS = [
  {
    name: 'get_settings',
    description: 'Read all current editable settings: text, theme, packages, gifts, premium, live, and the fixed rules.',
    input_schema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'get_categories',
    description: 'Read all categories, including removed (hidden) ones, with their ids, sections and explicit flags.',
    input_schema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'get_stats',
    description: 'Read live numbers: people in video now, waiting for a match, live streams, ID checks, reports and photos waiting for review.',
    input_schema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'propose_settings_change',
    description: 'Propose a new value for one settings section. The value replaces the whole section, so start from get_settings. ' +
      'Shapes: text {appName, tagline, intro, home, banner, rules: string[]}; theme {accent, accent2} as #rrggbb; ' +
      'packages [{id?, tokens, price (USD number), tag?}]; gifts [{id?, icon, name, tokens}]; premium {tokens, days}; live {maxViewers}. ' +
      'The owner must tap Apply; nothing is saved by this call.',
    input_schema: {
      type: 'object',
      properties: {
        section: { type: 'string', enum: ['text', 'theme', 'packages', 'gifts', 'premium', 'live'] },
        value: { description: 'The full new value for the section.' },
        summary: { type: 'string', description: 'One short line for the owner saying what changes, e.g. "Rose: 5 → 8 tokens".' },
      },
      required: ['section', 'value', 'summary'],
      additionalProperties: false,
    },
  },
  {
    name: 'propose_category_change',
    description: 'Propose adding, editing, removing or restoring one category. For edit, remove and restore give the id from get_categories. ' +
      'For add and edit give icon, name, description, group and explicit. The owner must tap Apply.',
    input_schema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['add', 'edit', 'remove', 'restore'] },
        id: { type: 'string' },
        icon: { type: 'string' },
        name: { type: 'string' },
        description: { type: 'string' },
        group: { type: 'string' },
        explicit: { type: 'boolean' },
        summary: { type: 'string', description: 'One short line for the owner, e.g. "Add 🔥 Fire play to Extreme".' },
      },
      required: ['action', 'summary'],
      additionalProperties: false,
    },
  },
];

const convos = new Map(); // id -> { messages, at }
function sweep() {
  const now = Date.now();
  for (const [id, c] of convos) if (now - c.at > CONVO_TTL_MS) convos.delete(id);
}

// deps: { settings, categories(), checkCategory(body) -> {error}|clean, stats() }
function makeTools(deps, proposals) {
  const propose = p => { const id = crypto.randomUUID(); proposals.push({ id, ...p }); return id; };
  return {
    get_settings: () => {
      const s = deps.settings.get();
      return { ...s, gifts: s.gifts.filter(g => !g.hidden), packages: s.packages.map(p => ({ id: p.id, tokens: p.tokens, price: p.priceCents / 100, tag: p.tag || '' })), fixedRules: deps.settings.FIXED_RULES };
    },
    get_categories: () => deps.categories(),
    get_stats: () => deps.stats(),
    propose_settings_change: ({ section, value, summary }) => {
      const clean = deps.settings.validate(section, value); // throws with a message on bad values
      // The admin endpoint takes packages with a price in dollars.
      const payload = section === 'packages' ? clean.map(p => ({ id: p.id, tokens: p.tokens, price: (p.priceCents / 100).toFixed(2), tag: p.tag || '' })) : clean;
      propose({ kind: 'settings', section, payload, summary: String(summary || '').slice(0, 200) });
      return { ok: true, staged: true, note: 'Shown to the owner with an Apply button. Not saved yet.' };
    },
    propose_category_change: input => {
      const { action, id, summary } = input;
      const cats = deps.categories();
      const existing = id ? cats.find(c => c.id === id) : null;
      if (action !== 'add' && !existing) throw new Error(`No category with id "${id}". Use get_categories.`);
      let payload = null;
      if (action === 'add' || action === 'edit') {
        const body = { icon: input.icon ?? existing?.icon, name: input.name ?? existing?.name, description: input.description ?? existing?.description ?? '', group: input.group ?? existing?.group, explicit: input.explicit ?? existing?.explicit ?? true };
        const checked = deps.checkCategory(body);
        if (checked.error) throw new Error(checked.error);
        payload = body;
      }
      propose({ kind: 'category', action, id: id || null, payload, summary: String(summary || '').slice(0, 200) });
      return { ok: true, staged: true, note: 'Shown to the owner with an Apply button. Not saved yet.' };
    },
  };
}

// One owner message -> Claude, running read tools and staging proposals. Returns { conversationId, reply, proposals }.
async function chat(deps, conversationId, text) {
  const api = getClient();
  if (!api) { const e = new Error('The helper is off. Add ANTHROPIC_API_KEY in Render to turn it on.'); e.status = 503; throw e; }
  sweep();
  let convo = conversationId && convos.get(conversationId);
  if (!convo) { conversationId = crypto.randomUUID(); convo = { messages: [], at: Date.now() }; convos.set(conversationId, convo); }
  convo.at = Date.now();
  convo.messages.push({ role: 'user', content: String(text).slice(0, 2000) });

  const proposals = [];
  const tools = makeTools(deps, proposals);
  let reply = '';
  for (let turn = 0; turn < MAX_TURNS_PER_REQUEST; turn++) {
    const response = await api.beta.messages.create({
      model: MODEL,
      max_tokens: 16000,
      system: SYSTEM,
      tools: TOOLS,
      thinking: { type: 'adaptive' },
      output_config: { effort: 'medium' },
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      messages: convo.messages,
    });
    convo.messages.push({ role: 'assistant', content: response.content }); // append-only, thinking blocks unchanged

    const textOut = response.content.filter(b => b.type === 'text').map(b => b.text).join('\n').trim();
    if (textOut) reply = textOut;
    if (response.stop_reason === 'refusal') { reply = reply || "Sorry, I can't help with that one."; break; }
    if (response.stop_reason !== 'tool_use') break;

    const results = [];
    for (const block of response.content) {
      if (block.type !== 'tool_use') continue;
      try {
        const fn = tools[block.name];
        if (!fn) throw new Error(`Unknown tool ${block.name}`);
        const out = fn(block.input || {});
        results.push({ type: 'tool_result', tool_use_id: block.id, content: JSON.stringify(out) });
      } catch (e) {
        results.push({ type: 'tool_result', tool_use_id: block.id, content: String(e.message || e), is_error: true });
      }
    }
    convo.messages.push({ role: 'user', content: results }); // all results in one message
  }
  if (!reply) reply = proposals.length ? 'Here are the changes. Tap Apply on each one to save it.' : 'Done.';
  return { conversationId, reply, proposals };
}

module.exports = { chat, enabled, MODEL };
