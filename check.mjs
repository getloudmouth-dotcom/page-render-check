// Loads each target page in headless WebKit (Safari's engine) on an iPhone profile and reports to
// healthchecks.io whether it rendered. Catches what an HTTP probe cannot: a client-side JS crash that
// leaves the page blank or on an error screen after the server answered 200.
//
// Env: TARGETS = JSON [{ "check": "<healthchecks.io check name>", "url": "https://…" }]
//      HC_API_KEY = healthchecks.io project API key (read-write). Without it: dry run, nothing reported.
//      MODE = check (default) | fire | recover — fire/recover drive the separate `render-control` check.
//
// ⚠️ This repository and its Actions logs are PUBLIC. Logs print `target i/n` and a reason class only —
// never a URL, host or check name. Secret masking hides the secret's exact value, not a hostname
// derived from it.

const HC_API = 'https://healthchecks.io/api/v3/checks/';
export const CONTROL_CHECK = 'render-control';
export const CONTROL_PATH = '/render-check-control-404';

/** -> null when the page rendered, else a short reason class (no URL, no page text). */
export async function renderOnce({ browser, url, settleMs = 2000, timeoutMs = 30_000 }) {
  const context = await browser.newContext(browser.deviceProfile ?? {});
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error?.name || 'Error'));
  try {
    const response = await page.goto(url, { waitUntil: 'networkidle', timeout: timeoutMs });
    if (!response) return 'no response';
    if (response.status() >= 400) return `http ${response.status()}`;
    await page.waitForTimeout(settleMs); // let hydration run, so a crash during it is seen
    if (errors.length) return `client error: ${errors[0]}`;
    const text = (await page.evaluate(() => document.body?.innerText ?? '')).trim();
    if (!text) return 'blank page';
    if (/Application error|client-side exception/i.test(text)) return 'error screen';
    return null;
  } catch (error) {
    return /timeout/i.test(String(error?.message)) ? 'timed out' : 'navigation failed';
  } finally {
    await context.close();
  }
}

/** One retry after a pause, so a single slow load does not page anybody. */
export async function probe({ browser, url, sleep, retryDelayMs = 20_000 }) {
  const first = await renderOnce({ browser, url });
  if (first === null) return { ok: true, reason: null };
  await sleep(retryDelayMs);
  const second = await renderOnce({ browser, url });
  return second === null ? { ok: true, reason: null } : { ok: false, reason: second };
}

/**
 * Find the check by name, creating it once if missing, then ping it. Lookup, not upsert: settings
 * edited in the dashboard survive. channels '*' because the API assigns NO integrations to a check
 * it creates — without it a DOWN alerts nobody.
 */
export async function report({ fetch, apiKey, name, ok, reason }) {
  const headers = { 'X-Api-Key': apiKey, 'Content-Type': 'application/json' };
  const list = await fetch(HC_API, { method: 'GET', headers });
  if (list.status !== 200) throw new Error(`healthchecks.io refused the check list: HTTP ${list.status}`);
  const { checks = [] } = await list.json();
  let check = checks.find((c) => c.name === name);
  if (!check) {
    const created = await fetch(HC_API, {
      method: 'POST',
      headers,
      // timeout 900 s: sane-platform's uptime Worker starts this run every 15 min (A1196). grace 1200 s covers a
      // run's own install and check time. GitHub's schedule, late by hours, no longer starts it.
      body: JSON.stringify({ name, desc: 'page render check (WebKit)', timeout: 900, grace: 1200, channels: '*' }),
    });
    if (created.status !== 201 && created.status !== 200) {
      throw new Error(`healthchecks.io refused to create a check: HTTP ${created.status}`);
    }
    check = await created.json();
  }
  if (!check.ping_url) throw new Error('healthchecks.io returned no ping_url: the key must be read-write');
  const ping = await fetch(ok ? check.ping_url : `${check.ping_url}/fail`, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain' },
    body: reason ?? 'ok',
  });
  if (ping.status !== 200) throw new Error(`healthchecks.io refused a ping: HTTP ${ping.status}`);
}

/** @returns {Promise<{ broken: boolean, lines: string[] }>} broken = a report did not land. */
export async function run({ browser, fetch, sleep, targets, apiKey, mode = 'check' }) {
  const lines = [];
  let broken = false;
  const deliver = async (label, name, result) => {
    lines.push(`${label} ${result.ok ? 'UP  ' : 'DOWN'}${result.reason ? ` — ${result.reason}` : ''}`);
    if (!apiKey) return;
    try {
      await report({ fetch, apiKey, name, ...result });
    } catch (error) {
      lines.push(`${label} report failed: ${error.message}`);
      broken = true;
    }
  };

  if (mode === 'fire' || mode === 'recover') {
    const result =
      mode === 'recover'
        ? { ok: true, reason: null }
        : await probe({ browser, url: new URL(CONTROL_PATH, targets[0].url).href, sleep, retryDelayMs: 0 });
    await deliver('control', CONTROL_CHECK, result);
    return { broken, lines };
  }

  for (const [i, target] of targets.entries()) {
    await deliver(`target ${i + 1}/${targets.length}`, target.check, await probe({ browser, url: target.url, sleep }));
  }
  return { broken, lines };
}

export function parseTargets(raw) {
  const targets = JSON.parse(raw ?? '');
  if (!Array.isArray(targets) || targets.length === 0 || !targets.every((t) => t?.check && /^https:\/\//.test(t?.url))) {
    throw new Error('TARGETS must be a non-empty JSON array of { check, url } with https URLs');
  }
  return targets;
}

async function main() {
  const { webkit, devices } = await import('playwright');
  const targets = parseTargets(process.env.TARGETS);
  const instance = await webkit.launch();
  const browser = { newContext: (o) => instance.newContext(o), deviceProfile: devices['iPhone 15'] };
  try {
    const { broken, lines } = await run({
      browser,
      fetch,
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      targets,
      apiKey: process.env.HC_API_KEY,
      mode: process.env.MODE || 'check',
    });
    if (!process.env.HC_API_KEY) lines.push('dry run: HC_API_KEY not set, nothing reported');
    for (const line of lines) console.log(line);
    // A DOWN is the report doing its job; only a report that failed to land fails the run.
    if (broken) process.exitCode = 1;
  } finally {
    await instance.close();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    console.error(`render check crashed: ${error.name}`);
    process.exitCode = 1;
  });
}
