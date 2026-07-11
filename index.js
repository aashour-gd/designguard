#!/usr/bin/env node
// Main entry point: orchestrates Figma fetch → rule engine → AI analysis → report.
/**
 * DesignGuard — main entry point
 *
 * Pipeline:
 *   Figma URL → fetch file → rule engine → AI analysis → QA report
 *
 * Usage:
 *   node index.js <figma-file-url>
 *
 * Requires FIGMA_TOKEN and OPENROUTER_API_KEY in .env (see .env.example).
 */

import 'dotenv/config';
import { extractFileKey, extractNodeId, fetchFigmaFile } from './figma-fetch.js';
import { runRules } from './rules-engine.js';
import { analyzeIssues } from './ai-analyzer.js';
import { generateReport, printConsoleSummary } from './report-formatter.js';

async function main() {
  // --- Parse & validate input ---------------------------------------------
  const url = process.argv[2];
  if (!url) {
    console.error('Error: missing Figma file URL.');
    console.error('Usage: node index.js <figma-file-url>');
    process.exit(1);
  }

  const figmaToken = process.env.FIGMA_TOKEN;
  const openRouterKey = process.env.OPENROUTER_API_KEY;
  if (!figmaToken) {
    console.error('Error: FIGMA_TOKEN is not set. Copy .env.example to .env and add your token.');
    process.exit(1);
  }
  if (!openRouterKey) {
    console.error('Error: OPENROUTER_API_KEY is not set. Copy .env.example to .env and add your key.');
    process.exit(1);
  }

  const fileKey = extractFileKey(url);
  if (!fileKey) {
    console.error(`Error: could not extract a file key from URL: ${url}`);
    process.exit(1);
  }

  // Scope the scan to a specific frame/section when the URL targets one.
  // This is also how large files (which exceed the whole-file limit) are handled.
  const nodeId = extractNodeId(url);

  try {
    // --- 1. Fetch the Figma file ------------------------------------------
    console.log(nodeId ? '→ Fetching Figma file (scoped to selected node)...' : '→ Fetching Figma file...');
    const figmaJSON = await fetchFigmaFile(fileKey, figmaToken, nodeId);

    // --- 2. Run the deterministic rule engine -----------------------------
    console.log('→ Running design rules...');
    const issues = runRules(figmaJSON);

    // --- 3. AI analysis on top of the rule output -------------------------
    console.log('→ Analyzing with AI...');
    const analysis = await analyzeIssues(issues, openRouterKey);

    // --- 4. Format the report and print the summary -----------------------
    console.log('→ Generating report...');
    const summary = generateReport({ fileName: figmaJSON.name, issues, analysis });
    printConsoleSummary(summary);
  } catch (err) {
    console.error(`\nDesignGuard failed: ${err.message}`);
    process.exit(1);
  }
}

// Top-level guard: ensures any unexpected error exits cleanly, never as an
// unhandled promise rejection.
main().catch((err) => {
  console.error(`\nDesignGuard crashed: ${err.message}`);
  process.exit(1);
});
