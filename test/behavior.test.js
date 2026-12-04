const test = require('node:test');
const assert = require('node:assert/strict');
const client = require('..')({ serialNumber: '123', accessKey: 'key', password: 'pass', host: 'example.test' });
const ciphertext = 'h93dNgBXSd6iPgfJdVhL4Q==';

test('GET preserves Bosch wire framing and decodes encrypted JSON', async () => {
  client.send = async message => {
    assert.equal(message.toString(), '<message from="rrccontact_123@example.test" to="rrcgateway_123@example.test"><body>GET /test HTTP/1.1&#13;\nUser-Agent: NefitEasy&#13;\n&#13;\n</body></message>');
    return { statusCode: '200', headers: { 'Content-Type': 'application/json' }, body: ciphertext };
  };
  assert.deepEqual(await client.get('/test'), { value: 20 });
});

test('PUT encrypts the payload and accepts an empty success response', async () => {
  client.send = async message => {
    assert.ok(message.toString().includes('PUT /test HTTP/1.1'));
    assert.ok(message.toString().includes('Content-Length: 24'));
    assert.ok(message.toString().includes(ciphertext));
    return { statusCode: '204' };
  };
  assert.deepEqual(await client.put('/test', { value: 20 }), { status: 'ok' });
});
