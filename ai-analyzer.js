// AI layer: sends rule-engine issues to OpenRouter for grouping and prioritization.
/**
 * DesignGuard — AI analysis layer
 *
 * Takes the flat issue array from rules-engine.js and asks an LLM (via
 * OpenRouter, OpenAI-compatible) to turn it into a prioritized, grouped
 * analysis: patterns, visual-impact priority, a "why this matters" line per
 * group, and systemic-vs-one-off flags.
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

const SYSTEM_PROMPT = `You are a senior design-systems QA analyst reviewing automated rule-engine
findings from a Figma file.

You will receive a JSON array of issues. Each issue has:
  { rule, severity, nodeName, nodeId, message, value }

Your job:
1. GROUP related issues by pattern (e.g. "spacing violations concentrated in
   button components", "hardcoded colors across marketing screens").
2. PRIORITIZE each group by likely VISUAL IMPACT on the end user
   (high / medium / low) — not just by count.
3. For each group, write a ONE-SENTENCE "why this matters" impact explanation.
4. Decide whether patterns look SYSTEMIC (the design system or its rules need
   attention) versus one-off mistakes.

Respond with VALID JSON ONLY. No markdown, no code fences, no preamble, no
trailing commentary. The JSON must match exactly this shape:

{
  "summary": "2-3 sentence overview of the file's QA health",
  "issueGroups": [
    {
      "priority": "high" | "medium" | "low",
      "pattern": "short label describing the pattern",
      "impact": "one sentence on why this matters to the end user",
      "issueIndices": [<integer indices into the input issues array>]
    }
  ],
  "systemicFlags": [
    "each string describes a pattern suggesting the design-system rules themselves may need updating"
  ]
}

Rules for the response:
- Reference issues ONLY by their zero-based index in the input array via
  "issueIndices". Do NOT copy issue fields into the output.
- Every input issue should appear in exactly one group.
- If there are no systemic concerns, return an empty "systemicFlags" array.`;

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
 * Resolve the model's index-based groups back into real issue objects, so the
 * returned issues are guaranteed to be the actual rule-engine findings.
 */
function resolveGroups(parsed, issues) {
  const groups = Array.isArray(parsed.issueGroups) ? parsed.issueGroups : [];
  return groups.map((g) => ({
    priority: g.priority,
    pattern: g.pattern,
    impact: g.impact,
    issues: (Array.isArray(g.issueIndices) ? g.issueIndices : [])
      .filter((i) => Number.isInteger(i) && i >= 0 && i < issues.length)
      .map((i) => issues[i]),
  }));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * POST to OpenRouter and return the assistant's message content.
 *
 * Free models are routed across community providers that are frequently
 * rate-limited (HTTP 429) or fail mid-request (a 5xx surfaced either as an HTTP
 * status or, sometimes, inside the response body with finish_reason "error").
 * We retry through those transient failures so a run re-routes to a working
 * provider instead of giving up.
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

export async function analyzeIssues(issues, apiKey) {
  // No issues → no API call needed. Return a clean, well-formed analysis.
  if (!Array.isArray(issues) || issues.length === 0) {
    return {
      summary: 'No rule violations were found. The file passes all automated design QA checks.',
      issueGroups: [],
      systemicFlags: [],
    };
  }

  const content = await callOpenRouter(apiKey, {
    model: MODEL,
    // Prefer fast providers so we avoid ones that time out on free routes.
    provider: { sort: 'throughput' },
    // Force syntactically valid JSON from the provider (prevents stray tokens).
    response_format: { type: 'json_object' },
    // Generous ceiling: reasoning models spend tokens thinking before the JSON,
    // so a low cap truncates the output mid-object.
    max_tokens: 12000,
    messages: [
      { role: 'system', content: SYSTEM_PROMPT },
      {
        role: 'user',
        content:
          'Here is the flagged issues array. Analyze and respond with JSON only.\n\n' +
          JSON.stringify(issues, null, 2),
      },
    ],
  });

  // Guard against malformed JSON from the model.
  let parsed;
  try {
    parsed = parseJsonResponse(content);
  } catch (err) {
    throw new Error(
      `OpenRouter did not return valid JSON: ${err.message}\n--- raw response ---\n${content.slice(0, 800)}`,
    );
  }

  return {
    summary: typeof parsed.summary === 'string' ? parsed.summary : '',
    issueGroups: resolveGroups(parsed, issues),
    systemicFlags: Array.isArray(parsed.systemicFlags) ? parsed.systemicFlags : [],
  };
}
