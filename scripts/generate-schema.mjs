// Regenerates schema/config.schema.json from the zod schema (run after changing src/config.ts).
import { writeFileSync } from 'node:fs';
import { z } from 'zod';
import { PoolConfigSchema } from '../dist/config.js';

const schema = z.toJSONSchema(PoolConfigSchema, { io: 'input', unrepresentable: 'any' });
schema.title = 'mcp-pool configuration';
const file = new URL('../schema/config.schema.json', import.meta.url);
writeFileSync(file, JSON.stringify(schema, null, 2) + '\n');
console.log(`wrote ${file.pathname}`);
