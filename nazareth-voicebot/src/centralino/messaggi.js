// Testi fissi letti dal centralino.

// Apertura: prima il servizio (chi chiama deve capire subito che può avere risposte, non che
// è finito in segreteria), poi in una frase la dichiarazione di assistente virtuale (art. 50
// AI Act, obbligatoria dal 2 agosto 2026) e l'avviso di trascrizione, infine l'invito a parlare.
// Non si dice più "la reception è chiusa/occupata": suona come una segreteria telefonica.
// 4/12/2026: metà delle chiamate riattaccava durante il benvenuto (circa 9 secondi): ora è
// più corto (circa 6 secondi), con il nome della struttura e "assistente virtuale" in testa.
// Il periodo di conservazione non si dice a voce (scelta del 29/11/2026: allungava il
// benvenuto); va indicato nell'informativa privacy.

// Cosa si può chiedere: solo argomenti coperti dalla base di conoscenza o dalla verifica WuBook.
// "Prenotazioni" no: il bot non prenota, darebbe un'aspettativa sbagliata.
const PRESENTAZIONE = 'Nazareth Residence, sono l\'assistente virtuale: le do subito prezzi e disponibilità.';
const AVVISO_BREVE = 'La chiamata viene trascritta.';
const INVITO = 'Mi dica.';

// giorniConservazione resta nella firma per compatibilità: il testo non cambia.
function creaIntro(_giorniConservazione = 0) {
  const benvenuto = `${PRESENTAZIONE} ${AVVISO_BREVE} ${INVITO}`;
  // Di giorno, con la reception occupata, chi chiama si aspetta una persona (8/12/2026: tre
  // chiamate chiuse in pochi secondi): lo si dice subito e si offre la richiamata.
  const occupata = 'Nazareth Residence, la reception è occupata: sono l\'assistente virtuale.';
  return {
    chiusa: benvenuto,
    occupata: `${occupata} Le do subito prezzi e disponibilità, oppure la faccio richiamare. ${AVVISO_BREVE} ${INVITO}`,
    // Senza email alla reception la richiamata non si può offrire.
    occupataSenzaRichiamata: `${occupata} Le do subito prezzi e disponibilità. ${AVVISO_BREVE} ${INVITO}`,
    continua: 'Come posso aiutarla?',
  };
}

const INTRO = creaIntro();

const RICHIESTA_DOPO_SILENZIO = {
  chiusa: 'Mi scusi, non ho sentito. Come posso aiutarla?',
  occupata: 'Mi scusi, non ho sentito. Come posso aiutarla?',
  // Solo la domanda di presenza: "Posso esserle utile in altro?" chiude già ogni risposta.
  continua: 'È ancora in linea?',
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
