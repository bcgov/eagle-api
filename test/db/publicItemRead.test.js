// What an anonymous caller gets from /api/search?dataset=Item. Needs MongoDB: yarn db:up && yarn test:db

'use strict';

const { expect } = require('chai');
const sinon = require('sinon');
const mongoose = require('mongoose');

require('../../app_helper');

const Utils = require('../../api/helpers/utils');
const searchController = require('../../api/controllers/search');

const {
  TEST_URI,
  id,
  STAFF_ONLY,
  PUBLIC_READ,
  PUBLIC_PROJECT,
  PARENT_FIXTURES,
  capture,
  searchArgs
} = require('./parentReadFixtures');

const ORGANIZATION = id('58990017d334ee001d60fb01');
const INSPECTION = id('58990017d334ee001d60fb02');
const PUBLIC_ELEMENT = id('58990017d334ee001d60fb03');
const STAFF_ELEMENT = id('58990017d334ee001d60fb04');
const PUBLIC_ITEM = id('58990017d334ee001d60fb05');
const STAFF_ITEM = id('58990017d334ee001d60fb06');

const ADDRESS_FIELDS = ['description', 'postal', 'address1', 'address2'];

const inspectionItem = (_id, read) => ({ _id, _schemaName: 'InspectionItem', read, caption: String(_id) });

const FIXTURES = [
  ...PARENT_FIXTURES,
  {
    _id: ORGANIZATION,
    _schemaName: 'Organization',
    read: PUBLIC_READ,
    name: 'Proponent Ltd',
    description: 'Contact the owner at home',
    postal: 'V0V 0V0',
    address1: '1 Private Road',
    address2: 'Unit 2',
    city: 'Victoria'
  },
  {
    _id: INSPECTION,
    _schemaName: 'Inspection',
    read: PUBLIC_READ,
    project: PUBLIC_PROJECT,
    name: 'Site visit',
    elements: [PUBLIC_ELEMENT, STAFF_ELEMENT]
  },
  { _id: PUBLIC_ELEMENT, _schemaName: 'InspectionElement', read: PUBLIC_READ, title: 'Published', items: [PUBLIC_ITEM, STAFF_ITEM] },
  { _id: STAFF_ELEMENT, _schemaName: 'InspectionElement', read: STAFF_ONLY, title: 'Draft', items: [] },
  inspectionItem(PUBLIC_ITEM, PUBLIC_READ),
  inspectionItem(STAFF_ITEM, STAFF_ONLY)
];

function itemArgs(roles, schemaName, itemId) {
  const args = searchArgs({ dataset: 'Item', roles });
  args.swagger.params._schemaName = { value: schemaName };
  args.swagger.params._id = { value: String(itemId) };
  return args;
}

async function readItem(roles, schemaName, itemId) {
  const { res, body } = capture();
  const handler = roles.includes('public') ? searchController.publicGet : searchController.protectedGet;
  await handler(itemArgs(roles, schemaName, itemId), res);
  expect(body.code).to.equal(200);
  return body.data[0];
}

const ids = (rows) => rows.map(row => String(row._id));

describe('public item reads (requires MongoDB)', function () {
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

  describe('Organization', () => {
    it('drops the address fields for an anonymous caller', async () => {
      const organization = await readItem(['public'], 'Organization', ORGANIZATION);

      expect(organization.name).to.equal('Proponent Ltd');
      expect(organization).to.not.have.any.keys(...ADDRESS_FIELDS);
    });

    it('keeps the address fields for a staff caller', async () => {
      const organization = await readItem(['staff'], 'Organization', ORGANIZATION);

      expect(organization.address1).to.equal('1 Private Road');
    });
  });

  describe('Inspection', () => {
    it('returns only the elements an anonymous caller may read', async () => {
      const inspection = await readItem(['public'], 'Inspection', INSPECTION);

      expect(ids(inspection.elements)).to.deep.equal([String(PUBLIC_ELEMENT)]);
    });

    it('returns every element to a staff caller', async () => {
      const inspection = await readItem(['staff'], 'Inspection', INSPECTION);

      expect(ids(inspection.elements)).to.have.members([String(PUBLIC_ELEMENT), String(STAFF_ELEMENT)]);
    });
  });

  describe('InspectionElement', () => {
    it('returns only the items an anonymous caller may read', async () => {
      const element = await readItem(['public'], 'InspectionElement', PUBLIC_ELEMENT);

      expect(ids(element.items)).to.deep.equal([String(PUBLIC_ITEM)]);
    });

    it('returns every item to a staff caller', async () => {
      const element = await readItem(['staff'], 'InspectionElement', PUBLIC_ELEMENT);

      expect(ids(element.items)).to.have.members([String(PUBLIC_ITEM), String(STAFF_ITEM)]);
    });
  });
});
