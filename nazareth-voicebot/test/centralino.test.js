// Test del centralino senza HTTP e senza provider: solo eventi neutri e azioni neutre.
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const { creaCentralino } = require('../src/centralino/centralino');
const { verificaAzioni } = require('../src/centralino/protocollo');
const { creaConversationStore } = require('../src/conversation-store');
const { MESSAGGIO_RIPIEGO, MESSAGGIO_NESSUNA_RISPOSTA, INTRO } = require('../src/centralino/messaggi');
const { creaProviderTwilio } = require('../src/provider/twilio');

function creaTest({ chiusa = true, inoltroReception = true, rispondi = async () => ({ testo: 'Risposta.', fine: false }), maxTurni, richiamata = false } = {}) {
  const log = [];
  const conversazioni = creaConversationStore();
  const centralino = creaCentralino({
    assistente: { rispondi },
    conversazioni,
    numeroReception: '+3907611564612',
    squilloSec: 20,
    inoltroReception,
    limiteRispostaMs: 100,
    isReceptionChiusa: () => chiusa,
    log: (...args) => log.push(args),
    ...(maxTurni ? { maxTurni } : {}),
    richiamataDisponibile: richiamata,
  });
  const gestisci = async (evento) => verificaAzioni(await centralino.gestisci(evento));
  return { gestisci, conversazioni, log };
}

describe('centralino', () => {
  test('reception aperta: inoltro alla reception', async () => {
    const { gestisci } = creaTest({ chiusa: false });
    assert.deepEqual(await gestisci({ tipo: 'chiamata_in_arrivo', chiamataId: 'C1' }), [
      { tipo: 'inoltra', numero: '+3907611564612', squilloSec: 20 },
    ]);
  });

  test('inoltro disattivato (reception già provata a monte): risponde subito l\'assistente', async () => {
    const aperta = creaTest({ chiusa: false, inoltroReception: false });
    const azioni = await aperta.gestisci({ tipo: 'chiamata_in_arrivo', chiamataId: 'C1' });
    // Senza email alla reception la richiamata non si offre.
    assert.equal(azioni[0].testo, INTRO.occupataSenzaRichiamata);
    assert.equal(azioni[1].tipo, 'ascolta');
    assert.ok(!azioni.some((a) => a.tipo === 'inoltra'));

    const chiusa = creaTest({ chiusa: true, inoltroReception: false });
    assert.equal((await chiusa.gestisci({ tipo: 'chiamata_in_arrivo', chiamataId: 'C2' }))[0].testo, INTRO.chiusa);
  });

  test('reception occupata di giorno: lo dice subito con un saluto breve', async () => {
    const { gestisci } = creaTest({ chiusa: false, inoltroReception: false, richiamata: true });
    const azioni = await gestisci({ tipo: 'chiamata_in_arrivo', chiamataId: 'C3' });
    assert.equal(azioni[0].testo, INTRO.occupata);
    assert.equal(INTRO.occupata, "Nazareth Residence, la reception è occupata: sono l'assistente virtuale e la chiamata viene trascritta. Mi dica pure.");
    // Saluto breve: chi chiama di giorno non deve aspettare (21/12/2026).
    assert.ok(INTRO.occupata.length < 120);
    assert.doesNotMatch(INTRO.occupataSenzaRichiamata, /richiamare/);
    // Di notte resta il benvenuto breve.
    assert.doesNotMatch(INTRO.chiusa, /occupata|richiamare/);
    // Un contesto manomesso non sceglie un testo interno.
    const s = await gestisci({ tipo: 'silenzio', chiamataId: 'C3', contesto: { motivo: 'occupataSenzaRichiamata', tentativo: 1 } });
    assert.deepEqual(s[1].contesto, { motivo: 'chiusa', tentativo: 2 });
  });

  test('reception chiusa: accoglienza e ascolto', async () => {
    const { gestisci } = creaTest();
    assert.deepEqual(await gestisci({ tipo: 'chiamata_in_arrivo', chiamataId: 'C1' }), [
      { tipo: 'parla', testo: INTRO.chiusa, lingua: 'it-IT' },
      { tipo: 'ascolta', lingua: 'it-IT', contesto: { motivo: 'chiusa', tentativo: 1 } },
    ]);
  });

  test('esiti dell\'inoltro', async () => {
    const { gestisci } = creaTest({ chiusa: false });
    for (const esito of ['occupato', 'nessuna_risposta', 'fallito']) {
      const azioni = await gestisci({ tipo: 'esito_inoltro', chiamataId: 'C1', esito });
      assert.equal(azioni[0].testo, INTRO.occupataSenzaRichiamata, esito);
      assert.equal(azioni[1].tipo, 'ascolta');
    }
    for (const esito of ['risposto', 'annullato']) {
      assert.deepEqual(await gestisci({ tipo: 'esito_inoltro', chiamataId: 'C1', esito }), [{ tipo: 'riaggancia' }]);
    }
  });

  test('silenzio: una nuova richiesta, poi saluto e chiusura', async () => {
    const { gestisci } = creaTest();
    const primo = await gestisci({ tipo: 'silenzio', chiamataId: 'C1', contesto: { motivo: 'chiusa', tentativo: 1 } });
    assert.equal(primo[0].testo, 'Mi scusi, non ho sentito. Come posso aiutarla?');
    assert.deepEqual(primo[1].contesto, { motivo: 'chiusa', tentativo: 2 });

    const secondo = await gestisci({ tipo: 'silenzio', chiamataId: 'C1', contesto: { motivo: 'chiusa', tentativo: 2 } });
    assert.deepEqual(secondo, [
      { tipo: 'parla', testo: MESSAGGIO_NESSUNA_RISPOSTA, lingua: 'it-IT' },
      { tipo: 'riaggancia' },
    ]);
  });

  test('contesto di silenzio manomesso: valori normalizzati', async () => {
    const { gestisci } = creaTest();
    const azioni = await gestisci({ tipo: 'silenzio', chiamataId: 'C1', contesto: { motivo: '<script>', tentativo: 'x' } });
    assert.deepEqual(azioni[1].contesto, { motivo: 'chiusa', tentativo: 2 });
  });

  test('parlato: risposta, storico salvato e nuovo ascolto', async () => {
    const { gestisci, conversazioni } = creaTest();
    const azioni = await gestisci({ tipo: 'parlato', chiamataId: 'C1', testo: ' Avete il parcheggio? ' });
    assert.deepEqual(azioni, [
      { tipo: 'parla', testo: 'Risposta.', lingua: 'it-IT' },
      { tipo: 'ascolta', lingua: 'it-IT', contesto: { motivo: 'continua', tentativo: 1 } },
    ]);
    assert.deepEqual(conversazioni.storico('C1'), [
      { role: 'user', content: 'Avete il parcheggio?' },
      { role: 'assistant', content: 'Risposta.' },
    ]);
  });

  test('limite di domande: chiude, ma non mentre il cliente detta nome e numero', async () => {
    const risposte = ['Risposta.', 'Mi dica il numero su cui richiamarla.', 'Sì, continui.'];
    const { gestisci, log } = creaTest({ maxTurni: 1, rispondi: async () => ({ testo: risposte.shift() ?? 'Risposta.', fine: false }) });
    await gestisci({ tipo: 'parlato', chiamataId: 'L1', testo: 'Prima domanda' });
    // Limite raggiunto e l'ultima risposta non chiedeva un recapito: si chiude.
    assert.deepEqual((await gestisci({ tipo: 'parlato', chiamataId: 'L1', testo: 'Seconda' })).at(-1), { tipo: 'riaggancia' });
    assert.ok(log.some(([, evento]) => evento === 'limite_turni'));

    const altro = creaTest({ maxTurni: 1, rispondi: async () => ({ testo: risposte.shift() ?? 'Sì, continui.', fine: false }) });
    risposte.splice(0, risposte.length, 'Mi dica il numero su cui richiamarla.', 'Sì, continui.');
    await altro.gestisci({ tipo: 'parlato', chiamataId: 'L2', testo: 'Voglio essere richiamato' });
    const pezzo = await altro.gestisci({ tipo: 'parlato', chiamataId: 'L2', testo: '3 3 3 7' });
    assert.equal(pezzo[0].testo, 'Sì, continui.');
    assert.equal(pezzo[1].tipo, 'ascolta');
  });

  test('il cliente riattacca mentre lascia i dati: la richiamata parte comunque', async () => {
    const inviate = [];
    const risposte = ['Certo. Mi dica prima il suo nome, per favore.', 'Grazie. Ora il numero su cui richiamarla.'];
    const centralino = creaCentralino({
      assistente: { rispondi: async () => ({ testo: risposte.shift(), fine: false }) },
      conversazioni: creaConversationStore(),
      isReceptionChiusa: () => true,
      inoltroReception: false,
      richiamataDisponibile: true,
      notificaRichiamata: async (dati) => { inviate.push(dati); return true; },
      log: () => {},
    });
    const numero = 'sip:+393331234567@203.0.113.5';
    await centralino.gestisci({ tipo: 'parlato', chiamataId: 'R1', testo: 'Mi faccia richiamare', numeroChiamante: numero });
    await centralino.gestisci({ tipo: 'parlato', chiamataId: 'R1', testo: 'Rossi', numeroChiamante: numero });
    assert.deepEqual(await centralino.gestisci({ tipo: 'riagganciato', chiamataId: 'R1', numeroChiamante: numero }), [{ tipo: 'riaggancia' }]);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(inviate.length, 1);
    assert.equal(inviate[0].richiamata.numero, '+393331234567');
    assert.match(inviate[0].richiamata.motivo, /ha chiuso la chiamata mentre lasciava i dati/);
    assert.equal(inviate[0].messages.length, 4);

    // Chiamata senza richiesta di richiamata, o senza numero affidabile: nessuna email.
    await centralino.gestisci({ tipo: 'parlato', chiamataId: 'R2', testo: 'Avete il parcheggio?', numeroChiamante: numero });
    await centralino.gestisci({ tipo: 'riagganciato', chiamataId: 'R2', numeroChiamante: numero });
    await centralino.gestisci({ tipo: 'parlato', chiamataId: 'R3', testo: 'Mi richiamate?', numeroChiamante: 'anonymous' });
    await centralino.gestisci({ tipo: 'riagganciato', chiamataId: 'R3', numeroChiamante: 'anonymous' });
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(inviate.length, 1);
  });

  test('assistente bloccato o evento sconosciuto: ripiego, mai un errore', async () => {
    const bloccato = creaTest({ rispondi: () => new Promise(() => {}) });
    assert.equal((await bloccato.gestisci({ tipo: 'parlato', chiamataId: 'C1', testo: 'ciao' }))[0].testo, MESSAGGIO_RIPIEGO);

    const { gestisci } = creaTest();
    assert.equal((await gestisci({ tipo: 'boh', chiamataId: 'C1' }))[0].testo, MESSAGGIO_RIPIEGO);
    assert.equal((await gestisci(undefined))[0].testo, MESSAGGIO_RIPIEGO);
  });
});

describe('adattatore Twilio', () => {
  const { renderizza } = creaProviderTwilio({ voce: 'Polly.Bianca-Neural' });

  test('traduce ogni azione in TwiML', () => {
    assert.equal(
      renderizza([{ tipo: 'parla', testo: 'Ciao', lingua: 'it-IT' }, { tipo: 'ascolta', lingua: 'it-IT', contesto: { motivo: 'chiusa', tentativo: 1 } }]),
      '<?xml version="1.0" encoding="UTF-8"?><Response><Say voice="Polly.Bianca-Neural" language="it-IT">Ciao</Say>' +
        '<Gather input="speech" language="it-IT" speechTimeout="auto" action="/handle-speech" method="POST"/>' +
        '<Redirect method="POST">/assistente?motivo=chiusa&amp;tentativo=1</Redirect></Response>'
    );
    assert.match(renderizza([{ tipo: 'inoltra', numero: '+3907611564612', squilloSec: 20 }]),
      /<Dial action="\/dial-status" method="POST" timeout="20">\+3907611564612<\/Dial>/);
    assert.match(renderizza([{ tipo: 'riaggancia' }]), /<Response><Hangup\/><\/Response>/);
  });
});

describe('indipendenza dal provider', () => {
  test('lo stesso centralino funziona con un adattatore diverso', async () => {
    // Adattatore minimo di prova (formato JSON inventato): nessuna modifica al centralino.
    const adattatoreJson = (lista) => JSON.stringify(lista.map((a) => ({ verbo: a.tipo, ...a })));
    const { gestisci } = creaTest();
    const uscita = JSON.parse(adattatoreJson(await gestisci({ tipo: 'chiamata_in_arrivo', chiamataId: 'X1' })));
    assert.deepEqual(uscita.map((a) => a.verbo), ['parla', 'ascolta']);
  });
});

describe('agente vocale esterno (ElevenLabs)', () => {
  const URI = 'sip:+3907611564612@sip.rtc.elevenlabs.io;transport=tcp';

  function creaConAgente({ chiusa = true, inoltroReception = false } = {}) {
    const log = [];
    const centralino = creaCentralino({
      assistente: { rispondi: async () => ({ testo: 'Risposta.', fine: false }) },
      conversazioni: creaConversationStore(),
      numeroReception: '+3907611564612',
      inoltroReception,
      limiteRispostaMs: 100,
      isReceptionChiusa: () => chiusa,
      log: (...args) => log.push(args),
      agenteEsterno: URI,
    });
    return { gestisci: async (evento) => verificaAzioni(await centralino.gestisci(evento)), log };
  }

  test('di notte e con la reception già provata a monte la chiamata passa all\'agente', async () => {
    const notte = creaConAgente({ chiusa: true });
    assert.deepEqual(await notte.gestisci({ tipo: 'chiamata_in_arrivo', chiamataId: 'E1' }), [
      { tipo: 'collega', uri: URI, contesto: { motivo: 'chiusa' }, rif: 'E1' },
    ]);
    assert.ok(notte.log.some(([id, evento, d]) => id === 'E1' && evento === 'agente_esterno' && d.motivo === 'chiusa'));

    const giorno = creaConAgente({ chiusa: false, inoltroReception: false });
    assert.deepEqual(await giorno.gestisci({ tipo: 'chiamata_in_arrivo', chiamataId: 'E2' }), [
      { tipo: 'collega', uri: URI, contesto: { motivo: 'occupata' }, rif: 'E2' },
    ]);
  });

  test('con l\'inoltro attivo la reception squilla prima, poi passa all\'agente', async () => {
    const { gestisci } = creaConAgente({ chiusa: false, inoltroReception: true });
    assert.equal((await gestisci({ tipo: 'chiamata_in_arrivo', chiamataId: 'E3' }))[0].tipo, 'inoltra');
    assert.deepEqual(await gestisci({ tipo: 'esito_inoltro', chiamataId: 'E3', esito: 'nessuna_risposta' }), [
      { tipo: 'collega', uri: URI, contesto: { motivo: 'occupata' }, rif: 'E3' },
    ]);
  });

  test('se l\'agente non risponde, risponde l\'assistente interno', async () => {
    const { gestisci, log } = creaConAgente();
    for (const esito of ['fallito', 'occupato', 'nessuna_risposta']) {
      const azioni = await gestisci({ tipo: 'esito_agente', chiamataId: 'E4', esito, contesto: { motivo: 'chiusa' } });
      assert.equal(azioni[0].testo, INTRO.chiusa, esito);
      assert.deepEqual(azioni[1], { tipo: 'ascolta', lingua: 'it-IT', contesto: { motivo: 'chiusa', tentativo: 1 } });
    }
    const occupata = await gestisci({ tipo: 'esito_agente', chiamataId: 'E5', esito: 'fallito', contesto: { motivo: 'occupata' } });
    assert.equal(occupata[0].testo, INTRO.occupataSenzaRichiamata);
    // Un contesto manomesso non sceglie un testo interno.
    const manomesso = await gestisci({ tipo: 'esito_agente', chiamataId: 'E6', esito: 'fallito', contesto: { motivo: 'occupataSenzaRichiamata' } });
    assert.equal(manomesso[0].testo, INTRO.chiusa);
    assert.ok(log.some(([, evento]) => evento === 'agente_esterno_fallito'));
  });

  test('conversazione con l\'agente conclusa o chiamata annullata: si chiude', async () => {
    const { gestisci } = creaConAgente();
    for (const esito of ['risposto', 'annullato']) {
      assert.deepEqual(await gestisci({ tipo: 'esito_agente', chiamataId: 'E7', esito, contesto: { motivo: 'chiusa' } }), [{ tipo: 'riaggancia' }]);
    }
  });

  test('Twilio: il passaggio all\'agente è un Dial verso l\'indirizzo SIP, con ritorno all\'esito', () => {
    const { renderizza } = creaProviderTwilio({ voce: 'Polly.Bianca-Neural' });
    assert.equal(
      renderizza([{ tipo: 'collega', uri: URI, contesto: { motivo: 'occupata' } }]),
      '<?xml version="1.0" encoding="UTF-8"?><Response>' +
        '<Dial action="/agente-esterno-status?motivo=occupata" method="POST" timeout="15" answerOnBridge="true">' +
        `<Sip>${URI}</Sip></Dial></Response>`
    );
    // Con l'id della chiamata: header SIP X-Chiamata dopo i parametri dell'indirizzo.
    const sid = 'CA0123456789abcdef0123456789abcdef';
    assert.match(renderizza([{ tipo: 'collega', uri: URI, contesto: { motivo: 'chiusa' }, rif: sid }]),
      new RegExp(`<Sip>sip:\\+3907611564612@sip\\.rtc\\.elevenlabs\\.io;transport=tcp\\?x-chiamata=${sid}</Sip>`));
    // Un id con caratteri strani non entra nell'indirizzo.
    assert.match(renderizza([{ tipo: 'collega', uri: URI, contesto: { motivo: 'chiusa' }, rif: 'a&b=c' }]), new RegExp(`<Sip>[^<]*transport=tcp</Sip>`));
  });
});
