// A document stored under a notification and published, found through eagle-public's search filter.
// Run with: yarn db:up && yarn test:db

'use strict';

const { expect } = require('chai');
const express = require('express');
const fs = require('fs');
const path = require('path');
const request = require('supertest');
const sinon = require('sinon');
const mongoose = require('mongoose');
const YAML = require('js-yaml');

require('../../app_helper');

const Utils = require('../../api/helpers/utils');
const demiPush = require('../../api/helpers/demiPush');
const MinioController = require('../../api/helpers/minio');
const createRouter = require('../../api/middleware/swagger-router');
const documentController = require('../../api/controllers/document');

const { TEST_URI, PUBLIC_NOTIFICATION, PRIVATE_NOTIFICATION, PARENT_FIXTURES, capture, idsIn } = require('./parentReadFixtures');

const DOC_ID = '6a288e6d6452d0c8edd7d55a';
const ATTACHMENT_ID = '6a288e6d6452d0c8edd7d55b';
const STAFF = { realm_access: { roles: ['sysadmin', 'staff'] }, preferred_username: 'staff-user' };

describe('stored document under a notification (requires MongoDB)', function () {
  this.timeout(20000);

  let app;

  const callAsStaff = async (handler, params) => {
    const { res, body } = capture();
    await handler({ swagger: { params: { ...params, auth_payload: STAFF } } }, res);
    expect(body.code).to.equal(200);
    return body.data;
  };

  const storeAndPublish = async (notification, documentSource = 'PROJECT-NOTIFICATION', _id = DOC_ID) => {
    const document = {
      _id, project: String(notification), internalURL: `${notification}/${_id}.pdf`,
      documentFileName: 'notice.pdf', internalExt: 'pdf', displayName: 'Notice', documentSource
    };
    await callAsStaff(documentController.protectedPostStored, { document: { value: document } });
    const published = await callAsStaff(documentController.protectedPublish, { docId: { value: _id } });
    expect([...published.read]).to.include('public');
  };

  const anonymousSearch = async (notification) => {
    const res = await request(app).get(
      `/api/public/search?dataset=Document&project=${notification}&pageNum=0&pageSize=5&projectLegislation=default`
      + '&sortBy=-datePosted&populate=true&and[documentSource]=PROJECT-NOTIFICATION'
    );
    expect(res.status).to.equal(200);
    return idsIn(res.body);
  };

  before(async () => {
    const spec = YAML.load(fs.readFileSync(path.join(__dirname, '../../api/swagger/swagger.yaml'), 'utf8'));
    app = express();
    app.use('/api', createRouter(spec, [path.join(__dirname, '../../api/controllers')]));
    await mongoose.connect(TEST_URI);
  });

  beforeEach(async () => {
    await mongoose.connection.collection('epic').deleteMany({});
    await mongoose.connection.collection('epic').insertMany(PARENT_FIXTURES);
    sinon.stub(Utils, 'recordAction').resolves();
    sinon.stub(demiPush, 'document').resolves();
    sinon.stub(MinioController, 'statObject').resolves({ size: 2048, metaData: { 'content-type': 'application/pdf' } });
  });

  afterEach(() => sinon.restore());

  after(async () => {
    await mongoose.connection.collection('epic').deleteMany({});
    await mongoose.disconnect();
  });

  it('is found by an anonymous search once published under a public notification', async () => {
    await storeAndPublish(PUBLIC_NOTIFICATION);

    expect(await anonymousSearch(PUBLIC_NOTIFICATION)).to.deep.equal([DOC_ID]);
  });

  it('leaves a published COMMENT attachment out of the notification list search', async () => {
    await storeAndPublish(PUBLIC_NOTIFICATION, 'COMMENT', ATTACHMENT_ID);
    await storeAndPublish(PUBLIC_NOTIFICATION);

    expect(await anonymousSearch(PUBLIC_NOTIFICATION)).to.deep.equal([DOC_ID]);
  });

  it('stays hidden from an anonymous search when published under a closed notification', async () => {
    await storeAndPublish(PRIVATE_NOTIFICATION);

    expect(await anonymousSearch(PRIVATE_NOTIFICATION)).to.deep.equal([]);
  });
});
