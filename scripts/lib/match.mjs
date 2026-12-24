// Interest matching with DeepSeek (OpenAI-format Chat Completions, JSON mode).
// The model only chooses among fetched candidates; it never writes content. Any invalid answer falls back to the default pick.
const DEEPSEEK_URL = 'https://api.deepseek.com/chat/completions';
const MODEL = 'deepseek-flash';
const TIMEOUT_MS = 60_000;

const SYSTEM = `You choose one daily "good news" item per reader for a small notification service.
You get a numbered list of candidate items (headline, teaser, source) fetched today from real outlets, and a list of readers with the interests they typed.
Rules:
- Pick only from the numbered candidates. Never invent, rewrite or merge items.
- Choose genuinely positive, wholesome, uplifting items: progress, kindness, nature recovering, discoveries, wonder. Avoid anything about war, crime, disasters, politics, death or illness, even if framed positively.
- For each reader, prefer the candidate that best fits their interests. If nothing fits well, give them the best general item.
- Also choose one best general item for readers without interests.
- Spread picks across sources when quality is equal; prefer news-outlet items over bare facts unless the reader's interests say otherwise.
Answer with JSON only: {"general": <number>, "picks": [{"reader": <number>, "item": <number>, "why": "<one short phrase>"}]}`;

export async function matchItems({ apiKey, candidates, readers, log = console.log }) {
  const numbered = candidates.map((c, i) => `${i + 1}. [${c.outlet}] ${c.title}${c.teaser ? ' — ' + c.teaser : ''}`).join('\n');
  const readerList = readers.map((r, i) => `${i + 1}. ${r.interests ? r.interests : '(no interests given)'}`).join('\n');
  const body = {
    model: MODEL,
    temperature: 0.3,
    response_format: { type: 'json_object' },
    messages: [
      { role: 'system', content: SYSTEM },
      { role: 'user', content: `Candidates:\n${numbered}\n\nReaders:\n${readerList}\n\nReturn the JSON.` },
    ],
  };
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  let res;
  try {
    res = await fetch(DEEPSEEK_URL, { method: 'POST', headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: ctrl.signal });
  } finally { clearTimeout(timer); }
  if (!res.ok) throw new Error(`DeepSeek HTTP ${res.status}`);
  const data = await res.json();
  const text = data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
  const usage = data.usage || {};
  log(`model ${MODEL}: ${usage.prompt_tokens || '?'} in, ${usage.completion_tokens || '?'} out`);
  let parsed;
  try { parsed = JSON.parse(text); } catch { throw new Error('DeepSeek returned no JSON'); }
  const valid = (n) => Number.isInteger(n) && n >= 1 && n <= candidates.length;
  const general = valid(parsed.general) ? parsed.general - 1 : null;
  const picks = new Map();
  for (const p of Array.isArray(parsed.picks) ? parsed.picks : []) {
    if (Number.isInteger(p.reader) && p.reader >= 1 && p.reader <= readers.length && valid(p.item)) picks.set(p.reader - 1, { index: p.item - 1, why: typeof p.why === 'string' ? p.why.slice(0, 80) : '' });
  }
  return { general, picks };
}
