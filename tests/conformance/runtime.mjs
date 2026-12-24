import { readFileSync } from 'node:fs';
import JsonSerializer from '../../lib/jserial.js';
import { runRequest } from './transport.mjs';

try {
  const request = JSON.parse(readFileSync(0, 'utf8'));
  process.stdout.write(JSON.stringify(runRequest(JsonSerializer, request)));
} catch (err) {
  console.error(err && err.stack ? err.stack : String(err));
  process.exit(1);
}
