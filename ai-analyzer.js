// AI layer: sends rule-engine issues to Claude for grouping and prioritization.
/**
 * DesignGuard — AI analysis layer
 *
 * Takes the flat issue array from rules-engine.js and asks Claude to turn it
 * into a prioritized, grouped analysis: patterns, visual-impact priority, a
 * "why this matters" line per group, and systemic-vs-one-off flags.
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
 * Requires ANTHROPIC_API_KEY in .env (see .env.example).
 */

import Anthropic from '@anthropic-ai/sdk';

// User explicitly requested this model. Sonnet 4.6 doesn't support the
// structured-outputs API, so we instruct JSON via the prompt and parse it here.
const MODEL = 'claude-sonnet-4-6';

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
  try {
    return JSON.parse(t);
  } catch (err) {
    throw new Error(
      `Claude did not return valid JSON: ${err.message}\n--- raw response ---\n${text.slice(0, 800)}`,
    );
  }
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

export async function analyzeIssues(issues, apiKey) {
  // No issues → no API call needed. Return a clean, well-formed analysis.
  if (!Array.isArray(issues) || issues.length === 0) {
    return {
      summary: 'No rule violations were found. The file passes all automated design QA checks.',
      issueGroups: [],
      systemicFlags: [],
    };
  }

  const client = new Anthropic({ apiKey });

  const response = await client.messages.create({
    model: MODEL,
    max_tokens: 16000,
    thinking: { type: 'adaptive' }, // lets the model reason about grouping/priority
    output_config: { effort: 'medium' },
    system: SYSTEM_PROMPT,
    messages: [
      {
        role: 'user',
        content:
          'Here is the flagged issues array. Analyze and respond with JSON only.\n\n' +
          JSON.stringify(issues, null, 2),
      },
    ],
  });

  // With adaptive thinking the response has thinking + text blocks; JSON is text.
  const textBlock = response.content.find((b) => b.type === 'text');
  if (!textBlock) throw new Error('Claude returned no text block.');

  const parsed = parseJsonResponse(textBlock.text);

  return {
    summary: typeof parsed.summary === 'string' ? parsed.summary : '',
    issueGroups: resolveGroups(parsed, issues),
    systemicFlags: Array.isArray(parsed.systemicFlags) ? parsed.systemicFlags : [],
  };
}
