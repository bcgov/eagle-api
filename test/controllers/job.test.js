const { expect } = require('chai');
const sinon = require('sinon');

const jobQueue = require('../../api/helpers/jobQueue');

const JOB = require.resolve('../../api/controllers/job');
const JOB_ID = '5f4c7d1e2b3a4c5d6e7f8091';
const CSV = 'name,url\nreport.pdf,https://x\n';

const staff = sub => ({ sub, preferred_username: sub + '-login', realm_access: { roles: ['staff'] } });
const sysadmin = sub => ({ sub, preferred_username: sub + '-login', realm_access: { roles: ['sysadmin'] } });

// A finished export queued by the user whose Keycloak sub is "owner".
const finishedExport = () => ({
  _id: JOB_ID,
  name: 'project-doc-export',
  lastFinishedAt: new Date('2026-10-01T00:00:00Z'),
  data: { requestedBy: 'owner', result: { csv: CSV, filename: 'export.csv' } }
});

// Agenda's Job.fail() sets failedAt and lastFinishedAt together.
const failedExport = () => ({
  _id: JOB_ID,
  name: 'project-doc-export',
  failedAt: new Date('2026-10-01T00:00:00Z'),
  lastFinishedAt: new Date('2026-10-01T00:00:00Z'),
  failReason: 'Export query timed out',
  data: { requestedBy: 'owner' }
});

const runningExport = () => ({
  _id: JOB_ID,
  name: 'project-doc-export',
  lockedAt: new Date('2026-10-01T00:00:00Z'),
  data: { requestedBy: 'owner' }
});

describe('job routes: owner or sysadmin only', () => {
  let job;
  let res;
  let queryJobs;

  beforeEach(() => {
    // job.js destructures getAgenda on load, so stub first and load it fresh.
    queryJobs = sinon.stub().resolves({ jobs: [finishedExport()], total: 1 });
    sinon.stub(jobQueue, 'getAgenda').returns({ queryJobs });
    delete require.cache[JOB];
    job = require(JOB);
    res = { status: sinon.stub().returnsThis(), json: sinon.stub(), send: sinon.stub(), setHeader: sinon.stub() };
  });

  afterEach(() => {
    sinon.restore();
    delete require.cache[JOB];
  });

  const args = auth_payload => ({ swagger: { params: { auth_payload, jobId: { value: JOB_ID } } } });

  [
    ['getJobStatus', r => r.json.calledWithMatch({ jobId: JOB_ID, status: 'completed' })],
    ['downloadJobResult', r => r.send.calledWith(CSV)]
  ].forEach(([handler, delivered]) => {
    it(`${handler} answers 404 to a staff user who did not queue the job`, async () => {
      await job[handler](args(staff('someone-else')), res);

      expect(res.status.calledWith(404)).to.be.true;
      expect(delivered(res)).to.be.false;
    });

    it(`${handler} gives the job to the staff user who queued it`, async () => {
      await job[handler](args(staff('owner')), res);

      expect(delivered(res)).to.be.true;
    });

    it(`${handler} gives the job to a sysadmin who did not queue it`, async () => {
      await job[handler](args(sysadmin('admin')), res);

      expect(delivered(res)).to.be.true;
    });
  });

  it('downloadJobResult answers 422 with the reason for a failed job', async () => {
    queryJobs.resolves({ jobs: [failedExport()], total: 1 });

    await job.downloadJobResult(args(staff('owner')), res);

    expect(res.status.calledWith(422)).to.be.true;
    expect(res.json.firstCall.args[0]).to.deep.equal({ message: 'Job failed.', error: 'Export query timed out' });
  });

  it('getJobStatus reports a failed job as failed with its reason', async () => {
    queryJobs.resolves({ jobs: [failedExport()], total: 1 });

    await job.getJobStatus(args(staff('owner')), res);

    expect(res.json.firstCall.args[0]).to.include({ status: 'failed', error: 'Export query timed out' });
  });

  it('downloadJobResult answers 202 running for a locked, unfinished job', async () => {
    queryJobs.resolves({ jobs: [runningExport()], total: 1 });

    await job.downloadJobResult(args(staff('owner')), res);

    expect(res.status.calledWith(202)).to.be.true;
    expect(res.json.firstCall.args[0]).to.deep.equal({ message: 'Job not yet complete.', status: 'running' });
  });

  it('getJobStatus reports a locked, unfinished job as running', async () => {
    queryJobs.resolves({ jobs: [runningExport()], total: 1 });

    await job.getJobStatus(args(staff('owner')), res);

    expect(res.json.firstCall.args[0]).to.include({ status: 'running' });
  });
});
