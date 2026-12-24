import { loadSerializer } from './browser-loader.mjs';
import { runRequest } from './transport.mjs';

export async function run() {
  const response = await fetch('/__request.json', { cache: 'no-store' });
  if (!response.ok) throw new Error(`request fetch failed: HTTP ${response.status}`);
  const request = await response.json();
  const JsonSerializer = await loadSerializer();
  return runRequest(JsonSerializer, request);
}
