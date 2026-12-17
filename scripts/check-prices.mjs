#!/usr/bin/env node
// Lists every price still missing (null) in packages/core/pricing/<region>.json.
// Usage: npm run check:prices            (RDS is a stretch goal and is skipped)
//        npm run check:prices -- --with-rds
// Exits with code 1 while any required price is missing.

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const file = join(root, 'packages', 'core', 'pricing', 'ap-south-1.json');
const withRds = process.argv.includes('--with-rds');
const table = JSON.parse(readFileSync(file, 'utf8'));

const missing = [];
const filled = [];

function walk(node, path) {
  for (const [key, value] of Object.entries(node)) {
    if (key.startsWith('_') || key === 'source' || key === 'region' || key === 'currency') continue;
    const p = path ? `${path}.${key}` : key;
    if (!withRds && p.startsWith('rds')) continue;
    if (value !== null && typeof value === 'object') walk(value, p);
    else if (value === null) missing.push(p);
    else if (typeof value === 'number' && value < 0) missing.push(`${p} (negative: ${value})`);
    else filled.push(`${p} = ${value}`);
  }
}
walk(table, '');

console.log(`Price table: ${file}`);
console.log(`Filled: ${filled.length}   Missing: ${missing.length}${withRds ? '' : '   (RDS skipped, stretch)'}`);
for (const f of filled) console.log(`  ok       ${f}`);
for (const m of missing) console.log(`  MISSING  ${m}`);
if (missing.length > 0) {
  console.log('\nFill these from the official AWS pages listed in each section\'s "source" (steps: docs/pricing-checklist.md).');
  process.exit(1);
}
console.log('\nAll required prices are filled in.');
