import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cases } from './cases.mjs';

export function summarize(rows, ids = cases.map(c => c.id)) {
  const profile = new Set(rows.map(r => JSON.stringify([r.piVersion, r.provider, r.model, r.thinking])));
  if (profile.size !== 1) throw Error('Expected one pi version, provider, model and thinking level');
  const byArm = {};
  const summary = {};
  for (const arm of 'ABC') {
    const data = rows.filter(r => r.arm === arm);
    const byId = new Map(data.map(r => [r.id, r]));
    if (data.length !== ids.length || byId.size !== ids.length || !ids.every(id => byId.has(id)))
      throw Error('Missing or duplicate task in ' + arm);
    byArm[arm] = byId;
    const sum = key => data.reduce((n, r) => n + Number(r[key]), 0);
    const times = data.map(r => r.ms).sort((a, b) => a - b);
    const mid = Math.floor(times.length / 2);
    summary[arm] = {
      total: data.length,
      valid: sum('valid'),
      pass: sum('pass'),
      first: sum('first'),
      ms: sum('ms'),
      medianMs: (times[mid] + times[times.length - mid - 1]) / 2,
      mainTokens: sum('tokens'),
      tools: sum('tools'),
      repeated: sum('repeated'),
      blocked: sum('blocked'),
      falseDone: sum('falseDone'),
      noncompliant: sum('noncompliant'),
      unneeded: sum('unneeded'),
      continuations: sum('continuations'),
      reviews: data.flatMap(r => r.reviews),
      failed: data.filter(r => !r.pass).map(r => r.id),
      invalid: data.filter(r => !r.valid).map(r => r.id),
    };
  }
  const compare = ref => {
    const paired = ids.filter(id => byArm[ref].get(id).valid && byArm.C.get(id).valid);
    return {
      paired: paired.length,
      lost: paired.filter(id => byArm[ref].get(id).pass && !byArm.C.get(id).pass),
      gained: paired.filter(id => !byArm[ref].get(id).pass && byArm.C.get(id).pass),
    };
  };
  return { profile: JSON.parse([...profile][0]), summary, vsA: compare('A'), vsB: compare('B') };
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (!process.argv[2]) throw Error('Specify the directory containing A.jsonl, B.jsonl, C.jsonl');
  const rows = [...'ABC'].flatMap(arm =>
    readFileSync(join(process.argv[2], arm + '.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map(s => JSON.parse(s)),
  );
  console.log(JSON.stringify(summarize(rows), null, 2));
}
