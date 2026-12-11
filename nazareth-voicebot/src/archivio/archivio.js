// Archivio delle chiamate su Postgres: conversazione completa, copia delle email di
// richiamata ed esito di ogni chiamata, consultabili dalla dashboard.
// Senza DATABASE_URL l'archivio è spento e il voicebot funziona come prima.
//
// Regole:
// - le scritture non bloccano mai la chiamata: partono in coda, una chiamata alla volta
//   nell'ordine in cui accadono, e un errore del database non arriva al chiamante;
// - nei log finiscono solo codici tecnici, mai il testo delle conversazioni;
// - dopo GIORNI di conservazione (predefinito 90) tutto viene cancellato in automatico.
const { Pool } = require('pg');

const GIORNI_PREDEFINITI = 90;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS vocalba_chiamate (
  call_sid     text PRIMARY KEY,
  inizio       timestamptz NOT NULL DEFAULT now(),
  fine         timestamptz,
  numero       text,
  ingresso     text,
  esito        text,
  argomenti    text[] NOT NULL DEFAULT '{}',
  preventivo   numeric,
  richiamata   text,
  durata_sec   integer,
  stato_linea  text,
  costo        numeric,
  valuta       text,
  aggiornata   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS vocalba_chiamate_inizio ON vocalba_chiamate (inizio DESC);
CREATE TABLE IF NOT EXISTS vocalba_messaggi (
  id        bigserial PRIMARY KEY,
  call_sid  text NOT NULL REFERENCES vocalba_chiamate (call_sid) ON DELETE CASCADE,
  ts        timestamptz NOT NULL DEFAULT now(),
  ruolo     text NOT NULL,
  testo     text NOT NULL
);
CREATE INDEX IF NOT EXISTS vocalba_messaggi_chiamata ON vocalba_messaggi (call_sid, id);
CREATE TABLE IF NOT EXISTS vocalba_email (
  id            bigserial PRIMARY KEY,
  call_sid      text NOT NULL REFERENCES vocalba_chiamate (call_sid) ON DELETE CASCADE,
  ts            timestamptz NOT NULL DEFAULT now(),
  destinatario  text,
  oggetto       text NOT NULL,
  testo         text NOT NULL,
  esito         text NOT NULL
);
CREATE INDEX IF NOT EXISTS vocalba_email_chiamata ON vocalba_email (call_sid);
CREATE TABLE IF NOT EXISTS vocalba_mancanti (
  id        bigserial PRIMARY KEY,
  call_sid  text NOT NULL REFERENCES vocalba_chiamate (call_sid) ON DELETE CASCADE,
  ts        timestamptz NOT NULL DEFAULT now(),
  domanda   text NOT NULL
);
CREATE INDEX IF NOT EXISTS vocalba_mancanti_ts ON vocalba_mancanti (ts DESC);
CREATE TABLE IF NOT EXISTS vocalba_report (
  giorno   date PRIMARY KEY,
  inviato  timestamptz NOT NULL DEFAULT now()
);
`;

// Riga della chiamata: si crea al primo evento e poi si aggiorna.
const ASSICURA = 'INSERT INTO vocalba_chiamate (call_sid) VALUES ($1) ON CONFLICT (call_sid) DO NOTHING';

// Stato della richiamata per evento del centralino.
const RICHIAMATE = {
  richiamata_richiesta: 'in_invio',
  richiamata_email_inviata: 'email_inviata',
  richiamata_email_non_inviata: 'email_non_inviata',
  richiamata_email_errore: 'email_non_inviata',
};

const TESTO_MAX = 4000;
const testoLimitato = (t) => String(t ?? '').slice(0, TESTO_MAX);

// Il servizio interno di Render ha un nome host senza punti e non usa TLS; da fuori serve.
function opzioniSsl(databaseUrl) {
  if (process.env.DATABASE_SSL === 'false') return false;
  if (process.env.DATABASE_SSL === 'true') return { rejectUnauthorized: false };
  try {
    const host = new URL(databaseUrl).hostname;
    if (!host.includes('.') || host === '127.0.0.1') return false;
    return { rejectUnauthorized: false };
  } catch {
    return false;
  }
}

function archivioSpento() {
  const nulla = () => {};
  const vuoto = async () => null;
  return {
    attivo: false,
    giorni: 0,
    evento: nulla,
    trascrivi: nulla,
    unisci: nulla,
    email: nulla,
    mancante: nulla,
    mancanti: vuoto,
    datiPeriodo: vuoto,
    reportGiaInviato: async () => false,
    segnaReport: async () => true,
    sincronizza: vuoto,
    pulisci: vuoto,
    elenco: vuoto,
    dettaglio: vuoto,
    attendi: async () => {},
    avvia: nulla,
    chiudi: async () => {},
  };
}

/**
 * @param {object} opzioni
 * @param {string} [opzioni.databaseUrl] DATABASE_URL; senza URL né pool l'archivio è spento
 * @param {import('pg').Pool} [opzioni.pool] pool già creato (test)
 * @param {number} [opzioni.giorni] giorni di conservazione (ARCHIVIO_GIORNI)
 * @param {(chiamataId: string|null, evento: string, dettagli?: object) => void} [opzioni.log]
 */
function creaArchivio({ databaseUrl, pool, giorni = GIORNI_PREDEFINITI, log = () => {} } = {}) {
  if (!pool && !databaseUrl) return archivioSpento();

  const db = pool ?? new Pool({
    connectionString: databaseUrl,
    ssl: opzioniSsl(databaseUrl),
    max: 5,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 5000,
  });
  // Un errore su una connessione inattiva non deve far cadere il processo.
  db.on('error', (error) => log(null, 'archivio_errore', { operazione: 'connessione', codice: error.code }));

  // Lo schema si crea una volta; se il database non risponde si riprova alla scrittura dopo.
  let schema = null;
  function pronto() {
    schema ??= db.query(SCHEMA).catch((error) => {
      schema = null;
      throw error;
    });
    return schema;
  }

  // Code per chiamata: le scritture della stessa chiamata restano in ordine.
  const code = new Map();
  const inVolo = new Set();
  function accoda(chiamataId, operazione, lavoro) {
    if (!chiamataId) return;
    const precedente = code.get(chiamataId) ?? Promise.resolve();
    const prossima = precedente
      .then(pronto)
      .then(lavoro)
      .catch((error) => log(chiamataId, 'archivio_errore', { operazione, codice: error.code ?? error.name }));
    code.set(chiamataId, prossima);
    inVolo.add(prossima);
    prossima.finally(() => {
      inVolo.delete(prossima);
      if (code.get(chiamataId) === prossima) code.delete(chiamataId);
    });
  }

  // Crea la riga se manca, poi la aggiorna: così vale anche il primo evento della chiamata.
  async function aggiorna(chiamataId, set, valori = []) {
    await db.query(ASSICURA, [chiamataId]);
    await db.query(`UPDATE vocalba_chiamate SET ${set}, aggiornata = now() WHERE call_sid = $1`, [chiamataId, ...valori]);
  }

  /** Eventi del centralino (gli stessi dei log): esito, argomenti, preventivi, richiamate. */
  function evento(chiamataId, nome, dettagli = {}) {
    switch (nome) {
      case 'assistente':
        return accoda(chiamataId, nome, () => aggiorna(chiamataId, 'ingresso = $2',
          [dettagli.motivo === 'chiusa' ? 'reception_chiusa' : 'reception_non_disponibile']));
      case 'inoltro_reception':
        return accoda(chiamataId, nome, () => aggiorna(chiamataId, "ingresso = COALESCE(vocalba_chiamate.ingresso, 'inoltro_reception')"));
      case 'domanda':
        if (!dettagli.argomenti?.length) return undefined;
        return accoda(chiamataId, nome, () => aggiorna(chiamataId,
          'argomenti = ARRAY(SELECT DISTINCT unnest(vocalba_chiamate.argomenti || $2::text[]))', [dettagli.argomenti]));
      case 'verifica_disponibilita':
        if (dettagli.esito !== 'disponibile' || typeof dettagli.prezzoMinimo !== 'number') return undefined;
        return accoda(chiamataId, nome, () => aggiorna(chiamataId, 'preventivo = $2', [dettagli.prezzoMinimo]));
      case 'chiusura':
        return accoda(chiamataId, nome, () => aggiorna(chiamataId, 'esito = $2, fine = now()', [dettagli.causa ?? null]));
      default:
        if (RICHIAMATE[nome]) return accoda(chiamataId, nome, () => aggiorna(chiamataId, 'richiamata = $2', [RICHIAMATE[nome]]));
        return undefined;
    }
  }

  /** Una battuta della conversazione, esattamente come è stata detta o trascritta. */
  function trascrivi(chiamataId, ruolo, testo, { numero } = {}) {
    if (!testo) return;
    accoda(chiamataId, 'trascrizione', async () => {
      if (numero) await aggiorna(chiamataId, 'numero = COALESCE(vocalba_chiamate.numero, $2)', [numero]);
      else await db.query(ASSICURA, [chiamataId]);
      await db.query('INSERT INTO vocalba_messaggi (call_sid, ruolo, testo) VALUES ($1, $2, $3)', [chiamataId, ruolo, testoLimitato(testo)]);
    });
  }

  /**
   * Sposta tutto quello che è archiviato sotto `da` nella chiamata `a` e cancella `da`.
   * Serve all'agente ElevenLabs: gli strumenti (prezzi, richiamata) arrivano durante la
   * chiamata con l'id della conversazione, la trascrizione a fine chiamata con il CallSid.
   */
  function unisci(da, a) {
    if (!da || !a || da === a) return;
    accoda(a, 'unione', async () => {
      // Prima finiscono le scritture ancora in coda sulla riga da spostare.
      await (code.get(da) ?? Promise.resolve()).catch(() => {});
      const client = await db.connect();
      try {
        await client.query('BEGIN');
        await client.query(ASSICURA, [a]);
        for (const tabella of ['vocalba_messaggi', 'vocalba_email', 'vocalba_mancanti']) {
          await client.query(`UPDATE ${tabella} SET call_sid = $2 WHERE call_sid = $1`, [da, a]);
        }
        await client.query(
          `UPDATE vocalba_chiamate AS c SET
             richiamata = COALESCE(c.richiamata, d.richiamata),
             preventivo = COALESCE(c.preventivo, d.preventivo),
             argomenti = ARRAY(SELECT DISTINCT unnest(c.argomenti || d.argomenti)),
             aggiornata = now()
           FROM vocalba_chiamate AS d WHERE c.call_sid = $2 AND d.call_sid = $1`,
          [da, a]
        );
        await client.query('DELETE FROM vocalba_chiamate WHERE call_sid = $1', [da]);
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        throw error;
      } finally {
        client.release();
      }
    });
  }

  /** Copia identica dell'email di richiamata inviata (o non inviata) alla reception. */
  function email(chiamataId, { destinatario, oggetto, testo, esito }) {
    accoda(chiamataId, 'email', async () => {
      await db.query(ASSICURA, [chiamataId]);
      await db.query(
        'INSERT INTO vocalba_email (call_sid, destinatario, oggetto, testo, esito) VALUES ($1, $2, $3, $4, $5)',
        [chiamataId, destinatario ?? null, oggetto, testo, esito]
      );
    });
  }

  /** Domanda a cui la base di conoscenza non risponde (riassunta dal bot, senza dati personali). */
  function mancante(chiamataId, domanda) {
    if (!domanda) return;
    accoda(chiamataId, 'mancante', async () => {
      await db.query(ASSICURA, [chiamataId]);
      await db.query('INSERT INTO vocalba_mancanti (call_sid, domanda) VALUES ($1, $2)', [chiamataId, testoLimitato(domanda)]);
    });
  }

  /** Ultime domande senza risposta, dalla più recente. */
  async function mancanti({ limite = 50 } = {}) {
    await pronto();
    const r = await db.query(
      'SELECT ts, domanda, call_sid FROM vocalba_mancanti ORDER BY ts DESC LIMIT $1',
      [Math.min(Math.max(Number(limite) || 50, 1), 200)]
    );
    return r.rows.map((m) => ({ ts: m.ts.toISOString(), domanda: m.domanda, chiamata: m.call_sid }));
  }

  /**
   * Dati di un periodo per il report giornaliero: chiamate, domande senza risposta e
   * frasi dei clienti (per l'analisi delle richieste).
   * @param {{ da: Date, a: Date }} periodo
   */
  async function datiPeriodo({ da, a }) {
    await pronto();
    const c = await db.query('SELECT * FROM vocalba_chiamate WHERE inizio >= $1 AND inizio < $2 ORDER BY inizio', [da, a]);
    const m = await db.query('SELECT ts, domanda FROM vocalba_mancanti WHERE ts >= $1 AND ts < $2 ORDER BY ts', [da, a]);
    const f = await db.query(
      "SELECT call_sid, testo FROM vocalba_messaggi WHERE ruolo = 'cliente' AND ts >= $1 AND ts < $2 ORDER BY call_sid, id LIMIT 400",
      [da, a]
    );
    return {
      chiamate: c.rows.map(riga),
      mancanti: m.rows.map((r) => ({ ts: r.ts.toISOString(), domanda: r.domanda })),
      frasiClienti: f.rows.map((r) => ({ chiamata: r.call_sid, testo: r.testo })),
    };
  }

  /** true se il report di quel giorno (yyyy-MM-dd) è già partito: evita doppioni ai riavvii. */
  async function reportGiaInviato(giorno) {
    await pronto();
    const r = await db.query('SELECT 1 FROM vocalba_report WHERE giorno = $1', [giorno]);
    return r.rows.length > 0;
  }

  /** Segna il report come inviato; false se un altro processo l'ha già segnato. */
  async function segnaReport(giorno) {
    await pronto();
    const r = await db.query('INSERT INTO vocalba_report (giorno) VALUES ($1) ON CONFLICT DO NOTHING', [giorno]);
    return r.rowCount > 0;
  }

  /**
   * Sincronizza il registro del provider: ogni chiamata ricevuta entra nell'archivio,
   * anche quelle chiuse prima di parlare, con durata, stato e costo.
   * @param {Array<{ sid: string, from?: string, startTime?: Date|string, endTime?: Date|string,
   *   duration?: string|number, status?: string, price?: string|number|null, priceUnit?: string,
   *   direction?: string, parentCallSid?: string|null }>} chiamate
   */
  async function sincronizza(chiamate) {
    await pronto();
    let importate = 0;
    for (const c of chiamate) {
      // Solo le chiamate in arrivo: gli inoltri sono tratte figlie della stessa telefonata.
      if (!c.sid || (c.direction && c.direction !== 'inbound') || c.parentCallSid) continue;
      await db.query(
        `INSERT INTO vocalba_chiamate (call_sid, inizio, fine, numero, durata_sec, stato_linea, costo, valuta)
         VALUES ($1, COALESCE($2, now()), $3, $4, $5, $6, $7, $8)
         ON CONFLICT (call_sid) DO UPDATE SET
           inizio = COALESCE($2, vocalba_chiamate.inizio),
           fine = COALESCE(vocalba_chiamate.fine, $3),
           numero = COALESCE(vocalba_chiamate.numero, $4),
           durata_sec = $5, stato_linea = $6, costo = $7, valuta = $8, aggiornata = now()`,
        [
          c.sid,
          c.startTime ? new Date(c.startTime) : null,
          c.endTime ? new Date(c.endTime) : null,
          c.from || null,
          Number(c.duration) || 0,
          c.status || null,
          // Il provider riporta i costi come numeri negativi; vuoto finché non è tariffata.
          c.price == null || c.price === '' ? null : Math.abs(Number(c.price)),
          c.priceUnit || null,
        ]
      );
      importate += 1;
    }
    return importate;
  }

  /** Cancella tutto ciò che è più vecchio del periodo di conservazione. */
  async function pulisci() {
    await pronto();
    const r = await db.query("DELETE FROM vocalba_chiamate WHERE inizio < now() - make_interval(days => $1)", [giorni]);
    return r.rowCount;
  }

  /**
   * Elenco per la dashboard, dalla più recente, a pagine.
   * @param {{ prima?: string, cerca?: string, limite?: number }} filtri
   */
  async function elenco({ prima, cerca, limite = 25 } = {}) {
    await pronto();
    const testoCerca = cerca ? `%${String(cerca).slice(0, 100).replace(/[\\%_]/g, (c) => `\\${c}`)}%` : null;
    const righe = await db.query(
      `SELECT c.call_sid, c.inizio, c.fine, c.numero, c.ingresso, c.esito, c.argomenti, c.preventivo,
              c.richiamata, c.durata_sec, c.stato_linea, c.costo, c.valuta,
              (SELECT count(*) FROM vocalba_messaggi m WHERE m.call_sid = c.call_sid AND m.ruolo = 'cliente')::int AS domande,
              (SELECT m.testo FROM vocalba_messaggi m WHERE m.call_sid = c.call_sid AND m.ruolo = 'cliente' ORDER BY m.id LIMIT 1) AS prima_domanda,
              EXISTS (SELECT 1 FROM vocalba_email e WHERE e.call_sid = c.call_sid) AS con_email
         FROM vocalba_chiamate c
        WHERE ($1::timestamptz IS NULL OR c.inizio < $1)
          AND ($2::text IS NULL OR c.numero ILIKE $2
               OR EXISTS (SELECT 1 FROM vocalba_messaggi m WHERE m.call_sid = c.call_sid AND m.testo ILIKE $2))
        ORDER BY c.inizio DESC
        LIMIT $3`,
      [prima ? new Date(prima) : null, testoCerca, Math.min(Math.max(Number(limite) || 25, 1), 100) + 1]
    );
    const altre = righe.rows.length > limite;
    const chiamate = righe.rows.slice(0, limite).map(riga);
    const totale = await db.query('SELECT count(*)::int AS n FROM vocalba_chiamate');
    return {
      chiamate,
      altre,
      prossima: altre ? chiamate.at(-1).inizio : null,
      totale: totale.rows[0].n,
      giorni,
    };
  }

  /** Una chiamata con tutta la conversazione e le email. */
  async function dettaglio(chiamataId) {
    await pronto();
    const c = await db.query('SELECT * FROM vocalba_chiamate WHERE call_sid = $1', [chiamataId]);
    if (!c.rows.length) return null;
    const messaggi = await db.query('SELECT ts, ruolo, testo FROM vocalba_messaggi WHERE call_sid = $1 ORDER BY id', [chiamataId]);
    const email = await db.query('SELECT ts, destinatario, oggetto, testo, esito FROM vocalba_email WHERE call_sid = $1 ORDER BY id', [chiamataId]);
    const senzaRisposta = await db.query('SELECT domanda FROM vocalba_mancanti WHERE call_sid = $1 ORDER BY id', [chiamataId]);
    return {
      ...riga(c.rows[0]),
      messaggi: messaggi.rows.map((m) => ({ ts: m.ts.toISOString(), ruolo: m.ruolo, testo: m.testo })),
      email: email.rows.map((e) => ({ ts: e.ts.toISOString(), destinatario: e.destinatario, oggetto: e.oggetto, testo: e.testo, esito: e.esito })),
      mancanti: senzaRisposta.rows.map((m) => m.domanda),
    };
  }

  function riga(r) {
    return {
      id: r.call_sid,
      inizio: r.inizio.toISOString(),
      fine: r.fine ? r.fine.toISOString() : null,
      numero: r.numero,
      ingresso: r.ingresso,
      esito: r.esito,
      argomenti: r.argomenti ?? [],
      preventivo: r.preventivo == null ? null : Number(r.preventivo),
      richiamata: r.richiamata,
      durataSec: r.durata_sec,
      statoLinea: r.stato_linea,
      costo: r.costo == null ? null : Number(r.costo),
      valuta: r.valuta,
      domande: r.domande ?? undefined,
      primaDomanda: r.prima_domanda ?? undefined,
      conEmail: r.con_email ?? undefined,
    };
  }

  /**
   * Avvia i lavori periodici: sincronizzazione del registro telefonico e pulizia.
   * @param {{ leggiRegistro?: () => Promise<Array<object>>, ogniMs?: number }} opzioni
   */
  /**
   * Righe dell'agente ElevenLabs rimaste senza trascrizione (el-<conversazione>: prezzi o
   * richiamata chiesti durante la chiamata, ma la trascrizione non le ha collegate) si
   * uniscono alla chiamata Twilio passata all'agente in quel momento, se è una sola.
   * Si aspettano `margineMs` perché la trascrizione di fine chiamata abbia il tempo di arrivare.
   * @returns {Promise<number>} righe unite
   */
  async function riconciliaAgente({ margineMs = 15 * 60 * 1000 } = {}) {
    await pronto();
    const orfane = await db.query(
      `SELECT c.call_sid, c.inizio FROM vocalba_chiamate c
        WHERE c.call_sid LIKE 'el-%' AND c.inizio < now() - make_interval(secs => $1)
          AND NOT EXISTS (SELECT 1 FROM vocalba_messaggi m WHERE m.call_sid = c.call_sid)`,
      [margineMs / 1000]
    );
    let unite = 0;
    for (const { call_sid: da, inizio } of orfane.rows) {
      const candidate = await db.query(
        `SELECT call_sid FROM vocalba_chiamate
          WHERE call_sid LIKE 'CA%' AND esito = 'agente_esterno'
            AND $1 >= inizio
            AND $1 <= GREATEST(COALESCE(fine, inizio), inizio + make_interval(secs => COALESCE(durata_sec, 0))) + interval '2 minutes'`,
        [inizio]
      );
      if (candidate.rows.length !== 1) continue;
      unisci(da, candidate.rows[0].call_sid);
      unite += 1;
    }
    return unite;
  }

  function avvia({ leggiRegistro, ogniMs = 10 * 60 * 1000 } = {}) {
    const giro = async () => {
      try {
        if (leggiRegistro) {
          const importate = await sincronizza(await leggiRegistro());
          log(null, 'archivio_sincronizzato', { chiamate: importate });
        }
        const unite = await riconciliaAgente();
        if (unite) log(null, 'archivio_agente_unito', { chiamate: unite });
        const cancellate = await pulisci();
        if (cancellate) log(null, 'archivio_pulito', { chiamate: cancellate });
      } catch (error) {
        log(null, 'archivio_errore', { operazione: 'sincronizzazione', codice: error.code ?? error.name, status: error.status });
      }
    };
    giro();
    setInterval(giro, ogniMs).unref();
  }

  return {
    attivo: true,
    giorni,
    evento,
    trascrivi,
    unisci,
    riconciliaAgente,
    email,
    mancante,
    mancanti,
    datiPeriodo,
    reportGiaInviato,
    segnaReport,
    sincronizza,
    pulisci,
    elenco,
    dettaglio,
    // Attende le scritture in coda (test e chiusura ordinata).
    attendi: async () => { while (inVolo.size) await Promise.allSettled([...inVolo]); },
    avvia,
    chiudi: async () => {
      while (inVolo.size) await Promise.allSettled([...inVolo]);
      if (!pool) await db.end();
    },
  };
}

module.exports = { creaArchivio, GIORNI_PREDEFINITI, SCHEMA };
