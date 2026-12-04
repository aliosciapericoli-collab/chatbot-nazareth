// Accesso in sola lettura alle API della dashboard con ANALISI_TOKEN (Authorization: Bearer).
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

process.env.TWILIO_AUTH_TOKEN = 'token_di_test';
process.env.RECEPTION_MODE = 'chiusa';
delete process.env.DATABASE_URL;
delete process.env.DEMO_PHONE_NUMBER;

const { createApp } = require('../server');

const TOKEN = 'a'.repeat(40);

async function conApp(token, fn) {
  if (token === undefined) delete process.env.ANALISI_TOKEN;
  else process.env.ANALISI_TOKEN = token;
  const app = createApp({ assistente: { rispondi: async () => ({ testo: 'ok', fine: false }) }, dashboardPassword: 'password-di-prova-lunga' });
  delete process.env.ANALISI_TOKEN;
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  try {
    await fn(`http://localhost:${server.address().port}`);
  } finally {
    server.close();
  }
}

const get = (url, token) => fetch(url, token ? { headers: { authorization: `Bearer ${token}` } } : {});

describe('token di analisi', () => {
  test('con il token giusto si leggono le API, senza o con token sbagliato no', async () => {
    await conApp(TOKEN, async (base) => {
      for (const percorso of ['/dashboard/api/archivio', '/dashboard/api/mancanti', '/dashboard/api/stato']) {
        assert.equal((await get(base + percorso, TOKEN)).status, 200, percorso);
        assert.equal((await get(base + percorso)).status, 401, percorso);
        assert.equal((await get(base + percorso, 'b'.repeat(40))).status, 401, percorso);
      }
      // Il token non apre la pagina né permette altro che le API in lettura.
      assert.match(await (await get(`${base}/dashboard`, TOKEN)).text(), /action="\/dashboard\/login"/);
    });
  });

  test('token troppo corto o assente: disattivato', async () => {
    await conApp('corto', async (base) => {
      assert.equal((await get(`${base}/dashboard/api/archivio`, 'corto')).status, 401);
    });
    await conApp(undefined, async (base) => {
      assert.equal((await get(`${base}/dashboard/api/archivio`, 'undefined')).status, 401);
    });
  });
});
