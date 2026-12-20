import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createRequire } from 'node:module';
import ts from 'typescript';
const root = path.resolve(new URL('..', import.meta.url).pathname);
const target = fs.mkdtempSync(path.join(os.tmpdir(), 'pulse-late-leave-tests-'));
fs.symlinkSync(path.join(root, 'node_modules'), path.join(target, 'node_modules'), 'dir');
for (const rel of ['services/lateLeavePolicy.ts', 'server/lateLeave/access.ts', 'server/lateLeave/reconcile.ts', 'api/late-leave.ts']) {
  const source = fs.readFileSync(path.join(root, rel), 'utf8');
  const output = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText
    .replace(/require\((["'])(\.[^"']+)\.ts\1\)/g, 'require("$2.cjs")');
  const file = path.join(target, rel.replace(/\.ts$/, '.cjs'));
  fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, output);
}
const require = createRequire(import.meta.url);
export const loadLateLeave = relative => require(path.join(target, relative.replace(/\.ts$/, '.cjs')));
