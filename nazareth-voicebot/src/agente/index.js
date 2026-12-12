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
const { numeroProponibile, normalizzaNumero } = require('../centralino/numeri');

// Con il webhook di fine chiamata attivo, l'email di richiamata aspetta la trascrizione per
// contenere la conversazione intera. Se la trascrizione non arriva, parte comunque dopo questo tempo.
const ATTESA_TRASCRIZIONE_MS = 5 * 60 * 1000;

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

/**
 * Firma del webhook ElevenLabs, header "t=<secondi>,v0=<hex>": HMAC-SHA256 del segreto su
 * "<t>.<corpo>", valida fino a 30 minuti (stesso controllo di webhooks.constructEvent dell'SDK).
 */
function firmaValida(intestazione, corpo, segreto, adessoMs = Date.now()) {
  if (!intestazione || !segreto) return false;
  const parti = String(intestazione).split(',');
  const t = parti.find((p) => p.startsWith('t='))?.slice(2);
  const v0 = parti.find((p) => p.startsWith('v0='));
  if (!t || !v0 || !/^\d+$/.test(t)) return false;
  if (Number(t) * 1000 < adessoMs - 30 * 60 * 1000) return false;
  const atteso = `v0=${crypto.createHmac('sha256', segreto).update(`${t}.${corpo}`).digest('hex')}`;
  return uguali(v0, atteso);
}

/**
 * Domande senza risposta dall'analisi di fine chiamata di ElevenLabs: campo
 * domande_senza_risposta, più domande separate da "|". Al massimo 5 per chiamata.
 */
const NESSUNA = /^(nessun[ao]?|niente|n\/?a|none|-|—)\.?$/i;
function domandeSenzaRisposta(analisi) {
  const valore = analisi?.data_collection_results?.domande_senza_risposta?.value;
  if (typeof valore !== 'string') return [];
  return [...new Set(valore
    .split(/\s*\|\s*|\n+/)
    .map((d) => d.replace(/\s+/g, ' ').trim())
    .filter((d) => d.length >= 4 && !NESSUNA.test(d))
    .map((d) => d.slice(0, 200)))]
    .slice(0, 5);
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
 * @param {string} [opzioni.segretoWebhook] ELEVENLABS_WEBHOOK_SECRET: firma del webhook di fine chiamata
 * @param {(chiamataId: string, ruolo: 'cliente'|'assistente', testo: string, extra?: { numero?: string }) => void} [opzioni.trascrivi]
 *   archivio delle conversazioni (lo stesso del bot interno)
 */
function creaRouterAgente({
  token,
  strumentoDisponibilita,
  notificaRichiamata,
  richiamataDisponibile,
  isReceptionChiusa,
  log = () => {},
  now = () => Date.now(),
  segretoWebhook = null,
  trascrivi = () => {},
  // Sposta in archivio quello che gli strumenti hanno scritto sotto el-<conversazione>.
  unisci = () => {},
  // Domanda a cui l'agente non ha saputo rispondere: email a chi gestisce il bot. Non deve lanciare.
  segnalaMancante = () => {},
  // Numeri della struttura, da non usare mai come recapito del cliente.
  numeriEsclusi = [],
  attesaTrascrizioneMs = ATTESA_TRASCRIZIONE_MS,
}) {
  const router = express.Router();
  const limiteDisponibilita = creaLimite({ max: 60, finestraMs: 60 * 60 * 1000, now });
  const limiteRichiamate = creaLimite({ max: 10, finestraMs: 60 * 60 * 1000, now });
  const limitePerNumero = creaLimite({ max: 3, finestraMs: 24 * 60 * 60 * 1000, now });

  const idChiamata = (body) => `el-${testo(body?.conversation_id, 80) ?? 'senza-id'}`;

  // Richiamate registrate durante la chiamata, in attesa della trascrizione: conversazione → { dati, timer }.
  const richiamateInAttesa = new Map();
  function inviaRichiamata(dati) {
    return Promise.resolve()
      .then(() => notificaRichiamata(dati))
      .then((inviata) => log(dati.chiamataId, 'richiamata_agente_email', { esito: inviata ? 'inviata' : 'non_inviata' }))
      .catch((error) => log(dati.chiamataId, 'richiamata_agente_email', { esito: 'errore', tipo: error?.name }));
  }
  // Conversazione di ElevenLabs nel formato dell'email (come quella del bot interno).
  const comeMessaggi = (transcript) => (Array.isArray(transcript) ? transcript : [])
    .map((t) => ({ role: t?.role === 'user' ? 'user' : 'assistant', content: testo(t?.message, 4000) }))
    .filter((m) => m.content);

  // Fine chiamata (webhook post_call_transcription di ElevenLabs): la conversazione entra
  // nell'archivio come quelle del bot interno, quindi anche nel report del mattino.
  // Registrato prima del parser JSON: la firma si verifica sul corpo così come è arrivato.
  // Protetto dalla firma HMAC (stesso schema dell'SDK ElevenLabs), non da AGENTE_TOKEN.
  const giaArchiviate = new Set();
  router.post('/agente/fine', express.raw({ type: '*/*', limit: '2mb' }), (req, res) => {
    if (!segretoWebhook) return res.status(503).json({ errore: 'webhook non configurato' });
    const grezzo = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : '';
    if (!firmaValida(req.get('elevenlabs-signature'), grezzo, segretoWebhook, now())) {
      return res.status(401).json({ errore: 'firma non valida' });
    }
    let evento;
    try {
      evento = JSON.parse(grezzo);
    } catch {
      return res.status(400).json({ errore: 'corpo non valido' });
    }
    if (evento?.type !== 'post_call_transcription') return res.json({ ricevuto: true, ignorato: true });

    const dati = evento.data ?? {};
    const conversazione = testo(dati.conversation_id, 80);
    // ElevenLabs riprova gli invii: una conversazione si archivia una volta sola.
    if (!conversazione || giaArchiviate.has(conversazione)) return res.json({ ricevuto: true });
    giaArchiviate.add(conversazione);
    if (giaArchiviate.size > 2000) giaArchiviate.delete(giaArchiviate.values().next().value);

    // Il bot passa all'agente il CallSid di Twilio nell'header SIP X-Chiamata, che ElevenLabs
    // rende come sip_chiamata: la conversazione si aggancia alla stessa chiamata dell'archivio.
    const variabili = dati.conversation_initiation_client_data?.dynamic_variables ?? {};
    const sid = typeof variabili.sip_chiamata === 'string' && /^CA[0-9a-f]{32}$/i.test(variabili.sip_chiamata)
      ? variabili.sip_chiamata
      : null;
    const chiamataId = sid ?? `el-${conversazione}`;
    if (!sid) {
      // Chiamata arrivata all'agente senza passare dal bot (per esempio una prova dal browser).
      log(chiamataId, 'assistente', { motivo: variabili.reception === 'chiusa' ? 'chiusa' : 'occupata' });
    }
    const numero = testo(dati.metadata?.phone_call?.external_number, 30);
    let primoCliente = true;
    for (const turno of Array.isArray(dati.transcript) ? dati.transcript : []) {
      const detto = testo(turno?.message, 4000);
      if (!detto) continue;
      if (turno.role === 'user') {
        trascrivi(chiamataId, 'cliente', detto, primoCliente && numero ? { numero } : {});
        primoCliente = false;
      } else {
        trascrivi(chiamataId, 'assistente', detto);
      }
    }
    if (!sid) log(chiamataId, 'chiusura', { causa: 'agente_esterno' });
    // Prezzi e richiamata, chiesti durante la chiamata, sono archiviati con l'id della
    // conversazione: finiscono nella stessa chiamata della trascrizione.
    if (sid) unisci(`el-${conversazione}`, sid);

    const messaggi = comeMessaggi(dati.transcript);
    const inAttesa = richiamateInAttesa.get(conversazione);
    if (inAttesa) {
      // Richiamata registrata durante la chiamata: ora l'email parte con la conversazione intera.
      clearTimeout(inAttesa.timer);
      richiamateInAttesa.delete(conversazione);
      inviaRichiamata({ ...inAttesa.dati, chiamataId, messages: messaggi.length ? messaggi : inAttesa.dati.messages });
    } else {
      // Il cliente voleva essere richiamato ma ha chiuso prima di lasciare i dati: la reception
      // riceve comunque la richiesta, con il numero da cui ha chiamato.
      const recapito = numeroProponibile(numero, numeriEsclusi) ? normalizzaNumero(numero) : null;
      if (recapito && richiamataDisponibile() && richiamataInterrotta(messaggi)) {
        log(chiamataId, 'richiamata_interrotta');
        inviaRichiamata({
          chiamataId,
          richiamata: {
            nome: null,
            numero: recapito,
            motivo: 'Il cliente ha chiuso la chiamata mentre lasciava i dati per la richiamata: vedi conversazione.',
          },
          numeroChiamante: recapito,
          messages: messaggi,
          ricevutaIl: now(),
        });
      }
    }
    log(chiamataId, 'agente_archiviato', { turni: Array.isArray(dati.transcript) ? dati.transcript.length : 0, collegata: Boolean(sid) });

    // Domande senza risposta, estratte da ElevenLabs a fine chiamata (campo
    // domande_senza_risposta): stessa segnalazione del bot interno (email, archivio, report).
    const domande = domandeSenzaRisposta(dati.analysis);
    for (const domanda of domande) {
      log(chiamataId, 'informazione_mancante');
      Promise.resolve()
        .then(() => segnalaMancante({ chiamataId, domanda, ts: now() }))
        .catch((error) => log(chiamataId, 'informazione_mancante_errore', { tipo: error?.name }));
    }
    return res.json({ ricevuto: true, mancanti: domande.length });
  });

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
    const dati = {
      chiamataId,
      richiamata: { nome, numero, motivo },
      numeroChiamante: testo(req.body?.numero_chiamante, 30),
      messages: [{ role: 'assistant', content: `(Conversazione con l'agente vocale ElevenLabs ${chiamataId}: vedi la cronologia dell'agente.)` }],
      ricevutaIl: now(),
      tempi,
    };
    const conversazione = testo(req.body?.conversation_id, 80);
    if (segretoWebhook && conversazione && !richiamateInAttesa.has(conversazione)) {
      // L'email aspetta la trascrizione di fine chiamata, per contenere la conversazione.
      const timer = setTimeout(() => {
        richiamateInAttesa.delete(conversazione);
        inviaRichiamata(dati);
      }, attesaTrascrizioneMs);
      timer.unref?.();
      richiamateInAttesa.set(conversazione, { dati, timer });
      log(chiamataId, 'richiamata_agente', { esito: 'registrata' });
      return res.json({ esito: 'registrata', tempi, istruzione: `Di' al chiamante che hai lasciato il messaggio e che la reception lo richiama ${tempi}.` });
    }
    const inviata = await notificaRichiamata(dati);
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

// Il cliente aveva chiesto la richiamata, o l'agente gli stava chiedendo nome o numero.
function richiamataInterrotta(messaggi) {
  const diCliente = messaggi.filter((m) => m.role === 'user').map((m) => m.content);
  const diAgente = messaggi.filter((m) => m.role === 'assistant').map((m) => m.content);
  const ultimaAgente = diAgente.at(-1) ?? '';
  return diCliente.some((t) => /richiam|ricontatt/i.test(t))
    || (/\b(nome|numero)\b/i.test(ultimaAgente) && diAgente.slice(1).some((t) => /richiam/i.test(t)));
}

module.exports = { creaRouterAgente, richiamataInterrotta, annoProssimo, normalizzaDate, creaLimite, firmaValida, domandeSenzaRisposta };
