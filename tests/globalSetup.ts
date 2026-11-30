import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';

const PROJECT_ROOT = process.cwd();
const RUNTIME_DIR = path.join(PROJECT_ROOT, 'tests', '.tmp');
const RUNTIME_FILE = path.join(RUNTIME_DIR, 'runtime.json');

type Runtime = {
  databaseUrl: string;
  redisHost: string;
  redisPort: number;
  postgresPort: number;
  tempDir: string;
  postgresBin: string;
};

const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

const run = (
  command: string,
  args: string[],
  options: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    allowFailure?: boolean;
    shell?: boolean;
    stdio?: 'pipe' | 'ignore';
  } = {},
) => {
  const result = spawnSync(command, args, {
    cwd: options.cwd ?? PROJECT_ROOT,
    env: { ...process.env, ...options.env },
    encoding: 'utf8',
    shell: options.shell ?? false,
    stdio: options.stdio ?? 'pipe',
    timeout: 120_000,
  });

  if (result.error) {
    throw result.error;
  }
  if (!options.allowFailure && result.status !== 0) {
    throw new Error(
      [
        `Command failed: ${command} ${args.join(' ')}`,
        `exit=${result.status}`,
        result.stdout,
        result.stderr,
      ]
        .filter(Boolean)
        .join('\n'),
    );
  }
  return result;
};

const findFreePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address() as AddressInfo;
      server.close(() => resolve(address.port));
    });
  });

const findPostgresBin = (): string => {
  const candidates = [
    process.env.TEST_PG_BIN,
    process.platform === 'win32'
      ? 'C:\\Program Files\\PostgreSQL\\18\\bin'
      : undefined,
    process.platform === 'win32'
      ? 'C:\\Program Files\\PostgreSQL\\17\\bin'
      : undefined,
  ].filter((value): value is string => Boolean(value));

  for (const candidate of candidates) {
    const executable = path.join(
      candidate,
      process.platform === 'win32' ? 'initdb.exe' : 'initdb',
    );
    if (fs.existsSync(executable)) return candidate;
  }

  throw new Error(
    'PostgreSQL test binaries were not found. Set TEST_PG_BIN to a PostgreSQL bin directory.',
  );
};

const waitForPostgres = async (bin: string, port: number) => {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const result = run(
      path.join(bin, process.platform === 'win32' ? 'pg_isready.exe' : 'pg_isready'),
      ['-h', '127.0.0.1', '-p', String(port), '-U', 'postgres'],
      { allowFailure: true },
    );
    if (result.status === 0) return;
    await delay(250);
  }
  throw new Error(`PostgreSQL did not become ready on port ${port}`);
};

const writeVectorStub = (tempDir: string) => {
  const extensionDir = path.join(tempDir, 'extensions', 'extension');
  fs.mkdirSync(extensionDir, { recursive: true });
  fs.writeFileSync(
    path.join(extensionDir, 'vector.control'),
    [
      "comment = 'test-only vector type stub'",
      "default_version = '1.0'",
      'relocatable = true',
      '',
    ].join('\n'),
  );
  fs.writeFileSync(
    path.join(extensionDir, 'vector--1.0.sql'),
    'CREATE DOMAIN vector AS text;\n',
  );
  return path.join(tempDir, 'extensions');
};

const stopPostgres = async (bin: string, dataDir: string) => {
  if (!fs.existsSync(dataDir)) return;
  const pgCtl = path.join(
    bin,
    process.platform === 'win32' ? 'pg_ctl.exe' : 'pg_ctl',
  );
  run(pgCtl, ['-D', dataDir, '-m', 'fast', 'stop'], { allowFailure: true });
  // Windows can briefly keep a handle on the data directory after shutdown.
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const status = run(pgCtl, ['-D', dataDir, 'status'], { allowFailure: true });
    if (status.status !== 0) return;
    await delay(100);
  }
};

const removeDirectory = (directory: string) => {
  if (!fs.existsSync(directory)) return;
  try {
    fs.rmSync(directory, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 200,
    });
  } catch (error) {
    // Cleanup must not hide the original setup/test failure.
    console.warn(
      `Could not remove temporary test directory ${directory}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
};

export default async function setup() {
  fs.mkdirSync(RUNTIME_DIR, { recursive: true });

  const postgresBin = findPostgresBin();
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'unicore-tests-'));
  const dataDir = path.join(tempDir, 'data');
  const logFile = path.join(tempDir, 'postgres.log');
  const postgresPort = await findFreePort();
  const redis = new (await import('redis-memory-server')).RedisMemoryServer();

  let pgStarted = false;

  try {
    writeVectorStub(tempDir);

    run(path.join(postgresBin, process.platform === 'win32' ? 'initdb.exe' : 'initdb'), [
      '-D',
      dataDir,
      '-U',
      'postgres',
      '-A',
      'trust',
      '--encoding=UTF8',
      '--locale=C',
      '--no-sync',
    ]);

    run(
      path.join(postgresBin, process.platform === 'win32' ? 'pg_ctl.exe' : 'pg_ctl'),
      [
        '-D',
        dataDir,
        '-l',
        logFile,
        '-o',
        [
          `-p ${postgresPort}`,
          '-h 127.0.0.1',
          `-c extension_control_path=${path.join(tempDir, 'extensions')}`,
          '-c fsync=off',
          '-c synchronous_commit=off',
          '-c full_page_writes=off',
        ].join(' '),
        'start',
      ],
      { stdio: 'ignore' },
    );
    pgStarted = true;
    await waitForPostgres(postgresBin, postgresPort);

    const databaseName = 'unicore_test';
    run(
      path.join(postgresBin, process.platform === 'win32' ? 'createdb.exe' : 'createdb'),
      ['-h', '127.0.0.1', '-p', String(postgresPort), '-U', 'postgres', databaseName],
    );

    const databaseUrl = `postgresql://postgres@127.0.0.1:${postgresPort}/${databaseName}`;

    // The tests must never touch an existing/production cluster. This database
    // was created by this process moments ago on an ephemeral port.
    if (databaseUrl.includes(':5432/') || !databaseUrl.includes(databaseName)) {
      throw new Error('Refusing to run tests against an unsafe database URL');
    }

    run(
      process.platform === 'win32' ? 'npx.cmd' : 'npx',
      ['prisma', 'migrate', 'deploy'],
      { env: { DATABASE_URL: databaseUrl }, shell: true },
    );

    const redisHost = await redis.getHost();
    const redisPort = await redis.getPort();

    const runtime: Runtime = {
      databaseUrl,
      redisHost,
      redisPort,
      postgresPort,
      tempDir,
      postgresBin,
    };
    fs.writeFileSync(RUNTIME_FILE, JSON.stringify(runtime, null, 2));

    return async () => {
      await redis.stop().catch(() => undefined);
      await stopPostgres(postgresBin, dataDir);
      removeDirectory(tempDir);
      fs.rmSync(RUNTIME_FILE, { force: true });
    };
  } catch (error) {
    await redis.stop().catch(() => undefined);
    if (pgStarted) await stopPostgres(postgresBin, dataDir);
    removeDirectory(tempDir);
    throw error;
  }
}
