// Test della voce in streaming (Twilio ConversationRelay, VOICE_STREAMING=true).
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');

const AUTH_TOKEN = 'token_di_test';
process.env.TWILIO_AUTH_TOKEN = AUTH_TOKEN;
process.env.TWILIO_VALIDATE_SIGNATURE = 'true';
process.env.RECEPTION_MODE = 'chiusa';
delete process.env.PUBLIC_BASE_URL;
delete process.env.DATABASE_URL;
delete process.env.DEMO_PHONE_NUMBER;

const twilio = require('twilio');
const WebSocket = require('ws');
const { createApp } = require('../server');
const { creaProviderTwilio } = require('../src/provider/twilio');
const http = require('node:http');
const { creaGettone, gettoneValido, voceRelay, MS_PER_CARATTERE, ATTESA_RIPRESA_MS, creaServerRelay } = require('../src/provider/twilio-relay');

function attendi(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

describe('voce in streaming', () => {
  let server;
  let base;
  let provider;
  const risposte = [];

  before(async () => {
    provider = creaProviderTwilio({
      voce: 'Google.it-IT-Chirp3-HD-Aoede',
      validaFirma: true,
      authToken: AUTH_TOKEN,
      relay: { attivo: true, ...voceRelay('Google.it-IT-Chirp3-HD-Aoede'), silenzioMs: 150 },
    });
    const app = createApp({
      provider,
      assistente: { rispondi: async () => risposte.shift() ?? { testo: 'Va bene.', fine: false } },
    });
    server = await new Promise((resolve) => {
      const s = app.listen(0, () => resolve(s));
    });
    provider.collegaWebSocket(server);
    base = `http://localhost:${server.address().port}`;
  });

  after(() => {
    provider.chiudi();
    server.close();
  });

  async function post(path, params) {
    const url = base + path;
    const r = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        'X-Twilio-Signature': twilio.getExpectedTwilioSignature(AUTH_TOKEN, url, params),
      },
      body: new URLSearchParams(params).toString(),
    });
    return r.text();
  }

  // Apre il WebSocket come farebbe Twilio e raccoglie i messaggi ricevuti.
  async function sessione(callSid, gettone) {
    const ws = new WebSocket(`${base.replace('http', 'ws')}/relay`);
    const ricevuti = [];
    const chiusura = new Promise((resolve) => ws.on('close', (codice) => resolve(codice)));
    ws.on('message', (m) => ricevuti.push(JSON.parse(m)));
    await new Promise((resolve) => ws.on('open', resolve));
    ws.send(JSON.stringify({ type: 'setup', callSid, from: '+393331234567', to: '+19343867171', customParameters: { gettone } }));
    return { ws, ricevuti, chiusura, invia: (m) => ws.send(JSON.stringify(m)) };
  }

  const gettoneDa = (twiml) => twiml.match(/name="gettone" value="([^"]+)"/)[1];

  test('la chiamata apre la sessione con il benvenuto, la voce e un gettone', async () => {
    const twiml = await post('/voice', { CallSid: 'CA_relay_1', To: '+19343867171' });
    assert.match(twiml, /<Connect action="\/relay-fine" method="POST"><ConversationRelay url="wss:\/\/localhost:\d+\/relay"/);
    assert.match(twiml, /language="it-IT"/);
    assert.match(twiml, /ttsProvider="Google" voice="it-IT-Chirp3-HD-Aoede"/);
    assert.match(twiml, /welcomeGreeting="Nazareth Residence, sono l'assistente virtuale: le do subito prezzi e disponibilità\. La chiamata viene trascritta/);
    assert.match(twiml, /welcomeGreetingInterruptible="none"/);
    assert.ok(gettoneValido(AUTH_TOKEN, 'CA_relay_1', gettoneDa(twiml)));
    assert.ok(!gettoneValido(AUTH_TOKEN, 'CA_altra', gettoneDa(twiml)));
  });

  test('conversazione: risposta in testo, silenzio, congedo passato al webhook di fine', async () => {
    risposte.push({ testo: 'La colazione è dalle sette e trenta.', fine: false });
    risposte.push({ testo: 'Grazie a lei, arrivederci.', fine: true });
    const twiml = await post('/voice', { CallSid: 'CA_relay_2', To: '+19343867171' });
    const s = await sessione('CA_relay_2', gettoneDa(twiml));

    s.invia({ type: 'prompt', voicePrompt: 'A che ora è la colazione?', lang: 'it-IT', last: true });
    await attendi(80);
    assert.deepEqual(s.ricevuti[0], { type: 'text', token: 'La colazione è dalle sette e trenta.', last: true });

    // Nessuna risposta del cliente: dopo l'attesa arriva "è ancora in linea?".
    await attendi(150 + 'La colazione è dalle sette e trenta.'.length * MS_PER_CARATTERE + 150);
    assert.match(s.ricevuti[1].token, /ancora in linea/);

    s.invia({ type: 'prompt', voicePrompt: 'No grazie, arrivederci', last: true });
    await attendi(80);
    const fine = s.ricevuti.at(-1);
    assert.equal(fine.type, 'end');
    const passaggio = JSON.parse(fine.handoffData);

    // Il saluto lo legge il webhook di fine sessione, per intero, poi riaggancia.
    const chiusura = await post('/relay-fine', { CallSid: 'CA_relay_2', SessionStatus: 'ended', HandoffData: JSON.stringify(passaggio) });
    assert.match(chiusura, /<Say voice="Google.it-IT-Chirp3-HD-Aoede" language="it-IT">Grazie a lei, arrivederci.<\/Say><Hangup\/>/);
    s.ws.close();
  });

  test('interrotto da un "eh": riprende da dove si era fermato', async () => {
    risposte.push({ testo: 'La colazione è dalle sette e trenta, a buffet, nella sala al piano terra.', fine: false });
    const twiml = await post('/voice', { CallSid: 'CA_relay_int', To: '+19343867171' });
    const s = await sessione('CA_relay_int', gettoneDa(twiml));
    s.invia({ type: 'prompt', voicePrompt: 'A che ora è la colazione?', last: true });
    await attendi(80);
    assert.equal(s.ricevuti.length, 1);
    s.invia({ type: 'interrupt', utteranceUntilInterrupt: 'La colazione è', durationUntilInterruptMs: 900 });
    s.invia({ type: 'prompt', voicePrompt: 'Eh.', last: true });
    await attendi(80);
    assert.deepEqual(s.ricevuti[1], { type: 'text', token: 'dalle sette e trenta, a buffet, nella sala al piano terra.', last: true });
    s.ws.close();
  });

  test('interrotto da un rumore senza nessuna frase: riprende dopo una breve attesa', async () => {
    risposte.push({ testo: 'Il parcheggio è gratuito e interno alla struttura.', fine: false });
    const twiml = await post('/voice', { CallSid: 'CA_relay_int2', To: '+19343867171' });
    const s = await sessione('CA_relay_int2', gettoneDa(twiml));
    s.invia({ type: 'prompt', voicePrompt: 'Avete il parcheggio?', last: true });
    await attendi(80);
    s.invia({ type: 'interrupt', utteranceUntilInterrupt: 'Il parcheggio', durationUntilInterruptMs: 600 });
    await attendi(ATTESA_RIPRESA_MS + 150);
    assert.deepEqual(s.ricevuti[1], { type: 'text', token: 'è gratuito e interno alla struttura.', last: true });
    s.ws.close();
  });

  test('interrotto da una domanda vera: niente ripresa, risponde alla domanda', async () => {
    risposte.push({ testo: 'La colazione è dalle sette e trenta, a buffet.', fine: false });
    risposte.push({ testo: 'Sì, il parcheggio è gratuito.', fine: false });
    const twiml = await post('/voice', { CallSid: 'CA_relay_int3', To: '+19343867171' });
    const s = await sessione('CA_relay_int3', gettoneDa(twiml));
    s.invia({ type: 'prompt', voicePrompt: 'A che ora è la colazione?', last: true });
    await attendi(80);
    s.invia({ type: 'interrupt', utteranceUntilInterrupt: 'La colazione', durationUntilInterruptMs: 500 });
    s.invia({ type: 'prompt', voicePrompt: 'E il parcheggio?', last: true });
    await attendi(ATTESA_RIPRESA_MS + 150);
    assert.equal(s.ricevuti.length, 2);
    assert.equal(s.ricevuti[1].token, 'Sì, il parcheggio è gratuito.');
    s.ws.close();
  });

  test('gettone assente, sbagliato o già usato: connessione rifiutata', async () => {
    const falso = await sessione('CA_relay_3', creaGettone('altro-segreto', 'CA_relay_3'));
    assert.equal(await falso.chiusura, 1008);

    const twiml = await post('/voice', { CallSid: 'CA_relay_4', To: '+19343867171' });
    const g = gettoneDa(twiml);
    const primo = await sessione('CA_relay_4', g);
    await attendi(30);
    const secondo = await sessione('CA_relay_4', g);
    assert.equal(await secondo.chiusura, 1008);
    primo.ws.close();
  });

  test('sessione fallita (per esempio voce non valida): si continua con i webhook classici', async () => {
    const twiml = await post('/relay-fine', { CallSid: 'CA_relay_5', SessionStatus: 'failed', ErrorCode: '64101' });
    assert.match(twiml, /<Gather input="speech" language="it-IT" speechTimeout="auto" action="\/handle-speech"/);
  });

  test('conversione della voce di <Say> nel formato di ConversationRelay', () => {
    assert.deepEqual(voceRelay('Google.it-IT-Chirp3-HD-Aoede'), { ttsProvider: 'Google', voice: 'it-IT-Chirp3-HD-Aoede' });
    assert.deepEqual(voceRelay('Polly.Bianca-Neural'), { ttsProvider: 'Amazon', voice: 'Bianca-Neural' });
    assert.deepEqual(voceRelay(undefined), {});
  });
});

describe('senza streaming', () => {
  test('VOICE_STREAMING spento: /voice resta con Say e Gather', async () => {
    const app = createApp({ assistente: { rispondi: async () => ({ testo: 'ok', fine: false }) } });
    const server = await new Promise((resolve) => {
      const s = app.listen(0, () => resolve(s));
    });
    try {
      const url = `http://localhost:${server.address().port}/voice`;
      const params = { CallSid: 'CA_classico' };
      const twiml = await (await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', 'X-Twilio-Signature': twilio.getExpectedTwilioSignature(AUTH_TOKEN, url, params) },
        body: new URLSearchParams(params).toString(),
      })).text();
      assert.doesNotMatch(twiml, /ConversationRelay/);
      assert.match(twiml, /<Gather/);
    } finally {
      server.close();
    }
  });
});

describe('fine della sessione', () => {
  test('il cliente chiude la linea: il centralino riceve "riagganciato"; con un nostro "end" no', async () => {
    const eventi = [];
    const relay = creaServerRelay({
      segreto: AUTH_TOKEN,
      centralino: () => ({
        gestisci: async (e) => {
          eventi.push(e);
          return e.testo === 'ciao' ? [{ tipo: 'parla', testo: 'Arrivederci.' }, { tipo: 'riaggancia' }] : [{ tipo: 'riaggancia' }];
        },
      }),
    });
    const server = http.createServer();
    relay.collega(server);
    await new Promise((r) => server.listen(0, r));
    const url = `ws://localhost:${server.address().port}/relay`;
    const apri = async (callSid) => {
      const ws = new WebSocket(url);
      await new Promise((r) => ws.on('open', r));
      ws.send(JSON.stringify({ type: 'setup', callSid, from: 'sip:+393331234567@203.0.113.5', to: '+19343867171', customParameters: { gettone: creaGettone(AUTH_TOKEN, callSid) } }));
      await attendi(20);
      return ws;
    };
    try {
      (await apri('CA_chiude')).close();
      await attendi(50);
      assert.deepEqual(eventi.filter((e) => e.tipo === 'riagganciato').map((e) => [e.chiamataId, e.numeroChiamante]), [['CA_chiude', 'sip:+393331234567@203.0.113.5']]);

      // Congedo nostro: la sessione finisce con "end", nessun "riagganciato".
      const ws = await apri('CA_congedo');
      ws.send(JSON.stringify({ type: 'prompt', voicePrompt: 'ciao', last: true }));
      await attendi(50);
      ws.close();
      await attendi(50);
      assert.ok(!eventi.some((e) => e.tipo === 'riagganciato' && e.chiamataId === 'CA_congedo'));
    } finally {
      relay.chiudi();
      server.close();
    }
  });
});

describe('risposta in streaming sul WebSocket', () => {
  test('le frasi partono con last:false, il resto chiude con last:true; il congedo attende la voce', async () => {
    const relay = creaServerRelay({
      segreto: AUTH_TOKEN,
      silenzioMs: 60000,
      centralino: () => ({
        gestisci: async (e) => {
          if (e.tipo !== 'parlato') return [{ tipo: 'riaggancia' }];
          e.suFrase('Prima frase.');
          if (e.testo === 'ciao') return [{ tipo: 'parla', testo: 'Prima frase. Arrivederci.', lingua: 'it-IT', giaDetto: 12 }, { tipo: 'riaggancia' }];
          return [{ tipo: 'parla', testo: 'Prima frase. Seconda?', lingua: 'it-IT', giaDetto: 12 }, { tipo: 'ascolta', lingua: 'it-IT', contesto: { motivo: 'continua', tentativo: 1 } }];
        },
      }),
    });
    const server = http.createServer();
    relay.collega(server);
    await new Promise((r) => server.listen(0, r));
    const ws = new WebSocket(`ws://localhost:${server.address().port}/relay`);
    const ricevuti = [];
    ws.on('message', (m) => ricevuti.push(JSON.parse(m)));
    try {
      await new Promise((r) => ws.on('open', r));
      ws.send(JSON.stringify({ type: 'setup', callSid: 'CA_stream', from: '+393331234567', customParameters: { gettone: creaGettone(AUTH_TOKEN, 'CA_stream') } }));
      await attendi(20);
      ws.send(JSON.stringify({ type: 'prompt', voicePrompt: 'orari', last: true }));
      await attendi(50);
      assert.deepEqual(ricevuti, [
        { type: 'text', token: 'Prima frase. ', last: false },
        { type: 'text', token: 'Seconda?', last: true },
      ]);

      ricevuti.length = 0;
      ws.send(JSON.stringify({ type: 'prompt', voicePrompt: 'ciao', last: true }));
      await attendi(50);
      // Subito la voce, la chiusura solo dopo il tempo di lettura della parte già detta.
      assert.deepEqual(ricevuti.slice(0, 2), [
        { type: 'text', token: 'Prima frase. ', last: false },
        { type: 'text', token: '', last: true },
      ]);
      assert.ok(!ricevuti.some((m) => m.type === 'end'));
      await attendi(12 * MS_PER_CARATTERE + 100);
      const fine = ricevuti.find((m) => m.type === 'end');
      assert.deepEqual(JSON.parse(fine.handoffData).azioni, [{ tipo: 'parla', testo: 'Arrivederci.', lingua: 'it-IT' }, { tipo: 'riaggancia' }]);
    } finally {
      ws.close();
      relay.chiudi();
      server.close();
    }
  });
});
