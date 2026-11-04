import { listCardFiles, readCardFile } from '../src/mcp/lib/storage';

const domain = 'paper';
const filter = { 'ext.mentors': 'mentor/mentor-001' };

const results = [];
for (const file of listCardFiles(domain)) {
  const rec = readCardFile(file);
  if (!rec) continue;
  let match = true;
  for (const [k, v] of Object.entries(filter)) {
    const keys = k.split('.');
    let val: any = rec.frontmatter;
    for (const key of keys) {
      if (val == null) break;
      val = val[key];
    }
    if (val === undefined || val === null) { match = false; break; }
    if (Array.isArray(val)) {
      if (!val.includes(v)) { match = false; break; }
    } else if (String(val) !== v) {
      match = false; break;
    }
  }
  if (match) results.push(rec.frontmatter);
}

console.log(`Found ${results.length} papers for mentor-001`);
for (const r of results.slice(0, 5)) {
  console.log(`- ${r.title} (${r.ext.year})`);
}
