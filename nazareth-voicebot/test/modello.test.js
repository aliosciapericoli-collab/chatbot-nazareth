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
const { twimlRelay } = require('../src/provider/twilio-relay');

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

  test('Haiku 5.x: ragionamento spento ed effort basso', () => {
    assert.deepEqual(opzioniModello('claude-haiku-5-5'), {
      thinking: { type: 'disabled' },
      output_config: { effort: 'low' },
    });
    assert.deepEqual(opzioniModello('claude-haiku-5-5', 'medium').output_config, { effort: 'medium' });
    // xhigh e max non sono compatibili con il ragionamento spento: si torna a low.
    assert.deepEqual(opzioniModello('claude-haiku-5-5', 'max').output_config, { effort: 'low' });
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
    assert.deepEqual(params.output_config, { effort: 'low' });
    assert.equal(params.temperature, undefined);

    assert.ok(Array.isArray(params.system));
    const [fisso, variabile] = params.system;
    assert.deepEqual(fisso.cache_control, { type: 'ephemeral' });
    assert.equal(fisso.text, SYSTEM_PROMPT);
    assert.ok(variabile.text.startsWith('\n\n<dati_chiamata>'));
    assert.equal(variabile.cache_control, undefined);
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

  test('default: sensibilità bassa e filtro eco attivo', () => {
    const twiml = twimlRelay({ ...base, config: {} });
    assert.match(twiml, /interruptible="speech"/);
    assert.match(twiml, /interruptSensitivity="low"/);
    assert.match(twiml, /echoPromptFiltering="true"/);
    assert.match(twiml, /welcomeGreetingInterruptible="none"/);
  });

  test('regolabili dalla configurazione', () => {
    const twiml = twimlRelay({
      ...base,
      config: { sensibilitaInterruzione: 'medium', interrompibile: 'none', filtroEco: false },
    });
    assert.match(twiml, /interruptible="none"/);
    assert.match(twiml, /interruptSensitivity="medium"/);
    assert.match(twiml, /echoPromptFiltering="false"/);
  });
});
