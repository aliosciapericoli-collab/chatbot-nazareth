// Email alla reception con la richiesta di richiamata.
// L'invio avviene dopo la risposta a Twilio e non blocca mai la chiamata: se SMTP manca
// o l'invio fallisce, resta solo un log tecnico con il CallSid, senza dati personali.
const nodemailer = require('nodemailer');
const { formatInTimeZone } = require('date-fns-tz');

const DESTINATARIO_PREDEFINITO = 'info@nazarethresidence.com';

function unaRiga(testo, max) {
  return String(testo ?? '').replace(/[\r\n]+/g, ' ').trim().slice(0, max);
}

/**
 * Oggetto e testo dell'email. Funzione pura, usata anche nei test.
 * @param {object} dati
 * @param {{ nome: string|null, numero: string|null, motivo: string|null }} dati.richiamata
 * @param {string|null} dati.numeroChiamante numero da cui è arrivata la chiamata, se affidabile
 * @param {Array<{ role: string, content: string }>} dati.messages conversazione della chiamata
 * @param {number} dati.ricevutaIl timestamp della conferma
 */
function componiEmail({ richiamata, numeroChiamante, messages, ricevutaIl, tempi, timezone = 'Europe/Rome' }) {
  const nome = richiamata.nome || 'nome non rilevato';
  const quando = formatInTimeZone(new Date(ricevutaIl), timezone, 'dd/MM/yyyy HH:mm');
  const conversazione = messages
    .map((m) => `${m.role === 'user' ? 'Cliente' : 'Assistente'}: ${unaRiga(m.content, 600)}`)
    .join('\n');

  const righe = [
    'Richiesta di richiamata lasciata al voicebot telefonico.',
    '',
    `Data e ora: ${quando} (ora di Roma)`,
    `Nome: ${richiamata.nome || '(non rilevato: vedi conversazione)'}`,
    `Numero da richiamare: ${richiamata.numero || '(non rilevato: vedi conversazione)'}`,
  ];
  if (numeroChiamante && numeroChiamante !== richiamata.numero) {
    righe.push(`Numero da cui ha chiamato: ${numeroChiamante}`);
  }
  righe.push(
    `Motivo: ${richiamata.motivo || '(non rilevato: vedi conversazione)'}`,
    '',
    'Conversazione:',
    conversazione,
    '',
    '---',
    tempi
      ? `Al cliente è stato detto che la reception lo richiama ${tempi} (senza un orario preciso),`
      : 'Al cliente è stato detto quando la reception lo richiama (senza un orario preciso),',
    'oppure che può richiamare lui, per confermare la prenotazione direttamente con l\'operatore,',
    'e che i suoi dati servono solo per ricontattarlo.',
    'Dopo la richiamata cancellate questa email.'
  );

  return {
    subject: unaRiga(`Richiamata richiesta - ${nome}`, 120),
    text: righe.join('\n'),
  };
}

/**
 * @param {object} opzioni
 * @param {string} [opzioni.host]  SMTP_HOST; senza host la notifica è disattivata
 * @param {number} [opzioni.port]  SMTP_PORT (465 = TLS diretto, altrimenti STARTTLS)
 * @param {string} [opzioni.user]  SMTP_USER
 * @param {string} [opzioni.pass]  SMTP_PASS
 * @param {string} [opzioni.to]    CALLBACK_EMAIL_TO
 * @param {string} [opzioni.from]  CALLBACK_EMAIL_FROM (default SMTP_USER)
 * @param {object} [opzioni.transport] trasporto nodemailer (sostituibile nei test)
 * @param {(chiamataId: string, evento: string, dettagli?: object) => void} opzioni.log
 */
function creaNotificatoreRichiamata({ host, port, user, pass, to, from, transport, log, timezone } = {}) {
  const destinatario = to || DESTINATARIO_PREDEFINITO;
  const mittente = from || user;
  const configurato = Boolean(transport || (host && mittente));
  let trasporto = transport;

  function ottieniTrasporto() {
    const porta = Number.parseInt(port, 10) || 587;
    trasporto ??= nodemailer.createTransport({
      host,
      port: porta,
      secure: porta === 465,
      auth: user ? { user, pass } : undefined,
      connectionTimeout: 10000,
      greetingTimeout: 10000,
      socketTimeout: 20000,
    });
    return trasporto;
  }

  // Esito dell'ultimo accesso al server SMTP: null = non ancora verificato, true = funziona,
  // false = rifiutato o irraggiungibile. Finché è false il bot non offre la richiamata.
  let accessoOk = null;

  // Si registra solo il cambio di stato, per non riempire i log a ogni verifica.
  function aggiornaAccesso(ok, dettagli) {
    if (ok === accessoOk) return;
    accessoOk = ok;
    log(null, ok ? 'smtp_verifica_ok' : 'smtp_verifica_errore', dettagli);
  }

  /** Prova l'accesso al server SMTP senza inviare nulla. Non lancia mai: restituisce l'esito. */
  async function verifica() {
    if (!configurato) return false;
    const t = ottieniTrasporto();
    // I trasporti simulati dei test possono non avere verify: lo stato resta com'è.
    if (typeof t.verify !== 'function') return accessoOk !== false;
    try {
      await t.verify();
      aggiornaAccesso(true);
      return true;
    } catch (error) {
      // Solo codici tecnici: il messaggio d'errore SMTP può contenere indirizzi o testo.
      aggiornaAccesso(false, { tipo: error.name, codice: error.code, risposta: error.responseCode });
      return false;
    }
  }

  /** Verifica subito e poi a intervalli; restituisce la funzione che ferma le verifiche. */
  function avviaVerifica({ ogniMs = 15 * 60 * 1000 } = {}) {
    if (!configurato) return () => {};
    verifica();
    const timer = setInterval(verifica, ogniMs);
    timer.unref?.();
    return () => clearInterval(timer);
  }

  /** La richiamata si offre solo se l'email è configurata e l'ultimo accesso SMTP non è fallito. */
  const disponibile = () => configurato && accessoOk !== false;

  /** Invio generico con lo stesso SMTP (per esempio le domande senza risposta). Lancia in caso di errore. */
  async function inviaTesto({ to, subject, text }) {
    if (!configurato) throw Object.assign(new Error('SMTP non configurato'), { code: 'SMTP_NON_CONFIGURATO' });
    await ottieniTrasporto().sendMail({ from: mittente, to, subject, text });
  }

  /** Non lancia mai: restituisce true se l'email è partita. */
  async function invia({ chiamataId, ...dati }) {
    if (!configurato) {
      log(chiamataId, 'richiamata_email_non_inviata', { motivo: 'smtp_non_configurato' });
      return false;
    }
    try {
      const { subject, text } = componiEmail({ ...dati, timezone });
      await ottieniTrasporto().sendMail({ from: mittente, to: destinatario, subject, text });
      log(chiamataId, 'richiamata_email_inviata');
      aggiornaAccesso(true);
      return true;
    } catch (error) {
      // Solo codici tecnici: il messaggio d'errore SMTP può contenere indirizzi o testo.
      const dettagli = { tipo: error.name, codice: error.code, risposta: error.responseCode };
      log(chiamataId, 'richiamata_email_errore', dettagli);
      // Credenziali rifiutate: inutile promettere altre richiamate finché non si risolve.
      if (error.code === 'EAUTH') aggiornaAccesso(false, dettagli);
      return false;
    }
  }

  return { invia, inviaTesto, verifica, avviaVerifica, disponibile, configurato, destinatario };
}

module.exports = { creaNotificatoreRichiamata, componiEmail, DESTINATARIO_PREDEFINITO };
