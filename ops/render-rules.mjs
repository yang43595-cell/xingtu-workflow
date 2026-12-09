import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runtimeDirectory, worker } from '../config/machine.mjs';

const workerId = process.argv[2] ?? worker;
if (!workerId || workerId === '目标电脑的-worker-id') throw new Error('请传入目标电脑的 worker ID');
const template = JSON.parse(readFileSync(new URL('../sheet-trigger.rules.json', import.meta.url), 'utf8'));
for (const agent of Object.values(template.agents)) {
  agent.worker = workerId;
  if (agent.use === 'command') agent.command[0] = process.execPath;
}
const channel = process.argv[3] ?? 'desktop';
for (const rule of template.rules) {
  rule.cwd = resolve(runtimeDirectory);
  rule.channels = [channel];
}
console.log(JSON.stringify(template, null, 2));
