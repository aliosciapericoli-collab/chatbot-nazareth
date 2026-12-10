// Strumenti per l'agente vocale ElevenLabs (prova del 29/11/2026).
// L'agente gestisce da solo la conversazione (voce, turni, interruzioni) e chiama questi
// endpoint per le due cose che deve fare il server: prezzi e disponibilità su WuBook e la
// richiamata della reception via email. Il bot telefonico attuale resta com'è.
//
// Sicurezza: se AGENTE_TOKEN è impostato, ogni richiesta deve portare l'header
// x-agente-token uguale. In ogni caso le richieste sono limitate nel tempo, così l'endpoint
// della richiamata non può essere usato per riempire di email la reception.
const crypto = require('node:crypto');
const express = require('express');
const { formatInTimeZone } = require('date-fns-tz');
const { INTRO } = require('../centralino/messaggi');

const TIMEZONE = process.env.TIMEZONE || 'Europe/Rome';
const ISO = /^\d{4}-\d{2}-\d{2}$/;

function uguali(a, b) {
  const x = Buffer.from(String(a ?? ''));
  const y = Buffer.from(String(b ?? ''));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

/**
 * Il modello può sbagliare l'anno (per esempio "28 gennaio" detto a novembre): una data già
 * passata diventa la stessa data dell'anno dopo. Le date effettive tornano all'agente, che
 * le ripete al cliente.
 */
function annoProssimo(iso, oggi) {
  if (!ISO.test(iso ?? '') || iso >= oggi) return iso;
  const [, mese, giorno] = iso.split('-');
  for (let anno = Number(oggi.slice(0, 4)); anno <= Number(oggi.slice(0, 4)) + 1; anno += 1) {
    const candidata = `${anno}-${mese}-${giorno}`;
    if (candidata >= oggi) return candidata;
  }
  return iso;
}

function normalizzaDate(input, oggi) {
  const arrivo = annoProssimo(input.arrivo, oggi);
  let partenza = input.partenza;
  if (ISO.test(partenza ?? '') && partenza <= arrivo) partenza = annoProssimo(partenza, arrivo);
  if (ISO.test(partenza ?? '') && partenza <= arrivo) {
    // Partenza ancora prima dell'arrivo: si prova l'anno dopo l'arrivo (soggiorni a cavallo d'anno).
    const [, m, g] = partenza.split('-');
    partenza = `${Number(arrivo.slice(0, 4)) + 1}-${m}-${g}`;
  }
  return { ...input, arrivo, ...(partenza ? { partenza } : {}) };
}

/** Limite semplice in memoria: al massimo `max` richieste per chiave ogni `finestraMs`. */
function creaLimite({ max, finestraMs, now = () => Date.now() }) {
  const storico = new Map();
  return (chiave) => {
    const adesso = now();
    const recenti = (storico.get(chiave) ?? []).filter((t) => adesso - t < finestraMs);
    if (recenti.length >= max) {
      storico.set(chiave, recenti);
      return false;
    }
    recenti.push(adesso);
    storico.set(chiave, recenti);
    return true;
  };
}

function testo(valore, max) {
  if (typeof valore !== 'string') return null;
  const t = valore.replace(/\s+/g, ' ').trim();
  return t ? t.slice(0, max) : null;
}

/**
 * @param {object} opzioni
 * @param {string} [opzioni.token]                       AGENTE_TOKEN
 * @param {{ esegui: Function }|null} opzioni.strumentoDisponibilita
 * @param {(dati: object) => Promise<boolean>} opzioni.notificaRichiamata
 * @param {() => boolean} opzioni.richiamataDisponibile
 * @param {() => boolean} opzioni.isReceptionChiusa
 * @param {(chiamataId: string, evento: string, dettagli?: object) => void} [opzioni.log]
 */
function creaRouterAgente({
  token,
  strumentoDisponibilita,
  notificaRichiamata,
  richiamataDisponibile,
  isReceptionChiusa,
  log = () => {},
  now = () => Date.now(),
}) {
  const router = express.Router();
  const limiteDisponibilita = creaLimite({ max: 60, finestraMs: 60 * 60 * 1000, now });
  const limiteRichiamate = creaLimite({ max: 10, finestraMs: 60 * 60 * 1000, now });
  const limitePerNumero = creaLimite({ max: 3, finestraMs: 24 * 60 * 60 * 1000, now });

  const idChiamata = (body) => `el-${testo(body?.conversation_id, 80) ?? 'senza-id'}`;

  router.use('/agente', express.json({ limit: '16kb' }), (req, res, next) => {
    if (token && !uguali(req.get('x-agente-token'), token)) {
      return res.status(401).json({ errore: 'non autorizzato' });
    }
    return next();
  });

  router.post('/agente/disponibilita', async (req, res) => {
    const chiamataId = idChiamata(req.body);
    if (!strumentoDisponibilita) {
      return res.json({ esito: 'verifica_non_riuscita', istruzione: 'La verifica dei prezzi è spenta: rimanda al sito o offri la richiamata. Non dare prezzi.' });
    }
    if (!limiteDisponibilita('tutte')) {
      return res.json({ esito: 'verifica_non_riuscita', istruzione: 'Troppe verifiche in poco tempo: rimanda al sito o offri la richiamata. Non dare prezzi.' });
    }
    const oggi = formatInTimeZone(new Date(now()), TIMEZONE, 'yyyy-MM-dd');
    const input = normalizzaDate({
      arrivo: testo(req.body?.arrivo, 10),
      partenza: testo(req.body?.partenza, 10) ?? undefined,
      notti: req.body?.notti == null || req.body.notti === '' ? undefined : Number(req.body.notti),
      adulti: Number(req.body?.adulti),
      bambini: req.body?.bambini == null || req.body.bambini === '' ? 0 : Number(req.body.bambini),
    }, oggi);
    const r = await strumentoDisponibilita.esegui(input, { chiamataId });
    let risultato;
    try {
      risultato = JSON.parse(r.contenuto);
    } catch {
      risultato = { esito: 'verifica_non_riuscita', istruzione: 'Verifica non riuscita: non dare prezzi.' };
    }
    return res.json({ oggi, ...risultato });
  });

  router.post('/agente/richiamata', async (req, res) => {
    const chiamataId = idChiamata(req.body);
    const tempi = isReceptionChiusa() ? 'dalle sette e trenta del mattino' : 'appena possibile, in giornata';
    if (!richiamataDisponibile()) {
      log(chiamataId, 'richiamata_agente', { esito: 'non_disponibile' });
      return res.json({ esito: 'non_disponibile', istruzione: 'Il messaggio non si può lasciare in questo momento: rimanda a WhatsApp o all\'email.' });
    }
    const nome = testo(req.body?.nome, 80);
    const numero = testo(req.body?.numero, 30);
    const motivo = testo(req.body?.motivo, 400);
    if (!nome || !numero || (numero.match(/\d/g) ?? []).length < 6) {
      return res.json({ esito: 'dati_mancanti', istruzione: 'Servono nome e numero di telefono completo: chiedili al chiamante.' });
    }
    if (!limiteRichiamate('tutte') || !limitePerNumero(numero.replace(/\D/g, ''))) {
      log(chiamataId, 'richiamata_agente', { esito: 'limite' });
      return res.json({ esito: 'non_disponibile', istruzione: 'Il messaggio non si può lasciare in questo momento: rimanda a WhatsApp o all\'email.' });
    }
    const inviata = await notificaRichiamata({
      chiamataId,
      richiamata: { nome, numero, motivo },
      numeroChiamante: testo(req.body?.numero_chiamante, 30),
      messages: [{ role: 'assistant', content: `(Conversazione con l'agente vocale ElevenLabs ${chiamataId}: vedi la cronologia dell'agente.)` }],
      ricevutaIl: now(),
      tempi,
    });
    log(chiamataId, 'richiamata_agente', { esito: inviata ? 'registrata' : 'non_inviata' });
    return res.json(inviata
      ? { esito: 'registrata', tempi, istruzione: `Di' al chiamante che hai lasciato il messaggio e che la reception lo richiama ${tempi}.` }
      : { esito: 'non_registrata', istruzione: 'Il messaggio non è partito: scusati e rimanda a WhatsApp o all\'email.' });
  });

  // Inizio di ogni chiamata (webhook "conversation initiation" di ElevenLabs): stesso benvenuto
  // del bot interno. Di notte quello breve; di giorno dice che la reception è occupata e offre
  // la richiamata se l'email alla reception funziona (scelta dell'8/12/2026).
  router.post('/agente/inizio', (req, res) => {
    const chiusa = isReceptionChiusa();
    const richiamata = Boolean(richiamataDisponibile());
    const benvenuto = chiusa ? INTRO.chiusa : richiamata ? INTRO.occupata : INTRO.occupataSenzaRichiamata;
    log(`el-${testo(req.body?.call_sid, 80) ?? 'senza-id'}`, 'agente_inizio', { reception: chiusa ? 'chiusa' : 'occupata' });
    return res.json({
      type: 'conversation_initiation_client_data',
      dynamic_variables: {
        reception: chiusa ? 'chiusa' : 'occupata',
        richiamata_disponibile: richiamata ? 'si' : 'no',
      },
      conversation_config_override: { agent: { first_message: benvenuto } },
    });
  });

  return router;
}

module.exports = { creaRouterAgente, annoProssimo, normalizzaDate, creaLimite };
