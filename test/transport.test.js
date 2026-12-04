const test = require('node:test');
const assert = require('node:assert/strict');
const { xml } = require('@xmpp/client');
const makeClient = require('..');

test('waits for the advertised Bosch session before presence and requests', async t => {
  const client = makeClient({ serialNumber: '123', accessKey: 'key', password: 'pass' });
  const transport = client.client;
  const ns = 'urn:ietf:params:xml:ns:xmpp-session';
  let accept;
  const session = t.mock.method(transport.iqCaller, 'set', () => new Promise(resolve => { accept = resolve; }));
  const presence = t.mock.method(transport, 'send', async () => {});
  const send = t.mock.method(client, 'queueMessage', async () => 'reply');
  t.mock.method(transport, 'start', async () => {
    transport.emit('element', xml('stream:features', { 'xmlns:stream': 'http://etherx.jabber.org/streams' }, xml('session', { xmlns: ns })));
    transport.emit('online', 'bound');
    return 'bound';
  });
  t.mock.method(transport, 'stop', async () => {});
  t.after(() => client.end());
  const online = client.connect();
  const reply = client.send('request');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(session.mock.calls[0].arguments[0].attrs.xmlns, ns);
  assert.equal(session.mock.calls[0].arguments[1], client.opts.host);
  assert.equal(presence.mock.callCount(), 0);
  assert.equal(send.mock.callCount(), 0);
  accept();
  assert.deepEqual(await online, { jid: 'bound' });
  assert.equal(await reply, 'reply');
  assert.equal(presence.mock.callCount(), 1);
});

test('a session sends presence, ignores misaddressed replies and reads its response', async t => {
  const client = makeClient({ serialNumber: '123', accessKey: 'key', password: 'pass' });
  const address = client.opts.jid + '/example';
  const transport = client.client;
  const presence = t.mock.method(transport, 'send', async () => {});
  t.mock.method(transport, 'start', async () => {
    transport.emit('online', address);
    return address;
  });
  t.mock.method(transport, 'stop', async () => {});
  t.after(() => client.end());
  assert.deepEqual(await client.connect(), { jid: address });
  assert.equal(presence.mock.calls[0].arguments[0].toString(), '<presence/>');
  t.mock.method(transport, 'write', async () => {
    transport.emit('stanza', xml('message', { type: 'error', to: 'someone-else' }));
    const body = 'HTTP/1.1 200 OK\nContent-Type: application/json\n\nh93dNgBXSd6iPgfJdVhL4Q==';
    transport.emit('stanza', xml('message', { type: 'chat', to: address }, xml('body', {}, body)));
  });
  assert.deepEqual(await client.get('/test'), { value: 20 });
  transport.write = async () => { throw new Error('socket closed'); };
  await assert.rejects(client.get('/test'), /socket closed/);
});
