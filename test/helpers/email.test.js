const { expect } = require('chai');
const sinon = require('sinon');
const defaultLog = require('winston').loggers.get('default');

const Email = require('../../api/helpers/email');

describe('sendCACWelcomeEmail', () => {
  let fetchStub;

  beforeEach(() => {
    fetchStub = sinon.stub(global, 'fetch');
    fetchStub.onFirstCall().resolves({ ok: true, json: async () => ({ access_token: 'token' }) });
    fetchStub.onSecondCall().resolves({ ok: true, status: 201 });
    sinon.stub(defaultLog, 'info');
    sinon.stub(defaultLog, 'error');
  });

  afterEach(() => sinon.restore());

  async function sentTemplate() {
    await Email.sendCACWelcomeEmail('Site C', 'member@example.com');
    expect(fetchStub.callCount).to.equal(2);
    return JSON.parse(fetchStub.secondCall.args[1].body);
  }

  it('gives the support address for leaving the committee, with no unsubscribe link', async () => {
    const { body } = await sentTemplate();

    expect(body).to.include('EAO.EPICsystem@gov.bc.ca');
    expect(body).to.not.include('cac-unsubscribe');
  });

  it('sends to the member and fills every placeholder in subject and body', async () => {
    const { subject, body, contexts } = await sentTemplate();
    const placeholders = [...`${subject}${body}`.matchAll(/{{\s*(\w+)\s*}}/g)].map(m => m[1]);

    expect(contexts).to.have.length(1);
    expect(contexts[0].to).to.deep.equal(['member@example.com']);
    expect(placeholders).to.not.be.empty;
    placeholders.forEach(name => expect(contexts[0].context, name).to.have.property(name));
  });
});
