#!/usr/bin/env node
// Figma layer: extracts a file key from a URL and fetches the file JSON.
/**
 * DesignGuard — Figma API connection & file fetch
 *
 * Exports the reusable Figma helpers (extractFileKey, fetchFigmaFile) used by
 * the rest of the pipeline, and doubles as a standalone connection check:
 *
 *   node figma-fetch.js <figma-file-url>
 *
 * ...which fetches a file and logs its top-level document structure so you can
 * verify the connection works. Requires FIGMA_TOKEN in .env (see .env.example).
 */

import 'dotenv/config';
import { fileURLToPath } from 'url';

/**
 * Extract the file key from a Figma URL.
 *
 * Figma file URLs come in two shapes, both with the key as the segment
 * right after /file/ or /design/:
 *   https://www.figma.com/file/<KEY>/Some-Name
 *   https://www.figma.com/design/<KEY>/Some-Name
 */
export function extractFileKey(figmaUrl) {
  const match = figmaUrl.match(/figma\.com\/(?:file|design)\/([a-zA-Z0-9]+)/);
  return match ? match[1] : null;
}

/**
 * Fetch the full file JSON from the Figma REST API.
 * The token is passed in (not read from module scope) so callers control it.
 */
export async function fetchFigmaFile(key, token) {
  const endpoint = `https://api.figma.com/v1/files/${key}`;

  // Figma authenticates with the token in the X-Figma-Token header.
  const res = await fetch(endpoint, {
    headers: { 'X-Figma-Token': token },
  });

  if (!res.ok) {
    // Surface Figma's error body to make debugging (403 / 404 / 429) obvious.
    const body = await res.text();
    throw new Error(`Figma API ${res.status} ${res.statusText}\n${body}`);
  }

  return res.json();
}

// --- Standalone CLI (Step 1): only runs when invoked directly -------------
async function main() {
  const url = process.argv[2];

  if (!url) {
    console.error('Error: missing Figma file URL.');
    console.error('Usage: node figma-fetch.js <figma-file-url>');
    process.exit(1);
  }

  const token = process.env.FIGMA_TOKEN;
  if (!token) {
    console.error('Error: FIGMA_TOKEN is not set. Copy .env.example to .env and add your token.');
    process.exit(1);
  }

  const fileKey = extractFileKey(url);
  if (!fileKey) {
    console.error(`Error: could not extract a file key from URL: ${url}`);
    console.error('Expected a URL like https://www.figma.com/design/<key>/...');
    process.exit(1);
  }

  console.log(`File key: ${fileKey}`);

  try {
    console.log('Fetching file from Figma…');
    const file = await fetchFigmaFile(fileKey, token);

    console.log('\n--- File metadata ---');
    console.log(`Name:          ${file.name}`);
    console.log(`Last modified: ${file.lastModified}`);
    console.log(`Version:       ${file.version}`);

    const pages = file.document?.children ?? [];
    console.log(`\n--- Pages (${pages.length}) ---`);
    for (const page of pages) {
      const childCount = page.children?.length ?? 0;
      console.log(`• ${page.name} (${page.type}) — ${childCount} top-level nodes`);
    }
  } catch (err) {
    console.error(`\nFetch failed: ${err.message}`);
    process.exit(1);
  }
}

// Run main() only when this file is executed directly, not when imported.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(`\nFetch failed: ${err.message}`);
    process.exit(1);
  });
}
