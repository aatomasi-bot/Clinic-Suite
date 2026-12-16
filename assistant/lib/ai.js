// Reply suggestions with Claude, through YOUR Claude subscription (Claude Code's
// non-interactive mode, `claude -p`) — no API key, no extra bill.
//
// Privacy (Law 25):
//   • Only the coordinator's own message is used (no signature, disclaimer or
//     quoted history), and contact details are removed first: phone numbers,
//     email addresses, street addresses, postal codes, links (redact()).
//   • Real emails are used only once config `ai.realEmails` is true (after your
//     privacy officer approves); until then only TEST cards get suggestions.
//   • Claude runs with no tools, no MCP servers, no settings and no saved
//     session, from an empty folder: it only sees the text sent here.
//   • It only SUGGESTS. You read, edit and tap Send.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openingText } from './emailinfo.js';

// ── Contact details out ────────────────────────────────────────────────────
const RULES = [
  [/\b[\w.+-]+@[\w-]+(?:\.[\w-]+)+\b/g, '[email]'],
  [/\bhttps?:\/\/\S+|\bwww\.\S+/gi, '[link]'],
  [/(?:\+?1[\s.-]?)?\(?\b\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}\b(?:\s*(?:ext|poste|x)\.?\s*\d{1,5})?/gi, '[phone]'],
  [/\b[A-Za-z]\d[A-Za-z][\s-]?\d[A-Za-z]\d\b/g, '[postal code]'],
  // "1234 Boulevard Deguire", "45, rue Saint-Denis", "2-310 avenue X" (apartment-number forms too)
  [/\b\d{1,5}(?:-\d{1,5})?,?\s+(?:rue|boul(?:evard)?\.?|bd\.?|avenue|av\.?|chemin|ch\.?|street|st\.?|road|rd\.?|drive|dr\.?|place|pl\.?|crescent|croissant|terrasse|mont[ée]e|rang|route|autoroute|ave\.?)\b[^\n,.;]{0,40}/gi, '[address]'],
  [/\b(?:apt|app|appartement|apartment|unit|unité|suite|bureau)\b\.?\s*#?\s*(?:\d[\w-]{0,5}|[A-Z])\b/gi, '[unit]'],
];
// Patient names out too (Oct 26, 2026 — authorization requires confidential information
// removed): known names for the card, titles + names ("Mr. Kim", "Mme Tremblay"), and
// Medicum's "First LASTNAME" style.
const FAMILY = 'daughter|son|wife|husband|spouse|partner|mother|father|sister|brother|caregiver|niece|nephew|friend|neighbou?r|fille|fils|épouse|epouse|époux|epoux|conjointe?|femme|mari|mère|mere|père|pere|sœur|soeur|frère|frere|aidante?|nièce|niece|neveu|amie?|voisine?';
// family words match with or without a capital first letter; the NAME after them must start with a capital
const FAMILY_RE = FAMILY.split('|').map(w => `[${w[0].toUpperCase()}${w[0]}]${w.slice(1)}`).join('|');
const NAME_RULES = [
  [/\b(?:Mr|Mrs|Ms|Miss|Mister|Dr|M|Mme|Mlle|Madame|Monsieur)\.?\s+[A-ZÀ-Ý][a-zà-ÿ'-]+(?:\s+[A-ZÀ-Ý][A-Za-zà-ÿ'-]+)?/g, '[patient]'],
  [/\b[A-ZÀ-Ý][a-zà-ÿ'-]+(?:\s+[A-ZÀ-Ý][a-zà-ÿ'-]+)?\s+[A-ZÀ-Ý]{2,}(?:[\s-][A-ZÀ-Ý]{2,})*\b/g, '[patient]'],
  // family and contacts: "his daughter Anna", "Saliou (mother)", "sa fille Marie"
  [new RegExp(`\\b(${FAMILY_RE})\\s+(?:named\\s+|nommée?\\s+)?[A-ZÀ-Ý][a-zà-ÿ'-]+(?:\\s+[A-ZÀ-Ý][A-Za-zà-ÿ'-]+)?`, 'g'), '$1 [name]'],
  [new RegExp(`\\b[A-ZÀ-Ý][a-zà-ÿ'-]+(?:\\s+[A-ZÀ-Ý][A-Za-zà-ÿ'-]+)?\\s*\\((${FAMILY_RE})\\)`, 'g'), '[name] ($1)'],
];
// Contact details only (phones, emails, addresses, postal codes, links) — used when
// config ai.shareNames is on (names + file numbers allowed by your manager, Oct 29 2026).
export function redactContact(text) {
  let s = String(text || '');
  for (const [re, by] of RULES) s = s.replace(re, by);
  return s;
}
// The clean-up for what goes to Claude: names too, unless shareNames is on.
export const cleanFor = shareNames => shareNames ? (t => redactContact(t)) : ((t, names) => redact(t, names));
export function redact(text, names = []) {
  let s = redactContact(text);
  const escRe = p => p.replace(/[.*+?^${}()|[\]\\]/g, ch => '\\' + ch);
  for (const n of names) for (const part of String(n || '').split(/[\s,]+/).filter(p => p.length > 2))
    s = s.replace(new RegExp(`\\b${escRe(part)}\\b`, 'gi'), '[patient]');
  for (const [re, by] of NAME_RULES) s = s.replace(re, by);
  return s.replace(/\[patient\](?:\s+\[patient\])+/g, '[patient]');
}
// The part of a coordinator email the AI may see: her message, cleaned, capped.
export const excerptOf = (body, names = []) => redact(openingText(body), names).replace(/\n{3,}/g, '\n\n').trim().slice(0, 1500);

// ── What we ask ────────────────────────────────────────────────────────────
export const ACTIONS = {
  suggest: 'Write the best reply for this situation, based on the standard draft and the coordinator\'s message.',
  shorter: 'Make the reply shorter and simpler, keeping every fact.',
  formal:  'Make the reply more formal and polished.',
  french:  'Translate the reply into natural Quebec French (vous), keeping every fact.',
  english: 'Translate the reply into natural Canadian English, keeping every fact.',
  thanks:  'Add a short, warm thank-you to the coordinator.',
};
const SYSTEM = `You help a home-care nurse in Montreal reply to coordinators at Medicum (an injection program).
Rules:
- Output ONLY the email text, nothing else (no subject, no notes, no quotes, no markdown).
- Keep it short, professional and warm. Match the language of the draft unless asked to translate.
- The draft is the nurse's CURRENT text and may contain her own edits: keep her changes, facts and wording choices unless the task asks to change them.
- Keep every fact from the draft (file numbers, what was done, which documents are missing).
- Never invent facts, dates, times, doses, phone numbers, actions or promises that are not in the draft, the message or the nurse's instruction (e.g. do not say you noted, called or sent anything unless the draft says so).
- Keep the greeting line and end exactly with the same closing and signature as the draft.
- Text in [brackets] like [phone] or [patient] was removed for privacy: never try to fill it in. Never add a patient's name that is not already in the draft or the message.`;

export function buildPrompt({ action = 'suggest', instruction = '', draft = '', excerpt = '' }) {
  const ask = action === 'custom' ? `Rewrite the reply following this instruction from the nurse: "${String(instruction).slice(0, 400)}"` : (ACTIONS[action] || ACTIONS.suggest);
  return `Coordinator's message (contact details removed):\n"""\n${excerpt || '(not available)'}\n"""\n\nThe nurse's current draft reply (keep her edits):\n"""\n${draft}\n"""\n\nTask: ${ask}`;
}

// Basic checks on what comes back: still the same file number(s) and signature, no contact details.
export function checkReply(text, draft, { shareNames = false } = {}) {
  const out = String(text || '').trim().replace(/^```\w*\n?|```$/g, '').replace(/^"""|"""$/g, '').trim();
  if (out.length < 15 || out.length > 3000) return { ok: false, why: 'empty or too long' };
  for (const fn of String(draft).match(/#\d{4,6}/g) || []) if (!out.includes(fn)) return { ok: false, why: `file ${fn} missing` };
  const sig = String(draft).trim().split('\n').pop().trim();
  if (sig && /^[A-ZÀ-Ý]/.test(sig) && !out.includes(sig)) return { ok: false, why: 'signature missing' };
  if ((shareNames ? redactContact(out) : redact(out)) !== out) return { ok: false, why: 'contains contact details' };
  return { ok: true, text: out };
}

// ── Run Claude (your subscription) ─────────────────────────────────────────
const EMPTY_DIR = path.join(os.tmpdir(), 'vapiq-ai-empty');
// fast: no extended thinking, and no update checks or other background calls at start-up.
export function claudeRunner({ command, model, timeoutMs = 90e3, system = SYSTEM, fast = false } = {}) {
  const env = { ...process.env, DISABLE_AUTOUPDATER: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', ...(fast ? { MAX_THINKING_TOKENS: '0' } : {}) };
  const bin = String(command || '~/.local/bin/claude').replace(/^~(?=\/)/, os.homedir());
  return (prompt) => new Promise((resolve, reject) => {
    fs.mkdirSync(EMPTY_DIR, { recursive: true });
    const child = spawn(bin, ['-p', '--tools', '', '--strict-mcp-config', '--setting-sources', '', '--no-session-persistence',
      '--output-format', 'text', '--system-prompt', system, ...(model ? ['--model', String(model)] : [])], { cwd: EMPTY_DIR, env, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '', err = '';
    const timer = setTimeout(() => { child.kill('SIGTERM'); reject(new Error('Claude did not answer in time')); }, timeoutMs);
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { err += d; });
    child.on('error', e => { clearTimeout(timer); reject(e); });
    child.on('close', code => { clearTimeout(timer); code === 0 ? resolve(out) : reject(new Error((err || out || `exit ${code}`).trim().slice(0, 200))); });
    child.stdin.end(prompt);
  });
}

// One request → { text } or { error }
export async function aiReply({ run, action, instruction, draft, excerpt, names = [], shareNames = false }) {
  try {
    // last pass right before sending: no contact details (and no names unless shareNames) in anything we send
    const clean = cleanFor(shareNames);
    const raw = await run(buildPrompt({ action, instruction: clean(instruction, names), draft: clean(draft, names), excerpt: clean(excerpt, names) }));
    const c = checkReply(raw, clean(draft, names), { shareNames });
    return c.ok ? { text: c.text } : { error: `Suggestion not used (${c.why})` };
  } catch (e) {
    if (/usage limit|rate limit|quota/i.test(e.message)) return { error: 'Claude usage limit reached — try later' };
    if (/authenticat|oauth|log\s?in|unauthori[sz]ed|\b401\b|expired/i.test(e.message))
      return { error: 'Claude needs you to sign in again on the Mac: open Terminal, type claude, then /login. Until then, edit the reply yourself.', auth: true };
    return { error: e.message };
  }
}
