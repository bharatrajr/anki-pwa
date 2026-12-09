// Generate cards with AI, two ways:
//  1. Copy a ready-made prompt into any chatbot (ChatGPT, Claude, Gemini…), then paste its reply back.
//  2. Call a provider directly with the user's own API key (kept in this browser's localStorage only,
//     never in backups or exports; requests go straight from the device to the provider).
// Either way the reply is parsed, previewed with checkboxes, and added through importRows
// (duplicates of existing notes are skipped). Cards can be sorted into topic subdecks.

import { h, sheet, toast } from './components.js';
import { importRows } from '../io/text-import.js';
import { stripHtml } from '../render/html.js';

const STYLES = {
  basic: { label: 'Question → answer', stock: 'basic', name: 'Basic' },
  reversed: { label: 'Both directions (term ↔ meaning)', stock: 'basic-reversed', name: 'Basic (and reversed card)' },
  cloze: { label: 'Fill in the blank (cloze)', stock: 'cloze', name: 'Cloze' },
};

export const PROVIDERS = {
  anthropic: { label: 'Anthropic (Claude)', model: 'claude-opus-5-5', keyHint: 'console.anthropic.com → API keys' },
  openai: { label: 'OpenAI-compatible (OpenAI, OpenRouter, Groq…)', model: '', baseUrl: 'https://api.openai.com/v1', keyHint: 'platform.openai.com → API keys, or your provider’s key' },
  gemini: { label: 'Google Gemini', model: 'gemini-2.5-flash', keyHint: 'aistudio.google.com → Get API key' },
};

const AI_KEY = 'ankipwa.ai';
export function loadAiConfig() {
  try { return { provider: 'anthropic', keys: {}, models: {}, baseUrl: '', ...JSON.parse(localStorage.getItem(AI_KEY) || '{}') }; }
  catch { return { provider: 'anthropic', keys: {}, models: {}, baseUrl: '' }; }
}
export function saveAiConfig(cfg) { try { localStorage.setItem(AI_KEY, JSON.stringify(cfg)); } catch {} }

function notetypeFor(col, style) {
  const s = STYLES[style];
  const all = [...col.notetypes.values()];
  return all.find((n) => n.stock === s.stock) || all.find((n) => n.name === s.name) || all.find((n) => n.stock === 'basic') || all[0];
}

/** Up to `limit` question texts already in the deck (and its topics), so the AI avoids repeats. */
async function existingQuestions(col, deck, limit = 60) {
  const nids = new Set();
  for (const id of col.deckSubtreeIds(deck.id)) {
    const cards = await col.getAll('cards', IDBKeyRange.bound([id, -Infinity, -Infinity], [id, Infinity, Infinity]), 'did_queue_due');
    for (const c of cards) nids.add(c.nid);
    if (nids.size >= limit) break;
  }
  const out = [];
  for (const nid of [...nids].slice(0, limit)) {
    const n = await col.getNote(nid);
    const t = stripHtml(n?.sfld ?? n?.fields?.[0] ?? '').replace(/\s+/g, ' ').trim();
    if (t) out.push(t.slice(0, 120));
  }
  return out;
}

export function buildPrompt({ subject, count, style, topics, existingTopics = [], notes = '', avoid = [] }) {
  const shape = style === 'cloze'
    ? '{"text": "Sentence with the key fact hidden like {{c1::answer}} (use c2, c3 for more blanks)", "extra": "optional short explanation"'
    : style === 'reversed'
      ? '{"front": "term or word", "back": "its meaning / definition"'
      : '{"front": "a clear, specific question", "back": "a short, exact answer"';
  const lines = [
    `Create ${count} high-quality flashcards for spaced-repetition study on: ${subject}.`,
    '',
    'Rules:',
    '- One fact per card. Keep answers short (ideally under 20 words); add a brief explanation only when it helps memory.',
    '- Be accurate. Prefer facts that are commonly asked in exams on this subject. No duplicates.',
    style === 'cloze' ? '- Every card must contain at least one {{c1::...}} blank.' : null,
    topics ? `- Give each card a short "topic" (a sub-topic name such as a chapter or theme, 1–4 words).${existingTopics.length ? ` Reuse these existing topics where they fit: ${existingTopics.join(', ')}.` : ''}` : null,
    '- Optionally add "tags": a list of 1–3 short lowercase tags.',
    '',
    'Reply with ONLY a JSON array, no other text, in this exact shape:',
    `[${shape}${topics ? ', "topic": "Sub-topic"' : ''}, "tags": ["tag"]}]`,
  ];
  if (notes.trim()) lines.push('', 'Base the cards on this material / follow these instructions:', '"""', notes.trim(), '"""');
  if (avoid.length) lines.push('', 'These cards already exist; do not repeat them:', ...avoid.map((a) => `- ${a}`));
  return lines.filter((l) => l !== null).join('\n');
}

/**
 * Parse an AI reply into cards [{front, back, topic, tags}] (cloze: front = text, back = extra).
 * Accepts a JSON array (also inside ``` fences or surrounded by chatter), {cards: [...]},
 * or plain lines "question :: answer" / "question<TAB>answer" / "Q: … A: …".
 */
export function parseAiReply(text) {
  text = String(text || '').trim();
  if (!text) return [];
  const pick = (o, ...keys) => { for (const k of keys) { const v = o[k] ?? o[k.toLowerCase()] ?? o[k[0].toUpperCase() + k.slice(1)]; if (v !== undefined && v !== null && String(v).trim()) return v; } return ''; };
  const fromObj = (o) => {
    if (Array.isArray(o)) return { front: String(o[0] ?? ''), back: String(o[1] ?? ''), topic: '', tags: [] };
    if (!o || typeof o !== 'object') return null;
    const tags = pick(o, 'tags', 'tag');
    return {
      front: String(pick(o, 'text', 'front', 'question', 'q', 'term', 'cloze')),
      back: String(pick(o, 'back', 'answer', 'a', 'extra', 'definition', 'meaning', 'explanation')),
      topic: String(pick(o, 'topic', 'subtopic', 'subdeck', 'chapter', 'section')).trim(),
      tags: Array.isArray(tags) ? tags.map(String) : String(tags || '').split(/[\s,]+/).filter(Boolean),
    };
  };
  const tryJson = (s) => {
    try {
      const data = JSON.parse(s);
      const list = Array.isArray(data) ? data : data?.cards || data?.flashcards || data?.notes || data?.items;
      return Array.isArray(list) ? list.map(fromObj).filter((c) => c && c.front.trim()) : null;
    } catch { return null; }
  };
  const candidates = [];
  for (const m of text.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)) candidates.push(m[1].trim());
  candidates.push(text);
  const a = text.indexOf('['), b = text.lastIndexOf(']');
  if (a >= 0 && b > a) candidates.push(text.slice(a, b + 1));
  const o1 = text.indexOf('{'), o2 = text.lastIndexOf('}');
  if (o1 >= 0 && o2 > o1) candidates.push(text.slice(o1, o2 + 1));
  for (const c of candidates) {
    const r = tryJson(c);
    if (r?.length) return r;
  }
  // Line formats.
  const out = [];
  let pendingQ = null;
  for (let line of text.split(/\r?\n/)) {
    line = line.replace(/^\s*(?:[-*•]|\d+[.)])\s*/, '').trim();
    if (!line) continue;
    const qa = /^Q(?:uestion)?\s*[:.]\s*(.+)$/i.exec(line);
    const an = /^A(?:nswer)?\s*[:.]\s*(.+)$/i.exec(line);
    if (qa) { pendingQ = qa[1]; continue; }
    if (an && pendingQ) { out.push({ front: pendingQ, back: an[1], topic: '', tags: [] }); pendingQ = null; continue; }
    const sep = ['\t', ' :: ', ' | ', ' - ', ' – '].find((s) => line.includes(s));
    if (sep) {
      const i = line.indexOf(sep);
      out.push({ front: line.slice(0, i).trim(), back: line.slice(i + sep.length).trim(), topic: '', tags: [] });
    } else if (/\{\{c\d+::/.test(line)) out.push({ front: line, back: '', topic: '', tags: [] });
  }
  return out.filter((c) => c.front);
}

/** Call the configured provider with the prompt; returns the reply text. */
export async function callAi(cfg, prompt, { signal } = {}) {
  const provider = cfg.provider;
  const key = (cfg.keys?.[provider] || '').trim();
  if (!key) throw new Error('Add your API key first.');
  const model = (cfg.models?.[provider] || PROVIDERS[provider].model || '').trim();
  if (!model) throw new Error('Enter a model name.');
  const fail = async (res) => {
    let msg = `${res.status} ${res.statusText}`;
    try { const j = await res.json(); msg = j.error?.message || j.error?.status || j.message || msg; } catch {}
    if (res.status === 401 || res.status === 403) msg = `The API key was rejected (${msg}).`;
    if (res.status === 429) msg = `Rate limit or quota reached: ${msg}`;
    throw new Error(msg);
  };
  if (provider === 'anthropic') {
    // Direct browser call; Anthropic requires this header to allow CORS with a user-supplied key.
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST', signal,
      headers: { 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01', 'anthropic-dangerous-direct-browser-access': 'true' },
      body: JSON.stringify({ model, max_tokens: 16000, messages: [{ role: 'user', content: prompt }] }),
    });
    if (!res.ok) await fail(res);
    const j = await res.json();
    if (j.stop_reason === 'refusal') throw new Error('The model declined this request. Try rephrasing the topic.');
    const text = (j.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('');
    if (j.stop_reason === 'max_tokens' && !parseAiReply(text).length) throw new Error('The reply was cut off. Ask for fewer cards.');
    return text;
  }
  if (provider === 'gemini') {
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
      method: 'POST', signal,
      headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: prompt }] }], generationConfig: { responseMimeType: 'application/json' } }),
    });
    if (!res.ok) await fail(res);
    const j = await res.json();
    return (j.candidates?.[0]?.content?.parts || []).map((p) => p.text || '').join('');
  }
  // OpenAI-compatible chat completions.
  const base = (cfg.baseUrl || PROVIDERS.openai.baseUrl).replace(/\/+$/, '');
  const res = await fetch(`${base}/chat/completions`, {
    method: 'POST', signal,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
    body: JSON.stringify({ model, messages: [{ role: 'user', content: prompt }] }),
  });
  if (!res.ok) await fail(res);
  const j = await res.json();
  return j.choices?.[0]?.message?.content || '';
}

/** API key fields (provider, key, model, base URL). onChange(cfg) is called on every edit. */
export function aiKeyFields(cfg, onChange = () => {}) {
  const wrap = h('div');
  const draw = () => {
    const p = cfg.provider;
    const prov = h('select', { class: 'input' }, Object.entries(PROVIDERS).map(([k, v]) => h('option', { value: k, selected: k === p }, v.label)));
    prov.addEventListener('change', () => { cfg.provider = prov.value; saveAiConfig(cfg); onChange(cfg); draw(); });
    const key = h('input', { class: 'input', type: 'password', value: cfg.keys?.[p] || '', autocomplete: 'off', placeholder: 'Paste your API key', 'aria-label': 'API key', spellcheck: 'false' });
    key.addEventListener('change', () => { (cfg.keys ||= {})[p] = key.value.trim(); saveAiConfig(cfg); onChange(cfg); });
    const model = h('input', { class: 'input', value: cfg.models?.[p] || PROVIDERS[p].model, autocomplete: 'off', placeholder: p === 'openai' ? 'e.g. gpt-5-mini, or openrouter model id' : '', 'aria-label': 'Model', spellcheck: 'false', autocapitalize: 'off' });
    model.addEventListener('change', () => { (cfg.models ||= {})[p] = model.value.trim(); saveAiConfig(cfg); onChange(cfg); });
    const base = h('input', { class: 'input', value: cfg.baseUrl || PROVIDERS.openai.baseUrl, autocomplete: 'off', 'aria-label': 'Base URL', spellcheck: 'false', autocapitalize: 'off' });
    base.addEventListener('change', () => { cfg.baseUrl = base.value.trim(); saveAiConfig(cfg); onChange(cfg); });
    wrap.replaceChildren(
      h('label', { class: 'field' }, h('span', {}, 'Provider'), prov),
      h('label', { class: 'field' }, h('span', {}, 'API key'), key, h('p', { class: 'hint-text' }, `Get one at ${PROVIDERS[p].keyHint}. Stored only in this browser (not in backups); sent only to the provider. Usage is billed to your account.`)),
      h('label', { class: 'field' }, h('span', {}, 'Model'), model),
      p === 'openai' ? h('label', { class: 'field' }, h('span', {}, 'Base URL'), base, h('p', { class: 'hint-text' }, 'OpenRouter: https://openrouter.ai/api/v1 · Groq: https://api.groq.com/openai/v1')) : null,
      cfg.keys?.[p] ? h('div', { class: 'row' }, h('button', { class: 'btn compact danger', type: 'button', onclick: () => { delete cfg.keys[p]; saveAiConfig(cfg); onChange(cfg); draw(); toast('API key removed from this device'); } }, 'Forget key')) : null);
  };
  draw();
  return wrap;
}

export async function openAiGenerate(app, deck) {
  const col = app.col;
  const cfg = loadAiConfig();
  const last = (() => { try { return JSON.parse(localStorage.getItem('ankipwa.aiLast') || '{}'); } catch { return {}; } })();
  const path = deck.name.split('::');
  const root = col.decks.get(col.parentDeckIds(deck.id).at(-1)) || deck;
  const examHint = (root.category || '').trim();
  const depth = path.length;
  const existingTopics = [...col.decks.values()]
    .filter((d) => d.name.startsWith(deck.name + '::') && d.name.split('::').length === depth + 1)
    .map((d) => d.name.split('::').pop());
  const avoid = await existingQuestions(col, deck);

  await sheet('Generate cards with AI', (close) => {
    const subject = h('input', { class: 'input', value: `${examHint && !path.includes(examHint) ? `${examHint} – ` : ''}${path.join(' › ')}`, autocomplete: 'off', 'aria-label': 'Subject' });
    const count = h('input', { class: 'input', type: 'number', min: '1', max: '200', value: String(last.count || 20), inputmode: 'numeric', 'aria-label': 'Number of cards' });
    const style = h('select', { class: 'input', 'aria-label': 'Card style' }, Object.entries(STYLES).map(([k, v]) => h('option', { value: k, selected: k === (last.style || 'basic') }, v.label)));
    const topics = h('input', { type: 'checkbox', checked: last.topics ?? true });
    const notes = h('textarea', { class: 'input', rows: '3', placeholder: 'Optional: paste notes, a syllabus or a chapter, or add instructions (e.g. “in Telugu”, “focus on articles 12–35”, “PYQ-style”).' });
    const avoidBox = h('input', { type: 'checkbox', checked: avoid.length > 0, disabled: !avoid.length });

    const settings = () => {
      const s = { subject: subject.value.trim() || path.join(' › '), count: Math.max(1, Math.min(200, parseInt(count.value, 10) || 20)), style: style.value, topics: topics.checked };
      try { localStorage.setItem('ankipwa.aiLast', JSON.stringify({ count: s.count, style: s.style, topics: s.topics, mode })); } catch {}
      return s;
    };
    const prompt = () => { const s = settings(); return buildPrompt({ ...s, existingTopics, notes: notes.value, avoid: avoidBox.checked ? avoid : [] }); };

    // ---- preview & add ----
    const previewEl = h('div');
    let parsed = [];
    const showPreview = (cards) => {
      parsed = cards;
      previewEl.replaceChildren();
      if (!cards.length) { previewEl.append(h('p', { class: 'small', style: { color: 'var(--again)' } }, 'No cards found in that reply. Make sure you pasted the whole JSON list.')); return; }
      const s = settings();
      const boxes = cards.map(() => h('input', { type: 'checkbox', checked: true }));
      const addBtn = h('button', { class: 'btn primary', type: 'button' });
      const upd = () => { const n = boxes.filter((b) => b.checked).length; addBtn.textContent = `Add ${n} card${n === 1 ? '' : 's'}`; addBtn.disabled = !n; };
      boxes.forEach((b) => b.addEventListener('change', upd));
      upd();
      addBtn.addEventListener('click', async () => {
        const chosen = cards.filter((_, i) => boxes[i].checked);
        addBtn.disabled = true;
        try {
          const nt = notetypeFor(col, s.style);
          const isCloze = s.style === 'cloze';
          const rows = chosen.map((c) => {
            let front = c.front.trim();
            if (isCloze && !/\{\{c\d+::/.test(front) && c.back) front = `${front} {{c1::${c.back}}}`;
            const topic = s.topics && c.topic ? c.topic.replace(/::/g, ' ').trim() : '';
            return [front, isCloze && !/\{\{c\d+::/.test(c.front) ? '' : c.back.trim(), [...c.tags, 'ai'].map((t) => String(t).trim().replace(/\s+/g, '_')).join(' '), topic ? `${deck.name}::${topic}` : deck.name];
          });
          const r = await importRows(col, rows, { mapping: ['f:0', 'f:1', 'tags', 'deck'], ntid: nt.id, did: deck.id, html: false, dupes: 'skip' });
          close(true);
          toast(`Added ${r.added} note${r.added === 1 ? '' : 's'} (${r.cards} card${r.cards === 1 ? '' : 's'})${r.skipped ? `, skipped ${r.skipped} duplicate or invalid` : ''}`, { ms: 5000 });
          app.go(`/deck/${deck.id}`);
        } catch (e) { console.error(e); toast(String(e.message || e), { ms: 6000 }); addBtn.disabled = false; }
      });
      previewEl.append(
        h('h3', { style: { margin: '14px 0 6px', fontSize: '1rem' } }, `Preview: ${cards.length} card${cards.length === 1 ? '' : 's'}`),
        h('div', { class: 'ai-preview card-surface', style: { padding: '0 12px' } }, cards.map((c, i) =>
          h('label', { class: 'switch' },
            h('span', {},
              h('span', { class: 'q', style: { display: 'block' } }, c.front),
              c.back ? h('span', { class: 'a', style: { display: 'block' } }, c.back) : null,
              s.topics && c.topic ? h('span', { class: 't' }, `📁 ${c.topic}`) : null),
            boxes[i]))),
        h('div', { class: 'sheet-actions' },
          h('button', { class: 'btn', type: 'button', onclick: () => { boxes.forEach((b) => { b.checked = !boxes.every((x) => x.checked); }); upd(); } }, 'Select all / none'),
          addBtn));
      previewEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
    };

    // ---- mode 1: copy prompt / paste reply ----
    const reply = h('textarea', { class: 'input', rows: '5', placeholder: 'Paste the AI’s whole reply here', 'aria-label': 'AI reply' });
    const copyBtn = h('button', { class: 'btn primary', type: 'button', onclick: async () => {
      const p = prompt();
      try { await navigator.clipboard.writeText(p); toast('Prompt copied. Paste it into your AI chat, then paste the reply below.', { ms: 5000 }); }
      catch { promptBox.hidden = false; promptBox.value = p; promptBox.select(); toast('Copy the prompt from the box below'); }
    } }, '📋 Copy prompt');
    const promptBox = h('textarea', { class: 'input', rows: '6', readonly: true, hidden: true, 'aria-label': 'Prompt' });
    const viewBtn = h('button', { class: 'btn', type: 'button', onclick: () => { promptBox.value = prompt(); promptBox.hidden = !promptBox.hidden; } }, 'Show prompt');
    const shareBtn = navigator.share ? h('button', { class: 'btn', type: 'button', onclick: () => navigator.share({ text: prompt() }).catch(() => {}) }, 'Share…') : null;
    const pasteBtn = navigator.clipboard?.readText ? h('button', { class: 'btn', type: 'button', onclick: async () => {
      try { reply.value = await navigator.clipboard.readText(); showPreview(parseAiReply(reply.value)); } catch { toast('Paste into the box with long-press or Ctrl+V'); }
    } }, 'Paste from clipboard') : null;
    const link = (href, label) => h('a', { class: 'btn compact', href, target: '_blank', rel: 'noopener noreferrer' }, label);
    const copyPanel = h('div', {},
      h('p', { class: 'small muted', style: { margin: '4px 0 8px' } }, '1. Copy the prompt  2. Paste it into any AI chat  3. Copy its reply and paste it below.'),
      h('div', { class: 'row' }, copyBtn, viewBtn, shareBtn),
      promptBox,
      h('div', { class: 'row', style: { marginTop: '8px' } }, h('span', { class: 'small muted' }, 'Open:'), link('https://chatgpt.com/', 'ChatGPT'), link('https://claude.ai/new', 'Claude'), link('https://gemini.google.com/app', 'Gemini')),
      h('label', { class: 'field' }, h('span', {}, 'AI reply'), reply),
      h('div', { class: 'row' }, pasteBtn, h('button', { class: 'btn primary', type: 'button', onclick: () => showPreview(parseAiReply(reply.value)) }, 'Preview cards')));

    // ---- mode 2: API key ----
    const status = h('p', { class: 'small muted', role: 'status', style: { minHeight: '1.2em' } });
    let controller = null;
    const genBtn = h('button', { class: 'btn primary', type: 'button' }, '✨ Generate');
    genBtn.addEventListener('click', async () => {
      if (controller) { controller.abort(); return; }
      controller = new AbortController();
      genBtn.textContent = 'Cancel';
      status.textContent = 'Generating… this can take up to a minute.';
      previewEl.replaceChildren();
      try {
        const text = await callAi(cfg, prompt(), { signal: controller.signal });
        status.textContent = '';
        showPreview(parseAiReply(text));
      } catch (e) {
        status.textContent = e.name === 'AbortError' ? 'Cancelled.' : (e instanceof TypeError ? 'Could not reach the provider (offline, or blocked by the network / CORS).' : String(e.message || e));
      } finally { controller = null; genBtn.textContent = '✨ Generate'; }
    });
    const keyDetails = h('details', { open: !cfg.keys?.[cfg.provider] }, h('summary', { class: 'small', style: { cursor: 'pointer', padding: '6px 0' } }, 'API key & model'),
      aiKeyFields(cfg, () => { keyDetails.open = true; }));
    const apiPanel = h('div', {}, keyDetails, h('div', { class: 'row', style: { marginTop: '8px' } }, genBtn), status);

    // ---- mode switch ----
    let mode = last.mode === 'api' ? 'api' : 'copy';
    const segCopy = h('button', { class: 'chip', type: 'button' }, 'Copy & paste');
    const segApi = h('button', { class: 'chip', type: 'button' }, 'Use API key');
    const setMode = (m) => {
      mode = m;
      segCopy.setAttribute('aria-pressed', String(m === 'copy'));
      segApi.setAttribute('aria-pressed', String(m === 'api'));
      copyPanel.hidden = m !== 'copy';
      apiPanel.hidden = m !== 'api';
    };
    segCopy.addEventListener('click', () => setMode('copy'));
    segApi.addEventListener('click', () => setMode('api'));
    setMode(mode);

    return h('div', {},
      h('label', { class: 'field' }, h('span', {}, 'Subject'), subject),
      h('div', { class: 'row', style: { alignItems: 'flex-end', flexWrap: 'nowrap' } },
        h('label', { class: 'field', style: { flex: '0 0 90px', margin: '0' } }, h('span', {}, 'Cards'), count),
        h('label', { class: 'field', style: { flex: '1', margin: '0' } }, h('span', {}, 'Style'), style)),
      h('label', { class: 'switch' }, h('span', {}, 'Sort into topic subdecks', h('span', { class: 'hint-text', style: { display: 'block' } }, existingTopics.length ? `Reuses: ${existingTopics.slice(0, 6).join(', ')}${existingTopics.length > 6 ? '…' : ''}` : 'The AI names a topic for each card; topics become subdecks.')), topics),
      avoid.length ? h('label', { class: 'switch' }, h('span', {}, `Avoid the ${avoid.length} cards already here`), avoidBox) : null,
      h('label', { class: 'field' }, h('span', {}, 'Material or instructions'), notes),
      h('div', { class: 'seg', role: 'group', 'aria-label': 'How to generate' }, segCopy, segApi),
      copyPanel, apiPanel, previewEl);
  });
}
