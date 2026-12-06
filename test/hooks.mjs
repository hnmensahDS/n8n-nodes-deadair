// Test-only loader: runs the TypeScript sources directly (Node strips the types) and swaps
// n8n-workflow, which n8n provides at runtime, for a small stand-in. The published package is
// built with the n8n node CLI instead.
import { registerHooks, stripTypeScriptTypes } from 'node:module';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

const STUB = pathToFileURL(fileURLToPath(new URL('./stubs/n8n-workflow.mjs', import.meta.url))).href;

registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'n8n-workflow') return { url: STUB, shortCircuit: true };
    if (specifier.startsWith('.') && context.parentURL?.endsWith('.ts') && !/\.[cm]?[jt]s$/.test(specifier)) {
      const candidate = new URL(`${specifier}.ts`, context.parentURL);
      if (existsSync(fileURLToPath(candidate))) return { url: candidate.href, shortCircuit: true };
    }
    return next(specifier, context);
  },
  load(url, context, next) {
    if (url.startsWith('file:') && url.endsWith('.ts')) {
      return { format: 'module', source: stripTypeScriptTypes(readFileSync(fileURLToPath(url), 'utf8')), shortCircuit: true };
    }
    return next(url, context);
  },
});
