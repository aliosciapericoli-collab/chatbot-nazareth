// Voce in streaming: le frasi di Claude partono appena pronte, con le stesse prudenze dei controlli finali.
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

const { creaAssistente, creaEmettitore } = require('../src/claude');

// Finto client con messages.stream: manda il testo a pezzi e poi il messaggio finale.
function clientInStreaming(risposte) {
  return {
    messages: {
      stream: () => {
        const { pezzi, content, stop_reason = 'end_turn' } = risposte.shift();
        const flusso = new EventEmitter();
        flusso.finalMessage = async () => {
          for (const p of pezzi) {
            flusso.emit('text', p);
            await new Promise((r) => setImmediate(r));
          }
          return { content: content ?? [{ type: 'text', text: pezzi.join('') }], stop_reason };
        };
        return flusso;
      },
    },
  };
}

describe('emettitore di frasi', () => {
  const raccogli = (pezzi, opzioni) => {
    const dette = [];
    const e = creaEmettitore((f) => dette.push(f), opzioni);
    for (const p of pezzi) e.aggiungi(p);
    return { dette, e };
  };

  test('frase per frase, ma mai l\'ultima prima della fine', () => {
    const { dette } = raccogli(['La colazione è dalle sette', ' e trenta. Il parcheggio è grat', 'uito. Posso esserle utile in altro?']);
    assert.deepEqual(dette, ['La colazione è dalle sette e trenta.', 'Il parcheggio è gratuito.']);
  });

  test('si ferma ai blocchi tra parentesi quadre: il saluto con [FINE] non parte in anticipo', () => {
    assert.deepEqual(raccogli(['Grazie a lei, arrivederci. [FINE]']).dette, []);
    assert.deepEqual(raccogli(['Va bene. Non lo so. [MANCA]x[/MANCA]']).dette, ['Va bene.']);
  });

  test('importi non verificati: ci si ferma prima della frase con il prezzo', () => {
    assert.deepEqual(raccogli(['Certo. Una doppia costa 90 euro. Altro?']).dette, ['Certo.']);
    assert.deepEqual(raccogli(['Certo. Una doppia costa 90 euro. Altro?'], { importiConsentiti: true }).dette, ['Certo.', 'Una doppia costa 90 euro.']);
  });
});

describe('assistente in streaming', () => {
  test('le frasi già dette vengono segnalate, il testo completo resta lo stesso', async () => {
    const dette = [];
    const assistente = creaAssistente({
      client: clientInStreaming([{ pezzi: ['Il check-in è dalle quindici. ', 'Il check-out entro le dieci. ', 'Posso esserle utile in altro?'] }]),
    });
    const r = await assistente.rispondi([{ role: 'user', content: 'Orari?' }], { suFrase: (f) => dette.push(f) });
    assert.deepEqual(dette, ['Il check-in è dalle quindici.', 'Il check-out entro le dieci.']);
    assert.equal(r.testo, 'Il check-in è dalle quindici. Il check-out entro le dieci. Posso esserle utile in altro?');
    assert.equal(r.testo.slice(r.giaDetto).trim(), 'Posso esserle utile in altro?');
  });

  test('prezzo inventato: niente streaming della frase e risposta bloccata come sempre', async () => {
    const dette = [];
    const assistente = creaAssistente({
      client: clientInStreaming([{ pezzi: ['Una doppia costa 90 euro a notte. ', 'Altro?'] }]),
    });
    const r = await assistente.rispondi([{ role: 'user', content: 'Prezzo?' }], { suFrase: (f) => dette.push(f) });
    assert.deepEqual(dette, []);
    assert.equal(r.prezzoBloccato, true);
    assert.equal(r.giaDetto, 0);
  });

  test('senza suFrase si usa la chiamata normale', async () => {
    let create = 0;
    const assistente = creaAssistente({
      client: { messages: { create: async () => { create += 1; return { content: [{ type: 'text', text: 'Ok.' }], stop_reason: 'end_turn' }; }, stream: () => { throw new Error('no'); } } },
    });
    const r = await assistente.rispondi([{ role: 'user', content: 'x' }]);
    assert.equal(create, 1);
    assert.equal(r.testo, 'Ok.');
    assert.equal(r.giaDetto, 0);
  });
});
