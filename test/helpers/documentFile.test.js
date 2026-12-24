// Where a document's bytes come from, read over HTTP through the real router and error handler.
// Stubbed: MongoDB, the NRS client and fetch. Links on 127.0.0.1 go to a real server.
const { once } = require('events');
const express = require('express');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { expect } = require('chai');
const request = require('supertest');
const sinon = require('sinon');
const mongoose = require('mongoose');
const winston = require('winston');
const YAML = require('js-yaml');

require('../../app_helper');

const Utils = require('../../api/helpers/utils');
const MinioController = require('../../api/helpers/minio');
const analytics = require('../../api/helpers/analytics');
const createRouter = require('../../api/middleware/swagger-router');
const errorHandler = require('../../api/middleware/errorHandler');

const DOC_ID = '5f4c7d1e2b3a4c5d6e7f8091';
const DEMI_BASE = 'https://demi.test/machine';
const DEMI_URL = `${DEMI_BASE}/documents/${DOC_ID}/download`;
const GATEWAY_KEY = 'gateway-key-for-tests';
const SIGNATURE = 'not-a-real-signature';
const AZURE_LINK = `https://store.blob.core.windows.net/docs/p/a.pdf?se=2026&sig=${SIGNATURE}`;
const NRS_LINK = `https://nrs.test/bucket/p/a.pdf?X-Amz-Signature=${SIGNATURE}`;
const DEMI_BYTES = 'bytes from the link DEMI gave';
const NRS_BYTES = 'bytes from NRS';

const ROUTES = [
  ['/public/document/{docId}/download', 'inline'],
  ['/document/{docId}/download', 'attachment'],
  ['/document/{docId}/fetch/{filename}', 'inline']
];

const file = (body, type) => new Response(body, {
  headers: { 'content-type': type, 'content-length': String(Buffer.byteLength(body)) }
});
const linkAnswer = url => Response.json({ url, expiresIn: 300 });

const notInNrs = () => Object.assign(new Error('Not Found'), { code: 'NotFound' });

// Settles only when the caller's own time limit fires.
const neverAnswers = (url, { signal }) => new Promise((resolve, reject) => {
  signal.addEventListener('abort', () => reject(signal.reason));
});

// Records what reaches a logger's transports, as the console and App Insights see it.
class CaptureTransport extends winston.Transport {
  constructor(records) {
    super({ level: 'debug' });
    this.records = records;
  }

  log(info, callback) {
    this.records.push(info);
    this.emit('recorded');
    callback();
  }
}

describe('document file source', () => {
  const env = {};
  const loggers = [winston.loggers.get('document-file'), winston.loggers.get('default')];
  let app, answers, records, captures, servers, defaultLevel;

  before(() => {
    const spec = YAML.load(fs.readFileSync(path.join(__dirname, '../../api/swagger/swagger.yaml'), 'utf8'));
    app = express();
    app.use('/api', createRouter(spec, [path.join(__dirname, '../../api/controllers')]));
    app.use(errorHandler);
  });

  beforeEach(() => {
    ['DEMI_API_BASE', 'DEMI_APIM_KEY'].forEach(name => { env[name] = process.env[name]; });
    process.env.DEMI_API_BASE = DEMI_BASE;
    process.env.DEMI_APIM_KEY = GATEWAY_KEY;

    servers = [];
    records = [];
    defaultLevel = loggers[1].level;
    loggers[1].level = 'debug';
    captures = loggers.map(logger => {
      const capture = new CaptureTransport(records);
      logger.add(capture);
      return capture;
    });

    answers = {
      'demi.test': () => linkAnswer(AZURE_LINK),
      'store.blob.core.windows.net': () => file(DEMI_BYTES, 'application/pdf'),
      'nrs.test': () => file(NRS_BYTES, 'application/pdf')
    };
    const realFetch = global.fetch;
    sinon.stub(global, 'fetch').callsFake(async (url, init) => {
      const { hostname } = new URL(url);
      return hostname === '127.0.0.1' ? realFetch(url, init) : answers[hostname](url, init);
    });

    storedAs('report.pdf', 'pdf');
    sinon.stub(Utils, 'recordAction').resolves();
    sinon.stub(analytics, 'trackEvent');
    sinon.stub(mongoose, 'model').returns({ findById: async () => ({ save: async () => {} }) });
    sinon.stub(MinioController, 'statObject').resolves({
      size: Buffer.byteLength(NRS_BYTES), metaData: { 'content-type': 'application/pdf' }
    });
    sinon.stub(MinioController, 'getPresignedGETUrl').resolves(NRS_LINK);
  });

  afterEach(() => {
    sinon.restore();
    loggers.forEach((logger, i) => logger.remove(captures[i]));
    loggers[1].level = defaultLevel;
    servers.forEach(server => { server.closeAllConnections(); server.close(); });
    Object.entries(env).forEach(([name, value]) => {
      if (value === undefined) { delete process.env[name]; } else { process.env[name] = value; }
    });
  });

  function storedAs(documentFileName, internalExt) {
    if (Utils.runDataQuery.restore) { Utils.runDataQuery.restore(); }
    sinon.stub(Utils, 'runDataQuery').resolves([{
      _id: new mongoose.Types.ObjectId(DOC_ID), internalURL: 'p/a.pdf', documentFileName, internalExt
    }]);
  }

  const pathOf = (route, filename = 'report.pdf') =>
    `/api${route.replace('{docId}', DOC_ID).replace('{filename}', filename)}`;

  const get = (route, filename) => request(app)
    .get(pathOf(route, filename))
    .buffer(true)
    .parse((res, done) => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => done(null, Buffer.concat(chunks).toString()));
    });

  const events = () => records.filter(r => r['microsoft.custom_event.name'] === 'document-file');

  // DEMI hands out a link to this server, so the read crosses a real socket.
  async function linkTo(handler) {
    const server = http.createServer(handler);
    servers.push(server);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    answers['demi.test'] = () => linkAnswer(`http://127.0.0.1:${server.address().port}/p/a.pdf?sig=${SIGNATURE}`);
    return server;
  }

  ROUTES.forEach(([route, pdfDisposition]) => {
    describe(`GET ${route}`, () => {
      it('sends the bytes of the link DEMI gives and never calls the NRS client', async () => {
        const res = await get(route);

        expect(res.status).to.equal(200);
        expect(res.body).to.equal(DEMI_BYTES);
        expect(global.fetch.firstCall.args[0]).to.equal(DEMI_URL);
        expect(MinioController.statObject.called).to.be.false;
        expect(MinioController.getPresignedGETUrl.called).to.be.false;
      });

      it('sends a PDF from DEMI under its own type, length and name', async () => {
        const res = await get(route);

        expect(res.headers).to.include({
          'content-type': 'application/pdf',
          'content-length': String(DEMI_BYTES.length),
          'content-disposition': `${pdfDisposition};filename="report.pdf"`
        });
      });

      it('sends a zero-byte file from DEMI as an empty 200', async () => {
        answers['store.blob.core.windows.net'] = () => file('', 'application/pdf');

        const res = await get(route);

        expect(res.status).to.equal(200);
        expect(res.headers).to.include({
          'content-type': 'application/pdf',
          'content-length': '0',
          'content-disposition': `${pdfDisposition};filename="report.pdf"`
        });
        expect(events()[0].source).to.equal('azure');
      });

      it('sends a zero-byte file from NRS as an empty 200 when DEMI has no record', async () => {
        answers['demi.test'] = () => new Response('{}', { status: 404 });
        answers['nrs.test'] = () => file('', 'application/pdf');
        MinioController.statObject.resolves({ size: 0, metaData: { 'content-type': 'application/pdf' } });

        const res = await get(route);

        expect(res.status).to.equal(200);
        expect(res.headers['content-length']).to.equal('0');
      });

      it('sends the NRS bytes when DEMI has no record, and logs why', async () => {
        answers['demi.test'] = () => new Response('{}', { status: 404 });

        const res = await get(route);

        expect(res.status).to.equal(200);
        expect(res.body).to.equal(NRS_BYTES);
        expect(events()).to.have.lengthOf(1);
        expect(events()[0]).to.include({ id: DOC_ID, route, source: 'nrs-direct', reason: 'demi-404' });
      });

      it('answers 404 when neither store has the file, and logs which document', async () => {
        answers['demi.test'] = () => new Response('{}', { status: 404 });
        MinioController.statObject.rejects(notInNrs());

        const res = await get(route);

        expect(res.status).to.equal(404);
        expect(events()).to.have.lengthOf(1);
        expect(events()[0]).to.include({
          id: DOC_ID, route, source: 'none', reason: 'not-in-either-store', demiReason: 'demi-404', nrsReason: 'nrs-404'
        });
      });

      it('answers 500 when both reads fail, and logs which document', async () => {
        answers['store.blob.core.windows.net'] = () => new Response('', { status: 403 });
        answers['nrs.test'] = () => new Response('', { status: 503 });

        const res = await get(route);

        expect(res.status).to.equal(500);
        expect(events()).to.have.lengthOf(1);
        expect(events()[0]).to.include({
          id: DOC_ID, route, source: 'none', reason: 'both-reads-failed', demiReason: 'link-403', nrsReason: 'nrs-503'
        });
      });

      it('closes the store connection and logs no error when the reader leaves before DEMI answers', async () => {
        const store = await linkTo((req, res) => {
          res.writeHead(200, { 'content-type': 'application/pdf' });
          res.write('first');
        });
        const demiAnswer = answers['demi.test'];
        const api = http.createServer(app);
        servers.push(api);
        api.listen(0, '127.0.0.1');
        await once(api, 'listening');
        const apiAsked = once(api, 'request');
        const storeAsked = once(store, 'request');
        const reader = http.get({ port: api.address().port, host: '127.0.0.1', path: pathOf(route) });
        reader.on('error', () => {});
        answers['demi.test'] = async () => {
          const [, apiRes] = await apiAsked;
          reader.destroy();
          await once(apiRes, 'close');
          return demiAnswer();
        };

        const [, storeRes] = await storeAsked;
        await once(storeRes, 'close');

        expect(records.filter(r => r.level === 'error')).to.deep.equal([]);
        expect(events()).to.deep.equal([]);
      });

      it('reads NRS and asks nobody when the DEMI key is not set', async () => {
        delete process.env.DEMI_APIM_KEY;

        const res = await get(route);

        expect(res.body).to.equal(NRS_BYTES);
        expect(global.fetch.args.map(([url]) => url)).to.deep.equal([NRS_LINK]);
      });
    });
  });

  // An inline HTML file would run as a page on the API origin.
  [
    ['/public/document/{docId}/download', 'application/octet-stream'],
    ['/document/{docId}/download', 'text/html'],
    ['/document/{docId}/fetch/{filename}', 'application/octet-stream']
  ].forEach(([route, type]) => {
    it(`GET ${route} sends an HTML file from DEMI as an attachment typed ${type}`, async () => {
      storedAs('page.html', 'html');
      answers['store.blob.core.windows.net'] = () => file('<p>hi</p>', 'text/html');

      const res = await get(route, 'page.html');

      expect(res.headers).to.include({
        'content-type': type,
        'content-length': '9',
        'content-disposition': 'attachment;filename="page.html"'
      });
    });
  });

  ROUTES.forEach(([route]) => describe(`GET ${route} falls back to NRS`, () => {
    [
      ['DEMI answers 429', 'demi.test', () => new Response('{}', { status: 429 }), 'demi-429'],
      ['DEMI answers 500', 'demi.test', () => new Response('{}', { status: 500 }), 'demi-500'],
      ['DEMI answers something that is not JSON', 'demi.test', () => new Response('<html>'), 'demi-bad-answer'],
      ['DEMI answers JSON with no link', 'demi.test', () => Response.json({}), 'demi-bad-answer'],
      ['DEMI cannot be reached', 'demi.test', () => Promise.reject(new TypeError('fetch failed')), 'demi-error'],
      ['the link answers 404', 'store.blob.core.windows.net', () => new Response('', { status: 404 }), 'link-404'],
      ['the link cannot be reached', 'store.blob.core.windows.net', () => Promise.reject(new TypeError('fetch failed')), 'link-error']
    ].forEach(([when, host, answer, reason]) => {
      it(`when ${when}, with reason ${reason}`, async () => {
        answers[host] = answer;

        const res = await get(route);

        expect(res.body).to.equal(NRS_BYTES);
        expect(events()[0]).to.include({ source: 'nrs-direct', reason });
      });
    });

    it('when DEMI does not answer within 10 seconds', async () => {
      const realTimeout = AbortSignal.timeout.bind(AbortSignal);
      // The same limit, a thousand times shorter.
      const limits = sinon.stub(AbortSignal, 'timeout').callsFake(ms => realTimeout(ms / 1000));
      answers['demi.test'] = neverAnswers;

      const res = await get(route);

      expect(res.body).to.equal(NRS_BYTES);
      expect(events()[0]).to.include({ source: 'nrs-direct', reason: 'demi-timeout' });
      expect(limits.args).to.deep.equal([[10000]]);
    });

    it('when the link accepts the connection and does not answer within 5 seconds', async () => {
      const server = await linkTo(() => {});
      const clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const answer = get(route).then(res => res);
      await once(server, 'request');
      clock.tick(5000);

      const res = await answer;

      expect(res.body).to.equal(NRS_BYTES);
      expect(events()[0]).to.include({ source: 'nrs-direct', reason: 'link-timeout' });
    });
  }));

  // Only an answer that says "no such file" counts as missing: a store that is down proves nothing.
  [
    ['DEMI is down and NRS lacks the file', () => new Response('{}', { status: 500 }), notInNrs, 'demi-500', 'nrs-404'],
    ['DEMI lacks the file and NRS is down', () => new Response('{}', { status: 404 }), () => new Error('connect ECONNREFUSED'), 'demi-404', 'nrs-error']
  ].forEach(([when, demiAnswer, nrsError, demiReason, nrsReason]) => {
    it(`does not log the file as missing from both stores when ${when}`, async () => {
      answers['demi.test'] = demiAnswer;
      MinioController.statObject.rejects(nrsError());

      await get(ROUTES[0][0]);

      expect(events()[0]).to.include({ source: 'none', reason: 'both-reads-failed', demiReason, nrsReason });
    });
  });

  it('does not cut a download that runs past the limit on the first answer', async () => {
    let finish;
    await linkTo((req, res) => {
      res.writeHead(200, { 'content-type': 'application/pdf', 'content-length': '10' });
      res.write('first');
      finish = () => res.end('later');
    });
    const clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const answer = get(ROUTES[0][0]).then(res => res);
    // The event is logged once the answer has started.
    while (events().length === 0) { await once(captures[0], 'recorded'); }
    clock.tick(60000);
    // An abort reaches the stream on a later turn of the event loop.
    await new Promise(resolve => setImmediate(resolve));
    finish();

    expect((await answer).body).to.equal('firstlater');
  });

  it('ends the answer when the read breaks half-way, and serves the next request', async () => {
    await linkTo((req, res) => {
      res.writeHead(200, { 'content-type': 'application/pdf', 'content-length': '10' });
      res.write('first', () => res.destroy());
    });

    const broken = await get(ROUTES[0][0]).then(() => 'complete', err => err.code);

    expect(broken).to.equal('ECONNRESET');
    answers['demi.test'] = () => linkAnswer(AZURE_LINK);
    expect((await get(ROUTES[0][0])).body).to.equal(DEMI_BYTES);
  });

  it('logs source azure for a link to Azure Blob', async () => {
    await get(ROUTES[0][0]);

    expect(events()).to.have.lengthOf(1);
    expect(events()[0]).to.include({ id: DOC_ID, route: ROUTES[0][0], source: 'azure', reason: '' });
  });

  it('logs source nrs-via-demi for a link to NRS', async () => {
    answers['demi.test'] = () => linkAnswer(NRS_LINK);

    await get(ROUTES[0][0]);

    expect(events()[0]).to.include({ source: 'nrs-via-demi', reason: '' });
  });

  it('writes no signature to any log when both links fail, and answers 500', async () => {
    answers['store.blob.core.windows.net'] = () => new Response('', { status: 403 });
    answers['nrs.test'] = () => new Response('', { status: 403 });

    const res = await get(ROUTES[0][0]);

    expect(res.status).to.equal(500);
    const logged = JSON.stringify(records);
    expect(logged).to.include('nrs.test/bucket/p/a.pdf');
    expect(logged).to.not.include(SIGNATURE);
  });

  it('writes no signature to any log when the file is sent', async () => {
    await get(ROUTES[0][0]);

    expect(events()).to.have.lengthOf(1);
    expect(JSON.stringify(records)).to.not.include(SIGNATURE);
  });
});
