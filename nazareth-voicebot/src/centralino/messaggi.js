// Testi fissi letti dal centralino.

// Apertura: prima il servizio (chi chiama deve capire subito che può avere risposte, non che
// è finito in segreteria), poi in una frase la dichiarazione di assistente virtuale (art. 50
// AI Act, obbligatoria dal 2 agosto 2026) e l'avviso di trascrizione, infine l'invito a parlare.
// Non si dice più "la reception è chiusa/occupata": suona come una segreteria telefonica.
const AVVISO_TRASCRIZIONE = 'La chiamata viene trascritta automaticamente.';

// Giorni di conservazione detti a voce; per altri valori si resta generici.
const GIORNI_A_PAROLE = { 7: 'sette', 15: 'quindici', 30: 'trenta', 60: 'sessanta', 90: 'novanta', 180: 'centottanta', 365: 'trecentosessantacinque' };

// Con l'archivio attivo il chiamante sa anche che la conversazione viene conservata, e per quanto.
function avvisoTrascrizione(giorniConservazione = 0) {
  if (!giorniConservazione) return AVVISO_TRASCRIZIONE;
  const periodo = GIORNI_A_PAROLE[giorniConservazione] ? `per ${GIORNI_A_PAROLE[giorniConservazione]} giorni` : 'per un periodo limitato';
  return `La chiamata viene trascritta e conservata ${periodo}.`;
}

// Cosa si può chiedere: solo argomenti coperti dalla base di conoscenza o dalla verifica WuBook.
// "Prenotazioni" no: il bot non prenota, darebbe un'aspettativa sbagliata.
const OFFERTA = 'Nazareth Residence: disponibilità, prezzi e informazioni, le rispondo subito.';
const INVITO = 'Mi dica pure.';

function creaIntro(giorniConservazione = 0) {
  const avviso = avvisoTrascrizione(giorniConservazione);
  const dichiarazione = `Sono l'assistente virtuale e ${avviso.charAt(0).toLowerCase()}${avviso.slice(1)}`;
  const benvenuto = `${OFFERTA} ${dichiarazione} ${INVITO}`;
  return {
    chiusa: benvenuto,
    occupata: benvenuto,
    continua: 'Come posso aiutarla?',
  };
}

const INTRO = creaIntro();

const RICHIESTA_DOPO_SILENZIO = {
  chiusa: 'Mi scusi, non ho sentito. Come posso aiutarla?',
  occupata: 'Mi scusi, non ho sentito. Come posso aiutarla?',
  continua: 'È ancora in linea? Posso esserle utile in altro?',
};

const CONTATTI_PARLATI =
  'ci scriva su WhatsApp al tre quattro otto, nove zero cinque, quattro sette due tre, o all\'email info chiocciola nazarethresidence punto com.';

// Messaggi di chiusura: brevi, sempre con i contatti e un saluto finale.
const MESSAGGIO_RIPIEGO = `Mi scusi, ora non riesco a rispondere: ${CONTATTI_PARLATI} Grazie, arrivederci.`;
const MESSAGGIO_LIMITE_TURNI = `Per altre informazioni ${CONTATTI_PARLATI} Grazie, arrivederci.`;
const MESSAGGIO_NESSUNA_RISPOSTA = 'Non ho ricevuto risposta. La invitiamo a richiamare più tardi. Arrivederci.';
// Detto mentre si verificano prezzi e disponibilità, per non superare i tempi del provider.
const MESSAGGIO_ATTESA_VERIFICA = 'Un attimo, controllo la disponibilità.';
const MESSAGGIO_RIPETA = 'Mi scusi, può ripetere la domanda?';

module.exports = {
  INTRO,
  creaIntro,
  RICHIESTA_DOPO_SILENZIO,
  MESSAGGIO_RIPIEGO,
  MESSAGGIO_LIMITE_TURNI,
  MESSAGGIO_NESSUNA_RISPOSTA,
  MESSAGGIO_ATTESA_VERIFICA,
  MESSAGGIO_RIPETA,
};
