const Promise    = require('bluebird');
const Queue      = require('promise-queue'); Queue.configure(Promise);
const debug      = require('debug')('nefit-easy-core');
const rawDebug   = require('debug')('nefit-easy-core:raw');
const HTTPParser = require('http-string-parser');
const { client, xml } = require('@xmpp/client');
const Encryption = require('./encryption');
const SESSION_NS = 'urn:ietf:params:xml:ns:xmpp-session';

// Default options for XMPP
const DEFAULT_OPTIONS = {
  host           : 'wa2-mz36-qrmzh6.bosch.de',
  saslMechanism  : 'SCRAM-SHA-1',
  pingInterval   : 30 * 1000,
  maxRetries     : 15,
  retryTimeout   : 2000,
};

// Various prefixes used by Bosch.
const ACCESSKEY_PREFIX   = 'Ct7ZR03b_';
const RRC_CONTACT_PREFIX = 'rrccontact_';
const RRC_GATEWAY_PREFIX = 'rrcgateway_';

class NefitEasyClient {
  constructor(opts) {
    // Merge options with defaults.
    this.opts = Object.assign({}, DEFAULT_OPTIONS, opts);

    // Generate some commonly used properties.
    const suffix  = this.opts.serialNumber + '@' + this.opts.host;
    this.opts.jid = this.opts._from = RRC_CONTACT_PREFIX + suffix;
    this.opts._to = RRC_GATEWAY_PREFIX + suffix;

    // Queue that holds pending requests. This allows us to limit the number of
    // concurrent requests to 1, which is a requirement imposed by the backend.
    this.queue = new Queue(1, Infinity);

    // Initialize crypto stuff
    this.encryption = Encryption(this.opts.serialNumber, this.opts.accessKey, this.opts.password);

    // Create XMPP client.
    const username = RRC_CONTACT_PREFIX + this.opts.serialNumber;
    this.client = client({
      service: 'xmpp://' + this.opts.host + ':5222',
      domain: this.opts.host,
      username,
      credentials: (authenticate, mechanisms) => {
        if (!mechanisms.includes(this.opts.saslMechanism)) throw Error('Unsupported XMPP authentication mechanism');
        return authenticate({ username, password: ACCESSKEY_PREFIX + this.opts.accessKey }, this.opts.saslMechanism);
      },
    });
    this.client.on('error', err => debug('connection error', err));
    this.client.on('element', element => {
      if (element.is('features', 'http://etherx.jabber.org/streams')) {
        this.sessionAdvertised = Boolean(element.getChild('session', SESSION_NS));
      }
    });
    this.client.on('online', address => {
      this.jid = address.toString();
      this.client.socket?.setKeepAlive?.(true, 10000);
      // Some Bosch servers bind the resource before enabling thermostat traffic.
      const session = this.sessionAdvertised
        ? this.client.iqCaller.set(xml('session', { xmlns: SESSION_NS }), this.opts.host)
        : undefined;
      this.sessionReady = Promise.resolve(session).then(() => this.ping());
      this.sessionReady.catch(err => debug('session negotiation failed', err));
    });
    this.client.on('disconnect', () => clearTimeout(this.pingTimer));

    // Pending GET requests.
    this.pending = {};
  }

  ping() {
    clearTimeout(this.pingTimer);
    this.client.send(xml('presence')).catch(err => debug('presence error', err));
    this.pingTimer = setTimeout(() => this.ping(), this.opts.pingInterval).unref();
  }

  connect() {
    if (!this.connectionPromise) {
      this.connectionPromise = Promise.resolve(this.client.start()).then(async jid => {
        await this.sessionReady;
        return { jid };
      }).catch(err => {
        this.connectionPromise = null;
        throw err;
      });
    }
    return this.connectionPromise;
  }

  end() {
    clearTimeout(this.pingTimer);
    this.connectionPromise = null;
    return this.client.stop();
  }

  on() {
    return this.client.on.apply(this.client, arguments);
  }

  queueMessage(message) {
    // Queue the request
    return this.queue.add(() => {
      // Send the message.
      debug('sending message'); rawDebug(message);

      // Return a new promise that gets resolved once the response has been
      // received (or rejected).
      return new Promise((resolve, reject) => {
        const removeListeners = () => {
          clearTimeout(timer);
          this.client.removeListener('stanza', stanzaHandler);
          this.client.removeListener('error',  errorHandler);
        };

        // Start timer for request timeouts.
        const timer = setTimeout(() => {
          removeListeners();
          return reject(Error('REQUEST_TIMEOUT'));
        }, this.opts.retryTimeout);

        // Handler for incoming stanza messages.
        const stanzaHandler = stanza => {
          // Process stanza.
          debug('received stanza of type "%s"', stanza.name); rawDebug(stanza.toString());

          if (stanza.is('message')) {
            // Meant for us?
            const to = stanza.attrs.to;
            if (to !== this.jid) {
              debug('..stanza addressed to %s, not to us.', to);
              return;
            }

            // Clear listeners.
            removeListeners();

            // Determine course of action based on stanza type.
            switch (stanza.attrs.type) {
              case 'error':
                const error = Error('ERROR_RESPONSE');
                error.data = stanza;
                return reject(error);

              case 'chat':
                // Parse the response as if it were an HTTP response, and resolve it.
                return resolve(HTTPParser.parseResponse(stanza.getChild('body').getText().replace(/\n/g, '\r\n')));

              default:
                // Else, return the full stanza.
                return resolve(stanza);
            }
          }
        };

        // Error handler.
        const errorHandler = e => {
          // Clear listeners.
          removeListeners();

          // Reject the request promise.
          return reject(e);
        };

        // Listen to the relevant client events.
        this.client.on('stanza', stanzaHandler);
        this.client.on('error',  errorHandler);
        this.client.write(message).catch(errorHandler);
      });
    });
  }

  send(message, retries) {
    retries = retries || 0;
    debug('queuing request (retries = %s)', retries);
    return Promise.resolve(this.sessionReady).then(() => this.queueMessage(message)).catch(e => {
      if (e.message !== 'REQUEST_TIMEOUT')  throw e;
      if (retries++ > this.opts.maxRetries) throw Error('MAX_RETRIES_REACHED');
      debug('message timed out, retrying...');
      return this.send(message, retries);
    });
  }

  buildMessage(body) {
    return xml('message', { from: this.opts._from, to: this.opts._to }, xml('body', {}, body))
      .toString().replace(/\r/g, '&#13;\n');
  }

  get(uri, retries) {
    const message = this.buildMessage(`GET ${ uri } HTTP/1.1\rUser-Agent: NefitEasy\r\r`);
    retries       = retries || 0;

    debug('preparing message: %s (retries = %s)', uri, retries);

    if (!(uri in this.pending)) {
      this.pending[uri] = this.send(message).then(response => {
        if (response.statusCode !== '200') {
          const error = Error('INVALID_RESPONSE');
          error.response = response;
          throw error;
        }

        // Decrypt message body and remove any padding.
        let decrypted = this.decrypt(response.body).replace(/\0*$/g, '');

        // Parse JSON responses.
        if (response.headers && response.headers['Content-Type'] === 'application/json') {
          try {
            decrypted = JSON.parse(decrypted);
          } catch(e) {
            throw Error('POSSIBLE_INVALID_PASSWORD');
          }
        }
        return decrypted;
      }).finally(() => {
        debug('cleaning up for %s', uri);
        delete this.pending[uri];
      });
    }
    return this.pending[uri];
  }

  put(uri, data) {
    // Encrypt the data.
    const encrypted = this.encrypt(typeof data === 'string' ? data : JSON.stringify(data));

    // Build the message.
    const message = this.buildMessage([
      `PUT ${ uri } HTTP/1.1`,
      `Content-Type: application/json`,
      `Content-Length: ${ encrypted.length }`,
      `User-Agent: NefitEasy`,
      '',
      encrypted
    ].join('\r'));

    // Send it.
    return this.send(message).then(response => {
      if (Number(response.statusCode || 500) >= 300) {
        const error = Error('INVALID_RESPONSE');
        error.response = response;
        throw error;
      }
      return response.body || { status : 'ok' };
    });
  }

  encrypt(data, type) {
    return this.encryption.encrypt(data, type);
  }

  decrypt(data, type) {
    return this.encryption.decrypt(data, type);
  }

}

module.exports = opts => new NefitEasyClient(opts);
module.exports.NefitEasyClient = NefitEasyClient;
