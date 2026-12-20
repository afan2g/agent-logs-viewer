#!/usr/bin/env node
// What `bunx agent-logs-viewer` (or `npx`) runs: start the viewer and open it
// in the browser. Pass --no-open to start the server only.
if (!process.argv.includes('--open') && !process.argv.includes('--no-open')) process.argv.push('--open');
await import('../server.mjs');
