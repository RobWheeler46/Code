import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

// With sign-in on, the server refuses any POST that does not declare JSON. A button that posts with no body once failed silently for that reason,
// so the screen's request helper must declare JSON on every request that is not a GET, body or not.
test('the screen\'s request helper sends JSON on every non-GET, including ones with no body, and nothing on a GET', async () => {
  const src = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8'), m = /async function api\(method, url, body\) \{[\s\S]*?\n\}/.exec(src);
  assert.ok(m, 'the helper is found');
  const seen = [], fakeFetch = async (url, init) => { seen.push(init); return { status: 200, ok: true, json: async () => ({}) }; };
  const api = new Function('fetch', 'S', `return (${m[0]})`)(fakeFetch, { auth: { required: true } });
  await api('POST', '/api/v1/research/long'); await api('POST', '/api/v1/x', { a: 1 }); await api('GET', '/api/v1/y');
  assert.deepEqual([seen[0].headers['content-type'], seen[0].body], ['application/json', '{}']);
  assert.deepEqual([seen[1].headers['content-type'], seen[1].body], ['application/json', '{"a":1}']);
  assert.deepEqual([seen[2].headers, seen[2].body], [{}, undefined]);
});
