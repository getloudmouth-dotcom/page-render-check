# page-render-check

Every 15 minutes (started by sane-platform's uptime Worker, `workers/uptime`, A1196; GitHub's own schedule
ran hours late and is gone), loads each target page in headless **WebKit** (Safari's engine) with an iPhone profile
and reports to [healthchecks.io](https://healthchecks.io) whether it rendered. It catches what an HTTP
probe cannot: a client-side JavaScript crash that leaves a page blank, or on an error screen, after the
server answered 200.

A page is **DOWN** when its document returns an HTTP error, a script throws during load or hydration, the
body has no text, or a client-side error screen renders. One bad load is retried once after 20 seconds.

## Configuration (repository secrets)

| secret | value |
|---|---|
| `TARGETS` | JSON `[{ "check": "<healthchecks.io check name>", "url": "https://…" }]` — generated, never hand-typed |
| `HC_API_KEY` | healthchecks.io project API key, **read-write** |

Checks are created on first report with every project integration assigned (the healthchecks.io API
assigns none by default), then left alone: settings edited in the dashboard stick.

⚠️ **This repository and its Actions logs are public.** Logs show `target i/n UP|DOWN — <reason>` only,
never a URL, host or check name. Keep it that way: GitHub masks a secret's exact value, not text derived
from it.

## Positive control

Run the workflow by hand with `mode: fire`. It probes a path that does not exist on the first target and
reports DOWN to a separate `render-control` check, so the alert reaches you without any real page being
named as down. Then run it with `mode: recover`.

## Local

    npm ci && npx playwright install webkit
    npm test
    TARGETS='[{"check":"x","url":"https://example.com/"}]' node check.mjs   # dry run without HC_API_KEY
