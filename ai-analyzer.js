// AI layer: sends rule-engine issues to OpenRouter for grouping and prioritization.
/**
 * DesignGuard — AI analysis layer
 *
 * Takes the flat issue array from rules-engine.js and asks an LLM (via
 * OpenRouter, OpenAI-compatible) to turn it into a prioritized, grouped
 * analysis: patterns, visual-impact priority, a "why this matters" line per
 * group, and systemic-vs-one-off flags.
 *
 * Design note — why the model only sees a COMPACT summary:
 *   Asking a small free model to echo every issue (by index) into its output
 *   makes it run away generating giant arrays that truncate. Instead we send it
 *   one compact entry per rule and ask only for group METADATA (priority,
 *   pattern, impact). Code then attaches the real issues to each rule-group
 *   deterministically — so the model's output stays tiny and reliable, and no
 *   issue can ever be dropped or hallucinated.
 *
 * Public API:
 *   analyzeIssues(issues, apiKey) -> Promise<Analysis>
 *
 * Analysis shape:
 *   {
 *     summary: string,
 *     issueGroups: [{ priority: 'high'|'medium'|'low', pattern, issues[], impact }],
 *     systemicFlags: string[]
 *   }
 *
 * Requires OPENROUTER_API_KEY in .env (see .env.example).
 */

// OpenRouter endpoint + a free model. No SDK needed — plain fetch, OpenAI-compatible.
const OPENROUTER_URL = 'https://openrouter.ai/api/v1/chat/completions';
const MODEL = 'nvidia/nemotron-nano-9b-v2:free';

const SYSTEM_PROMPT = `You are a senior design-systems QA analyst.

You will receive a COMPACT summary of automated rule-engine findings from a
Figma file: one entry per rule that was violated, each with the rule id, its
severity, how many times it occurred, and a few example nodes.

For EACH rule in the input, produce exactly one group describing that class of
issue:
- priority: the likely VISUAL IMPACT on the end user (high | medium | low) —
  judge by impact, not just count.
- pattern: a short, human-readable label for the pattern.
- impact: ONE sentence on why it matters to the end user.

Also write a 2-3 sentence overall summary of the file's QA health, and list any
systemic concerns (patterns suggesting the design system or its rules need
attention).

Respond with VALID JSON ONLY. No markdown, no code fences, no preamble, no
trailing commentary. The JSON must match exactly this shape:

{
  "summary": "2-3 sentence overview of the file's QA health",
  "groups": [
    {
      "rule": "<the rule id, copied exactly from the input>",
      "priority": "high" | "medium" | "low",
      "pattern": "short label describing the pattern",
      "impact": "one sentence on why this matters to the end user"
    }
  ],
  "systemicFlags": ["each string describes a systemic concern"]
}

Return exactly one group per rule in the input. Keep every field concise. If
there are no systemic concerns, return an empty "systemicFlags" array.`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * POST to OpenRouter and return the assistant's message content.
 *
 * Free models are routed across community providers that are frequently
 * rate-limited (HTTP 429) or fail mid-request (a 5xx surfaced either as an HTTP
 * status or, sometimes, inside the response body with null content). We retry
 * through those transient failures so a run re-routes to a working provider.
 */
async function callOpenRouter(apiKey, body, maxAttempts = 6) {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const last = attempt === maxAttempts;
    const res = await fetch(OPENROUTER_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        'HTTP-Referer': 'https://github.com/aashour-gd/designguard',
        'X-Title': 'DesignGuard',
      },
      body: JSON.stringify(body),
    });

    // Transient HTTP failures — 429 (rate limit) and 5xx (provider error).
    if ((res.status === 429 || res.status >= 500) && !last) {
      const wait = Math.min(Number(res.headers.get('retry-after')) || 8, 20);
      console.log(`  (provider ${res.status}; retrying in ${wait}s…)`);
      await sleep(wait * 1000);
      continue;
    }
    if (!res.ok) {
      throw new Error(`OpenRouter API ${res.status} ${res.statusText}\n${await res.text()}`);
    }

    const data = await res.json();
    const content = data.choices?.[0]?.message?.content;
    // A provider can also fail *inside* a 200 body (null content + error block).
    if (!content) {
      const provErr = data.choices?.[0]?.error?.message || 'empty response';
      if (!last) {
        console.log(`  (provider issue: ${provErr.slice(0, 80)}; retrying…)`);
        await sleep(4000);
        continue;
      }
      throw new Error(`OpenRouter returned no content: ${provErr}`);
    }
    return content;
  }
}

/**
 * Strip an accidental ```json fence if the model added one, then JSON.parse.
 */
function parseJsonResponse(text) {
  let t = text.trim();
  if (t.startsWith('```')) {
    t = t.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();
  }
  return JSON.parse(t);
}

/**
 * Group the flat issues by rule id, preserving order of first appearance.
 */
function groupByRule(issues) {
  const map = new Map();
  for (const iss of issues) {
    if (!map.has(iss.rule)) map.set(iss.rule, []);
    map.get(iss.rule).push(iss);
  }
  return map;
}

/**
 * Build a compact per-rule summary to send to the model (never the full issue
 * list). Small input → small output → reliable JSON.
 */
function buildRuleSummary(byRule) {
  return [...byRule.entries()].map(([rule, list]) => ({
    rule,
    severity: list[0].severity,
    count: list.length,
    examples: list.slice(0, 5).map((i) => ({ nodeName: i.nodeName, value: i.value })),
  }));
}

/**
 * Attach the real issues to each rule-group using the model's metadata. Every
 * rule in `byRule` yields a group even if the model forgot it (fallback label),
 * so no issue is ever dropped.
 */
function buildIssueGroups(parsed, byRule) {
  const meta = new Map();
  for (const g of Array.isArray(parsed.groups) ? parsed.groups : []) {
    if (g && typeof g.rule === 'string') meta.set(g.rule, g);
  }
  return [...byRule.entries()].map(([rule, list]) => {
    const g = meta.get(rule) || {};
    return {
      priority: typeof g.priority === 'string' ? g.priority : 'medium',
      pattern: typeof g.pattern === 'string' && g.pattern ? g.pattern : rule,
      impact: typeof g.impact === 'string' ? g.impact : '',
      issues: list,
    };
  });
}

export async function analyzeIssues(issues, apiKey) {
  // No issues → no API call needed. Return a clean, well-formed analysis.
  if (!Array.isArray(issues) || issues.length === 0) {
    return {
      summary: 'No rule violations were found. The file passes all automated design QA checks.',
      issueGroups: [],
      systemicFlags: [],
    };
  }

  const byRule = groupByRule(issues);

  const requestBody = {
    model: MODEL,
    // Prefer fast providers so we avoid ones that time out on free routes.
    provider: { sort: 'throughput' },
    // Force syntactically valid JSON from the provider (prevents stray tokens).
    response_format: { type: 'json_object' },
    // Low temperature keeps output deterministic and discourages runaway loops.
    temperature: 0.2,
    // Output is small (metadata per rule), so a modest ceiling is plenty even
    // with a reasoning model's thinking tokens.
    max_tokens: 6000,
    messages: [
      { role: 'system', content: SYSTEM_PROMPT },
      {
        role: 'user',
        content:
          'Here is the per-rule summary of findings. Respond with JSON only.\n\n' +
          JSON.stringify(buildRuleSummary(byRule), null, 2),
      },
    ],
  };

  // Free models are stochastic; a given generation may still be malformed.
  // Re-generate a few times before giving up (output is tiny, so this is rare).
  const maxParseAttempts = 3;
  let lastErr;
  for (let attempt = 1; attempt <= maxParseAttempts; attempt++) {
    const content = await callOpenRouter(apiKey, requestBody);
    try {
      const parsed = parseJsonResponse(content);
      return {
        summary: typeof parsed.summary === 'string' ? parsed.summary : '',
        issueGroups: buildIssueGroups(parsed, byRule),
        systemicFlags: Array.isArray(parsed.systemicFlags) ? parsed.systemicFlags : [],
      };
    } catch (err) {
      lastErr = err;
      if (attempt < maxParseAttempts) {
        console.log('  (model returned malformed JSON; re-generating…)');
      }
    }
  }

  throw new Error(`OpenRouter did not return valid JSON after ${maxParseAttempts} attempts: ${lastErr.message}`);
}
