// Turn a free-text credential note into { title, tags, fields } using the
// owner's codex-api (OpenAI Chat Completions subset). Nothing is saved here:
// the page shows the result for review before the owner saves it.
import { clean, VaultError } from './store.js';

const SYSTEM = `You convert a pasted note about credentials into structured JSON.
Return ONLY one JSON object, no code fences, no commentary:
{"title": string, "tags": string[], "fields": [{"label": string, "value": string, "secret": boolean}]}
Rules:
- Copy every value EXACTLY as written: same characters, case, spacing and line breaks. Never invent, guess, shorten, mask or "fix" a value.
- Keep every piece of information from the note. Text that is not a key/value pair goes into a field labelled "Notes" (verbatim).
- Labels are short and human: "Username", "Password", "API key", "Host", "Port", "URL", "Email", "SSH command", "Private key", "Client ID", "Client secret", "Database", "Notes".
- secret=true for passwords, keys, tokens, client secrets, private keys, recovery codes and anything sensitive; false for usernames, emails, hosts, ports, URLs, names and plain notes.
- title: what the credential is for, in a few words (for example "Cloudflare API token" or "Oracle VM SSH"). It must not contain a secret.
- tags: 0 to 4 lowercase words such as the service, project or type.
- Keep fields in the order the information appears.`;

export function extractJson(text) {
  const s = String(text ?? '').replace(/^\s*```(?:json)?\s*/i, '').replace(/\s*```\s*$/, '');
  const start = s.indexOf('{'), end = s.lastIndexOf('}');
  if (start < 0 || end <= start) throw new VaultError('The AI did not return a usable result; try again', 502);
  try { return JSON.parse(s.slice(start, end + 1)); } catch { throw new VaultError('The AI did not return a usable result; try again', 502); }
}

export function createFormatter({ url, token, model = 'gpt-6-luna', fetchImpl = fetch, timeoutMs = 190000 }) {
  return async function format(text) {
    const note = String(text ?? '');
    if (!note.trim()) throw new VaultError('Paste some text first');
    if (note.length > 20000) throw new VaultError('The note is longer than 20,000 characters');
    let res;
    try {
      res = await fetchImpl(`${url}/v1/chat/completions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model, messages: [{ role: 'system', content: SYSTEM }, { role: 'user', content: note }] }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw new VaultError('Could not reach the AI service', 502);
    }
    const body = await res.json().catch(() => null);
    if (!res.ok) {
      const code = body?.error?.code;
      const msg = code === 'busy' || code === 'rate_limited' ? 'The AI is busy with another request; try again in a minute'
        : code === 'generation_timeout' ? 'The AI took too long; try again'
        : res.status === 401 ? 'The vault\'s codex-api key was rejected'
        : 'The AI service (codex-api) failed. If this keeps happening, its ChatGPT login on the server may need renewing';
      throw new VaultError(msg, res.status === 429 ? 429 : 502);
    }
    const out = extractJson(body?.choices?.[0]?.message?.content);
    const result = clean({
      title: String(out.title ?? '').replace(/[\r\n]+/g, ' ').trim().slice(0, 200) || 'Untitled',
      tags: Array.isArray(out.tags) ? out.tags.slice(0, 20) : [],
      fields: (Array.isArray(out.fields) ? out.fields : []).filter((f) => String(f?.value ?? '').trim()).slice(0, 50)
        .map((f) => ({ label: String(f.label ?? 'Value').trim().slice(0, 100) || 'Value', value: String(f.value), secret: f.secret !== false })),
    });
    // Flag any value the AI produced that is not in the note word for word (multi-line values: every line must be).
    const squash = (s) => s.replace(/\s+/g, ' ').trim();
    const flat = squash(note);
    const verbatim = (v) => v.split('\n').map(squash).filter(Boolean).every((line) => flat.includes(line));
    const changed = result.fields.filter((f) => !verbatim(f.value)).map((f) => f.label);
    return { ...result, warnings: changed.length ? [`Check these values; they are not copied word for word from your note: ${changed.join(', ')}`] : [] };
  };
}
