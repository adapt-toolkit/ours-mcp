#!/usr/bin/env node
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const sessionEnd = process.argv[2] === 'session-end';
const command = sessionEnd ? 'session-end' : 'proxy';
const forwarded = process.argv.slice(sessionEnd ? 3 : 2);
const require = createRequire(import.meta.url);
const spec = '@ours.network/mcp/dist/cli.js';
const here = dirname(fileURLToPath(import.meta.url));
const env = { ...process.env };
if (sessionEnd) env.OURS_NATIVE_HARNESS = 'codex';

async function main() {
  let cliPath;
  try { cliPath = require.resolve(spec); } catch { /* try plugin cache layouts */ }
  if (!cliPath) {
    let dir = here;
    for (let i = 0; i < 12 && !cliPath; i += 1) {
      for (const base of [dir, join(dir, 'npm-cache')]) {
        if (!existsSync(join(base, 'node_modules'))) continue;
        try { cliPath = require.resolve(spec, { paths: [base] }); } catch { /* next */ }
      }
      const parent = dirname(dir); if (parent === dir) break; dir = parent;
    }
  }
  if (env.OURS_CODEX_LIVE === '1') env.OURS_AUTOSTART = '0';
  if (!env.OURS_CLIENT_PID && process.ppid > 1) env.OURS_CLIENT_PID = String(process.ppid);
  const child = cliPath
    ? spawn(process.execPath, [cliPath, command, ...forwarded], { stdio: 'inherit', env })
    : spawn('ours-mcp', [command, ...forwarded], { stdio: 'inherit', env });
  child.on('error', (error) => { process.stderr.write(`ours: cannot launch @ours.network/mcp proxy: ${error.message}\n`); process.exitCode = 1; });
  child.on('exit', (code, signal) => { if (signal) process.kill(process.pid, signal); else process.exitCode = code ?? 0; });
}

main().catch((error) => { process.stderr.write(`ours: ${error.message}\n`); process.exitCode = 1; });
