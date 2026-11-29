'use strict';

// ─── Task profile ────────────────────────────────────────────────────────────
// What kind of work a request is, and how hard it is. The router uses both to choose a
// model: an easy request should land on a fast small model, a hard one on the strongest
// model in reach.
//
// This replaces a first-match keyword regex that read "write" as code (so "write an
// email" went to a coding model) and had no notion of difficulty at all, so a one-line
// question and a production service design were routed identically. Signals are summed
// per category instead of taking the first hit, and difficulty is scored from the
// request's size, its stated requirements and explicit words that raise or lower the bar.
//
// Pure functions, no I/O: it runs on every request, and the tests drive it directly.

const CATEGORY_ROLE = {
  code: 'coder',
  reasoning: 'reasoning',
  plan: 'orchestrator',
  writing: 'general',
  general: 'general',
  vision: 'vision',
};

const SIGNALS = {
  code: [
    [/```/, 3],
    [/\b(function|class|method|variable|compile[rs]?|stack ?trace|exception|traceback|segfault|TypeError|SyntaxError|ReferenceError|null pointer|undefined is not)\b/i, 2],
    [/\b(implement|refactor|debug|bug|fix|unit tests?|test cases?|regex|endpoint|api|sql|query|schema|dockerfile|script|cli|library|dependency|lint|typescript|javascript|python|rust|golang|java|kotlin|swift|c\+\+|react|node(\.js)?|express|django|flask|html|css)\b/i, 1.5],
    [/\b[\w/-]+\.(js|ts|tsx|jsx|py|rs|go|java|kt|swift|rb|php|cs|cpp|h|sh|sql|ya?ml|json|toml)\b/i, 1.5],
    [/\b(npm|pip|cargo|git|docker|kubectl|make|gradle)\b/i, 1],
    [/\b(build|create|add|make|write)\s+(an?\s+|the\s+)?([\w-]+\s+)?(service|app|api|endpoint|feature|component|module|cli|bot|website|server|backend|frontend)\b/i, 2],
    [/\b(backend|frontend|webhook|database|retries|async|deploy(ment)?|thread[- ]safe)\b/i, 1],
    [/\b(oauth|jwt|auth(entication|orization)?|login flow|refresh tokens?|session cookies?|middleware)\b/i, 1],
  ],
  reasoning: [
    [/\b(prove|proof|derive|theorem|lemma|probability|expected value|integral|derivative|equation|solve for|big-?o|puzzle|riddle)\b/i, 2],
    [/\b(algorithm|math|statistics|complexity)\b/i, 1.5],
    [/\b(step by step|how many|calculate|compute)\b/i, 1],
    [/\d\s*[-+*/^×÷]\s*\d/, 1],
  ],
  plan: [
    [/\b(architect(ure)?|system design|trade-?offs?|roadmap|migration plan|scalab(le|ility)|microservices?|high[- ]level design)\b/i, 2],
    [/\bdesign (a|an|the) (system|service|platform|backend|pipeline)\b/i, 2],
    [/\b(plan|planning|approach|pros and cons|strategy|evaluate)\b/i, 1],
  ],
  writing: [
    [/\b(email|essay|blog|article|cover letter|tweet|linkedin|headline|tagline|story|poem|press release|announcement)\b/i, 2],
    [/\b(summari[sz]e|translate|rewrite|proofread|paraphrase|tone|paragraph)\b/i, 1.5],
  ],
};

// Words that raise or lower the bar. Each match moves the difficulty score by one point.
const HARDER = /\b(prove|proof|derive|multi[- ]region|real[- ]time|production[- ](ready|grade)|scalable|distributed|concurren(t|cy)|thread[- ]safe|race conditions?|secur(e|ity)|optimi[sz]e|performance|from scratch|end[- ]to[- ]end|full[- ]stack|multi[- ]file|entire|whole (codebase|project|app)|migrate|rate[- ]limit(ing)?|authentication|oauth|edge cases?|robust|comprehensive|in[- ]depth|rigorous)\b/gi;
const EASIER = /\b(one[- ]liner?|quick(ly)?|simple|short|brief|tiny|just|only|hello|hi|thanks|define|syntax for|example of)\b/gi;

const DIFFICULTY_NAMES = ['easy', 'medium', 'hard'];

function textOf(prompt) {
  if (typeof prompt === 'string') return prompt;
  try { return JSON.stringify(prompt) || ''; } catch (e) { return ''; }
}

function hasImage(text) {
  return text.includes('data:image/') || /"type"\s*:\s*"image_url"/.test(text);
}

/** Summed signal weight per category. */
function categoryScores(text) {
  const out = {};
  for (const [cat, rules] of Object.entries(SIGNALS)) {
    out[cat] = rules.reduce((n, [rx, w]) => n + (rx.test(text) ? w : 0), 0);
  }
  return out;
}

function pickCategory(scores) {
  let best = 'general';
  let top = 0;
  for (const [cat, s] of Object.entries(scores)) {
    if (s > top) { best = cat; top = s; }
  }
  return best;
}

/** 0 easy · 1 medium · 2 hard, plus the reasons, so the decision log can say why. */
function difficultyOf(text, category) {
  const why = [];
  let pts = 0;

  const len = text.length;
  if (len >= 1500) { pts += 2; why.push('long request'); }
  else if (len >= 400) { pts += 1; why.push('detailed request'); }

  // Stated requirements: bullet or numbered lines.
  const reqs = (text.match(/^\s*(?:[-*•]|\d+[.)])\s+\S/gm) || []).length;
  if (reqs >= 3) { pts += Math.min(2, reqs / 3); why.push(`${reqs} listed requirements`); }

  // A lot of code to read is harder than a little.
  const fenced = text.match(/```[\s\S]*?```/g) || [];
  const codeLines = fenced.reduce((n, b) => n + b.split('\n').length, 0);
  if (codeLines > 40) { pts += 1; why.push(`${codeLines} lines of code`); }

  const harder = [...new Set((text.match(HARDER) || []).map((w) => w.toLowerCase()))];
  if (harder.length) { pts += Math.min(3, harder.length); why.push(harder.slice(0, 3).join(', ')); }

  const easier = [...new Set((text.match(EASIER) || []).map((w) => w.toLowerCase()))];
  if (easier.length) { pts -= Math.min(2, easier.length); why.push(`asks for ${easier.slice(0, 2).join(', ')}`); }

  // Planning needs a strong model even when the question is short; proofs and maths a
  // capable one.
  if (category === 'plan') pts += 1;
  else if (category === 'reasoning') pts += 0.5;

  const level = pts >= 2 ? 2 : pts >= 1 ? 1 : 0;
  return { level, points: Number(pts.toFixed(2)), why };
}

/**
 * Profile a request.
 *   mode    'simple' | 'build' | 'plan' | 'swarm' | …  (an explicit mode sets the floor)
 *   prompt  the user's latest message (string, or an OpenAI content array)
 * Returns { category, difficulty, difficultyName, role, tier, label, requiredCap?, why }.
 * `role`, `tier` and `label` keep the shape the router and the decision log already use.
 */
function profile(mode, prompt) {
  const text = textOf(prompt);

  if (hasImage(text)) {
    return {
      category: 'vision', difficulty: 2, difficultyName: 'hard', role: 'vision', tier: 2,
      label: 'vision-adapter', requiredCap: 'vision', why: ['image attached'],
    };
  }
  if (mode === 'swarm') {
    return { category: 'general', difficulty: 1, difficultyName: 'medium', role: 'auto', tier: 1, label: 'swarm', why: ['multi-agent run'] };
  }

  let category = pickCategory(categoryScores(text));
  if (mode === 'build') category = 'code';
  if (mode === 'plan') category = 'plan';

  const d = difficultyOf(text, category);
  let level = d.level;
  if ((mode === 'build' || mode === 'plan') && level < 1) { level = 1; d.why.push(`${mode} mode`); }

  return {
    category,
    difficulty: level,
    difficultyName: DIFFICULTY_NAMES[level],
    role: CATEGORY_ROLE[category],
    tier: level,
    label: category,
    why: d.why,
  };
}

module.exports = { profile, categoryScores, difficultyOf, CATEGORY_ROLE, DIFFICULTY_NAMES };
