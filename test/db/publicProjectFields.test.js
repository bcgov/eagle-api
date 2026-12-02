// Which Project fields an anonymous caller gets, on the project itself and where another record embeds it.
// Needs MongoDB: yarn db:up && yarn test:db

'use strict';

const { expect } = require('chai');
const sinon = require('sinon');
const mongoose = require('mongoose');

require('../../app_helper');

const Utils = require('../../api/helpers/utils');
const searchController = require('../../api/controllers/search');
const recentActivityController = require('../../api/controllers/recentActivity');

const {
  TEST_URI,
  id,
  STAFF_ONLY,
  PUBLIC_READ,
  capture,
  searchArgs
} = require('./parentReadFixtures');

const CAC_PUBLISHED_PROJECT = id('58990017d334ee001d60fc01');
const CAC_HIDDEN_PROJECT = id('58990017d334ee001d60fc02');
const DOCUMENT = id('58990017d334ee001d60fc03');
const INSPECTION = id('58990017d334ee001d60fc04');
const RECENT_ACTIVITY = id('58990017d334ee001d60fc05');
const CAC_MEMBER = id('58990017d334ee001d60fc06');
const PUBLISHED_RECENT_ACTIVITY = id('58990017d334ee001d60fc07');
const PROJECT_NOTIFICATION = id('58990017d334ee001d60fc08');
const NOTIFICATION_RECENT_ACTIVITY = id('58990017d334ee001d60fc09');

const HIDDEN_FIELDS = ['cacMembers', 'pinsHistory', 'updatedBy', 'write', 'delete'];
const PINS_HISTORY = [{ action: 'added', pin: 'Example Nation' }];
const HIDDEN_CAC_EMAIL = 'cac-unpublished@example.com';

const project = (_id, name, projectCACPublished, cacEmail) => ({
  _id,
  _schemaName: 'Project',
  currentLegislationYear: 'legislation_2018',
  legislationYearList: [2002, 2018],
  legislation_2018: { name, type: 'Mine' },
  legislation_2002: { name, type: 'Mine' },
  read: PUBLIC_READ,
  write: STAFF_ONLY,
  delete: STAFF_ONLY,
  pinsRead: PUBLIC_READ,
  pinsHistory: PINS_HISTORY,
  updatedBy: 'idir\\staffer',
  projectCAC: true,
  projectCACPublished,
  cacMembers: [CAC_MEMBER],
  cacEmail
});

const recentActivity = (_id, projectId, headline, dateAdded) => ({
  _id,
  _schemaName: 'RecentActivity',
  read: PUBLIC_READ,
  write: STAFF_ONLY,
  delete: STAFF_ONLY,
  project: projectId,
  headline,
  type: 'News',
  active: true,
  pinned: false,
  dateAdded
});

const FIXTURES = [
  project(CAC_PUBLISHED_PROJECT, 'CAC Published Project', true, 'cac-published@example.com'),
  project(CAC_HIDDEN_PROJECT, 'CAC Hidden Project', false, HIDDEN_CAC_EMAIL),
  {
    _id: DOCUMENT,
    _schemaName: 'Document',
    read: ['public'],
    write: STAFF_ONLY,
    delete: STAFF_ONLY,
    project: CAC_HIDDEN_PROJECT,
    displayName: 'public-doc',
    documentFileName: 'public-doc.pdf',
    internalURL: 'docs/public-doc.pdf',
    internalExt: 'pdf',
    internalMime: 'application/pdf',
    documentType: 'Report',
    eaoStatus: 'Published',
    isPublished: true,
    datePosted: new Date('2026-01-01'),
    publicHitCount: 0,
    secureHitCount: 0
  },
  { _id: INSPECTION, _schemaName: 'Inspection', read: PUBLIC_READ, project: CAC_HIDDEN_PROJECT, name: 'Site visit', elements: [] },
  recentActivity(RECENT_ACTIVITY, CAC_HIDDEN_PROJECT, 'under the CAC hidden project', new Date('2026-06-01')),
  recentActivity(PUBLISHED_RECENT_ACTIVITY, CAC_PUBLISHED_PROJECT, 'under the CAC published project', new Date('2026-05-01')),
  {
    _id: PROJECT_NOTIFICATION,
    _schemaName: 'ProjectNotification',
    name: 'Example Notification',
    read: PUBLIC_READ,
    write: STAFF_ONLY,
    delete: STAFF_ONLY
  },
  // Project Notification News rows store a ProjectNotification id in project.
  recentActivity(NOTIFICATION_RECENT_ACTIVITY, PROJECT_NOTIFICATION, 'project notification news', new Date('2026-04-01'))
];

function itemArgs(roles, schemaName, itemId) {
  const args = searchArgs({ dataset: 'Item', roles });
  args.swagger.params._schemaName = { value: schemaName };
  args.swagger.params._id = { value: String(itemId) };
  return args;
}

async function call(handler, args) {
  const { res, body } = capture();
  await handler(args, res);
  expect(body.code).to.equal(200);
  return body.data;
}

const anonymous = (args) => call(searchController.publicGet, args);
const staff = (args) => call(searchController.protectedGet, args);

// Names each hidden field found on a project object, so a failure says which field leaked where.
const leakedFields = (projects) =>
  projects.filter(Boolean).flatMap(p => HIDDEN_FIELDS.filter(field => field in p).map(field => `${p._id}.${field}`));

const withCacEmail = (projects) => projects.filter(p => p && 'cacEmail' in p).map(p => String(p._id));

const projectRows = async (projectLegislation) => {
  const data = await anonymous(searchArgs({ dataset: 'Project', projectLegislation, roles: ['public'] }));
  return data[0].searchResults;
};

function expectStoredPrivateFields(row) {
  expect(row.cacEmail).to.equal(HIDDEN_CAC_EMAIL);
  expect(row.cacMembers.map(String)).to.deep.equal([String(CAC_MEMBER)]);
  expect(row.pinsHistory).to.deep.equal(PINS_HISTORY);
  expect(row.updatedBy).to.equal('idir\\staffer');
  expect(row.write).to.deep.equal(STAFF_ONLY);
  expect(row.delete).to.deep.equal(STAFF_ONLY);
}

describe('public project fields (requires MongoDB)', function () {
  this.timeout(20000);

  before(async () => {
    await mongoose.connect(TEST_URI);
    await mongoose.connection.collection('epic').deleteMany({});
    await mongoose.connection.collection('epic').insertMany(FIXTURES);
  });

  after(async () => {
    await mongoose.connection.collection('epic').deleteMany({});
    await mongoose.disconnect();
  });

  beforeEach(() => {
    sinon.stub(Utils, 'recordAction').resolves();
  });

  afterEach(() => sinon.restore());

  describe('anonymous caller', () => {
    it('gets no staff-only field on an Item read of a project, but keeps read and pinsRead', async () => {
      const [row] = await anonymous(itemArgs(['public'], 'Project', CAC_HIDDEN_PROJECT));

      expect(leakedFields([row])).to.deep.equal([]);
      expect(row).to.not.have.property('cacEmail');
      expect(row.read).to.deep.equal(PUBLIC_READ);
      expect(row.pinsRead).to.deep.equal(PUBLIC_READ);
    });

    ['', '2002', 'all'].forEach(projectLegislation => {
      it(`gets no staff-only field from a Project search (projectLegislation '${projectLegislation}')`, async () => {
        const rows = await projectRows(projectLegislation);
        const projects = [...rows, ...rows.map(row => row.project)];

        expect(rows).to.have.length(2);
        expect(leakedFields(projects)).to.deep.equal([]);
        expect(withCacEmail(projects)).to.deep.equal([String(CAC_PUBLISHED_PROJECT)]);
      });
    });

    it('gets a clean project embedded in a populated Document search', async () => {
      const data = await anonymous(searchArgs({ dataset: 'Document', roles: ['public'] }));
      const [document] = data[0].searchResults;

      expect(String(document.project._id)).to.equal(String(CAC_HIDDEN_PROJECT));
      expect(leakedFields([document.project])).to.deep.equal([]);
      expect(document.project).to.not.have.property('cacEmail');
    });

    it('gets a clean project embedded in an Item read of an Inspection', async () => {
      const [inspection] = await anonymous(itemArgs(['public'], 'Inspection', INSPECTION));

      expect(String(inspection.project._id)).to.equal(String(CAC_HIDDEN_PROJECT));
      expect(leakedFields([inspection.project])).to.deep.equal([]);
      expect(inspection.project).to.not.have.property('cacEmail');
    });

    it('gets a clean project embedded in /public/recentActivity', async () => {
      const args = { swagger: { params: { auth_payload: { realm_access: { roles: ['public'] }, preferred_username: 'public' } } } };
      const rows = await call(recentActivityController.publicGet, args);
      const hidden = rows.find(row => String(row.project._id) === String(CAC_HIDDEN_PROJECT));
      const published = rows.find(row => String(row.project._id) === String(CAC_PUBLISHED_PROJECT));
      const notification = rows.find(row => String(row.project._id) === String(PROJECT_NOTIFICATION));

      expect(leakedFields([hidden.project])).to.deep.equal([]);
      expect(hidden.project).to.not.have.property('cacEmail');
      // projectNotification is looked up by project._id, so a News row carries the raw Project there too.
      expect(hidden.projectNotification._schemaName).to.equal('Project');
      expect(String(hidden.projectNotification._id)).to.equal(String(CAC_HIDDEN_PROJECT));
      expect(leakedFields([hidden.projectNotification])).to.deep.equal([]);
      expect(hidden.projectNotification).to.not.have.property('cacEmail');
      expect(published.projectNotification).to.have.property('cacEmail');
      expect(notification.projectNotification).to.deep.include({ _schemaName: 'ProjectNotification', write: STAFF_ONLY, delete: STAFF_ONLY });
    });
  });

  describe('staff caller', () => {
    it('gets every private field on an Item read of a project', async () => {
      const [row] = await staff(itemArgs(['staff'], 'Project', CAC_HIDDEN_PROJECT));

      expectStoredPrivateFields(row);
    });

    it("gets every private field from a Project search with projectLegislation 'all'", async () => {
      const data = await staff(searchArgs({ dataset: 'Project', projectLegislation: 'all', roles: ['staff'] }));
      const row = data[0].searchResults.find(r => String(r._id) === String(CAC_HIDDEN_PROJECT));

      expectStoredPrivateFields(row);
    });

    // The default mode copies only the root fields it lists, which leave out write, delete and updatedBy.
    it('gets the CAC fields and pinsHistory from a default Project search', async () => {
      const data = await staff(searchArgs({ dataset: 'Project', roles: ['staff'] }));
      const row = data[0].searchResults.find(r => String(r._id) === String(CAC_HIDDEN_PROJECT));

      expect(row.cacEmail).to.equal(HIDDEN_CAC_EMAIL);
      expect(row.cacMembers.map(String)).to.deep.equal([String(CAC_MEMBER)]);
      expect(row.pinsHistory).to.deep.equal(PINS_HISTORY);
    });
  });
});
