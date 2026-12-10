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
