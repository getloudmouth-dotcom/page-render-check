import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CONTROL_CHECK, CONTROL_PATH, parseTargets, probe, renderOnce, report, run } from './check.mjs';

// A fake browser: each page load plays the given scenario.
function fakeBrowser(scenarios) {
  const queue = [...scenarios];
  const visited = [];
  return {
    visited,
    closed: 0,
    async newContext() {
      const browser = this;
      const s = queue.length > 1 ? queue.shift() : queue[0];
      let onError = () => {};
      return {
        async newPage() {
          return {
            on: (event, fn) => event === 'pageerror' && (onError = fn),
            async goto(url) {
              visited.push(url);
              if (s.throws) throw new Error(s.throws);
              if (s.pageError) onError(Object.assign(new Error('x is undefined'), { name: 'TypeError' }));
              return s.noResponse ? null : { status: () => s.status ?? 200 };
            },
            waitForTimeout: async () => {},
            evaluate: async () => s.text ?? 'Schedule  Mon 6:00 Reformer',
          };
        },
        close: async () => browser.closed++,
      };
    },
  };
}

const URL_A = 'https://app.example.test/schedule';

test('a rendered page is UP', async () => {
  assert.equal(await renderOnce({ browser: fakeBrowser([{}]), url: URL_A }), null);
});

test('a client-side exception is DOWN even though the server answered 200', async () => {
  assert.equal(await renderOnce({ browser: fakeBrowser([{ pageError: true }]), url: URL_A }), 'client error: TypeError');
});

test('a blank body is DOWN', async () => {
  assert.equal(await renderOnce({ browser: fakeBrowser([{ text: '  \n ' }]), url: URL_A }), 'blank page');
});

test("Next's client error screen is DOWN", async () => {
  const browser = fakeBrowser([{ text: 'Application error: a client-side exception has occurred' }]);
  assert.equal(await renderOnce({ browser, url: URL_A }), 'error screen');
});

test('an HTTP error is DOWN', async () => {
  assert.equal(await renderOnce({ browser: fakeBrowser([{ status: 404 }]), url: URL_A }), 'http 404');
});

test('a timeout is DOWN and the context is still closed', async () => {
  const browser = fakeBrowser([{ throws: 'page.goto: Timeout 30000ms exceeded' }]);
  assert.equal(await renderOnce({ browser, url: URL_A }), 'timed out');
  assert.equal(browser.closed, 1);
});

test('one bad load is retried; a good retry is UP', async () => {
  const result = await probe({ browser: fakeBrowser([{ pageError: true }, {}]), url: URL_A, sleep: async () => {} });
  assert.deepEqual(result, { ok: true, reason: null });
});

test('two bad loads are DOWN with the second reason', async () => {
  const browser = fakeBrowser([{ pageError: true }, { text: '' }]);
  assert.deepEqual(await probe({ browser, url: URL_A, sleep: async () => {} }), { ok: false, reason: 'blank page' });
});

// A fake healthchecks.io.
function hc({ existing = [] } = {}) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method ?? 'GET', body: init.body });
    const res = (status, body) => ({ status, json: async () => body });
    if (String(url) === 'https://healthchecks.io/api/v3/checks/') {
      if ((init.method ?? 'GET') === 'GET') return res(200, { checks: existing });
      const { name } = JSON.parse(init.body);
      return res(201, { name, ping_url: `https://hc-ping.com/new-${name}` });
    }
    return res(200, 'OK');
  };
  return { fetch, calls };
}

test('report creates a missing check with every integration assigned, then pings /fail', async () => {
  const { fetch, calls } = hc();
  await report({ fetch, apiKey: 'k', name: 'render-a', ok: false, reason: 'blank page' });
  const created = JSON.parse(calls[1].body);
  assert.equal(created.channels, '*'); // the API assigns NO integrations otherwise
  assert.equal(created.timeout, 900);
  assert.equal(calls[2].url, 'https://hc-ping.com/new-render-a/fail');
  assert.equal(calls[2].body, 'blank page');
});

test('a new check allows 20 minutes before it alerts: the sane-platform uptime Worker starts this every 15 (A1196)', async () => {
  const { fetch, calls } = hc();
  await report({ fetch, apiKey: 'k', name: 'render-a', ok: true, reason: '' });
  const created = JSON.parse(calls[1].body);
  assert.equal(created.timeout, 900);
  assert.equal(created.grace, 1200); // was 1800 while GitHub's late schedule started it
});

test('report reuses an existing check without rewriting its settings', async () => {
  const { fetch, calls } = hc({ existing: [{ name: 'render-a', ping_url: 'https://hc-ping.com/1' }] });
  await report({ fetch, apiKey: 'k', name: 'render-a', ok: true, reason: null });
  assert.deepEqual(calls.map((c) => `${c.method} ${c.url}`), [
    'GET https://healthchecks.io/api/v3/checks/',
    'POST https://hc-ping.com/1',
  ]);
});

test('log lines never contain a URL, host or check name (the logs are public)', async () => {
  const targets = [
    { check: 'render-secretname', url: 'https://secret-host.example.test/schedule' },
    { check: 'render-other', url: 'https://other-host.example.test/schedule' },
  ];
  const { fetch } = hc();
  const { lines } = await run({ browser: fakeBrowser([{ pageError: true }]), fetch, sleep: async () => {}, targets, apiKey: 'k' });
  assert.deepEqual(lines, ['target 1/2 DOWN — client error: TypeError', 'target 2/2 DOWN — client error: TypeError']);
  for (const line of lines) assert.doesNotMatch(line, /secret|other|example|https?:|render-/);
});

test('fire probes a path that does not exist on the first target and reports to render-control', async () => {
  const browser = fakeBrowser([{ status: 404 }]);
  const { fetch, calls } = hc();
  const targets = [{ check: 'render-a', url: URL_A }];
  const { lines } = await run({ browser, fetch, sleep: async () => {}, targets, apiKey: 'k', mode: 'fire' });
  assert.equal(browser.visited[0], `https://app.example.test${CONTROL_PATH}`);
  assert.equal(JSON.parse(calls[1].body).name, CONTROL_CHECK);
  assert.deepEqual(lines, ['control DOWN — http 404']);
});

test('a report that does not land marks the run broken', async () => {
  const fetch = async () => ({ status: 401, json: async () => ({}) });
  const { broken } = await run({ browser: fakeBrowser([{}]), fetch, sleep: async () => {}, targets: [{ check: 'c', url: URL_A }], apiKey: 'k' });
  assert.equal(broken, true);
});

test('without HC_API_KEY nothing is sent', async () => {
  const { fetch, calls } = hc();
  await run({ browser: fakeBrowser([{}]), fetch, sleep: async () => {}, targets: [{ check: 'c', url: URL_A }] });
  assert.equal(calls.length, 0);
});

test('TARGETS must be a non-empty list of https targets', () => {
  assert.throws(() => parseTargets('[]'));
  assert.throws(() => parseTargets('[{"check":"c","url":"http://x"}]'));
  assert.deepEqual(parseTargets(`[{"check":"c","url":"${URL_A}"}]`), [{ check: 'c', url: URL_A }]);
});
