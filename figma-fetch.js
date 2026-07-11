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
 * Extract a node id from a Figma URL's ?node-id= param, if present.
 * URLs encode node ids with a hyphen ("45972-155923"); the REST API expects a
 * colon ("45972:155923"). Returns null when the URL targets no specific node.
 */
export function extractNodeId(figmaUrl) {
  const match = figmaUrl.match(/node-id=([0-9]+-[0-9]+)/);
  return match ? match[1].replace('-', ':') : null;
}

/**
 * Fetch file JSON from the Figma REST API.
 * The token is passed in (not read from module scope) so callers control it.
 *
 * If `nodeId` is given (or the whole-file fetch is rejected as too large), we
 * fall back to the node-scoped endpoint and return just that subtree — wrapped
 * to look like a normal file object so the rest of the pipeline is unchanged.
 * Large Figma files exceed the whole-file response limit, so scoping to the
 * frame/section in the URL is how DesignGuard handles them.
 */
export async function fetchFigmaFile(key, token, nodeId = null) {
  const headers = { 'X-Figma-Token': token };

  if (nodeId) return fetchFigmaNode(key, token, nodeId);

  const res = await fetch(`https://api.figma.com/v1/files/${key}`, { headers });

  if (!res.ok) {
    const body = await res.text();
    if (res.status === 400 && /too large/i.test(body)) {
      throw new Error(
        'Figma file is too large to fetch whole. Open a specific frame or section ' +
          'in Figma and use its URL — it includes a node-id, which scopes the scan to that node.',
      );
    }
    // Surface Figma's error body to make debugging (403 / 404 / 429) obvious.
    throw new Error(`Figma API ${res.status} ${res.statusText}\n${body}`);
  }

  return res.json();
}

/**
 * Fetch a single node's subtree and shape it like a file object:
 *   { name, document: { children: [<node subtree(s)>] } }
 */
async function fetchFigmaNode(key, token, nodeId) {
  const endpoint = `https://api.figma.com/v1/files/${key}/nodes?ids=${encodeURIComponent(nodeId)}`;
  const res = await fetch(endpoint, { headers: { 'X-Figma-Token': token } });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Figma API ${res.status} ${res.statusText}\n${body}`);
  }

  const data = await res.json();
  const roots = Object.values(data.nodes ?? {})
    .map((n) => n.document)
    .filter(Boolean);

  if (roots.length === 0) throw new Error(`Node ${nodeId} was not found in the file.`);

  return { name: data.name, document: { children: roots } };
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
