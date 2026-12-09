// The job routes reading jobs that the previous Agenda version stored, through a real job queue.
// Run with: yarn db:up && yarn test:db

'use strict';

const { expect } = require('chai');
const mongoose = require('mongoose');

const { TEST_URI, capture } = require('./parentReadFixtures');

const APP_HELPER = require.resolve('../../app_helper');
const JOB_QUEUE = require.resolve('../../api/helpers/jobQueue');
const JOB_CONTROLLER = require.resolve('../../api/controllers/job');
// job.js destructures getAgenda on load, so it is reloaded with the queue it reads from.
// after() puts back whatever other specs had loaded, so they keep the modules they stubbed.
const MODULES = [APP_HELPER, JOB_QUEUE, JOB_CONTROLLER];

const OTHER_JOB_ID = '6a3f0c1e2b3a4c5d6e7f8001';
const JOB_ID = '6a3f0c1e2b3a4c5d6e7f8002';
const CSV = 'name,url\nsample-b.pdf,https://example.test/b\n';
const OWNER = { sub: 'job-owner', realm_access: { roles: ['staff'] } };

// Shaped as the previous Agenda version stored a finished export.
const storedExport = (_id, finishedAt, csv) => ({
  _id: new mongoose.Types.ObjectId(_id),
  name: 'project-doc-export',
  type: 'normal',
  priority: 0,
  nextRunAt: null,
  lockedAt: null,
  lastModifiedBy: null,
  lastRunAt: finishedAt,
  lastFinishedAt: finishedAt,
  data: {
    projectId: '6a3f0c1e2b3a4c5d6e7f8100',
    includeAll: false,
    requestedBy: OWNER.sub,
    requestedAt: '2026-01-01T00:00:00.000Z',
    result: { csv, filename: 'export.csv' }
  }
});

describe('job queue over jobs stored by the previous Agenda version (requires MongoDB)', function () {
  this.timeout(20000);

  const savedEnv = { MONGODB_DATABASE: process.env.MONGODB_DATABASE, MONGODB_SERVICE_HOST: process.env.MONGODB_SERVICE_HOST };
  let cachedModules = [];
  let agenda;
  let jobController;

  const call = async (handler) => {
    const { res, body } = capture();
    await jobController[handler]({ swagger: { params: { auth_payload: OWNER, jobId: { value: JOB_ID } } } }, res);
    return body;
  };

  before(async () => {
    const testUri = new URL(TEST_URI);
    const testDb = testUri.pathname.slice(1);
    process.env.MONGODB_SERVICE_HOST = testUri.host;
    process.env.MONGODB_DATABASE = testDb;
    cachedModules = MODULES.map(m => require.cache[m]);
    MODULES.forEach(m => delete require.cache[m]);
    const { dbConnection } = require(APP_HELPER);
    const jobQueue = require(JOB_QUEUE);
    jobController = require(JOB_CONTROLLER);

    await mongoose.connect(TEST_URI);
    const db = mongoose.connection.db;

    // Guard: seed only the database that both Agenda and mongoose use, and never the app's own.
    expect(new URL(dbConnection).pathname.slice(1), 'Agenda database').to.equal(testDb);
    expect(db.databaseName, 'mongoose database').to.equal(testDb);
    expect(testDb).to.not.equal('epic');

    await db.dropCollection('agendaJobs').catch(() => {});
    await db.dropCollection('agenda_logs').catch(() => {});
    await db.collection('agendaJobs').createIndex(
      { name: 1, nextRunAt: 1, priority: -1, lockedAt: 1, disabled: 1 },
      { name: 'findAndLockNextJobIndex' }
    );
    // The other job finished later, so an unfiltered query lists it first.
    await db.collection('agendaJobs').insertMany([
      storedExport(OTHER_JOB_ID, new Date('2026-01-02T00:00:00Z'), 'name,url\nsample-a.pdf,https://example.test/a\n'),
      storedExport(JOB_ID, new Date('2026-01-01T00:00:00Z'), CSV)
    ]);

    await jobQueue.startJobQueue();
    agenda = jobQueue.getAgenda();
  });

  after(async () => {
    await agenda?.stop();
    await mongoose.disconnect();
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    MODULES.forEach((m, i) => {
      if (cachedModules[i]) require.cache[m] = cachedModules[i];
      else delete require.cache[m];
    });
  });

  it('reports the requested job as completed', async () => {
    const body = await call('getJobStatus');

    expect(body.data.jobId).to.equal(JOB_ID);
    expect(body.data.status).to.equal('completed');
  });

  it('sends the requested job\'s CSV', async () => {
    const body = await call('downloadJobResult');

    expect(body.data).to.equal(CSV);
  });
});
