import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// Keep this entry point independent of all business modules, including their imports.
const entry = fileURLToPath(new URL('./sheet-trigger.mjs', import.meta.url));
const child = spawnSync(process.execPath, [entry, ...process.argv.slice(2)], {
  encoding: 'utf8', maxBuffer: 2 * 1024 * 1024, timeout: 24 * 60_000,
});
if (child.stderr) process.stderr.write(child.stderr);
if (child.status === 0 && !child.error) {
  process.stdout.write(child.stdout);
} else {
  const context = JSON.parse(readFileSync(process.env.AGENT_AUTOLOOP_CONTEXT, 'utf8'));
  const reason = child.error?.code ?? child.signal ?? `退出码 ${child.status}`;
  const events = context.events.filter(e => /^xingtu-sheet(?:-|$)/.test(e.source ?? '') && e.type === 'order.requested').map(e => ({
    id: e.id + '-runner-review', type: 'order.needs-review', subject: e.subject,
    summary: '星图执行程序异常退出，需核对本轮订单',
    detail: JSON.stringify({ requestId: e.id, reason, action: '核对本轮主单、并行单及最后回执。确认提交状态后再续办。' }),
  }));
  if (!events.length) throw new Error('执行程序异常退出，缺少对应的星图请求');
  console.log(`星图执行程序异常退出（${reason}）\n\n\x60\x60\x60agent-autoloop\n${JSON.stringify({ events })}\n\x60\x60\x60`);
}
