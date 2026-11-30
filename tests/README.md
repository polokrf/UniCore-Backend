# UniCore automated tests

This suite runs the real Express application against an isolated PostgreSQL
database and an ephemeral Redis instance. bKash, OpenRouter/LangChain and SMTP
are replaced with in-process mocks, so no external API is contacted and no
developer/production database is touched.

## Requirements

- Node.js 20+
- PostgreSQL server binaries (the tests start their own temporary cluster)
- No Docker daemon is required

`tests/globalSetup.ts` looks for PostgreSQL in:

1. `TEST_PG_BIN`
2. `C:\Program Files\PostgreSQL\18\bin` (Windows)
3. `C:\Program Files\PostgreSQL\17\bin` (Windows)

Set `TEST_PG_BIN` when your `initdb`/`pg_ctl`/`createdb` binaries live
elsewhere:

```bash
TEST_PG_BIN=/usr/lib/postgresql/18/bin npm test
```

## What happens when tests start

1. A temporary PostgreSQL cluster is initialised in the OS temp directory on a
   random loopback port. The developer's normal `5432` instance is never used.
2. A test-only `vector` extension stub is installed because the schema declares
   a pgvector column. Real embeddings are never generated in tests.
3. Both committed Prisma migrations are deployed with `prisma migrate deploy`.
4. `redis-memory-server` starts an ephemeral Redis instance.
5. Runtime connection details are written to `tests/.tmp/runtime.json`, which
   `tests/setup.ts` reads before importing `src/config`, Prisma or the app.
6. On shutdown the cluster and Redis are stopped and the temporary directory is
   removed.

If setup fails before the runtime file is written, no test can accidentally
fall back to `.env` or the default local database.

## Commands

```bash
npm test                    # run every unit and integration test once
npm run test:watch          # watch mode
npm run test:unit           # tests/unit only
npm run test:integration    # tests/integration only
```

## Layout

```text
tests/
  globalSetup.ts            # temporary PostgreSQL + Redis lifecycle
  setup.ts                  # test env, Redis connection and safety checks
  helpers/
    api.ts                  # Supertest wrapper for the Express app
    auth.ts                 # JWT creation and auth header helpers
    db.ts                   # Prisma access and deterministic truncation
    factories.ts            # users, departments, courses, offerings, payments...
  integration/
    auth.test.ts            # registration, OTP, login, JWT/RBAC, rate limits
    academics.test.ts       # semesters, courses, offerings, capacity, teachers
    enrollment.test.ts      # enrollment lifecycle, capacity races, cancellation
    payment.test.ts         # bKash checkout/callback/query/reconciliation
    routine.test.ts         # routine CRUD, conflict detection, role scoping
    result.test.ts          # result publishing and access control
    chat.test.ts            # chat validation, retrieval, history, rate limits
  unit/
    fetchJsonWithTimeout.test.ts
    parseBikashDate.test.ts
```

## Test data and isolation

- Every integration test starts with `TRUNCATE ... RESTART IDENTITY CASCADE`
  against the temporary database and `FLUSHDB` against the ephemeral Redis.
- Factories create real Prisma rows, so services exercise their real queries and
  transaction/locking logic.
- `tests/setup.ts` refuses a `DATABASE_URL` that does not name the temporary
  `unicore_test` database or that points at port `5432`.
- Tests run sequentially in a single fork to keep the shared database and Redis
  deterministic.

## Mocked integrations

- **SMTP**: `src/lib/nodemialer` is mocked; OTP values are read from Redis.
- **bKash**: `src/lib/bkash` and `src/utils/fetchJsonWithTimeout` are mocked so
  checkout, execute, query, timeouts, HTTP failures and malformed responses can
  be simulated without network access.
- **OpenRouter / LangChain / pgvector**: `src/lib/llm` and
  `src/lib/vectoreStore` are mocked in chat tests, and
  `src/modules/chat/chat.indexing` is mocked in course/offering tests.

## Notes and limitations

- Tests require the PostgreSQL server binaries; a client-only install is not
  enough.
- The pgvector extension is stubbed with a text domain for schema compatibility.
  Vector ranking itself is not tested; retrieval filtering is tested with mocked
  similarity scores.
- Live scripts such as `npm run test:openRouter` are intentionally not part of
  this suite because they make real external requests.
- The suite covers the main HTTP/service paths listed above, not every controller
  or every branch of the chat/LLM integration.
