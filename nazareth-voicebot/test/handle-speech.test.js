// Test di /handle-speech con Claude simulato: nessuna chiamata reale all'API.
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');

const AUTH_TOKEN = 'token_di_test';
process.env.TWILIO_AUTH_TOKEN = AUTH_TOKEN;
process.env.TWILIO_VALIDATE_SIGNATURE = 'true';
delete process.env.PUBLIC_BASE_URL;
process.env.RECEPTION_MODE = 'chiusa';

const twilio = require('twilio');
const Anthropic = require('@anthropic-ai/sdk');
const { createApp, isReceptionChiusa, MESSAGGIO_RIPIEGO } = require('../server');
const { creaAssistente, SYSTEM_PROMPT, SYSTEM_PROMPT_SENZA_RICHIAMATA, DEFAULT_MODEL, testoSistema } = require('../src/claude');
const { creaConversationStore } = require('../src/conversation-store');
const { knowledgeBase } = require('../src/knowledge-base');

// Finto client Anthropic: registra le richieste e risponde con `comportamento`.
function creaClientFinto(comportamento) {
  const richieste = [];
  return {
    richieste,
    messages: {
      create(params, options) {
        richieste.push({ params: structuredClone(params), options });
        return comportamento(params, options);
      },
    },
  };
}

function rispostaTesto(text, stop_reason = 'end_turn') {
  return Promise.resolve({ content: [{ type: 'text', text }], stop_reason });
}

let server;
let baseUrl;
let clientCorrente;
const conversazioni = creaConversationStore();

before(async () => {
  const assistente = creaAssistente({
    client: { messages: { create: (...args) => clientCorrente.messages.create(...args) } },
    timeoutMs: 200,
  });
  const app = createApp({ assistente, conversazioni });
  await new Promise((resolve) => {
    server = app.listen(0, resolve);
  });
  baseUrl = `http://localhost:${server.address().port}`;
});

after(() => server.close());

// Richiesta firmata come farebbe Twilio.
async function postTwilio(path, params, { firma = 'valida' } = {}) {
  const headers = { 'content-type': 'application/x-www-form-urlencoded' };
  if (firma === 'valida') {
    headers['X-Twilio-Signature'] = twilio.getExpectedTwilioSignature(AUTH_TOKEN, baseUrl + path, params);
  } else if (firma === 'errata') {
    headers['X-Twilio-Signature'] = 'firma-non-valida';
  }
  const res = await fetch(baseUrl + path, {
    method: 'POST',
    headers,
    body: new URLSearchParams(params).toString(),
  });
  return { status: res.status, body: await res.text() };
}

describe('POST /handle-speech', () => {
  test('domanda nota: risponde e continua ad ascoltare, con storico multi-turno', async () => {
    clientCorrente = creaClientFinto(() =>
      rispostaTesto('Sì, il parcheggio privato è **gratuito** ed è all\'interno della struttura. 🚗')
    );
    const r1 = await postTwilio('/handle-speech', { CallSid: 'CA_nota', SpeechResult: 'Avete il parcheggio?' });

    assert.equal(r1.status, 200);
    assert.match(r1.body, /<Say voice="Polly.Bianca-Neural" language="it-IT">Sì, il parcheggio privato è gratuito ed è all'interno della struttura.<\/Say>/);
    assert.match(r1.body, /<Gather input="speech" language="it-IT" speechTimeout="auto" action="\/handle-speech" method="POST"\/>/);
    assert.match(r1.body, /<Redirect method="POST">\/assistente\?motivo=continua&amp;tentativo=1<\/Redirect>/);
    assert.doesNotMatch(r1.body, /Hangup/);

    const [{ params, options }] = clientCorrente.richieste;
    assert.equal(params.model, DEFAULT_MODEL);
    // Senza SMTP il prompt non contiene la richiamata.
    assert.ok(testoSistema(params.system).startsWith(SYSTEM_PROMPT_SENZA_RICHIAMATA));
    assert.match(testoSistema(params.system), /<dati_chiamata>\nOggi è \S+ \d+ \S+ \d{4} \(\d{4}-\d{2}-\d{2}\)/);
    assert.doesNotMatch(testoSistema(params.system).split("<dati_chiamata>")[1], /Numero da cui chiama/);
    assert.ok(params.max_tokens <= 300);
    assert.deepEqual(params.messages, [{ role: 'user', content: 'Avete il parcheggio?' }]);
    assert.equal(options.maxRetries, 0);

    // Secondo turno: lo storico della stessa chiamata viene reinviato.
    clientCorrente = creaClientFinto(() => rispostaTesto('La colazione a buffet è servita dalle sette e trenta alle dieci.'));
    await postTwilio('/handle-speech', { CallSid: 'CA_nota', SpeechResult: 'E la colazione?' });
    assert.deepEqual(clientCorrente.richieste[0].params.messages, [
      { role: 'user', content: 'Avete il parcheggio?' },
      { role: 'assistant', content: 'Sì, il parcheggio privato è gratuito ed è all\'interno della struttura.' },
      { role: 'user', content: 'E la colazione?' },
    ]);
  });

  test('domanda non nota: il prompt vieta di inventare e la risposta rimanda ai contatti', async () => {
    assert.match(SYSTEM_PROMPT, /Usa SOLO le informazioni della base di conoscenza/);
    const nonNote = SYSTEM_PROMPT.split('## Informazioni NON disponibili')[1];
    assert.ok(nonNote, 'la sezione delle informazioni non note deve esserci');
    assert.match(nonNote, /prezzi/);
    assert.match(nonNote, /disponibilità/);
    assert.doesNotMatch(nonNote, /tassa di soggiorno|check-in|cancellazione/);

    const risposta = 'Mi dispiace, non ho informazioni sui prezzi. Può scriverci su WhatsApp al tre quattro otto, nove zero cinque, quattro sette due tre.';
    clientCorrente = creaClientFinto(() => rispostaTesto(risposta));
    const r = await postTwilio('/handle-speech', { CallSid: 'CA_non_nota', SpeechResult: 'Quanto costa una doppia?' });

    assert.equal(r.status, 200);
    assert.ok(r.body.includes(risposta));
    assert.match(r.body, /<Gather /);
  });

  test('saluto finale: congedo e Hangup, storico eliminato', async () => {
    clientCorrente = creaClientFinto(() => rispostaTesto('Grazie a lei per aver chiamato, arrivederci. [FINE]'));
    const r = await postTwilio('/handle-speech', { CallSid: 'CA_saluto', SpeechResult: 'No grazie, arrivederci' });

    assert.equal(r.status, 200);
    assert.match(r.body, /<Say [^>]*>Grazie a lei per aver chiamato, arrivederci.<\/Say><Hangup\/>/);
    assert.doesNotMatch(r.body, /FINE|<Gather/);
    assert.deepEqual(conversazioni.storico('CA_saluto'), []);
  });

  test('timeout di Claude: messaggio di ripiego con i contatti e chiusura', async () => {
    clientCorrente = creaClientFinto(() => new Promise(() => {}));
    const inizio = Date.now();
    const r = await postTwilio('/handle-speech', { CallSid: 'CA_timeout', SpeechResult: 'C\'è il wifi?' });

    assert.ok(Date.now() - inizio < 2000, 'deve rispondere subito dopo il timeout');
    assert.equal(r.status, 200);
    assert.ok(r.body.includes(MESSAGGIO_RIPIEGO));
    assert.match(r.body, /WhatsApp.*email/);
    assert.match(r.body, /<Hangup\/>/);
    assert.ok(clientCorrente.richieste[0].options.signal.aborted, 'la richiesta viene annullata');
  });

  test('errore API: messaggio di ripiego, mai un errore HTTP a Twilio', async () => {
    clientCorrente = creaClientFinto(() =>
      Promise.reject(new Anthropic.InternalServerError(500, undefined, 'errore simulato', new Headers()))
    );
    const r = await postTwilio('/handle-speech', { CallSid: 'CA_errore', SpeechResult: 'A che ora è la colazione?' });

    assert.equal(r.status, 200);
    assert.ok(r.body.includes(MESSAGGIO_RIPIEGO));
    assert.match(r.body, /<Hangup\/>/);
  });

  test('assistente che non risponde mai: il limite del server interviene comunque', async () => {
    const assistenteBloccato = { rispondi: () => new Promise(() => {}) };
    const app = createApp({ assistente: assistenteBloccato, conversazioni: creaConversationStore(), limiteRispostaMs: 150 });
    const altroServer = await new Promise((resolve) => {
      const s = app.listen(0, () => resolve(s));
    });
    try {
      const url = `http://localhost:${altroServer.address().port}/handle-speech`;
      const params = { CallSid: 'CA_bloccato', SpeechResult: 'domanda' };
      const inizio = Date.now();
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          'X-Twilio-Signature': twilio.getExpectedTwilioSignature(AUTH_TOKEN, url, params),
        },
        body: new URLSearchParams(params).toString(),
      });
      const body = await res.text();

      assert.ok(Date.now() - inizio < 2000);
      assert.equal(res.status, 200);
      assert.ok(body.includes(MESSAGGIO_RIPIEGO));
      assert.match(body, /<Hangup\/><\/Response>$/);
    } finally {
      altroServer.close();
    }
  });

  test('messaggio di ripiego breve, con contatti e saluto finale', () => {
    assert.ok(MESSAGGIO_RIPIEGO.split(/\s+/).length <= 35, 'massimo 35 parole');
    assert.match(MESSAGGIO_RIPIEGO, /WhatsApp.*email.*arrivederci\.$/);
  });

  test('il prompt impone un saluto esplicito nel congedo', () => {
    assert.match(SYSTEM_PROMPT, /congedalo in una frase che contenga sempre un saluto esplicito/);
  });

  test('rifiuto del modello (refusal): messaggio di ripiego', async () => {
    clientCorrente = creaClientFinto(() => rispostaTesto('', 'refusal'));
    const r = await postTwilio('/handle-speech', { CallSid: 'CA_refusal', SpeechResult: 'domanda' });
    assert.ok(r.body.includes(MESSAGGIO_RIPIEGO));
  });

  test('parlato vuoto: nuova richiesta senza chiamare Claude', async () => {
    clientCorrente = creaClientFinto(() => rispostaTesto('non deve essere chiamato'));
    const r = await postTwilio('/handle-speech', { CallSid: 'CA_vuoto', SpeechResult: '' });

    assert.match(r.body, /È ancora in linea\?/);
    assert.equal(clientCorrente.richieste.length, 0);
  });

  test('limite di turni: congedo con i contatti', async () => {
    const storico = [];
    for (let i = 0; i < 10; i += 1) {
      storico.push({ role: 'user', content: `domanda ${i}` }, { role: 'assistant', content: `risposta ${i}` });
    }
    conversazioni.salva('CA_limite', storico);
    clientCorrente = creaClientFinto(() => rispostaTesto('non deve essere chiamato'));

    const r = await postTwilio('/handle-speech', { CallSid: 'CA_limite', SpeechResult: 'altra domanda' });
    assert.match(r.body, /Per altre informazioni ci scriva su WhatsApp.*arrivederci\.<\/Say><Hangup\/>/);
    assert.equal(clientCorrente.richieste.length, 0);
  });

  test('firma Twilio obbligatoria: senza firma 400, firma errata 403, Claude non chiamato', async () => {
    clientCorrente = creaClientFinto(() => rispostaTesto('non deve essere chiamato'));
    const params = { CallSid: 'CA_firma', SpeechResult: 'ciao' };

    assert.equal((await postTwilio('/handle-speech', params, { firma: 'assente' })).status, 400);
    assert.equal((await postTwilio('/handle-speech', params, { firma: 'errata' })).status, 403);
    for (const path of ['/voice', '/dial-status', '/assistente']) {
      assert.equal((await postTwilio(path, params, { firma: 'errata' })).status, 403, path);
    }
    assert.equal(clientCorrente.richieste.length, 0);
  });
});

describe('accoglienza e regole', () => {
  test('/voice a reception chiusa: prima il servizio, poi dichiarazione di assistente virtuale e avviso di trascrizione', async () => {
    const r = await postTwilio('/voice', { CallSid: 'CA_voice' });
    assert.equal(r.status, 200);
    assert.match(r.body, /<Say [^>]*>Nazareth Residence, sono l'assistente virtuale: le do subito prezzi e disponibilità\. La chiamata viene trascritta\. Mi dica\.<\/Say>/);
    // Niente frasi da segreteria telefonica.
    assert.doesNotMatch(r.body, /reception ora è chiusa/);
    assert.match(r.body, /<Gather input="speech" language="it-IT"/);
  });

  test('/dial-status: reception non disponibile passa all\'assistente, chiamata conclusa chiude', async () => {
    const occupata = await postTwilio('/dial-status', { CallSid: 'CA_dial', DialCallStatus: 'no-answer' });
    assert.match(occupata.body, /Nazareth Residence, la reception è occupata: sono l'assistente virtuale e la chiamata viene trascritta\./);
    const conclusa = await postTwilio('/dial-status', { CallSid: 'CA_dial', DialCallStatus: 'completed' });
    assert.match(conclusa.body, /<Response><Hangup\/><\/Response>/);
  });

  test('RECEPTION_MODE forza la modalità, auto segue l\'orario di Roma', () => {
    const mezzogiorno = new Date('2026-07-15T10:00:00Z');
    assert.equal(isReceptionChiusa(mezzogiorno, 'chiusa'), true);
    assert.equal(isReceptionChiusa(new Date('2026-07-15T22:00:00Z'), 'aperta'), false);
    assert.equal(isReceptionChiusa(mezzogiorno, 'auto'), false);
    assert.equal(isReceptionChiusa(new Date('2026-07-15T18:00:00Z'), 'auto'), true);
  });

  test('il prompt contiene le regole su prenotazioni, self check-in, operatore e frasi incomprensibili', () => {
    assert.match(SYSTEM_PROMPT, /Non dire mai che una prenotazione è fatta o confermata e non bloccare camere/);
    assert.match(SYSTEM_PROMPT, /non dire mai che il chiamante può fare il check-in adesso/);
    assert.match(SYSTEM_PROMPT, /entro le venti/);
    assert.match(SYSTEM_PROMPT, /nessun operatore è disponibile/);
    assert.match(SYSTEM_PROMPT, /chiedi gentilmente di ripetere/);
    assert.match(SYSTEM_PROMPT, /Animali: non dire mai che sono ammessi senza condizioni/);
    assert.match(SYSTEM_PROMPT, /Partenza posticipata: non confermarla mai/);
  });

  test('base di conoscenza aggiornata dalla FAQ ufficiale', () => {
    assert.match(knowledgeBase, /domande-frequenti-hotel-nazareth/);
    assert.match(knowledgeBase, /Check-in dalle 12:30/);
    assert.match(knowledgeBase, /Check-out entro le 10:30/);
    assert.match(knowledgeBase, /dalle 7:30 alle 10:00/);
    assert.match(knowledgeBase, /2,30 euro a persona per notte/);
    assert.match(knowledgeBase, /SOLO previa autorizzazione della Direzione/);
    assert.match(knowledgeBase, /Due sale meeting da 60 e da 50 posti/);
    assert.doesNotMatch(knowledgeBase, /senza limiti? di taglia/i);
    assert.doesNotMatch(knowledgeBase, /110 posti/);
  });

  test('sconti non previsti (per esempio religiosi): reception negli orari di apertura', () => {
    assert.match(knowledgeBase, /## Altri sconti e tariffe particolari/);
    assert.match(knowledgeBase, /per esempio per religiosi/);
    assert.match(knowledgeBase, /contattare la reception negli orari di apertura \(dalle 7 alle 20\)/);
  });

  test('sala comune gratuita la sera, distributore, sala meeting a prezzo da concordare', () => {
    assert.match(knowledgeBase, /## Spazi comuni per gli ospiti/);
    assert.match(knowledgeBase, /sala comune al chiuso .* totalmente gratuito/);
    assert.match(knowledgeBase, /distributore di piccoli snack e bevande calde e fredde/);
    assert.match(knowledgeBase, /sala meeting, con prezzo da concordare con la direzione/);
  });

  test('auto nel parcheggio dopo il check-out: se ci sono posti, si concorda con la reception', () => {
    assert.match(knowledgeBase, /dopo il check-out: è possibile se ci sono posti disponibili; l'orario di ritiro dell'auto si concorda con la reception/);
  });
});

describe('conversation store', () => {
  test('le conversazioni scadono dopo il TTL', () => {
    let adesso = 0;
    const store = creaConversationStore({ ttlMs: 1000, now: () => adesso });
    store.salva('CA_ttl', [{ role: 'user', content: 'x' }]);
    adesso = 999;
    assert.equal(store.storico('CA_ttl').length, 1);
    adesso = 2500;
    assert.equal(store.storico('CA_ttl').length, 0);
  });
});

describe('agente vocale esterno: esito del collegamento', () => {
  test('/agente-esterno-status: agente non raggiungibile passa all\'assistente interno, conversazione conclusa chiude', async () => {
    const fallito = await postTwilio('/agente-esterno-status?motivo=chiusa', { CallSid: 'CA_agente', DialCallStatus: 'failed' });
    assert.equal(fallito.status, 200);
    assert.match(fallito.body, /Nazareth Residence, sono l'assistente virtuale/);
    assert.match(fallito.body, /<Gather input="speech"/);
    const concluso = await postTwilio('/agente-esterno-status?motivo=chiusa', { CallSid: 'CA_agente', DialCallStatus: 'completed' });
    assert.match(concluso.body, /<Response><Hangup\/><\/Response>/);
    assert.equal((await postTwilio('/agente-esterno-status?motivo=chiusa', { CallSid: 'CA_agente' }, { firma: 'errata' })).status, 403);
  });
});
