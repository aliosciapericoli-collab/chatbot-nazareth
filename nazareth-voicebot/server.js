// Entry point del voicebot telefonico Nazareth.
// Collega il centralino (logica, indipendente dal provider) all'adattatore del provider scelto.
require('dotenv').config();

const express = require('express');
const { creaAssistente } = require('./src/claude');
const { creaConversationStore } = require('./src/conversation-store');
const { creaCentralino, logPredefinito } = require('./src/centralino/centralino');
const { isReceptionChiusa, RECEPTION_MODE } = require('./src/centralino/orario');
const { MESSAGGIO_RIPIEGO } = require('./src/centralino/messaggi');
const { creaProvider } = require('./src/provider');
const { creaMetriche } = require('./src/dashboard/metriche');
const { creaRegistroTwilio } = require('./src/dashboard/registro-twilio');
const { creaDashboard } = require('./src/dashboard');
const { creaNotificatoreRichiamata, componiEmail } = require('./src/notifiche/email-richiamata');
const { creaArchivio } = require('./src/archivio/archivio');
const { creaSegnalatoreMancanti } = require('./src/notifiche/informazioni-mancanti');
const { creaReportGiornaliero } = require('./src/notifiche/report-giornaliero');
const Anthropic = require('@anthropic-ai/sdk');
const { CLIENT_NAME } = require('./src/marchio');
const { creaAssistenteDemo, MESSAGGI_DEMO, stessoNumero } = require('./src/demo/linea-demo');
const { creaClientWuBook } = require('./src/disponibilita/wubook');
const { creaStrumentoDisponibilita } = require('./src/disponibilita/strumento');
const { creaRouterAgente } = require('./src/agente');

const PORT = process.env.PORT || 3000;

// Ultima difesa oltre al timeout interno di src/claude.js: la risposta al provider deve
// partire comunque prima dei suoi limiti (15 secondi per Twilio).
const LIMITE_RISPOSTA_MS = (Number.parseInt(process.env.CLAUDE_TIMEOUT_MS, 10) || 8000) + 1000;

/**
 * Crea l'app Express. Le dipendenze si possono sostituire nei test.
 */
function createApp({
  // Se non viene passato, l'assistente si crea con lo strumento di verifica disponibilità.
  assistente,
  // Client WuBook sostituibile nei test.
  wubook = creaClientWuBook({
    ep: process.env.WUBOOK_EP || undefined,
    timeoutMs: Number.parseInt(process.env.WUBOOK_TIMEOUT_MS, 10) || undefined,
  }),
  conversazioni = creaConversationStore(),
  limiteRispostaMs = LIMITE_RISPOSTA_MS,
  provider = creaProvider(),
  metriche = creaMetriche(),
  registroTwilio = creaRegistroTwilio({
    accountSid: process.env.TWILIO_ACCOUNT_SID,
    authToken: process.env.TWILIO_AUTH_TOKEN,
  }),
  dashboardPassword = process.env.DASHBOARD_PASSWORD,
  // Trasporto email sostituibile nei test; di default SMTP dalle variabili d'ambiente.
  trasportoEmail,
  // Archivio delle conversazioni su Postgres (DATABASE_URL); senza URL resta spento.
  // Assistente della linea demo sostituibile nei test.
  assistenteDemo,
  archivio = creaArchivio({
    databaseUrl: process.env.DATABASE_URL,
    giorni: Number.parseInt(process.env.ARCHIVIO_GIORNI, 10) || undefined,
    log: logPredefinito,
  }),
} = {}) {
  // Ogni evento va nei log, nelle metriche della dashboard e nell'archivio.
  const log = (chiamataId, evento, dettagli) => {
    logPredefinito(chiamataId, evento, dettagli);
    metriche.registra(chiamataId, evento, dettagli);
    archivio.evento(chiamataId, evento, dettagli);
  };

  // Prezzi e disponibilità in tempo reale (WUBOOK_ENABLED=false per disattivarli).
  const disponibilitaAttiva = process.env.WUBOOK_ENABLED !== 'false';
  const strumentoDisponibilita = disponibilitaAttiva ? creaStrumentoDisponibilita({ wubook, log }) : null;
  assistente ??= creaAssistente({
    strumenti: strumentoDisponibilita ? [strumentoDisponibilita] : [],
  });

  const notificatore = creaNotificatoreRichiamata({
    host: process.env.SMTP_HOST,
    port: process.env.SMTP_PORT,
    user: process.env.SMTP_USER,
    pass: process.env.SMTP_PASS,
    to: process.env.CALLBACK_EMAIL_TO,
    from: process.env.CALLBACK_EMAIL_FROM,
    transport: trasportoEmail,
    log,
  });

  // L'email parte come prima; in archivio ne resta una copia identica, anche se non è partita.
  const notificaRichiamata = async (datiRicevuti) => {
    // Nell'email resta scritto cosa è stato promesso al cliente (di notte dalle 7:30, di giorno in giornata).
    const dati = {
      ...datiRicevuti,
      tempi: datiRicevuti.tempi ?? (isReceptionChiusa() ? 'dalle sette e trenta del mattino' : 'appena possibile, in giornata'),
    };
    const inviata = await notificatore.invia(dati);
    if (archivio.attivo) {
      const { subject, text } = componiEmail(dati);
      archivio.email(dati.chiamataId, {
        destinatario: notificatore.destinatario,
        oggetto: subject,
        testo: text,
        esito: inviata ? 'inviata' : 'non_inviata',
      });
    }
    return inviata;
  };

  // Domande senza risposta nella base di conoscenza: email a chi gestisce il bot
  // (INFO_MANCANTI_EMAIL_TO, altrimenti lo stesso indirizzo delle richiamate).
  const destinatarioMancanti = process.env.INFO_MANCANTI_EMAIL_TO || notificatore.destinatario;
  const segnalatoreMancanti = creaSegnalatoreMancanti({
    inviaEmail: notificatore.configurato ? notificatore.inviaTesto : null,
    destinatario: destinatarioMancanti,
    archivio,
    cliente: CLIENT_NAME,
    log,
  });

  // Report del mattino (REPORT_EMAIL_TO, altrimenti l'indirizzo delle domande senza risposta):
  // statistiche del giorno prima, domande senza risposta e prompt pronto per Claude Code.
  const destinatarioReport = process.env.REPORT_EMAIL_TO || destinatarioMancanti;
  const reportGiornaliero = process.env.REPORT_ATTIVO === 'false' ? null : creaReportGiornaliero({
    archivio,
    registroTwilio,
    mancantiRecenti: segnalatoreMancanti.recenti,
    inviaEmail: notificatore.configurato ? notificatore.inviaTesto : null,
    destinatario: destinatarioReport,
    client: process.env.ANTHROPIC_API_KEY ? new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY }) : null,
    model: process.env.REPORT_MODEL || 'claude-haiku-4-5-20251001',
    cliente: CLIENT_NAME,
    branch: process.env.RENDER_GIT_BRANCH || undefined,
    ora: Number.parseInt(process.env.REPORT_ORA, 10) || undefined,
    log,
  });

  const inoltroReception = process.env.RECEPTION_FORWARD !== 'false';
  const maxTurni = Number.parseInt(process.env.CONVERSATION_MAX_TURNS, 10) || 10;
  // Agente vocale ElevenLabs (ELEVENLABS_SIP_URI, es. sip:+3907611564612@sip.rtc.elevenlabs.io;transport=tcp):
  // risponde lui al posto dell'assistente interno, che resta di riserva se non risponde.
  // Si spegne togliendo la variabile.
  const agenteEsterno = /^sips?:\S+$/.test(process.env.ELEVENLABS_SIP_URI || '') ? process.env.ELEVENLABS_SIP_URI : null;

  const centralino = creaCentralino({
    assistente,
    conversazioni,
    limiteRispostaMs,
    // Numero della reception in formato E.164 (+39 0761 156 4612).
    numeroReception: process.env.RECEPTION_PHONE_NUMBER || '+3907611564612',
    // Secondi di squillo verso la reception prima di passare all'assistente virtuale.
    squilloSec: Number.parseInt(process.env.RECEPTION_DIAL_TIMEOUT, 10) || 20,
    // false se la reception viene già fatta squillare prima (es. Asterisk con Messagenet).
    inoltroReception,
    // Domande massime per chiamata, per limitare durata e costi.
    maxTurni,
    notificaRichiamata,
    // Si rilegge a ogni domanda: se l'accesso SMTP fallisce il bot smette di offrire la richiamata.
    richiamataDisponibile: notificatore.disponibile,
    // Numeri della struttura: se il trasferimento li presenta come chiamante, non vanno proposti.
    numeriEsclusi: [process.env.RECEPTION_PHONE_NUMBER || '+3907611564612', process.env.TWILIO_PHONE_NUMBER].filter(Boolean),
    log,
    trascrivi: archivio.trascrivi,
    giorniConservazione: archivio.attivo ? archivio.giorni : 0,
    segnalaMancante: segnalatoreMancanti.segnala,
    agenteEsterno,
  });

  // Linea demo (DEMO_PHONE_NUMBER): stesso server, ma struttura dimostrativa. Le sue chiamate
  // non entrano nelle metriche né nell'archivio del cliente e non mandano email alla reception.
  const numeroDemo = process.env.DEMO_PHONE_NUMBER || null;
  const centralinoDemo = numeroDemo ? creaCentralino({
    assistente: assistenteDemo ?? creaAssistenteDemo(),
    conversazioni: creaConversationStore(),
    limiteRispostaMs,
    numeroReception: null,
    inoltroReception: false,
    isReceptionChiusa: () => true,
    maxTurni: Number.parseInt(process.env.DEMO_MAX_TURNS, 10) || 8,
    richiamataDisponibile: false,
    messaggi: MESSAGGI_DEMO,
    log: (chiamataId, evento, dettagli) => logPredefinito(chiamataId, evento, { ...dettagli, linea: 'demo' }),
  }) : null;
  const instradamento = {
    gestisci(evento) {
      if (centralinoDemo && stessoNumero(evento?.numeroChiamato, numeroDemo)) return centralinoDemo.gestisci(evento);
      return centralino.gestisci(evento);
    },
  };

  const app = express();

  // Dietro un proxy (Render, Railway, ecc.) serve per ricostruire l'URL https usato
  // nella verifica della firma del provider.
  app.set('trust proxy', true);

  app.get('/health', (req, res) => {
    res.json({ status: 'ok', provider: provider.nome });
  });

  app.use(creaDashboard({
    password: dashboardPassword,
    tokenAnalisi: process.env.ANALISI_TOKEN,
    metriche,
    registroTwilio,
    archivio,
    mancanti: segnalatoreMancanti,
    configurazione: () => ({
      provider: provider.nome,
      modello: assistente.model ?? null,
      receptionAdesso: isReceptionChiusa() ? 'chiusa' : 'aperta',
      receptionMode: RECEPTION_MODE,
      inoltroReception,
      timeoutClaudeMs: Number.parseInt(process.env.CLAUDE_TIMEOUT_MS, 10) || 8000,
      maxTurni,
      voce: process.env.TTS_VOICE || 'Polly.Bianca-Neural',
      disponibilitaWuBook: disponibilitaAttiva,
      emailRichiamata: notificatore.configurato ? process.env.CALLBACK_EMAIL_TO || 'info@nazarethresidence.com' : null,
      emailSospesa: notificatore.configurato && !notificatore.disponibile(),
      versione: process.env.RENDER_GIT_COMMIT?.slice(0, 7) ?? null,
      archivioGiorni: archivio.attivo ? archivio.giorni : null,
      lineaDemo: numeroDemo,
      emailMancanti: segnalatoreMancanti.configurato ? destinatarioMancanti : null,
      agenteEsterno: Boolean(agenteEsterno),
    }),
  }));

  // Strumenti per l'agente vocale ElevenLabs (prezzi WuBook e richiamata), solo se attivati.
  if (process.env.AGENTE_ATTIVO === 'true') {
    app.use(creaRouterAgente({
      token: process.env.AGENTE_TOKEN || null,
      strumentoDisponibilita,
      notificaRichiamata,
      richiamataDisponibile: notificatore.disponibile,
      isReceptionChiusa,
      log,
      // Conversazioni dell'agente nell'archivio (webhook di fine chiamata firmato).
      segretoWebhook: process.env.ELEVENLABS_WEBHOOK_SECRET || null,
      trascrivi: archivio.trascrivi,
      unisci: archivio.unisci,
      numeriEsclusi: [process.env.RECEPTION_PHONE_NUMBER || '+3907611564612', process.env.TWILIO_PHONE_NUMBER].filter(Boolean),
      // Domande senza risposta dell'agente: email, archivio e report come per il bot interno.
      segnalaMancante: segnalatoreMancanti.segnala,
    }));
  }

  app.use(provider.router(instradamento));

  app.locals.reportGiornaliero = reportGiornaliero;
  app.locals.notificatore = notificatore;
  return app;
}

if (require.main === module) {
  const provider = creaProvider();
  if (provider.nome === 'twilio' && process.env.TWILIO_VALIDATE_SIGNATURE !== 'false' && !process.env.TWILIO_AUTH_TOKEN) {
    console.warn('TWILIO_AUTH_TOKEN non impostato: le richieste Twilio verranno rifiutate.');
  }
  if (RECEPTION_MODE !== 'auto') {
    console.warn(`RECEPTION_MODE=${RECEPTION_MODE}: l'orario della reception viene ignorato.`);
  }
  if (!process.env.SMTP_HOST) {
    console.warn('SMTP_HOST non impostato: il bot non offre la richiamata finché l\'email non è configurata.');
  } else if (!process.env.CALLBACK_EMAIL_FROM && !process.env.SMTP_USER) {
    console.warn('SMTP_HOST impostato ma manca il mittente (CALLBACK_EMAIL_FROM o SMTP_USER): la richiamata resta disattivata.');
  } else {
    console.log(`Richiamata attiva: email a ${process.env.CALLBACK_EMAIL_TO || 'info@nazarethresidence.com'} tramite ${process.env.SMTP_HOST}.`);
  }
  if (!process.env.ANTHROPIC_API_KEY) {
    console.warn('ANTHROPIC_API_KEY non impostata: l\'assistente risponderà solo con il messaggio di ripiego.');
  }
  const registroTwilio = creaRegistroTwilio({
    accountSid: process.env.TWILIO_ACCOUNT_SID,
    authToken: process.env.TWILIO_AUTH_TOKEN,
  });
  const archivio = creaArchivio({
    databaseUrl: process.env.DATABASE_URL,
    giorni: Number.parseInt(process.env.ARCHIVIO_GIORNI, 10) || undefined,
    log: logPredefinito,
  });
  if (archivio.attivo) {
    console.log(`Archivio conversazioni attivo: conservazione ${archivio.giorni} giorni.`);
    // Ogni 10 minuti: chiamate ricevute dal registro Twilio e pulizia di quelle scadute.
    archivio.avvia({ leggiRegistro: registroTwilio.disponibile ? () => registroTwilio.chiamateRecenti() : undefined });
  } else {
    console.warn('DATABASE_URL non impostato: le conversazioni non vengono archiviate.');
  }
  const app = createApp({ provider, registroTwilio, archivio });
  // Accesso SMTP verificato all'avvio e poi ogni SMTP_VERIFICA_MINUTI (default 15): se Gmail
  // rifiuta le credenziali il bot smette di promettere richiamate che nessuno riceverebbe.
  app.locals.notificatore.avviaVerifica({
    ogniMs: (Number.parseInt(process.env.SMTP_VERIFICA_MINUTI, 10) || 15) * 60 * 1000,
  });
  const report = app.locals.reportGiornaliero;
  if (report?.attivo) {
    console.log(`Report giornaliero attivo: ogni mattina dalle ${report.ora} a ${report.destinatario}.`);
    report.avvia();
  }
  const server = app.listen(PORT, () => {
    console.log(`nazareth-voicebot in ascolto sulla porta ${PORT} (provider: ${provider.nome})`);
  });
  // Voce in streaming: il WebSocket di ConversationRelay vive sullo stesso server.
  provider.collegaWebSocket?.(server);
}

module.exports = { createApp, isReceptionChiusa, MESSAGGIO_RIPIEGO };
