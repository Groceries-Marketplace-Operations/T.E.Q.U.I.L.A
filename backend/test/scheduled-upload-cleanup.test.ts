import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { SchedulerService } from '../src/scheduler/scheduler.service';

const hour = 3_600_000;
const now = new Date('2027-01-01T06:17:00Z');
const old = new Date(now.getTime() - 8 * hour);
const live = ['scheduled', 'pending', 'assigned', 'in_progress', 'blocked'];

type ReferenceQuery = {
  where: { valor: { in: string[] }; formField: { tipo: string };
    task: { deletedAt: Date | null; status: { in: string[] } } };
  select: { valor: boolean };
};

async function isolated(run: (service: SchedulerService, db: {
  queries: ReferenceQuery[];
  integrationQueries: number;
  lookup: () => Promise<{ valor: string }[]>;
}) => Promise<void>) {
  const cwd = process.cwd();
  const root = await mkdtemp(join(tmpdir(), 'scheduled-upload-'));
  try {
    process.chdir(root);
    for (const name of ['temp', 'exports', 'integrations']) {
      await mkdir(join('uploads', name), { recursive: true });
    }
    const db = {
      queries: [] as ReferenceQuery[],
      integrationQueries: 0,
      lookup: async (): Promise<{ valor: string }[]> => [],
    };
    const prisma = {
      formValue: { findMany: async (args: ReferenceQuery) => {
        db.queries.push(args);
        return db.lookup();
      } },
      fileIntegrationExecution: { findMany: async () => {
        db.integrationQueries++;
        return [{ id: 'running' }];
      } },
    };
    await run(new SchedulerService(prisma as never, {} as never, {} as never), db);
  } finally {
    process.chdir(cwd);
    await rm(root, { recursive: true, force: true });
  }
}

const temp = (file: string) => join('uploads', 'temp', file);
async function upload(name: string, modified = old, content = 'original') {
  await writeFile(temp(name), content);
  await utimes(temp(name), modified, modified);
}

test('one exact file lookup protects all active states, including scheduled jobs older than two hours', async () => {
  await isolated(async (scheduler, db) => {
    const names = ['legacy.xlsx', 'scheduled-owned.xlsx', 'assigned.xlsx', 'running.xlsx', 'waiting.xlsx'];
    const expired = [...names, 'unreferenced.xlsx', 'legacy.xlsx.bak'];
    for (const name of expired) await upload(name);
    await upload('recent.xlsx', now);
    db.lookup = async () => names.map(valor => ({ valor }));
    await scheduler.purgeTemporaryArtifacts(now);

    assert.equal(db.queries.length, 1);
    const { where, select } = db.queries[0];
    assert.deepEqual(select, { valor: true });
    assert.deepEqual(where.formField, { tipo: 'file' });
    assert.deepEqual(where.task, { deletedAt: null, status: { in: live } });
    assert.deepEqual(where.valor.in.sort(), expired.sort());
    assert.deepEqual((await readdir(temp(''))).sort(), [...names, 'recent.xlsx'].sort());

    // Once the tasks finish, the next hourly pass can reclaim their old inputs.
    db.lookup = async () => [];
    await scheduler.purgeTemporaryArtifacts(new Date(now.getTime() + hour));
    assert.deepEqual(await readdir(temp('')), ['recent.xlsx']);
  });
});

test('no database lookup for an empty folder or uploads at or below the two-hour boundary', async () => {
  await isolated(async (scheduler, db) => {
    await scheduler.purgeTemporaryArtifacts(now);
    await upload('boundary.xlsx', new Date(now.getTime() - 2 * hour));
    await upload('new.xlsx', now);
    await scheduler.purgeTemporaryArtifacts(now);
    assert.equal(db.queries.length, 0);
    assert.equal(db.integrationQueries, 0);
    assert.deepEqual((await readdir(temp(''))).sort(), ['boundary.xlsx', 'new.xlsx']);
  });
});

test('an unavailable task lookup preserves uploads without disabling export and integration cleanup', async () => {
  await isolated(async (scheduler, db) => {
    await upload('scheduled-olimpica.xlsx');
    const exportPath = join('uploads', 'exports', 'expired.xlsx');
    const lastWeek = new Date(now.getTime() - 8 * 24 * hour);
    await writeFile(exportPath, 'export');
    await utimes(exportPath, lastWeek, lastWeek);
    for (const name of ['running', 'expired']) {
      const path = join('uploads', 'integrations', name);
      await mkdir(path);
      await utimes(path, old, old);
    }
    db.lookup = async () => { throw new Error('Database unavailable'); };
    await scheduler.purgeTemporaryArtifacts(now);
    assert.equal(db.queries.length, 1);
    assert.equal(await readFile(temp('scheduled-olimpica.xlsx'), 'utf8'), 'original');
    assert.deepEqual(await readdir(join('uploads', 'exports')), []);
    assert.equal(db.integrationQueries, 1);
    assert.deepEqual(await readdir(join('uploads', 'integrations')), ['running']);
  });
});

test('a restored file with the same name, size and mtime survives a concurrent cleanup', async () => {
  await isolated(async (scheduler, db) => {
    await upload('legacy.xlsx');
    await upload('touched.xlsx');
    db.lookup = async () => {
      await rename(temp('legacy.xlsx'), 'previous.xlsx');
      await upload('legacy.xlsx', old, 'restored');
      await utimes(temp('touched.xlsx'), now, now);
      await upload('scheduled-new.xlsx');
      return [];
    };
    await scheduler.purgeTemporaryArtifacts(now);
    assert.equal(db.queries.length, 1);
    assert.equal(await readFile(temp('legacy.xlsx'), 'utf8'), 'restored');
    assert.deepEqual((await readdir(temp(''))).sort(), ['legacy.xlsx', 'scheduled-new.xlsx', 'touched.xlsx']);
  });
});
