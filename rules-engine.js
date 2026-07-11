// Rule engine: walks the Figma tree and flags design-QA violations (no AI).
/**
 * DesignGuard — deterministic rule engine
 *
 * Pure rule-based Figma QA — no AI. Walks the raw Figma file JSON and checks it
 * against a fixed set of design-consistency rules, returning a flat array of
 * flagged issues. The Claude analysis layer will sit on top of this later.
 *
 * Public API:
 *   runRules(figmaJSON) -> Issue[]
 *
 * Each Issue:
 *   { rule, severity, nodeName, nodeId, message, value }
 */

// --- Rule configuration ---------------------------------------------------

// Severity per rule. These weren't specified, so these are sensible defaults —
// change any value here to re-classify a rule.
const SEVERITY = {
  SPACING_OFF_GRID: 'warning',
  HARDCODED_COLOR: 'error',
  FONT_SIZE_OFF_SCALE: 'warning',
  UNNAMED_LAYERS: 'warning',
  BUTTON_PADDING_INCONSISTENT: 'error',
};

// Rule 1 — spacing must sit on an 8px grid, with 4 allowed as a half-step.
const GRID_BASE = 8;
const HALF_STEP = 4;
// Auto-layout properties that represent padding / gap ("margin" isn't a real
// Figma node property — spacing between siblings is itemSpacing).
const SPACING_FIELDS = [
  'paddingLeft',
  'paddingRight',
  'paddingTop',
  'paddingBottom',
  'itemSpacing',
  'counterAxisSpacing',
];

// Rule 3 — the only permitted font sizes.
const FONT_SCALE = [12, 14, 16, 20, 24, 32, 40, 48];

// Rule 4 — default layer-name pattern: a known auto-name prefix + a number,
// e.g. "Frame 123", "Group 4", "Rectangle 2".
const DEFAULT_NAME = /^(Frame|Group|Rectangle|Ellipse|Line|Vector|Component|Instance|Slice|Star|Polygon|Union|Subtract|Intersect|Exclude|Boolean|Image|Text)\s+\d+$/i;

// Rule 5 — node names that mark an interactive control.
const CONTROL_NAME = /button|btn|input|field/i;

// --- Small helpers --------------------------------------------------------

// Figma colors are 0–1 floats; render as #RRGGBB, appending alpha % when < 100.
function colorToString(color, paintOpacity) {
  const toHex = (c) => Math.round(c * 255).toString(16).padStart(2, '0');
  const hex = `#${toHex(color.r)}${toHex(color.g)}${toHex(color.b)}`.toUpperCase();
  const opacity = paintOpacity ?? color.a ?? 1;
  return opacity < 1 ? `${hex} @ ${Math.round(opacity * 100)}%` : hex;
}

// Rule 1: does a spacing value violate the grid?
function isOffGrid(v) {
  if (typeof v !== 'number' || v === 0) return false;
  // Passes if divisible by 8, or exactly 4 (the allowed half-step).
  // To allow every 4px half-step instead, change to: return v % HALF_STEP !== 0;
  return !(v % GRID_BASE === 0 || v === HALF_STEP);
}

// Is a solid paint bound to a Figma variable (i.e. NOT hardcoded)?
function paintBoundToVariable(paint) {
  return Boolean(paint.boundVariables && paint.boundVariables.color);
}

// Build one issue object.
function issue(rule, node, message, value) {
  return {
    rule,
    severity: SEVERITY[rule],
    nodeName: node.name,
    nodeId: node.id,
    message,
    value,
  };
}

// --- Per-node rule checks (rules 1–4) -------------------------------------

function checkSpacing(node, out) {
  // Only auto-layout frames carry padding / gap values.
  if (node.layoutMode !== 'HORIZONTAL' && node.layoutMode !== 'VERTICAL') return;
  for (const field of SPACING_FIELDS) {
    const v = node[field];
    if (isOffGrid(v)) {
      out.push(
        issue(
          'SPACING_OFF_GRID',
          node,
          `${field} of ${v}px is off the 8px grid (4px half-step allowed)`,
          `${v}px`,
        ),
      );
    }
  }
}

function checkHardcodedColor(node, out) {
  // A fill/stroke is "hardcoded" when the paint isn't bound to a variable AND
  // the node isn't bound to a shared color style.
  const boundFillStyle = Boolean(node.styles && (node.styles.fill || node.styles.fills));
  const boundStrokeStyle = Boolean(node.styles && (node.styles.stroke || node.styles.strokes));

  if (!boundFillStyle && Array.isArray(node.fills)) {
    for (const paint of node.fills) {
      if (paint.type !== 'SOLID' || paint.visible === false) continue;
      if (!paintBoundToVariable(paint)) {
        out.push(
          issue(
            'HARDCODED_COLOR',
            node,
            'Fill uses a hardcoded color instead of a bound variable or style',
            colorToString(paint.color, paint.opacity),
          ),
        );
        break; // one issue per node's fills is enough
      }
    }
  }

  if (!boundStrokeStyle && Array.isArray(node.strokes)) {
    for (const paint of node.strokes) {
      if (paint.type !== 'SOLID' || paint.visible === false) continue;
      if (!paintBoundToVariable(paint)) {
        out.push(
          issue(
            'HARDCODED_COLOR',
            node,
            'Stroke uses a hardcoded color instead of a bound variable or style',
            colorToString(paint.color, paint.opacity),
          ),
        );
        break;
      }
    }
  }
}

function checkFontSize(node, out) {
  if (node.type !== 'TEXT' || !node.style) return;
  const size = node.style.fontSize;
  if (typeof size === 'number' && !FONT_SCALE.includes(size)) {
    out.push(
      issue(
        'FONT_SIZE_OFF_SCALE',
        node,
        `Font size ${size}px is not in the type scale [${FONT_SCALE.join(', ')}]`,
        `${size}px`,
      ),
    );
  }
}

function checkUnnamed(node, out) {
  if (typeof node.name === 'string' && DEFAULT_NAME.test(node.name.trim())) {
    out.push(
      issue(
        'UNNAMED_LAYERS',
        node,
        `Layer still has a default name ("${node.name}") — give it a meaningful name`,
        node.name,
      ),
    );
  }
}

// --- Rule 5: cross-node button/field padding consistency ------------------

// Group a control node by which keyword it matched, so buttons are compared to
// buttons and fields to fields.
function controlCategory(name) {
  return /button|btn/i.test(name) ? 'button' : 'field';
}

// Representative horizontal/vertical padding keys for a node.
function paddingKeys(node) {
  const pl = node.paddingLeft ?? 0;
  const pr = node.paddingRight ?? 0;
  const pt = node.paddingTop ?? 0;
  const pb = node.paddingBottom ?? 0;
  return { h: `${pl}/${pr}`, v: `${pt}/${pb}` };
}

// Most common value in a list of strings (first-seen wins ties).
function mode(values) {
  const counts = new Map();
  let best = values[0];
  let bestCount = 0;
  for (const v of values) {
    const c = (counts.get(v) ?? 0) + 1;
    counts.set(v, c);
    if (c > bestCount) {
      best = v;
      bestCount = c;
    }
  }
  return best;
}

function checkButtonPadding(controls, out) {
  // Bucket the collected control nodes by category.
  const groups = new Map();
  for (const node of controls) {
    const cat = controlCategory(node.name);
    if (!groups.has(cat)) groups.set(cat, []);
    groups.get(cat).push(node);
  }

  for (const [, nodes] of groups) {
    if (nodes.length < 2) continue; // need at least two to be "inconsistent"

    const keys = nodes.map(paddingKeys);
    const hMode = mode(keys.map((k) => k.h));
    const vMode = mode(keys.map((k) => k.v));

    nodes.forEach((node, i) => {
      const { h, v } = keys[i];
      if (h !== hMode) {
        out.push(
          issue(
            'BUTTON_PADDING_INCONSISTENT',
            node,
            `Horizontal padding (L/R ${h}px) differs from the group norm (${hMode}px)`,
            `${h}px`,
          ),
        );
      }
      if (v !== vMode) {
        out.push(
          issue(
            'BUTTON_PADDING_INCONSISTENT',
            node,
            `Vertical padding (T/B ${v}px) differs from the group norm (${vMode}px)`,
            `${v}px`,
          ),
        );
      }
    });
  }
}

// --- Public entry point ---------------------------------------------------

export function runRules(figmaJSON) {
  const issues = [];
  const controls = []; // collected for the rule-5 cross-node pass

  // Start at the document root (fall back to a bare node if given one directly).
  const root = figmaJSON.document ?? figmaJSON;

  function visit(node) {
    if (!node || typeof node !== 'object') return;

    // Per-node rules.
    checkSpacing(node, issues);
    checkHardcodedColor(node, issues);
    checkFontSize(node, issues);
    checkUnnamed(node, issues);

    // Collect interactive controls that have auto-layout padding for rule 5.
    if (
      typeof node.name === 'string' &&
      CONTROL_NAME.test(node.name) &&
      (node.layoutMode === 'HORIZONTAL' || node.layoutMode === 'VERTICAL')
    ) {
      controls.push(node);
    }

    if (Array.isArray(node.children)) {
      for (const child of node.children) visit(child);
    }
  }

  visit(root);

  // Cross-node rule runs after the full tree is walked.
  checkButtonPadding(controls, issues);

  return issues;
}
