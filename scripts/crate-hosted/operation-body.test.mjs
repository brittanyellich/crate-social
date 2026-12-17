import assert from 'node:assert/strict';
import test from 'node:test';
import express from 'express';
import { operationBody } from './hosted-router.mjs';

// Regression: the web app's save route parsed at most 8 KB, so a few-KB
// document failed as "Crate is temporarily unavailable".
test('document writes accept a large body; other operations stay capped at 8 KB', async () => {
  const app = express();
  app.post('/api/operations/:name', operationBody, (req, res) => res.json({ bytes: req.body.markdown.length }));
  app.use((error, _req, res, _next) => res.status(error.status ?? 500).json({ type: error.type }));
  const server = app.listen(0);
  try {
    const post = (name, markdown) => fetch(`http://127.0.0.1:${server.address().port}/api/operations/${name}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ markdown }),
    });
    for (const name of ['add_record', 'update_record']) {
      assert.deepEqual(await (await post(name, 'x'.repeat(524288))).json(), { bytes: 524288 });
      assert.deepEqual(await (await post(name, '"'.repeat(524288))).json(), { bytes: 524288 }, 'escape-heavy Markdown at the limit');
    }
    const refused = await post('list_documents', 'x'.repeat(10_000));
    assert.equal(refused.status, 413);
    assert.equal((await refused.json()).type, 'entity.too.large');
  } finally {
    server.close();
  }
});
