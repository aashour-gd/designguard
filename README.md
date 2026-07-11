# DesignGuard

> AI-powered Design QA for Figma files — catches inconsistencies before they reach the developer.

## The Problem

Design QA is the first thing to slip when a deadline is close. A screen gets added the night before handoff, a color gets eyeballed instead of pulled from a variable, a button gets 13px of padding because someone nudged it once and never looked back. None of it is catastrophic on its own — but it's exactly this drift that ships to production, turns into inconsistent UI, and quietly costs engineering hours to untangle later.

## What It Does

DesignGuard connects to a Figma file through the API, walks the full node tree, and checks it against a set of design-consistency rules. It then hands the findings to Claude, which groups them, prioritizes them by visual impact, and tells you whether you're looking at a one-off slip or a systemic gap. You get a prioritized markdown report and a console summary — not a wall of 200 flat warnings.

It checks five rules today:

- **Spacing off-grid** — padding or gap values that don't sit on the 8px grid (4px half-step allowed)
- **Hardcoded colors** — fills or strokes using raw hex/rgba instead of a bound Figma variable or style
- **Font sizes off-scale** — text using sizes outside the defined type scale (12/14/16/20/24/32/40/48)
- **Unnamed layers** — frames and components still carrying default names like `Frame 123` or `Group 4`
- **Inconsistent control padding** — buttons, inputs, and fields whose padding doesn't match their peers

## How It Works

```
Figma URL → fetch file → run rules → Claude analysis → QA report
```

1. **Fetch** — pull the full file JSON from the Figma REST API using your access token.
2. **Rules** — a deterministic engine walks the node tree and flags every violation.
3. **Analysis** — Claude groups the raw issues by pattern, ranks them by visual impact, and flags systemic problems.
4. **Report** — a `qa-report.md` is written to the current directory, plus a summary printed to the console.

## Getting Started

### Prerequisites

- Node.js 18+
- A Figma Personal Access Token ([Figma → Settings → Security](https://www.figma.com/settings))
- An Anthropic API Key ([console.anthropic.com](https://console.anthropic.com/settings/keys))

### Installation

```bash
git clone <your-repo-url> designguard
cd designguard
npm install
cp .env.example .env
```

Then open `.env` and add your two keys:

```
FIGMA_TOKEN=your_figma_personal_access_token
ANTHROPIC_API_KEY=your_anthropic_api_key
```

### Usage

```bash
node index.js YOUR_FIGMA_FILE_URL
```

Or via npm:

```bash
npm start -- YOUR_FIGMA_FILE_URL
```

The run prints its progress, drops a `qa-report.md` in the current directory, and ends with a summary of the top issues.

## Output Example

_Coming soon — a real report screenshot from a first run._

## Why AI and Not Just a Linter

A linter can tell you that 30 spacing values are off-grid. It can't tell you that 28 of them are clustered in the onboarding flow — which means it's one systemic problem, not 30 separate mistakes. Rules find violations; judgment finds patterns. DesignGuard uses rules for what they're good at (precise, deterministic detection) and Claude for what they're not (grouping related issues, weighing visual impact against effort, and knowing the difference between a design-system gap and a one-off slip). The rules give you signal. The AI gives you a priority list you can actually act on.

## Built By

**Ahmed Ashour** — Senior Product Designer & Head of UX
Engineering background. Designer's soul.
[aashour.com](https://aashour.com) · [linkedin.com/in/aashour-gd/](https://linkedin.com/in/aashour-gd/)
