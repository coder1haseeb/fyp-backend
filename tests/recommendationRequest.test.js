const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const source = fs.readFileSync(path.join(__dirname, '../../frontend/lib/recommendationRequest.js'), 'utf8');
const requestModule = import(`data:text/javascript,${encodeURIComponent(source)}`);
const jsonResponse = data => ({ ok: true, headers: { get: () => 'application/json' }, json: async () => ({ success: true, data }) });

test('new-account responses load general suggestions without requiring history', async t => {
  const data = { products: Array.from({ length: 30 }, (_, index) => ({ _id: String(index) })),
    recommendationMode: 'popular', pagination: { nextOffset: 30, hasMore: true } };
  const fetch = t.mock.method(global, 'fetch', async () => jsonResponse(data));
  const { fetchRecommendationPage } = await requestModule;
  const result = await fetchRecommendationPage({ token: 'test-token' });
  assert.equal(result.products.length, 30);
  assert.equal(result.recommendationMode, 'popular');
  assert.equal(fetch.mock.calls[0].arguments[0], '/api/v1/recommendations?limit=30&offset=0');
});

test('stalled connection stops loading and can be retried successfully', async t => {
  let attempts = 0, firstSignal;
  t.mock.method(global, 'fetch', async (_url, options) => {
    if (++attempts === 1) { firstSignal = options.signal; return new Promise(() => {}); }
    return jsonResponse({ products: [{ _id: 'available-product' }] });
  });
  const { fetchRecommendationPage } = await requestModule;
  await assert.rejects(fetchRecommendationPage({ token: 'test', timeoutMs: 20 }), /took too long.*try again/i);
  assert.equal(firstSignal.aborted, true);
  const result = await fetchRecommendationPage({ token: 'test', timeoutMs: 200 });
  assert.equal(result.products[0]._id, 'available-product');
});

test('timeout also covers a response body that never finishes', async t => {
  t.mock.method(global, 'fetch', async () => ({ ok: true, headers: { get: () => 'application/json' }, json: () => new Promise(() => {}) }));
  const { fetchRecommendationPage } = await requestModule;
  await assert.rejects(fetchRecommendationPage({ token: 'test', timeoutMs: 20 }), /took too long/);
});

test('expired sessions preserve the 401 status for redirect to login', async t => {
  t.mock.method(global, 'fetch', async () => ({ ok: false, status: 401, headers: { get: () => 'application/json' },
    json: async () => ({ success: false, message: 'Token has expired' }) }));
  const { fetchRecommendationPage } = await requestModule;
  await assert.rejects(fetchRecommendationPage({ token: 'expired' }), error => error.status === 401);
});

test('navigation cancellation aborts the underlying request', async t => {
  t.mock.method(global, 'fetch', async (_url, { signal }) => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
  }));
  const { fetchRecommendationPage } = await requestModule;
  const controller = new AbortController();
  const request = fetchRecommendationPage({ token: 'test', signal: controller.signal });
  controller.abort();
  await assert.rejects(request, error => error.name === 'AbortError');
});
