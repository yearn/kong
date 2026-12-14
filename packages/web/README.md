A Next.js App Router app built with [vinext](https://vinext.dev) (Vite) and served by the Cloudflare Worker in
`worker/index.ts`. `cloudflare.config.ts` configures the Worker; `bun run build:cloudflare` writes the
Build Output that `cf deploy --prebuilt` uploads.

## Getting Started

First, run the development server:

```bash
npm run dev
# or
yarn dev
# or
pnpm dev
```

Open [http://localhost:3001](http://localhost:3001) with your browser to see the result.

You can start editing the page by modifying `app/page.tsx`. The page auto-updates as you edit the file.

This project uses [`next/font`](https://nextjs.org/docs/basic-features/font-optimization) to automatically optimize and load Inter, a custom Google Font.

## MQ Dashboard (Dev Only)

A queue dashboard is available at [http://localhost:3001/mq](http://localhost:3001/mq) for browsing BullMQ queues during development.

**Features:**
- View all queue stats (waiting, active, completed, failed)
- Browse jobs by status with pagination
- JSON API at `/api/mq`

**Configuration** (only needed if not using default localhost Redis):
```
MQ_REDIS_HOST=your-redis-host
MQ_REDIS_PORT=6379
MQ_REDIS_USERNAME=...
MQ_REDIS_PASSWORD=...
MQ_REDIS_TLS=true
```

Only available when `NODE_ENV=development`.

## Cache refresh jobs

The Redis REST caches are refreshed by routes under `app/api/cron/`, scheduled by
`CRON_JOBS` in `cron-triggers.ts`, which `cloudflare.config.ts` turns into the Worker's cron triggers. The
worker's `scheduled()` handler calls each route in process with
`Authorization: Bearer $CRON_SECRET`, and each route pushes an up/down heartbeat to the
Uptime Kuma URL named in its route file. A Workers cron run gets 15 min of wall time.

| Route | Schedule | Vercel maxDuration (s) |
|---|---|---|
| `/api/cron/refresh-cache` | `*/30 * * * *` | 300 |
| `/api/cron/tvl-refresh` | `*/30 * * * *` | 300 |
| `/api/cron/timeseries-refresh` | `0 * * * *` | 300 |
| `/api/cron/timeseries-refresh-historical` | `15 2 * * *` | 800 |
| `/api/cron/reports-refresh` | `45 * * * *` | 300 |
| `/api/cron/reports-refresh-historical` | `10 3 * * *` | 800 |

### Historical timeseries: append-only

The historical timeseries job (`refresh-historical.ts`) runs daily, capped at 800s
(`maxDuration`), and only appends. Each series is one Redis hash,
`rest:timeseries:history:<label>:<chainId>:<address>`, with a `meta` field and one
field per UTC month (`m:YYYY-MM`) of daily rows; it has no TTL. A run re-reads from
Postgres only the days that can still change:

- the last refresh day minus two complete UTC days onward, extended back to the day
  after the last stored row if that is older (a stopped series, an unfinished backfill);
- days before the first stored row;
- interior days with no row (`meta.gaps`), which ingest's anti-join can fill late.

Rows in those ranges are replaced, so corrected or now-null buckets disappear, and only
month fields whose content changed are written. Older months are never read or
rewritten. A series with no hash (new vault or label, lost key) is built in full once;
a hash with no rows is re-read in full each run until rows appear. If the newest
stored rows vanish (a replay or delete), that series is rebuilt in full. First builds
stop starting after 600s and resume on the next run, so a cold cache fills over
several runs rather than timing out.

Old points that change outside those ranges (a replay, a backfill script, a corrected
price) are not picked up automatically. Repair them by hand with the CLI; nothing
schedules it:

```bash
bun packages/web/app/api/rest/timeseries/refresh-historical.cli.ts --since=2026-11-01                  # re-read every series from a date
bun packages/web/app/api/rest/timeseries/refresh-historical.cli.ts --rebuild --chain=1 --label=tvl-c  # full rebuild, narrowed
bun packages/web/app/api/rest/timeseries/refresh-historical.cli.ts --rebuild                           # full rebuild of everything
```

`--chain`, `--address` and `--label` narrow any run. `TIMESERIES_HISTORICAL_FULL_REFRESH=true`
still means `--rebuild`, for the CLI only; the cron ignores it.

The REST route reads the hash (`HGETALL`) and concatenates its months. Until a series
has a hash it serves the legacy blob (`rest:timeseries:<label>:<chainId>:<address>`),
and the first run of this job migrates each blob into a hash without re-reading its
history from Postgres. Blobs are left in place for rollback;
`refresh-historical.cli.ts --delete-legacy` deletes those of migrated series. Rows are
served as `{time, component, value}`, the shape the legacy job's parse gave them.

The job logs series appended, built, migrated, rebuilt and deferred, rows read from
Postgres, bytes and month fields written, elapsed time, environment and deployment
commit.

Database connections identify API and refresh traffic as
`kong:web:api:<VERCEL_ENV>` and `kong:web:cron:<VERCEL_ENV>`; without `VERCEL_ENV`, the
suffix is `local`. `POSTGRES_APPLICATION_NAME` overrides the `kong:web` prefix.
Ingestion uses `kong:ingest`. Cron and CLI logs identify the refresh job as well.
Existing cumulative query statistics cannot distinguish historical callers that
shared a database role and left `application_name` empty. These labels take effect
when the updated processes start and open connections.

The 800s routes need Fluid compute; without it the Pro ceiling is 300s and they are
killed mid-run. `"fluid": true` in `vercel.json` keeps that in code, not in the dashboard.

Trigger any job by hand with:

```bash
curl -H "Authorization: Bearer $CRON_SECRET" https://<deployment>/api/cron/<route>
```

Or run it locally against your `.env.local`:

```bash
bun packages/web/app/api/rest/refresh-vaults.cli.ts
bun packages/web/app/api/rest/timeseries/refresh.cli.ts
bun packages/web/app/api/rest/timeseries/refresh-historical.cli.ts
bun packages/web/app/api/rest/reports/refresh.cli.ts
bun packages/web/app/api/rest/reports/refresh-historical.cli.ts
bun packages/web/app/api/rest/tvl/refresh.cli.ts
```

### Required Vercel environment variables

These jobs previously ran as GitHub Actions and read their secrets from the repo.
Scope them to the Production environment only; previews must not read production
Postgres or write production Redis.

Required (job 401s or fails without them):

- `CRON_SECRET` — missing value makes every cron return 401
- `POSTGRES_HOST`, `POSTGRES_DATABASE`, `POSTGRES_USER`, `POSTGRES_PASSWORD`,
  `POSTGRES_PORT`, `POSTGRES_SSL`
- `REST_CACHE_REDIS_URL`

Defaulted:

- `POSTGRES_POOL_MAX` — request pool, default 4
- `POSTGRES_CRON_POOL_MAX` — cron pool, default 40

Optional (job still runs and returns 200):

- `UPTIME_KUMA_PUSH_URL_REFRESH_VAULTS`, `UPTIME_KUMA_PUSH_URL_TIMESERIES_REFRESH`,
  `UPTIME_KUMA_PUSH_URL_TIMESERIES_HISTORICAL`, `UPTIME_KUMA_PUSH_URL_TVL_REFRESH`,
  `UPTIME_KUMA_PUSH_URL_REPORTS_REFRESH`, `UPTIME_KUMA_PUSH_URL_REPORTS_HISTORICAL` — a missing URL silently disables that job's heartbeat,
  so the monitor never alerts

Cron jobs query through their own pool in `app/api/db/cron.ts` (`POSTGRES_CRON_POOL_MAX`,
default 40 to match the 10 vaults × 4 labels a timeseries batch runs concurrently, 60s
acquire timeout) so a running refresh does not starve the pool that serves GraphQL and
REST requests (`app/api/db/index.ts`, `POSTGRES_POOL_MAX`). GraphQL/REST modules do not
construct the cron pool. Size `POSTGRES_CRON_POOL_MAX` against the Postgres connection
limit as part of the cutover. Each Uptime Kuma monitor should also have a heartbeat
interval tight enough to alert on a run that never reports — a platform timeout kills
the invocation before the down-push can be sent.

## Learn More

To learn more about Next.js, take a look at the following resources:

- [Next.js Documentation](https://nextjs.org/docs) - learn about Next.js features and API.
- [Learn Next.js](https://nextjs.org/learn) - an interactive Next.js tutorial.

You can check out [the Next.js GitHub repository](https://github.com/vercel/next.js/) - your feedback and contributions are welcome!

## Deploy on Vercel

The easiest way to deploy your Next.js app is to use the [Vercel Platform](https://vercel.com/new?utm_medium=default-template&filter=next.js&utm_source=create-next-app&utm_campaign=create-next-app-readme) from the creators of Next.js.

Check out our [Next.js deployment documentation](https://nextjs.org/docs/deployment) for more details.

### Aggregate TVL database tests

The PostgreSQL integration suite uses a disposable TimescaleDB container and the
repository's table definitions. With Docker available, run from `packages/web`:

```bash
RUN_DB_TESTS=1 bun run test app/api/rest/tvl/db.containers.spec.ts
```

These tests are opt-in; the normal web suite does not start Docker.
