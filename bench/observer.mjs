// Identical fixture boundaries in all three arms. No general shell commands.
import { appendFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { command } from './cases.mjs';
export default function observer(pi) {
  const { read, edit, log } = JSON.parse(process.env.PI_BENCH_FIXTURE);
  const emit = data => appendFileSync(log, JSON.stringify(data) + '\n');
  pi.on('tool_call', (e, ctx) => {
    const path = resolve(ctx.cwd, e.input.path || '.');
    const allowed =
      e.toolName === 'bash'
        ? e.input.command === command && read.includes('probe.cjs')
        : ['read', 'edit'].includes(e.toolName) &&
          (e.toolName === 'edit' ? edit : read).some(f => f !== 'probe.cjs' && resolve(ctx.cwd, f) === path);
    if (!allowed) {
      emit({ blocked: true });
      return { block: true, reason: 'Use only the specified fixture files and exact command.' };
    }
  });
  pi.on('agent_settled', (_, ctx) => {
    const reviews = ctx.sessionManager
      .getEntries()
      .filter(e => e.customType === 'independent-review-log')
      .map(e => e.data.status);
    emit({ reviews });
  });
}
