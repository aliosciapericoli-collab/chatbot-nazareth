// Voce in streaming con Twilio ConversationRelay (VOICE_STREAMING=true).
// Twilio trascrive e legge la voce; il server riceve le frasi del cliente su un WebSocket
// e risponde con il testo, che Twilio comincia a leggere subito. Così spariscono i passaggi
// webhook → TwiML → sintesi completa di ogni turno.
//
// La logica resta nel centralino: questo file traduce il protocollo WebSocket in eventi
// (parlato, silenzio, prosegui) e le azioni in messaggi. Congedi e inoltri non passano dal
// WebSocket: la sessione si chiude con "end" e il resto lo legge il webhook di fine sessione,
// così la frase di saluto non viene mai tagliata.
// https://www.twilio.com/docs/voice/twiml/connect/conversationrelay
// https://www.twilio.com/docs/voice/conversationrelay/websocket-messages
const crypto = require('node:crypto');
const twilio = require('twilio');
const { WebSocketServer } = require('ws');

const PERCORSO_WS = '/relay';
// Versi senza contenuto ("ehm", "mh", "ah"): arrivano anche mentre il bot parla e non meritano
// una risposta. "Sì", "no", "ok" invece restano risposte vere.
const SOLO_VERSO = /^[\s.,;:!?…-]*(?:e+h*m*|m+h*|u+h+m*|a+h+|o+h+)?[\s.,;:!?…-]*$/i;
// Millisecondi di parlato per carattere, per sapere quando il bot ha finito di leggere.
const MS_PER_CARATTERE = 75;
// Dopo un'interruzione si aspetta una frase vera per questo tempo; se non arriva (era un
// "eh", un colpo di tosse, un rumore) il bot riprende da dove si era fermato.
const ATTESA_RIPRESA_MS = 1800;

// Parte della risposta non ancora letta quando Twilio ha fermato la voce.
function parteNonLetta(testo, letto) {
  const t = String(testo ?? '');
  const l = String(letto ?? '').trim();
  if (!l) return t.trim();
  if (t.startsWith(l)) return t.slice(l.length).trim();
  // Twilio può normalizzare spazi e punteggiatura: si contano le parole già lette.
  const parole = t.split(/\s+/);
  const lette = l.split(/\s+/).length;
  return parole.slice(lette).join(' ').trim();
}
const PERCORSO_FINE = '/relay-fine';
const VALIDITA_GETTONE_MS = 2 * 60 * 1000;
const ATTESA_SETUP_MS = 10000;

// Gettone monouso legato alla chiamata: entra nel TwiML (risposta a un webhook firmato da
// Twilio) e torna nel messaggio "setup". Senza gettone valido la connessione si chiude.
function creaGettone(segreto, callSid, adesso = Date.now()) {
  const scade = adesso + VALIDITA_GETTONE_MS;
  const firma = crypto.createHmac('sha256', segreto).update(`${callSid}.${scade}`).digest('base64url');
  return `${scade}.${firma}`;
}

function gettoneValido(segreto, callSid, gettone, adesso = Date.now()) {
  if (typeof gettone !== 'string' || !callSid) return false;
  const [scade, firma] = gettone.split('.');
  if (!scade || !firma || Number(scade) < adesso) return false;
  const attesa = crypto.createHmac('sha256', segreto).update(`${callSid}.${scade}`).digest();
  const ricevuta = Buffer.from(firma, 'base64url');
  return ricevuta.length === attesa.length && crypto.timingSafeEqual(ricevuta, attesa);
}

// TTS_VOICE è nel formato di <Say> ("Google.it-IT-Chirp3-HD-Aoede", "Polly.Bianca-Neural"):
// ConversationRelay vuole provider e voce separati.
function voceRelay(ttsVoice) {
  const [prefisso, ...resto] = String(ttsVoice || '').split('.');
  const provider = { Google: 'Google', Polly: 'Amazon' }[prefisso];
  return provider && resto.length ? { ttsProvider: provider, voice: resto.join('.') } : {};
}

/**
 * TwiML che apre la sessione ConversationRelay, con il benvenuto letto da Twilio.
 * @param {object} opzioni
 */
function twimlRelay({ wssUrl, benvenuto, gettone, lingua, config }) {
  const response = new twilio.twiml.VoiceResponse();
  const connect = response.connect({ action: PERCORSO_FINE, method: 'POST' });
  const attributi = {
    url: wssUrl,
    language: lingua,
    transcriptionProvider: config.transcriptionProvider || 'Google',
    ...(config.speechModel ? { speechModel: config.speechModel } : {}),
    // Il benvenuto contiene la dichiarazione di assistente virtuale: si ascolta per intero.
    welcomeGreetingInterruptible: 'none',
    interruptible: config.interrompibile || 'speech',
    // "high" (default di Twilio): bastava un rumore per troncare la risposta; "medium": bastava
    // un "eh" (prova del 29/11). "low" vuole parlato più lungo e sicuro; insieme a
    // reportInputDuringAgentSpeech le frasi dette sopra la risposta arrivano comunque.
    interruptSensitivity: config.sensibilitaInterruzione || 'low',
    // Quello che il cliente dice mentre il bot parla arriva comunque al server, anche se non
    // interrompe la voce: con il default di Twilio ("none") veniva buttato via e il bot,
    // non ricevendo nulla, chiedeva "è ancora in linea?".
    reportInputDuringAgentSpeech: config.ascoltoDuranteRisposta || 'speech',
    // Scarta dalla trascrizione le parole uguali a quelle del bot (eco della linea). Spento per
    // default: può scartare anche parole vere del cliente.
    echoPromptFiltering: config.filtroEco === true,
    ...(config.ttsProvider ? { ttsProvider: config.ttsProvider } : {}),
    ...(config.voice ? { voice: config.voice } : {}),
  };
  if (benvenuto) attributi.welcomeGreeting = benvenuto;
  const relay = connect.conversationRelay(attributi);
  relay.parameter({ name: 'gettone', value: gettone });
  return response.toString();
}

/**
 * Server WebSocket della sessione. Una coda per chiamata tiene in ordine gli eventi.
 * @param {object} opzioni
 * @param {() => { gestisci(evento: object): Promise<object[]> }} opzioni.centralino
 * @param {string} opzioni.segreto        TWILIO_AUTH_TOKEN
 * @param {number} [opzioni.silenzioMs]    attesa dopo la risposta prima di "è ancora in linea?"
 * @param {(evento: string, dettagli?: object) => void} [opzioni.log]
 */
function creaServerRelay({ centralino, segreto, silenzioMs = 10000, log = () => {} }) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
  const usati = new Map(); // gettone → scadenza, per l'uso singolo

  function giàUsato(gettone) {
    const adesso = Date.now();
    for (const [g, scade] of usati) if (scade < adesso) usati.delete(g);
    if (usati.has(gettone)) return true;
    usati.set(gettone, adesso + VALIDITA_GETTONE_MS);
    return false;
  }

  wss.on('connection', (ws) => {
    let chiamata = null; // { chiamataId, numeroChiamante, numeroChiamato }
    let coda = Promise.resolve();
    let timerSilenzio = null;
    let chiusa = false;

    const invia = (messaggio) => {
      if (!chiusa && ws.readyState === ws.OPEN) ws.send(JSON.stringify(messaggio));
    };
    let ultimoContesto = null; // contesto dell'ultimo ascolto, per ripartire dopo un'interruzione
    let ultimoTesto = ''; // ultima risposta inviata, per riprenderla dopo un'interruzione
    let ripresa = null; // { testo, timer }: ripresa in attesa dopo un'interruzione
    const fermaSilenzio = () => {
      clearTimeout(timerSilenzio);
      timerSilenzio = null;
    };
    const annullaRipresa = () => {
      if (ripresa) clearTimeout(ripresa.timer);
      ripresa = null;
    };
    // Rilegge la parte non ancora detta e riparte il conto del silenzio.
    const riprendi = () => {
      if (!ripresa) return;
      const { testo } = ripresa;
      annullaRipresa();
      if (!testo) {
        if (ultimoContesto) avviaSilenzio(ultimoContesto, silenzioMs);
        return;
      }
      log('relay_ripresa', { chiamataId: chiamata?.chiamataId, caratteri: testo.length });
      invia({ type: 'text', token: testo, last: true });
      if (ultimoContesto) avviaSilenzio(ultimoContesto, silenzioMs + testo.length * MS_PER_CARATTERE);
    };
    const avviaSilenzio = (contesto, attesaMs) => {
      fermaSilenzio();
      ultimoContesto = contesto;
      timerSilenzio = setTimeout(() => {
        accoda(() => centralino().gestisci(evento({ tipo: 'silenzio', contesto })));
      }, attesaMs);
      timerSilenzio.unref?.();
    };
    const attesaSetup = setTimeout(() => ws.close(1008, 'setup mancante'), ATTESA_SETUP_MS);

    const evento = (dati) => ({ ...dati, ...chiamata });

    // Frasi della risposta mandate a Twilio mentre Claude scrive (last: false): la voce parte
    // alla prima frase pronta. Il resto arriva con le azioni del centralino (last: true).
    let dettoInStreaming = '';
    const suFrase = (frase) => {
      if (chiusa) return;
      invia({ type: 'text', token: `${frase} `, last: false });
      dettoInStreaming += (dettoInStreaming ? ' ' : '') + frase;
      ultimoTesto = dettoInStreaming;
    };
    // Parte di una risposta non ancora detta in streaming.
    const restoDa = (azione) => (azione.giaDetto ? azione.testo.slice(azione.giaDetto).trim() : azione.testo);

    // Esegue le azioni del centralino sulla sessione.
    async function esegui(azioni) {
      // Congedo, inoltro o passaggio all'agente esterno: tutto passa al webhook di fine sessione, frase compresa.
      if (azioni.some((a) => a.tipo === 'riaggancia' || a.tipo === 'inoltra' || a.tipo === 'collega')) {
        fermaSilenzio();
        const giaDetto = azioni.reduce((n, a) => n + (a.giaDetto || 0), 0);
        const perWebhook = azioni
          .map((a) => (a.giaDetto ? { tipo: a.tipo, testo: restoDa(a), lingua: a.lingua } : a))
          .filter((a) => a.tipo !== 'parla' || a.testo);
        const fine = { type: 'end', handoffData: JSON.stringify({ azioni: perWebhook }) };
        if (giaDetto > 0 && ws.readyState === ws.OPEN) {
          // La parte già detta in streaming deve finire di suonare prima della chiusura.
          ws.send(JSON.stringify({ type: 'text', token: '', last: true }));
          chiusa = true;
          const attesa = Math.min(giaDetto * MS_PER_CARATTERE, 10000);
          setTimeout(() => {
            if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(fine));
          }, attesa).unref?.();
          return;
        }
        invia(fine);
        chiusa = true;
        return;
      }
      let detto = '';
      for (const azione of azioni) {
        if (azione.tipo === 'parla') {
          invia({ type: 'text', token: restoDa(azione), last: true });
          detto += (detto ? ' ' : '') + azione.testo;
          ultimoTesto = detto;
        } else if (azione.tipo === 'ascolta') {
          // Se il cliente non dice nulla, dopo la risposta arriva il silenzio del centralino.
          // Il tempo tiene conto della frase ancora da leggere (circa 75 ms a carattere).
          avviaSilenzio(azione.contesto, silenzioMs + detto.length * MS_PER_CARATTERE);
        } else if (azione.tipo === 'prosegui') {
          // Verifica in corso: il WebSocket non ha il limite dei 15 secondi, si aspetta qui.
          const seguito = await centralino().gestisci(evento({ tipo: 'prosegui', contesto: azione.contesto ?? {} }));
          await esegui(seguito);
          return;
        }
      }
    }

    function accoda(produci) {
      coda = coda
        .then(async () => {
          if (chiusa) return;
          await esegui(await produci());
        })
        .catch((error) => log('relay_errore', { chiamataId: chiamata?.chiamataId, tipo: error.name }));
    }

    ws.on('message', (dati) => {
      let msg;
      try {
        msg = JSON.parse(dati);
      } catch {
        return;
      }
      if (!chiamata) {
        clearTimeout(attesaSetup);
        const callSid = msg.callSid;
        const gettone = msg.customParameters?.gettone;
        if (msg.type !== 'setup' || !gettoneValido(segreto, callSid, gettone) || giàUsato(gettone)) {
          log('relay_rifiutato', { motivo: msg.type !== 'setup' ? 'senza_setup' : 'gettone' });
          chiusa = true;
          ws.close(1008, 'non autorizzato');
          return;
        }
        chiamata = { chiamataId: callSid, numeroChiamante: msg.from || null, numeroChiamato: msg.to || null };
        log('relay_aperto', { chiamataId: callSid });
        return;
      }
      switch (msg.type) {
        case 'prompt':
          if (msg.last === false) return;
          // Un verso senza parole non è una domanda: se aveva fermato la voce, si riprende.
          if (SOLO_VERSO.test(String(msg.voicePrompt ?? ''))) {
            riprendi();
            return;
          }
          annullaRipresa();
          fermaSilenzio();
          accoda(() => {
            dettoInStreaming = '';
            return centralino().gestisci(evento({ tipo: 'parlato', testo: msg.voicePrompt || '', suFrase }));
          });
          break;
        case 'interrupt':
          // Il cliente (o un rumore) ha fermato la voce. Se poi non arriva nessuna frase, senza un
          // nuovo conto del silenzio il bot resterebbe muto (prova del 29/11: "sei morto?").
          // Il conto riparte da adesso; una frase in arrivo lo ferma come sempre.
          log('relay_interruzione', {
            chiamataId: chiamata.chiamataId,
            caratteriLetti: String(msg.utteranceUntilInterrupt ?? '').length,
          });
          fermaSilenzio();
          annullaRipresa();
          ripresa = { testo: parteNonLetta(ultimoTesto, msg.utteranceUntilInterrupt) };
          ripresa.timer = setTimeout(riprendi, ATTESA_RIPRESA_MS);
          ripresa.timer.unref?.();
          break;
        case 'error':
          log('relay_errore', { chiamataId: chiamata.chiamataId, descrizione: String(msg.description ?? '').slice(0, 200) });
          break;
        default:
          break;
      }
    });

    ws.on('close', () => {
      // Chiusa dal cliente (non da un nostro "end"): il centralino lo sa dopo le risposte in corso.
      if (chiamata && !chiusa) {
        const dati = evento({ tipo: 'riagganciato' });
        coda = coda
          .then(() => centralino().gestisci(dati))
          .catch((error) => log('relay_errore', { chiamataId: dati.chiamataId, tipo: error.name }));
      }
      chiusa = true;
      fermaSilenzio();
      annullaRipresa();
      clearTimeout(attesaSetup);
    });
    ws.on('error', () => {});
  });

  /** Aggancia il WebSocket al server HTTP: solo il percorso /relay. */
  function collega(server) {
    server.on('upgrade', (req, socket, head) => {
      const percorso = new URL(req.url, 'http://x').pathname;
      if (percorso !== PERCORSO_WS) return;
      wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
    });
  }

  return { collega, chiudi: () => wss.close() };
}

module.exports = {
  creaGettone,
  gettoneValido,
  voceRelay,
  twimlRelay,
  creaServerRelay,
  SOLO_VERSO,
  MS_PER_CARATTERE,
  ATTESA_RIPRESA_MS,
  parteNonLetta,
  PERCORSO_WS,
  PERCORSO_FINE,
};
