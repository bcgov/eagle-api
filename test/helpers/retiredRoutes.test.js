/**
 * Retired routes must not reach a controller or the database.
 * Requests go through the real swagger and router.
 */
const { expect } = require('chai');
const sinon = require('sinon');
const express = require('express');
const fs = require('fs');
const mongoose = require('mongoose');
const path = require('path');
const request = require('supertest');
const YAML = require('js-yaml');

const createRouter = require('../../api/middleware/swagger-router');

const OID = '5f4c7d1e2b3a4c5d6e7f8091';

describe('retired routes', () => {
  let app;

  before(() => {
    const spec = YAML.load(
      fs.readFileSync(path.join(__dirname, '../../api/swagger/swagger.yaml'), 'utf8')
    );
    app = express();
    app.use(express.json());
    app.use('/api', createRouter(spec, [path.join(__dirname, '../../api/controllers')]));
  });

  beforeEach(() => {
    sinon.stub(mongoose, 'model').throws(new Error('reached the database'));
  });

  afterEach(() => sinon.restore());

  it('does not route POST /public/comment', async () => {
    const res = await request(app).post('/api/public/comment').send({ period: OID, comment: 'text', author: 'A' });

    expect(res.status).to.equal(404);
    expect(mongoose.model.called, 'reached the database').to.be.false;
  });

  it('does not route POST /public/document', async () => {
    const res = await request(app).post('/api/public/document')
      .field('project', OID)
      .field('_comment', OID)
      .attach('upfile', Buffer.from('%PDF-1.4'), { filename: 'letter.pdf', contentType: 'application/pdf' });

    expect(res.status).to.equal(404);
    expect(mongoose.model.called, 'reached the database').to.be.false;
  });

  it('does not route POST /document', async () => {
    const res = await request(app).post('/api/document')
      .set('Authorization', 'Bearer token')
      .field('project', OID)
      .field('documentFileName', 'letter.pdf')
      .attach('upfile', Buffer.from('%PDF-1.4'), { filename: 'letter.pdf', contentType: 'application/pdf' });

    expect(res.status).to.equal(404);
    expect(mongoose.model.called, 'reached the database').to.be.false;
  });

  it('does not route PUT /public/project/{projId}/cacRemoveMember', async () => {
    const res = await request(app).put(`/api/public/project/${OID}/cacRemoveMember`)
      .send({ email: 'member@example.com' });

    expect(res.status).to.equal(404);
    expect(mongoose.model.called, 'reached the database').to.be.false;
  });

  it('does not route POST /public/project/{projId}/cacSignUp', async () => {
    const res = await request(app).post(`/api/public/project/${OID}/cacSignUp`)
      .send({ email: 'member@example.com' });

    expect(res.status).to.equal(404);
    expect(mongoose.model.called, 'reached the database').to.be.false;
  });

  // Topic and valued-component reads and the job list have no caller in any EPIC frontend.
  ['/topic', `/topic/${OID}`, '/vc', `/vc/${OID}`, '/jobs'].forEach((route) => {
    it(`does not route GET ${route}`, async () => {
      const res = await request(app).get(`/api${route}`).set('Authorization', 'Bearer token');

      expect(res.status).to.equal(404);
      expect(mongoose.model.called, 'reached the database').to.be.false;
    });
  });
});
