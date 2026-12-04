// Haiku 5.5 senza ragionamento, cache del system prompt e attributi anti-rumore dello streaming.
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const {
  creaAssistente,
  opzioniModello,
  bloccoSistema,
  testoSistema,
  SYSTEM_PROMPT,
  DEFAULT_MODEL,
} = require('../src/claude');
const { twimlRelay, SOLO_VERSO, parteNonLetta } = require('../src/provider/twilio-relay');

function clientFinto(testo = 'Sì, il parcheggio è gratuito.') {
  const richieste = [];
  return {
    richieste,
    messages: {
      async create(params) {
        richieste.push(params);
        return { stop_reason: 'end_turn', content: [{ type: 'text', text: testo }] };
      },
    },
  };
}

describe('modello', () => {
  test('il default è Haiku 5.5', () => {
    assert.equal(DEFAULT_MODEL, 'claude-haiku-5-5');
  });

  test('Haiku 5.x: ragionamento spento ed effort medium', () => {
    assert.deepEqual(opzioniModello('claude-haiku-5-5'), {
      thinking: { type: 'disabled' },
      output_config: { effort: 'medium' },
    });
    assert.deepEqual(opzioniModello('claude-haiku-5-5', 'low').output_config, { effort: 'low' });
    // xhigh e max non sono compatibili con il ragionamento spento: si torna a medium.
    assert.deepEqual(opzioniModello('claude-haiku-5-5', 'max').output_config, { effort: 'medium' });
  });

  test('modelli precedenti: nessun parametro nuovo (non darebbero errore 400)', () => {
    assert.deepEqual(opzioniModello('claude-haiku-4-5-20251001'), {});
  });

  test('la richiesta porta modello, opzioni e system in cache', async () => {
    const client = clientFinto();
    const assistente = creaAssistente({ client, model: 'claude-haiku-5-5', timeoutMs: 1000 });
    const r = await assistente.rispondi([{ role: 'user', content: 'Avete il parcheggio?' }], { richiamataDisponibile: true });
    assert.equal(r.testo, 'Sì, il parcheggio è gratuito.');

    const [params] = client.richieste;
    assert.equal(params.model, 'claude-haiku-5-5');
    assert.deepEqual(params.thinking, { type: 'disabled' });
    assert.deepEqual(params.output_config, { effort: 'medium' });
    assert.equal(params.temperature, undefined);

    assert.ok(Array.isArray(params.system));
    const [fisso, variabile] = params.system;
    assert.deepEqual(fisso.cache_control, { type: 'ephemeral' });
    assert.equal(fisso.text, SYSTEM_PROMPT);
    assert.ok(variabile.text.startsWith('\n\n<dati_chiamata>'));
    assert.equal(variabile.cache_control, undefined);
  });

  test('tempi della richiamata secondo l\'orario della reception', () => {
    const { contestoChiamata } = require('../src/claude');
    // 10:00 a Roma: reception aperta ma occupata.
    assert.match(contestoChiamata({ adesso: Date.parse('2026-11-29T09:00:00Z') }), /appena possibile, in giornata/);
    // 23:00 a Roma: reception chiusa.
    assert.match(contestoChiamata({ adesso: Date.parse('2026-11-29T22:00:00Z') }), /dalle sette e trenta del mattino/);
    assert.doesNotMatch(contestoChiamata({ richiamataDisponibile: false }), /Tempi della richiamata/);
  });

  test('calendario dei prossimi giorni con il giorno della settimana giusto', () => {
    const { contestoChiamata, SYSTEM_PROMPT: prompt } = require('../src/claude');
    // 22:30 a Roma del 3 dicembre 2026.
    const c = contestoChiamata({ adesso: Date.parse('2026-12-03T21:30:00Z') });
    assert.match(c, /Calendario dei prossimi giorni: giovedì 3 dicembre = 2026-12-03; venerdì 4 dicembre = 2026-12-04;/);
    assert.match(c, /lunedì 7 dicembre = 2026-12-07/);
    assert.match(c, /mercoledì 23 dicembre = 2026-12-23\./);
    // Cambio dell'ora legale: nessun giorno saltato né ripetuto.
    const marzo = contestoChiamata({ adesso: Date.parse('2027-03-27T22:30:00Z') });
    assert.match(marzo, /sabato 27 marzo = 2027-03-27; domenica 28 marzo = 2027-03-28; lunedì 29 marzo = 2027-03-29;/);
    assert.match(prompt, /Il giorno della settimana di una data prendilo SOLO dal calendario/);
    assert.match(prompt, /non chiedere se ci sono bambini/);
  });

  test('bloccoSistema non perde né aggiunge testo', () => {
    const testo = `${SYSTEM_PROMPT}\n\n<dati_chiamata>\nOggi è domenica.\n</dati_chiamata>`;
    assert.equal(testoSistema(bloccoSistema(testo)), testo);
    // Senza dati della chiamata va tutto in cache in un solo blocco.
    assert.equal(bloccoSistema('solo regole').length, 1);
    assert.equal(testoSistema('stringa'), 'stringa');
  });
});

describe('streaming: interruzioni', () => {
  const base = { wssUrl: 'wss://x/relay', benvenuto: 'Ciao', gettone: 'g', lingua: 'it-IT' };

  test('default: ascolta anche mentre parla, sensibilità bassa, niente filtro eco', () => {
    const twiml = twimlRelay({ ...base, config: {} });
    assert.match(twiml, /interruptible="speech"/);
    assert.match(twiml, /interruptSensitivity="low"/);
    assert.match(twiml, /reportInputDuringAgentSpeech="speech"/);
    assert.match(twiml, /echoPromptFiltering="false"/);
    assert.match(twiml, /welcomeGreetingInterruptible="none"/);
    assert.match(twiml, /transcriptionProvider="Google"/);
    assert.doesNotMatch(twiml, /speechModel=/);
  });

  test('regolabili dalla configurazione', () => {
    const twiml = twimlRelay({
      ...base,
      config: {
        sensibilitaInterruzione: 'medium',
        interrompibile: 'none',
        ascoltoDuranteRisposta: 'none',
        filtroEco: true,
        transcriptionProvider: 'Deepgram',
        speechModel: 'nova-3-general',
      },
    });
    assert.match(twiml, /interruptible="none"/);
    assert.match(twiml, /interruptSensitivity="medium"/);
    assert.match(twiml, /reportInputDuringAgentSpeech="none"/);
    assert.match(twiml, /echoPromptFiltering="true"/);
    assert.match(twiml, /transcriptionProvider="Deepgram"/);
    assert.match(twiml, /speechModel="nova-3-general"/);
  });

  test('i versi senza parole non contano come risposta, sì e no sì', () => {
    for (const v of ['', ' ', 'Ehm.', 'eh', 'mh', 'Mmh...', 'uhm', 'ah!', '…']) assert.ok(SOLO_VERSO.test(v), v);
    for (const v of ['Sì.', 'no', 'Ok', 'Grazie', 'E la colazione?', 'Ah, perfetto']) assert.ok(!SOLO_VERSO.test(v), v);
  });
});

describe('streaming: ripresa dopo un\'interruzione', () => {
  test('parte non ancora letta', () => {
    const testo = 'La colazione è dalle sette e trenta, a buffet, nella sala al piano terra.';
    assert.equal(parteNonLetta(testo, 'La colazione è'), 'dalle sette e trenta, a buffet, nella sala al piano terra.');
    // Twilio può normalizzare la punteggiatura: si contano le parole.
    assert.equal(parteNonLetta(testo, 'La colazione è dalle sette e trenta a buffet'), 'nella sala al piano terra.');
    assert.equal(parteNonLetta(testo, ''), testo);
    assert.equal(parteNonLetta(testo, testo), '');
  });
});
