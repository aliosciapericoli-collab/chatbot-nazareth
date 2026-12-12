// Endpoint per l'agente vocale ElevenLabs: prezzi WuBook e richiamata.
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { creaRouterAgente, annoProssimo, normalizzaDate } = require('../src/agente');

function avvia(opzioni) {
  const app = express();
  app.use(creaRouterAgente(opzioni));
  return new Promise((resolve) => {
    const server = app.listen(0, () => resolve(server));
  });
}

async function post(server, percorso, body, headers = {}) {
  const r = await fetch(`http://localhost:${server.address().port}${percorso}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  return { status: r.status, body: await r.json() };
}

const base = (extra = {}) => ({
  token: 'segreto-di-prova',
  strumentoDisponibilita: {
    esegui: async (input) => ({ contenuto: JSON.stringify({ esito: 'disponibile', arrivo: input.arrivo, partenza: input.partenza, camere: [] }) }),
  },
  notificaRichiamata: async () => true,
  richiamataDisponibile: () => true,
  isReceptionChiusa: () => false,
  now: () => Date.parse('2026-11-29T09:00:00Z'),
  ...extra,
});

describe('agente: date', () => {
  test('una data già passata diventa quella dell\'anno dopo', () => {
    assert.equal(annoProssimo('2026-01-28', '2026-11-29'), '2027-01-28');
    assert.equal(annoProssimo('2026-12-05', '2026-11-29'), '2026-12-05');
    const d = normalizzaDate({ arrivo: '2026-12-30', partenza: '2026-01-02' }, '2026-11-29');
    assert.equal(d.arrivo, '2026-12-30');
    assert.equal(d.partenza, '2027-01-02');
  });
});

describe('agente: endpoint', () => {
  test('senza token giusto: 401', async () => {
    const server = await avvia(base());
    try {
      assert.equal((await post(server, '/agente/disponibilita', { arrivo: '2027-01-28', notti: 1, adulti: 2 })).status, 401);
      assert.equal((await post(server, '/agente/disponibilita', {}, { 'x-agente-token': 'sbagliato' })).status, 401);
    } finally {
      server.close();
    }
  });

  test('disponibilità: anno corretto e data di oggi nella risposta', async () => {
    const server = await avvia(base());
    try {
      const r = await post(server, '/agente/disponibilita', { arrivo: '2026-01-28', partenza: '2026-01-29', adulti: 2 }, { 'x-agente-token': 'segreto-di-prova' });
      assert.equal(r.status, 200);
      assert.equal(r.body.oggi, '2026-11-29');
      assert.equal(r.body.arrivo, '2027-01-28');
      assert.equal(r.body.partenza, '2027-01-29');
    } finally {
      server.close();
    }
  });

  test('richiamata: email con i tempi giusti, dati mancanti, limite per numero', async () => {
    const inviate = [];
    const server = await avvia(base({ notificaRichiamata: async (d) => { inviate.push(d); return true; } }));
    const h = { 'x-agente-token': 'segreto-di-prova' };
    try {
      const ok = await post(server, '/agente/richiamata', { nome: 'Mario Rossi', numero: '+39 333 1234567', motivo: 'Gruppo di 10, 28-29 gennaio', conversation_id: 'conv_1' }, h);
      assert.equal(ok.body.esito, 'registrata');
      assert.equal(ok.body.tempi, 'appena possibile, in giornata');
      assert.equal(inviate[0].chiamataId, 'el-conv_1');
      assert.equal(inviate[0].tempi, 'appena possibile, in giornata');

      const manca = await post(server, '/agente/richiamata', { nome: 'Mario', numero: '12' }, h);
      assert.equal(manca.body.esito, 'dati_mancanti');

      await post(server, '/agente/richiamata', { nome: 'Mario Rossi', numero: '+39 333 1234567' }, h);
      await post(server, '/agente/richiamata', { nome: 'Mario Rossi', numero: '+39 333 1234567' }, h);
      const quarta = await post(server, '/agente/richiamata', { nome: 'Mario Rossi', numero: '+39 333 1234567' }, h);
      assert.equal(quarta.body.esito, 'non_disponibile');
      assert.equal(inviate.length, 3);
    } finally {
      server.close();
    }
  });

  test('di notte la reception richiama dalle sette e trenta', async () => {
    const server = await avvia(base({ isReceptionChiusa: () => true, token: null }));
    try {
      const r = await post(server, '/agente/richiamata', { nome: 'Anna', numero: '+393331112223' });
      assert.equal(r.body.tempi, 'dalle sette e trenta del mattino');
    } finally {
      server.close();
    }
  });
});

describe('agente: benvenuto a inizio chiamata', () => {
  const { INTRO } = require('../src/centralino/messaggi');

  test('di notte il benvenuto breve, di giorno reception occupata con o senza richiamata', async () => {
    const notte = await avvia(base({ token: null, isReceptionChiusa: () => true }));
    const giorno = await avvia(base({ token: null, isReceptionChiusa: () => false }));
    const senzaEmail = await avvia(base({ token: null, isReceptionChiusa: () => false, richiamataDisponibile: () => false }));
    try {
      const n = await post(notte, '/agente/inizio', { caller_id: '+393331234567', call_sid: 'X1' });
      assert.equal(n.status, 200);
      assert.equal(n.body.type, 'conversation_initiation_client_data');
      assert.equal(n.body.conversation_config_override.agent.first_message, INTRO.chiusa);
      assert.equal(n.body.dynamic_variables.reception, 'chiusa');
      const g = await post(giorno, '/agente/inizio', {});
      assert.equal(g.body.conversation_config_override.agent.first_message, INTRO.occupata);
      assert.equal(g.body.dynamic_variables.richiamata_disponibile, 'si');
      const s = await post(senzaEmail, '/agente/inizio', {});
      assert.equal(s.body.conversation_config_override.agent.first_message, INTRO.occupataSenzaRichiamata);
    } finally {
      notte.close();
      giorno.close();
      senzaEmail.close();
    }
  });

  test('con AGENTE_TOKEN impostato serve il token anche qui', async () => {
    const s = await avvia(base());
    try {
      assert.equal((await post(s, '/agente/inizio', {})).status, 401);
      assert.equal((await post(s, '/agente/inizio', {}, { 'x-agente-token': 'segreto-di-prova' })).status, 200);
    } finally {
      s.close();
    }
  });
});

describe('agente: archivio a fine chiamata (webhook firmato)', () => {
  const crypto = require('node:crypto');
  const { firmaValida } = require('../src/agente');
  const SEGRETO = 'wsec_segreto_di_prova';
  const ADESSO = Date.parse('2026-12-10T10:30:00Z');
  const firma = (corpo, t = Math.floor(ADESSO / 1000), segreto = SEGRETO) =>
    `t=${t},v0=${crypto.createHmac('sha256', segreto).update(`${t}.${corpo}`).digest('hex')}`;

  async function postGrezzo(server, corpo, intestazioni = {}) {
    const r = await fetch(`http://localhost:${server.address().port}/agente/fine`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...intestazioni },
      body: corpo,
    });
    return { status: r.status, body: await r.json() };
  }

  const evento = (extra = {}) => JSON.stringify({
    type: 'post_call_transcription',
    event_timestamp: Math.floor(ADESSO / 1000),
    data: {
      agent_id: 'agent_x',
      conversation_id: 'conv_123',
      transcript: [
        { role: 'agent', message: 'Nazareth Residence, mi dica.' },
        { role: 'user', message: 'Una matrimoniale dal 28 al 29 gennaio.' },
        { role: 'agent', message: null, tool_calls: [{ tool_name: 'verifica_disponibilita' }] },
        { role: 'agent', message: 'La matrimoniale è 79 euro.' },
        { role: 'user', message: 'Grazie, arrivederci.' },
      ],
      metadata: { phone_call: { external_number: '+393331234567' } },
      conversation_initiation_client_data: { dynamic_variables: { sip_chiamata: 'CA0123456789abcdef0123456789abcdef', reception: 'chiusa' } },
      ...extra,
    },
  });

  test('la firma segue lo schema dell\'SDK ElevenLabs', () => {
    assert.equal(firmaValida(firma('ciao'), 'ciao', SEGRETO, ADESSO), true);
    assert.equal(firmaValida(firma('ciao'), 'ciao!', SEGRETO, ADESSO), false);
    assert.equal(firmaValida(firma('ciao', undefined, 'altro'), 'ciao', SEGRETO, ADESSO), false);
    assert.equal(firmaValida(firma('ciao', Math.floor(ADESSO / 1000) - 31 * 60), 'ciao', SEGRETO, ADESSO), false);
    assert.equal(firmaValida('v0=abc', 'ciao', SEGRETO, ADESSO), false);
    assert.equal(firmaValida(undefined, 'ciao', SEGRETO, ADESSO), false);
  });

  test('conversazione archiviata sulla stessa chiamata Twilio, una volta sola', async () => {
    const battute = [];
    const eventi = [];
    const unioni = [];
    const s = await avvia(base({
      now: () => ADESSO,
      segretoWebhook: SEGRETO,
      trascrivi: (...args) => battute.push(args),
      unisci: (...args) => unioni.push(args),
      log: (...args) => eventi.push(args),
    }));
    try {
      const corpo = evento();
      const r = await postGrezzo(s, corpo, { 'elevenlabs-signature': firma(corpo) });
      assert.equal(r.status, 200);
      const sid = 'CA0123456789abcdef0123456789abcdef';
      assert.deepEqual(battute, [
        [sid, 'assistente', 'Nazareth Residence, mi dica.'],
        [sid, 'cliente', 'Una matrimoniale dal 28 al 29 gennaio.', { numero: '+393331234567' }],
        [sid, 'assistente', 'La matrimoniale è 79 euro.'],
        [sid, 'cliente', 'Grazie, arrivederci.', {}],
      ]);
      // Prezzi e richiamata, archiviati durante la chiamata con l'id della conversazione,
      // passano alla stessa chiamata della trascrizione.
      assert.deepEqual(unioni, [['el-conv_123', sid]]);
      // Con la chiamata Twilio già in archivio non si crea una chiusura doppia.
      assert.ok(!eventi.some(([, nome]) => nome === 'chiusura'));
      // Il nuovo invio della stessa conversazione non duplica le battute.
      await postGrezzo(s, corpo, { 'elevenlabs-signature': firma(corpo) });
      assert.equal(battute.length, 4);
    } finally {
      s.close();
    }
  });

  test('senza collegamento a Twilio la conversazione ha un suo id; firma errata, segreto assente ed eventi diversi', async () => {
    const battute = [];
    const eventi = [];
    const s = await avvia(base({ now: () => ADESSO, segretoWebhook: SEGRETO, trascrivi: (...a) => battute.push(a), log: (...a) => eventi.push(a) }));
    const spento = await avvia(base({ now: () => ADESSO }));
    try {
      const corpo = evento({ conversation_id: 'conv_web', conversation_initiation_client_data: { dynamic_variables: {} } });
      assert.equal((await postGrezzo(s, corpo, { 'elevenlabs-signature': firma(corpo) })).status, 200);
      assert.equal(battute[0][0], 'el-conv_web');
      assert.ok(eventi.some(([id, nome, d]) => id === 'el-conv_web' && nome === 'chiusura' && d.causa === 'agente_esterno'));

      assert.equal((await postGrezzo(s, corpo, { 'elevenlabs-signature': firma(corpo, undefined, 'sbagliato') })).status, 401);
      assert.equal((await postGrezzo(s, corpo)).status, 401);
      assert.equal((await postGrezzo(spento, corpo, { 'elevenlabs-signature': firma(corpo) })).status, 503);

      const audio = JSON.stringify({ type: 'post_call_audio', data: { conversation_id: 'conv_a' } });
      assert.deepEqual((await postGrezzo(s, audio, { 'elevenlabs-signature': firma(audio) })).body, { ricevuto: true, ignorato: true });
    } finally {
      s.close();
      spento.close();
    }
  });
});

describe('agente: domande senza risposta segnalate a fine chiamata', () => {
  const crypto = require('node:crypto');
  const { domandeSenzaRisposta } = require('../src/agente');
  const SEGRETO = 'wsec_prova_mancanti';
  const ADESSO = Date.parse('2026-12-10T10:50:00Z');
  const firma = (corpo) => {
    const t = Math.floor(ADESSO / 1000);
    return `t=${t},v0=${crypto.createHmac('sha256', SEGRETO).update(`${t}.${corpo}`).digest('hex')}`;
  };
  const analisi = (valore) => ({ data_collection_results: { domande_senza_risposta: { data_collection_id: 'domande_senza_risposta', value: valore } } });

  test('separa, ripulisce e limita le domande', () => {
    assert.deepEqual(domandeSenzaRisposta(analisi('C\'è la navetta dalla stazione? | Si può pagare con Satispay?')),
      ['C\'è la navetta dalla stazione?', 'Si può pagare con Satispay?']);
    assert.deepEqual(domandeSenzaRisposta(analisi('')), []);
    assert.deepEqual(domandeSenzaRisposta(analisi('Nessuna')), []);
    assert.deepEqual(domandeSenzaRisposta(analisi('N/A')), []);
    assert.deepEqual(domandeSenzaRisposta(analisi('A | A domanda doppia? | A domanda doppia?')), ['A domanda doppia?']);
    assert.equal(domandeSenzaRisposta(analisi(Array.from({ length: 9 }, (_, i) => `Domanda numero ${i}?`).join(' | '))).length, 5);
    assert.deepEqual(domandeSenzaRisposta(undefined), []);
    assert.deepEqual(domandeSenzaRisposta({ data_collection_results: { domande_senza_risposta: { value: null } } }), []);
  });

  test('ogni domanda senza risposta parte come segnalazione, sulla chiamata giusta', async () => {
    const segnalate = [];
    const s = await avvia(base({
      now: () => ADESSO,
      segretoWebhook: SEGRETO,
      segnalaMancante: async (d) => { segnalate.push(d); return true; },
    }));
    try {
      const corpo = JSON.stringify({
        type: 'post_call_transcription',
        data: {
          conversation_id: 'conv_m1',
          transcript: [{ role: 'user', message: 'C\'è la navetta?' }, { role: 'agent', message: 'Non ho questa informazione.' }],
          conversation_initiation_client_data: { dynamic_variables: { sip_chiamata: 'CA0123456789abcdef0123456789abcdef' } },
          analysis: analisi('C\'è la navetta dalla stazione? | Avete la culla per neonati?'),
        },
      });
      const r = await fetch(`http://localhost:${s.address().port}/agente/fine`, {
        method: 'POST', headers: { 'content-type': 'application/json', 'elevenlabs-signature': firma(corpo) }, body: corpo,
      });
      assert.deepEqual(await r.json(), { ricevuto: true, mancanti: 2 });
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(segnalate.map((d) => [d.chiamataId, d.domanda]), [
        ['CA0123456789abcdef0123456789abcdef', 'C\'è la navetta dalla stazione?'],
        ['CA0123456789abcdef0123456789abcdef', 'Avete la culla per neonati?'],
      ]);
    } finally {
      s.close();
    }
  });
});

describe('agente: richiamata con la conversazione e richiamata interrotta', () => {
  const crypto = require('node:crypto');
  const { richiamataInterrotta } = require('../src/agente');
  const SEGRETO = 'wsec_richiamate';
  const ADESSO = Date.parse('2026-12-11T10:38:00Z');
  const firma = (corpo) => {
    const t = Math.floor(ADESSO / 1000);
    return `t=${t},v0=${crypto.createHmac('sha256', SEGRETO).update(`${t}.${corpo}`).digest('hex')}`;
  };
  const fine = (server, dati) => {
    const corpo = JSON.stringify({ type: 'post_call_transcription', event_timestamp: Math.floor(ADESSO / 1000), data: dati });
    return fetch(`http://localhost:${server.address().port}/agente/fine`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'elevenlabs-signature': firma(corpo) }, body: corpo,
    });
  };
  const SID = 'CA0123456789abcdef0123456789abcdef';
  const variabili = { conversation_initiation_client_data: { dynamic_variables: { sip_chiamata: SID } } };
  const h = { 'x-agente-token': 'segreto-di-prova' };
  const attendi = (ms) => new Promise((r) => setTimeout(r, ms));

  test('l\'email aspetta la fine della chiamata e contiene la conversazione', async () => {
    const inviate = [];
    const s = await avvia(base({ now: () => ADESSO, segretoWebhook: SEGRETO, notificaRichiamata: async (d) => { inviate.push(d); return true; } }));
    try {
      const r = await post(s, '/agente/richiamata', { nome: 'Mario Rossi', numero: '+393331234567', motivo: 'Matrimoniale 24 gennaio', conversation_id: 'conv_r' }, h);
      assert.equal(r.body.esito, 'registrata');
      assert.equal(inviate.length, 0);
      await fine(s, {
        conversation_id: 'conv_r',
        ...variabili,
        transcript: [
          { role: 'agent', message: 'Nazareth Residence, mi dica.' },
          { role: 'user', message: 'Una matrimoniale il 24 gennaio, posso essere richiamato?' },
          { role: 'agent', message: 'Certo, come si chiama?' },
        ],
      });
      await attendi(20);
      assert.equal(inviate.length, 1);
      assert.equal(inviate[0].chiamataId, SID);
      assert.equal(inviate[0].richiamata.nome, 'Mario Rossi');
      assert.deepEqual(inviate[0].messages.map((m) => m.role), ['assistant', 'user', 'assistant']);
      assert.match(inviate[0].messages[1].content, /posso essere richiamato/);
    } finally {
      s.close();
    }
  });

  test('se la trascrizione non arriva, l\'email parte comunque', async () => {
    const inviate = [];
    const s = await avvia(base({ segretoWebhook: SEGRETO, attesaTrascrizioneMs: 30, notificaRichiamata: async (d) => { inviate.push(d); return true; } }));
    try {
      await post(s, '/agente/richiamata', { nome: 'Anna', numero: '+393331112223', motivo: 'x', conversation_id: 'conv_t' }, h);
      await attendi(80);
      assert.equal(inviate.length, 1);
      assert.match(inviate[0].messages[0].content, /vedi la cronologia dell'agente/);
    } finally {
      s.close();
    }
  });

  test('il cliente chiude prima di lasciare i dati: email con il numero da cui ha chiamato', async () => {
    const inviate = [];
    const s = await avvia(base({
      now: () => ADESSO, segretoWebhook: SEGRETO, numeriEsclusi: ['+3907611564612'],
      notificaRichiamata: async (d) => { inviate.push(d); return true; },
    }));
    try {
      await fine(s, {
        conversation_id: 'conv_i',
        ...variabili,
        metadata: { phone_call: { external_number: 'sip:+393331234567@203.0.113.5' } },
        transcript: [
          { role: 'agent', message: 'Nazareth Residence, oppure la faccio richiamare. Mi dica.' },
          { role: 'user', message: 'A che ora mi richiama?' },
          { role: 'agent', message: 'Non posso garantirle un orario. Come si chiama?' },
          { role: 'user', message: 'Perfetto.' },
        ],
      });
      await attendi(20);
      assert.equal(inviate.length, 1);
      assert.equal(inviate[0].richiamata.numero, '+393331234567');
      assert.equal(inviate[0].richiamata.nome, null);
      assert.match(inviate[0].richiamata.motivo, /ha chiuso la chiamata/);

      // Senza richiesta di richiamata, o con il numero della struttura: nessuna email.
      await fine(s, { conversation_id: 'conv_n', ...variabili, metadata: { phone_call: { external_number: '+393331234567' } },
        transcript: [{ role: 'agent', message: 'Benvenuto, la faccio richiamare.' }, { role: 'user', message: 'Avete il parcheggio?' }, { role: 'agent', message: 'Sì, gratuito.' }] });
      await fine(s, { conversation_id: 'conv_s', ...variabili, metadata: { phone_call: { external_number: '+3907611564612' } },
        transcript: [{ role: 'user', message: 'Mi richiamate?' }] });
      await attendi(20);
      assert.equal(inviate.length, 1);
    } finally {
      s.close();
    }
  });

  test('riconoscimento della richiamata interrotta', () => {
    const m = (ruolo, content) => ({ role: ruolo, content });
    // Il benvenuto offre sempre la richiamata: da solo non conta.
    assert.equal(richiamataInterrotta([m('assistant', 'Oppure la faccio richiamare.'), m('user', 'Prezzo?'), m('assistant', 'Mi dica il numero di notti.')]), false);
    assert.equal(richiamataInterrotta([m('assistant', 'Benvenuto'), m('assistant', 'Vuole che la faccia richiamare?'), m('assistant', 'Mi dice il suo nome?')]), true);
    assert.equal(richiamataInterrotta([m('user', 'Mi può ricontattare?')]), true);
  });
});
