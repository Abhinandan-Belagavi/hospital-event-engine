/*
 * Local SMTP sink for isolated performance testing.
 * Accepts any credentials, never relays, and never prints message bodies.
 * Optional simulated network latency: SMTP_SINK_DELAY_MS (default 0).
 * Prints one line per accepted message with recipient count and byte size.
 */
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');

const port = Number(process.env.SMTP_SINK_PORT || process.env.SMTP_PORT || 2525);
const delayMs = Number(process.env.SMTP_SINK_DELAY_MS || 0);
const mailFile = process.env.SMTP_SINK_MAIL_FILE || path.join(os.tmpdir(), 'qa-mail.jsonl');

const server = net.createServer(socket => {
  let buffer = '';
  let dataMode = false;
  let recipients = 0;
  let recipientAddresses = [];
  let bytes = 0;
  let authStage = 0;

  socket.setEncoding('utf8');
  socket.write('220 localhost ESMTP performance-sink\r\n');

  const respond = line => socket.write(`${line}\r\n`);

  socket.on('data', async chunk => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf('\r\n')) !== -1) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 2);

      if (dataMode) {
        if (line === '.') {
          dataMode = false;
          await new Promise(resolve => setTimeout(resolve, delayMs));
          console.log(`[smtp-sink] accepted message recipients=${recipients} bytes=${bytes}`);
          if (recipientAddresses.length) {
            const lines = recipientAddresses.map(address => JSON.stringify({
              to: address, bytes, acceptedAt: new Date().toISOString()
            })).join('\n');
            fs.appendFile(mailFile, `${lines}\n`, () => {});
          }
          recipients = 0;
          recipientAddresses = [];
          bytes = 0;
          respond('250 2.0.0 OK');
        } else {
          bytes += Buffer.byteLength(line, 'utf8');
        }
        continue;
      }

      if (authStage === 1) { authStage = 2; respond('334 UGFzc3dvcmQ6'); continue; }
      if (authStage === 2) { authStage = 0; respond('235 2.7.0 Authentication successful'); continue; }

      const upper = line.toUpperCase();
      if (upper.startsWith('EHLO')) {
        respond('250-localhost');
        respond('250-AUTH PLAIN LOGIN');
        respond('250-8BITMIME');
        respond('250 OK');
      } else if (upper.startsWith('HELO')) {
        respond('250 localhost');
      } else if (upper.startsWith('AUTH PLAIN')) {
        respond('235 2.7.0 Authentication successful');
      } else if (upper.startsWith('AUTH LOGIN')) {
        authStage = 1;
        respond('334 VXNlcm5hbWU6');
      } else if (upper.startsWith('MAIL FROM')) {
        recipients = 0;
        recipientAddresses = [];
        respond('250 2.1.0 OK');
      } else if (upper.startsWith('RCPT TO')) {
        recipients += 1;
        const match = line.match(/<([^>]+)>/);
        if (match) recipientAddresses.push(match[1]);
        respond('250 2.1.5 OK');
      } else if (upper.startsWith('DATA')) {
        dataMode = true;
        bytes = 0;
        respond('354 End data with <CR><LF>.<CR><LF>');
      } else if (upper.startsWith('RSET') || upper.startsWith('NOOP')) {
        respond('250 2.0.0 OK');
      } else if (upper.startsWith('QUIT')) {
        respond('221 2.0.0 Bye');
        socket.end();
      } else {
        respond('250 2.0.0 OK');
      }
    }
  });

  socket.on('error', () => {});
});

server.listen(port, '127.0.0.1', () => {
  console.log(`[smtp-sink] listening on 127.0.0.1:${port} delay=${delayMs}ms`);
});
