// Con ELEVENLABS_SIP_URI impostata, /voice passa la chiamata all'agente ElevenLabs via SIP.
const { test, after } = require('node:test');
const assert = require('node:assert/strict');

process.env.TWILIO_VALIDATE_SIGNATURE = 'false';
process.env.RECEPTION_MODE = 'chiusa';
process.env.ELEVENLABS_SIP_URI = 'sip:+3907611564612@sip.rtc.elevenlabs.io;transport=tcp';

const { createApp } = require('../server');

const app = createApp({ assistente: { rispondi: async () => ({ testo: 'Risposta.', fine: false }) } });
let server;
after(() => server?.close());

test('/voice con l\'agente esterno configurato: Dial SIP verso ElevenLabs', async () => {
  await new Promise((resolve) => { server = app.listen(0, resolve); });
  const res = await fetch(`http://localhost:${server.address().port}/voice`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ CallSid: 'CA0123456789abcdef0123456789abcdef', From: 'sip:+393331234567@65.21.237.152', To: 'sip:bot@nazareth-bot.sip.twilio.com' }).toString(),
  });
  const body = await res.text();
  assert.equal(res.status, 200);
  assert.match(body, /<Dial action="\/agente-esterno-status\?motivo=chiusa" method="POST" timeout="15" answerOnBridge="true"><Sip>sip:\+3907611564612@sip\.rtc\.elevenlabs\.io;transport=tcp\?x-chiamata=CA0123456789abcdef0123456789abcdef<\/Sip><\/Dial>/);
  assert.doesNotMatch(body, /<Say/);
});

test('un valore non valido lascia spento l\'agente esterno', async () => {
  process.env.ELEVENLABS_SIP_URI = 'https://non-sip.example';
  const app2 = createApp({ assistente: { rispondi: async () => ({ testo: 'Risposta.', fine: false }) } });
  const s = await new Promise((resolve) => { const srv = app2.listen(0, () => resolve(srv)); });
  try {
    const res = await fetch(`http://localhost:${s.address().port}/voice`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ CallSid: 'CA_el2' }).toString(),
    });
    const body = await res.text();
    assert.doesNotMatch(body, /<Sip>/);
    assert.match(body, /<Say/);
  } finally {
    s.close();
  }
});
