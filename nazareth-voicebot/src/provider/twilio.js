// Adattatore Twilio: traduce i webhook Twilio in eventi del centralino e le azioni in TwiML.
// È l'unico file che conosce Twilio; per cambiare provider si scrive un adattatore nuovo.
const express = require('express');
const twilio = require('twilio');
const { creaGettone, twimlRelay, creaServerRelay, PERCORSO_WS, PERCORSO_FINE } = require('./twilio-relay');

const { twiml } = twilio;

// Percorsi dei webhook: /voice è quello da configurare nella console Twilio.
const PERCORSI = {
  chiamataInArrivo: '/voice',
  esitoInoltro: '/dial-status',
  silenzio: '/assistente',
  parlato: '/handle-speech',
  prosegui: '/prosegui',
  esitoAgente: '/agente-esterno-status',
};

// Secondi di attesa della risposta dell'agente esterno prima di passare all'assistente interno.
const ATTESA_AGENTE_SEC = 15;

// DialCallStatus di Twilio → esito neutro.
// https://www.twilio.com/docs/voice/twiml/dial
const ESITI_DIAL = {
  completed: 'risposto',
  answered: 'risposto',
  busy: 'occupato',
  'no-answer': 'nessuna_risposta',
  failed: 'fallito',
  canceled: 'annullato',
};

/**
 * @param {object} opzioni
 * @param {string} opzioni.voce            voce TTS, es. Polly.Bianca-Neural
 * @param {boolean} opzioni.validaFirma    verifica X-Twilio-Signature (true in produzione)
 * @param {string} [opzioni.publicBaseUrl] URL pubblico configurato su Twilio
 * @param {string} [opzioni.authToken]     default: TWILIO_AUTH_TOKEN
 * @param {object} [opzioni.relay]          voce in streaming (ConversationRelay): { attivo, ttsProvider, voice, silenzioMs }
 */
function creaProviderTwilio({ voce, validaFirma = true, publicBaseUrl, authToken = process.env.TWILIO_AUTH_TOKEN, relay = {} } = {}) {
  let centralinoCollegato = null;
  const serverRelay = relay.attivo
    ? creaServerRelay({
      centralino: () => centralinoCollegato,
      segreto: authToken || '',
      silenzioMs: relay.silenzioMs,
      log: (evento, dettagli) => console.log(JSON.stringify({ ts: new Date().toISOString(), evento, ...dettagli })),
    })
    : null;

  // Con lo streaming attivo il primo ascolto apre la sessione ConversationRelay: il testo
  // da dire prima diventa il benvenuto letto da Twilio.
  function renderizzaRelay(listaAzioni, req) {
    const indice = listaAzioni.findIndex((a) => a.tipo === 'ascolta');
    if (!serverRelay || indice === -1 || !req?.body?.CallSid) return null;
    const prima = listaAzioni.slice(0, indice);
    if (prima.some((a) => a.tipo !== 'parla')) return null;
    const base = publicBaseUrl ? new URL(publicBaseUrl) : new URL(`https://${req.get('host')}`);
    return twimlRelay({
      wssUrl: `wss://${base.host}${PERCORSO_WS}`,
      benvenuto: prima.map((a) => a.testo).join(' '),
      gettone: creaGettone(authToken || '', req.body.CallSid),
      lingua: listaAzioni[indice].lingua,
      config: relay,
    });
  }

  function renderizza(listaAzioni) {
    const response = new twiml.VoiceResponse();

    for (const azione of listaAzioni) {
      switch (azione.tipo) {
        case 'parla':
          response.say({ voice: voce, language: azione.lingua }, azione.testo);
          break;
        case 'ascolta': {
          response.gather({
            input: 'speech',
            language: azione.lingua,
            speechTimeout: 'auto',
            action: PERCORSI.parlato,
            method: 'POST',
          });
          // Raggiunto solo se il Gather termina senza input vocale.
          const query = new URLSearchParams({
            motivo: azione.contesto.motivo,
            tentativo: String(azione.contesto.tentativo),
          });
          response.redirect({ method: 'POST' }, `${PERCORSI.silenzio}?${query}`);
          break;
        }
        case 'inoltra':
          response.dial(
            { action: PERCORSI.esitoInoltro, method: 'POST', timeout: azione.squilloSec },
            azione.numero
          );
          break;
        case 'riaggancia':
          response.hangup();
          break;
        case 'collega': {
          // Agente vocale esterno via SIP. answerOnBridge: il chiamante sente squillare
          // finché l'agente non risponde. Alla fine Twilio chiama esitoAgente.
          const query = new URLSearchParams({ motivo: azione.contesto?.motivo ?? '' });
          const dial = response.dial({
            action: `${PERCORSI.esitoAgente}?${query}`,
            method: 'POST',
            timeout: ATTESA_AGENTE_SEC,
            answerOnBridge: true,
          });
          // L'id della chiamata viaggia nell'header SIP X-Chiamata: ElevenLabs lo rende come
          // variabile sip_chiamata e lo rimanda a fine chiamata, per l'archivio.
          const rif = /^[A-Za-z0-9]{1,64}$/.test(azione.rif ?? '') ? azione.rif : null;
          dial.sip(rif ? `${azione.uri}${azione.uri.includes('?') ? '&' : '?'}x-chiamata=${rif}` : azione.uri);
          break;
        }
        case 'prosegui':
          response.redirect(
            { method: 'POST' },
            `${PERCORSI.prosegui}?${new URLSearchParams({ motivo: azione.contesto?.motivo ?? '' })}`
          );
          break;
        default:
          throw new Error(`Azione non supportata da Twilio: ${azione.tipo}`);
      }
    }

    return response.toString();
  }

  function router(centralino) {
    centralinoCollegato = centralino;
    const r = express.Router();

    // Twilio invia i parametri dei webhook come application/x-www-form-urlencoded.
    r.use(express.urlencoded({ extended: false }));

    // Verifica che le richieste arrivino davvero da Twilio (header X-Twilio-Signature).
    const webhookOptions = { validate: validaFirma };
    if (publicBaseUrl) {
      const url = new URL(publicBaseUrl);
      webhookOptions.host = url.host;
      webhookOptions.protocol = url.protocol.replace(':', '');
    }
    const verificaTwilio = authToken ? twilio.webhook(authToken, webhookOptions) : twilio.webhook(webhookOptions);

    // Il numero chiamato serve a distinguere più linee sullo stesso server (per esempio la demo).
    const gestisci = (creaEvento) => async (req, res) => {
      const azioni = await centralino.gestisci({ ...creaEvento(req), numeroChiamato: req.body.To || null });
      res.type('text/xml').send(renderizzaRelay(azioni, req) ?? renderizza(azioni));
    };

    // Fine della sessione in streaming: congedo o inoltro passati con "end", oppure
    // sessione fallita (voce non valida, errore): si continua con i webhook classici.
    r.post(PERCORSO_FINE, verificaTwilio, async (req, res) => {
      let passaggio = null;
      try {
        passaggio = req.body.HandoffData ? JSON.parse(req.body.HandoffData) : null;
      } catch {
        passaggio = null;
      }
      if (Array.isArray(passaggio?.azioni)) return res.type('text/xml').send(renderizza(passaggio.azioni));
      if (req.body.SessionStatus === 'failed' || req.body.ErrorCode) {
        console.log(JSON.stringify({ ts: new Date().toISOString(), chiamataId: req.body.CallSid, evento: 'relay_fallito', codice: req.body.ErrorCode ?? null }));
        const azioni = await centralino.gestisci({
          tipo: 'silenzio',
          chiamataId: req.body.CallSid,
          contesto: { motivo: 'continua', tentativo: 1 },
          numeroChiamato: req.body.To || null,
        });
        return res.type('text/xml').send(renderizza(azioni));
      }
      return res.type('text/xml').send(renderizza([{ tipo: 'riaggancia' }]));
    });

    r.post(PERCORSI.chiamataInArrivo, verificaTwilio, gestisci((req) => ({
      tipo: 'chiamata_in_arrivo',
      chiamataId: req.body.CallSid,
    })));

    r.post(PERCORSI.esitoInoltro, verificaTwilio, gestisci((req) => ({
      tipo: 'esito_inoltro',
      chiamataId: req.body.CallSid,
      esito: ESITI_DIAL[req.body.DialCallStatus] ?? 'fallito',
    })));

    r.post(PERCORSI.esitoAgente, verificaTwilio, gestisci((req) => ({
      tipo: 'esito_agente',
      chiamataId: req.body.CallSid,
      esito: ESITI_DIAL[req.body.DialCallStatus] ?? 'fallito',
      contesto: { motivo: String(req.query.motivo ?? '') },
    })));

    r.post(PERCORSI.silenzio, verificaTwilio, gestisci((req) => ({
      tipo: 'silenzio',
      chiamataId: req.body.CallSid,
      contesto: { motivo: req.query.motivo, tentativo: Number.parseInt(req.query.tentativo, 10) || 1 },
    })));

    r.post(PERCORSI.prosegui, verificaTwilio, gestisci((req) => ({
      tipo: 'prosegui',
      chiamataId: req.body.CallSid,
      contesto: { motivo: String(req.query.motivo ?? '') },
    })));

    r.post(PERCORSI.parlato, verificaTwilio, gestisci((req) => ({
      tipo: 'parlato',
      chiamataId: req.body.CallSid,
      testo: req.body.SpeechResult || '',
      numeroChiamante: req.body.From || null,
    })));

    return r;
  }

  return {
    nome: relay.attivo ? 'twilio-streaming' : 'twilio',
    router,
    renderizza,
    PERCORSI,
    // Con lo streaming attivo il WebSocket va agganciato al server HTTP.
    collegaWebSocket: serverRelay ? (server) => serverRelay.collega(server) : () => {},
    chiudi: () => serverRelay?.chiudi(),
  };
}

module.exports = { creaProviderTwilio, ESITI_DIAL };
