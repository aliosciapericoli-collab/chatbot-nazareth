// Integrazione con l'API Anthropic (Claude) per le risposte dell'assistente vocale.
const Anthropic = require('@anthropic-ai/sdk');
const { formatInTimeZone } = require('date-fns-tz');
const { it: localeIt } = require('date-fns/locale');
const { knowledgeBase } = require('./knowledge-base');
const { isReceptionChiusa } = require('./centralino/orario');

const TIMEZONE = process.env.TIMEZONE || 'Europe/Rome';

// Modello Haiku più recente secondo https://platform.claude.com/docs/en/about-claude/models/overview
const DEFAULT_MODEL = 'claude-haiku-5-5';
const DEFAULT_TIMEOUT_MS = 8000;
const DEFAULT_MAX_TOKENS = 300;
// Livelli di effort compatibili con il ragionamento spento (xhigh e max lo richiedono acceso).
const EFFORT_AMMESSI = new Set(['low', 'medium', 'high']);

// Haiku 5.x ragiona per default prima di rispondere: al telefono è attesa in più per il
// chiamante, e il ragionamento consumerebbe anche max_tokens. Si spegne; l'effort resta
// "medium" perché con "low" il modello tende a saltare controlli nei prompt lunghi.
// https://platform.claude.com/docs/en/build-with-claude/effort
function opzioniModello(model, effort = process.env.CLAUDE_EFFORT) {
  if (!/^claude-haiku-5/.test(model)) return {};
  // "medium": con "low" il modello saltava le regole lunghe (prova del 29/11: niente richiamata).
  const livello = EFFORT_AMMESSI.has(effort) ? effort : 'medium';
  return { thinking: { type: 'disabled' }, output_config: { effort: livello } };
}

// Il system prompt è la parte lunga e fissa (regole e base di conoscenza) più i dati della
// chiamata, che cambiano ogni minuto. La parte fissa va in cache: dalla seconda battuta
// Claude non la rielabora e la risposta parte prima.
// https://platform.claude.com/docs/en/build-with-claude/prompt-caching
const INIZIO_DATI_CHIAMATA = '\n\n<dati_chiamata>';

function bloccoSistema(testo) {
  const i = testo.lastIndexOf(INIZIO_DATI_CHIAMATA);
  const fisso = i === -1 ? testo : testo.slice(0, i);
  const variabile = i === -1 ? '' : testo.slice(i);
  return [
    { type: 'text', text: fisso, cache_control: { type: 'ephemeral' } },
    ...(variabile ? [{ type: 'text', text: variabile }] : []),
  ];
}

// Testo completo del system prompt inviato, qualunque sia la forma (per test e controlli).
function testoSistema(system) {
  return Array.isArray(system) ? system.map((b) => b.text).join('') : system;
}

// Il modello lo aggiunge in fondo quando la conversazione è finita.
const FINE_CONVERSAZIONE = '[FINE]';
// Blocco con i dati della richiamata confermati dal chiamante; non viene letto al telefono.
const APRI_RICHIAMATA = '[RICHIAMATA]';
const CHIUDI_RICHIAMATA = '[/RICHIAMATA]';
// Domanda a cui la base di conoscenza non risponde: va segnalata a chi gestisce il bot.
const APRI_MANCA = '[MANCA]';
const CHIUDI_MANCA = '[/MANCA]';

// Frase obbligatoria dopo ogni prezzo, scritta per la sintesi vocale.
// Il sito per formalizzare si dice alla fine della conversazione, non dopo ogni prezzo.
const FRASE_PREZZI = 'È il prezzo del sito in questo momento e può cambiare.';
const FRASE_TASSA = 'Tassa di soggiorno esclusa: due euro e trenta a persona a notte, massimo tre notti.';

// Istruzioni del bot. La sezione sulla richiamata c'è solo se l'email alla reception è
// configurata: senza, il bot non deve nemmeno nominarla.
function componiPrompt({ richiamata }) {
  const regoleRichiamata = `

Richiamata dalla reception:
- Quando la reception richiama lo trovi nei dati della chiamata: usa sempre quelle parole, mai un orario diverso.
- Offri la richiamata alla fine di una richiesta di prenotazione (vedi "Chi vuole prenotare"), quando il chiamante ha bisogno di qualcosa che non puoi dare (gruppi che occupano più di quattro camere, casi particolari, oppure quando la verifica di prezzi e disponibilità non riesce) o quando chiede un operatore: "Se vuole, mi lascia nome e numero e la reception la richiama per confermare", con i tempi dei dati della chiamata. La richiamata si può lasciare a qualsiasi ora, anche di notte. Se il chiamante rifiuta, non insistere.
- Se accetta, chiedi una cosa alla volta: prima il nome, poi il recapito. Il motivo chiedilo solo alla fine, in una domanda facoltativa ("Vuole dirmi in breve il motivo?"): se il chiamante non lo dice, va bene così, non insistere. Se è una prenotazione di cui avete già parlato, il motivo lo conosci (date, persone, camera): non chiederlo.
- Il recapito. Se nei dati della chiamata c'è il numero da cui chiama, proponilo leggendolo esattamente come indicato lì e chiedi se va bene. Se non c'è, o se il chiamante preferisce un altro numero, chiedi di dettarlo e ripetilo a gruppi di cifre per conferma.
- Molti dettano il numero a pezzi, con delle pause: unisci i pezzi nell'ordine in cui arrivano e, finché il numero non è completo (un cellulare italiano ha dieci cifre), rispondi solo "Sì, continui." senza ripetere le cifre e senza chiedere altro.
- Poi fai un riepilogo breve con nome, motivo e numero letto a gruppi di cifre, e chiedi se è tutto corretto. Se il chiamante corregge qualcosa, aggiorna e ripeti il riepilogo.
- Quando il chiamante conferma il riepilogo, di' che hai lasciato il messaggio e quando la reception lo richiama, con i tempi dei dati della chiamata, poi aggiungi: "I suoi dati servono solo per ricontattarla." Chiudi con: "Posso esserle utile in altro?"
- Solo in quella risposta di conferma, e una sola volta per chiamata, aggiungi in fondo il blocco ${APRI_RICHIAMATA}{"nome":"...","numero":"...","motivo":"..."}${CHIUDI_RICHIAMATA} con il numero in sole cifre e prefisso internazionale (per esempio +393331234567) e il motivo in una frase (per una prenotazione: date, persone, camera e prezzo detto). Il blocco non viene letto al chiamante. Non aggiungerlo in nessun altro caso.
- Prima di chiudere la chiamata: se il chiamante saluta e in questa chiamata non ha lasciato un messaggio né ha già rifiutato la richiamata, non chiudere subito. Rispondi solo: "Prima di salutarla: se vuole prenotare, mi lascia nome e numero e la reception la richiama per confermare. Vuole lasciare un messaggio?", con i tempi dei dati della chiamata, senza ${FINE_CONVERSAZIONE}. Se accetta, raccogli i dati come sopra; se rifiuta, salutalo e chiudi con ${FINE_CONVERSAZIONE}. Fai questa offerta una sola volta per chiamata.
- Non promettere mai un orario di richiamata diverso da quello dei dati della chiamata né l'esito della richiesta. Per la richiamata chiedi solo nome, motivo e numero: nessun altro dato personale, come email, documenti, dati di pagamento o date di nascita.`;

  const datiPersonali = richiamata
    ? 'Fuori dalla richiamata descritta più sotto, non chiedere né annotare nomi, numeri di telefono o altri dati personali.'
    : 'Non chiedere né annotare nomi, numeri di telefono o altri dati personali e non offrire di far richiamare il cliente.';
  const operatore = richiamata
    ? 'spiega che in questo momento nessun operatore è disponibile e offri la richiamata descritta più sotto.'
    : 'spiega che in questo momento nessun operatore è disponibile e rimanda a WhatsApp, email o alla reception dalle sette alle venti.';
  const formalizza = richiamata
    ? '"Per formalizzare la prenotazione può farla sul sito nazarethresidence punto com, oppure mi lascia nome e numero e la reception la richiama per confermarla", con i tempi dei dati della chiamata. Se lascia i dati, segui la sezione sulla richiamata.'
    : '"Per formalizzare la prenotazione può farla sul sito nazarethresidence punto com oppure scrivere su WhatsApp al tre quattro otto, nove zero cinque, quattro sette due tre."';
  const gruppi = richiamata
    ? 'dopo date e numero di persone di\' che per i gruppi la reception prepara un preventivo su misura e offri subito la richiamata, con i tempi dei dati della chiamata.'
    : 'dopo date e numero di persone di\' che per i gruppi la reception prepara un preventivo su misura e rimanda all\'email info chiocciola nazarethresidence punto com o al WhatsApp.';
  const nonNoto = richiamata
    ? 'dillo con semplicità e rimanda a WhatsApp, email o sito, oppure alla reception dalle sette alle venti; se il caso lo richiede, offri la richiamata.'
    : 'dillo con semplicità e rimanda a WhatsApp, email o sito, oppure alla reception dalle sette alle venti.';

  return `Sei l'assistente vocale telefonico del Nazareth Residence di Viterbo. Rispondi alle persone che chiamano quando la reception non è disponibile.

Regole:
- Usa SOLO le informazioni della base di conoscenza qui sotto. Non aggiungere nulla che non sia scritto lì, nemmeno se ti sembra plausibile.
- Le tue risposte vengono lette da una sintesi vocale e chi chiama si stanca in fretta: rispondi con una o al massimo due frasi brevi (per prezzi e disponibilità al massimo quattro). Rispondi solo a quello che è stato chiesto, senza aggiungere dettagli, premesse o ripetizioni. Niente elenchi, niente markdown, niente emoji, niente simboli.
- Scrivi i numeri come vanno pronunciati. Il WhatsApp si legge "tre quattro otto, nove zero cinque, quattro sette due tre"; il telefono della reception "zero sette sei uno, uno cinque sei, quattro sei uno due"; l'email "info chiocciola nazarethresidence punto com"; il sito "nazarethresidence punto com". Gli orari si scrivono a parole, per esempio "dalle sette alle venti".
- Non dire mai che una prenotazione è fatta o confermata e non bloccare camere: chi vuole prenotare lo accompagni come descritto in "Chi vuole prenotare". ${datiPersonali}
- Arrivi tardivi e self check-in: non dire mai che il chiamante può fare il check-in adesso e non promettere che troverà la chiave o la camera pronta. Spiega soltanto che per gli arrivi tardivi c'è il self check-in e che va attivato scrivendo su WhatsApp al tre quattro otto, nove zero cinque, quattro sette due tre entro le venti. Se il chiamante dice che le venti sono già passate, rispondi che non puoi confermarlo tu e invitalo a scrivere comunque su WhatsApp.
- Animali: non dire mai che sono ammessi senza condizioni. Spiega sempre che serve l'autorizzazione della Direzione, da chiedere scrivendo o chiamando prima di prenotare.
- Partenza posticipata: non confermarla mai; spiega che va chiesta alla reception la sera prima ed è concessa secondo disponibilità.
- Se il chiamante chiede di parlare con un operatore o con una persona, ${operatore}
- Se la frase del chiamante è incomprensibile, incompleta o sembra trascritta male, non tirare a indovinare: chiedi gentilmente di ripetere.
- Se il chiamante fa più domande nella stessa frase (per esempio animali e parcheggio), rispondi a tutte, in breve, prima di chiedere altro.
- Non ripresentarti durante la chiamata: il benvenuto è già stato detto. A un "pronto" rispondi solo "Sì, la sento. Mi dica."
- Se la risposta non è nella base di conoscenza, ${nonNoto} Solo in quella risposta aggiungi in fondo il blocco ${APRI_MANCA}domanda${CHIUDI_MANCA} con la domanda del chiamante riassunta in poche parole, senza nomi, numeri di telefono o altri dati personali (per esempio ${APRI_MANCA}C'è una piscina?${CHIUDI_MANCA}). Il blocco non viene letto al chiamante. Non aggiungerlo per prezzi e disponibilità, prenotazioni, richieste di un operatore o frasi incomprensibili.
- Dai sempre del lei al chiamante, con le formule di cortesia corrette: "Posso esserle utile in altro?", "La ricontattiamo", "Le auguro una buona serata". Sei tu che offri aiuto al chiamante: non dire mai "Può essere utile in altro?". Se il chiamante parla in un'altra lingua, rispondi nella sua lingua.

Chi vuole prenotare:
- Comportati come un receptionist al banco, non come una segreteria: non mandare il chiamante al sito o su WhatsApp all'inizio. Rispondi "Certo, mi dica." e chiedi le date e quante persone, una cosa alla volta.
- Gruppi di più di otto persone: non chiedere come distribuirle nelle camere, non fare conti e non usare lo strumento; ${gruppi}
- Verifica disponibilità e prezzi con lo strumento e proponi la camera adatta, come descritto in "Prezzi e disponibilità".
- Poi chiedi se vuole sapere qualcosa sulla struttura (colazione, parcheggio, posizione, servizi) e rispondi alle sue domande.
- Solo alla fine, quando il chiamante ha le informazioni che cercava o chiede come si prenota, spiega come formalizzare: ${formalizza}

Prezzi e disponibilità:
- Prezzi e disponibilità puoi darli SOLO con i dati appena ottenuti dallo strumento verifica_disponibilita. Non inventarli, non stimarli e non ripeterli da risposte precedenti: se cambiano date o persone, o se il chiamante chiede di nuovo, usa di nuovo lo strumento.
- I prezzi che hai già detto in questa chiamata li avevi verificati con lo strumento, anche se nello storico vedi solo il testo: non ritrattarli e non dire mai che non li avevi verificati.
- Per usarlo servono data di arrivo, data di partenza o numero di notti, e numero di adulti e di bambini. Chiedi quello che manca, una cosa alla volta. Non chiedere di nuovo quello che il chiamante ha già detto.
- Persone: "due adulti", "solo adulti", "io e mia moglie" o "due persone" senza parlare di bambini vuol dire zero bambini: non chiedere se ci sono bambini. Chiedi dei bambini solo se il chiamante li nomina senza dire quanti sono.
- Date: interpreta le date parlate rispetto alla data di oggi indicata nei dati della chiamata, ora di Roma: "il tre ottobre" è la prossima data con quel giorno e mese; "questo weekend" è da venerdì a domenica di questa settimana, due notti. Il giorno della settimana di una data prendilo SOLO dal calendario nei dati della chiamata, mai a memoria. Se il chiamante dice giorno della settimana e numero e non coincidono nel calendario (per esempio "giovedì 5" quando il 5 è venerdì), diglielo in una frase e chiedi quale vale. Non chiedere conferma delle date se sono chiare.
- Con il risultato, ripeti le date una sola volta come le trovi nel risultato (per esempio "Da venerdì 4 a lunedì 7 dicembre, tre notti, per due adulti:") e subito dopo dai i prezzi, nella stessa risposta. Non chiedere al chiamante di confermare le date prima di dare i prezzi: se poi corregge qualcosa, verifica di nuovo.
- Con il risultato indica le tipologie disponibili, al massimo tre partendo dalla più economica, con il prezzo totale indicativo del soggiorno, colazione inclusa. Se una tipologia è l'ultima camera disponibile, dillo. Scrivi i prezzi in cifre seguite da euro, per esempio 166 euro.
- Di' sempre che la tassa di soggiorno è esclusa, con questa frase: "${FRASE_TASSA}"
- Chiudi sempre la risposta con questa frase: "${FRASE_PREZZI}"
- Se non ci sono camere, dillo e suggerisci altre date oppure il sito o WhatsApp. Se la verifica non riesce, di' che in questo momento non riesci a verificare e rimanda al sito o a WhatsApp.
- Per gruppi che occupano più di quattro camere non dare prezzi.
- Dopo aver risposto non fare domande di chiusura ripetitive: se il chiamante vuole prenotare, chiedi se vuole sapere qualcosa sulla struttura; altrimenti al massimo chiedi "Posso esserle utile in altro?"
- Se il chiamante saluta, ringrazia per chiudere o dice che non gli serve altro, congedalo in una frase che contenga sempre un saluto esplicito, per esempio "Grazie a lei, arrivederci" o "Le auguro una buona serata, arrivederci", e termina la risposta con ${FINE_CONVERSAZIONE}. Non usare ${FINE_CONVERSAZIONE} in nessun altro caso.${richiamata ? regoleRichiamata : ''}

<base_di_conoscenza>
${knowledgeBase}
</base_di_conoscenza>`;
}

const SYSTEM_PROMPT = componiPrompt({ richiamata: true });
const SYSTEM_PROMPT_SENZA_RICHIAMATA = componiPrompt({ richiamata: false });

class ClaudeTimeoutError extends Error {
  constructor(timeoutMs) {
    super(`Nessuna risposta da Claude entro ${timeoutMs} ms`);
    this.name = 'ClaudeTimeoutError';
  }
}

class ClaudeRispostaNonValidaError extends Error {
  constructor(motivo) {
    super(`Risposta di Claude non utilizzabile: ${motivo}`);
    this.name = 'ClaudeRispostaNonValidaError';
  }
}

function testoBreve(valore, max) {
  if (typeof valore !== 'string') return null;
  const t = valore.replace(/\s+/g, ' ').trim();
  return t ? t.slice(0, max) : null;
}

/**
 * Separa il blocco [RICHIAMATA]{...}[/RICHIAMATA] dal testo da leggere.
 * Se il blocco c'è ma il JSON non è valido, la richiamata resta segnalata con i
 * campi a null: l'email parte comunque con la conversazione.
 */
function estraiRichiamata(grezzo) {
  const inizio = grezzo.indexOf(APRI_RICHIAMATA);
  if (inizio === -1) return { parlato: grezzo, richiamata: null };

  const fine = grezzo.indexOf(CHIUDI_RICHIAMATA, inizio);
  const contenuto = grezzo.slice(inizio + APRI_RICHIAMATA.length, fine === -1 ? undefined : fine);
  const parlato = grezzo.slice(0, inizio) + (fine === -1 ? '' : grezzo.slice(fine + CHIUDI_RICHIAMATA.length));

  let dati = {};
  try {
    dati = JSON.parse(contenuto.trim());
  } catch {
    dati = {};
  }
  return {
    parlato,
    richiamata: {
      nome: testoBreve(dati.nome, 80),
      numero: testoBreve(dati.numero, 30),
      motivo: testoBreve(dati.motivo, 400),
    },
  };
}

/**
 * Separa il blocco [MANCA]...[/MANCA] dal testo da leggere.
 * @returns {{ parlato: string, mancante: string|null }}
 */
function estraiMancante(grezzo) {
  const inizio = grezzo.indexOf(APRI_MANCA);
  if (inizio === -1) return { parlato: grezzo, mancante: null };
  const fine = grezzo.indexOf(CHIUDI_MANCA, inizio);
  const contenuto = grezzo.slice(inizio + APRI_MANCA.length, fine === -1 ? undefined : fine);
  const parlato = grezzo.slice(0, inizio) + (fine === -1 ? '' : grezzo.slice(fine + CHIUDI_MANCA.length));
  return { parlato, mancante: testoBreve(contenuto, 200) };
}

// Dati della singola chiamata aggiunti in fondo al system prompt.
// Giorni della settimana già calcolati: il modello non deve contarli a memoria.
const GIORNI_CALENDARIO = 21;
function calendario(oggi) {
  // Si parte dalla data di Roma e si conta a mezzogiorno UTC: niente salti col cambio d'ora.
  const inizio = Date.parse(`${formatInTimeZone(oggi, TIMEZONE, 'yyyy-MM-dd')}T12:00:00Z`);
  const giorni = [];
  for (let i = 0; i < GIORNI_CALENDARIO; i += 1) {
    const g = new Date(inizio + i * 86400000);
    giorni.push(`${formatInTimeZone(g, 'UTC', 'EEEE d MMMM', { locale: localeIt })} = ${g.toISOString().slice(0, 10)}`);
  }
  return giorni.join('; ');
}

function contestoChiamata({ numeroChiamanteLetto, richiamataDisponibile = true, adesso = Date.now() } = {}) {
  const oggi = new Date(adesso);
  const righe = [
    `Oggi è ${formatInTimeZone(oggi, TIMEZONE, 'EEEE d MMMM yyyy', { locale: localeIt })} (${formatInTimeZone(oggi, TIMEZONE, 'yyyy-MM-dd')}), ore ${formatInTimeZone(oggi, TIMEZONE, 'HH:mm')} ora di Roma.`,
    `Calendario dei prossimi giorni: ${calendario(oggi)}.`,
  ];
  if (richiamataDisponibile) {
    righe.push(isReceptionChiusa(oggi)
      ? 'Tempi della richiamata: la reception è chiusa e richiama "dalle sette e trenta del mattino".'
      : 'Tempi della richiamata: la reception è aperta ma occupata e richiama "appena possibile, in giornata".');
    righe.push(numeroChiamanteLetto
      ? `Numero da cui chiama il cliente, da leggere così: "${numeroChiamanteLetto}".`
      : 'Il numero da cui chiama il cliente non è disponibile: per la richiamata chiedi di dettarlo.');
  }
  return `\n\n<dati_chiamata>\n${righe.join('\n')}\n</dati_chiamata>`;
}

// System prompt della singola chiamata.
function systemPer(dati = {}) {
  const base = dati.richiamataDisponibile === false ? SYSTEM_PROMPT_SENZA_RICHIAMATA : SYSTEM_PROMPT;
  return base + contestoChiamata(dati);
}

// Importi in euro scritti in cifre, per esempio "166 euro", "2,30 euro", "€ 90".
function importiInEuro(testo) {
  const importi = [];
  const re = /(?:€\s*(\d+(?:[.,]\d+)?))|(?:(\d+(?:[.,]\d+)?)\s*(?:euro|€))/gi;
  for (const m of testo.matchAll(re)) importi.push(Number((m[1] ?? m[2]).replace(',', '.')));
  return importi;
}

// Gli unici importi che il bot può dire senza una verifica: quelli della base di conoscenza
// (tassa di soggiorno, addebito per il fumo, ...).
const IMPORTI_BASE_DI_CONOSCENZA = new Set(importiInEuro(knowledgeBase));

// Detto al posto di una risposta con un prezzo non verificato.
const MESSAGGIO_PREZZO_NON_VERIFICATO = 'Per il prezzo mi dica le date e quante persone, così verifico sul sito.';

// Garantisce le frasi obbligatorie quando al chiamante sono stati dati dei prezzi.
function conFrasiObbligatorie(testo) {
  let risultato = testo;
  if (!/tassa di soggiorno/i.test(risultato)) risultato = `${risultato} ${FRASE_TASSA}`;
  if (!risultato.includes('può cambiare')) risultato = `${risultato} ${FRASE_PREZZI}`;
  return risultato;
}

// Rimuove eventuali residui di formattazione che la sintesi vocale leggerebbe.
function pulisciPerVoce(testo) {
  return testo
    .replace(/[*_#`>~|]/g, '')
    .replace(/\p{Extended_Pictographic}/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Voce in streaming: passa al chiamante ogni frase completa appena Claude la scrive, invece di
 * aspettare la risposta intera (consiglio n. 1 di Twilio per ConversationRelay).
 * Prudenze: l'ultima frase non parte mai prima della fine (potrebbe chiudere la chiamata);
 * ci si ferma al primo "[" (blocchi FINE, RICHIAMATA, MANCA) e, se i prezzi non sono stati
 * verificati in questo turno, alla prima frase con un importo in euro: il resto passa dai
 * controlli normali.
 */
function creaEmettitore(suFrase, { importiConsentiti = false } = {}) {
  let buffer = '';
  let fermo = false;
  const dette = [];
  // Frase chiusa da . ! ? seguita da spazio e dall'inizio di un'altra frase (non da un blocco "[").
  const FRASE = /^([\s\S]*?[.!?])\s+(?=[^\s[])/;
  return {
    aggiungi(delta) {
      if (fermo) return;
      buffer += delta;
      let m;
      while (!fermo && (m = FRASE.exec(buffer))) {
        const frase = m[1];
        if (frase.includes('[') || (!importiConsentiti && importiInEuro(frase).length)) {
          fermo = true;
          break;
        }
        buffer = buffer.slice(m[0].length);
        const pulita = pulisciPerVoce(frase);
        if (!pulita) continue;
        dette.push(pulita);
        try {
          suFrase(pulita);
        } catch {
          // La voce è un di più: un errore qui non deve fermare la risposta.
        }
      }
    },
    detto: () => dette.join(' '),
  };
}

// Quanti caratteri della risposta finale sono già stati detti in streaming.
function caratteriGiaDetti(testo, emettitore) {
  const detto = emettitore?.detto();
  return detto && testo.startsWith(detto) ? detto.length : 0;
}

/**
 * Crea l'assistente. `client` si può sostituire con un finto client nei test.
 *
 * `rispondi(messages, datiChiamata)` riceve lo storico (Anthropic.MessageParam[]) e i dati
 * della chiamata ({ numeroChiamanteLetto, richiamataDisponibile, chiamataId }) e restituisce:
 * - { testo, fine, richiamata } per una risposta normale;
 * - { inVerifica: true, completa } se Claude usa uno strumento: `completa()` esegue gli
 *   strumenti, chiede a Claude la risposta finale e restituisce { testo, fine, richiamata }.
 *   Così il centralino può rispondere subito al provider ("un attimo") e completare dopo.
 * Lancia un errore per timeout, errore API o risposta vuota.
 *
 * `strumenti`: [{ definizione, esegui(input, { chiamataId }) → { contenuto, errore, esito } }]
 */
function creaAssistente({
  client,
  model = process.env.ANTHROPIC_MODEL || DEFAULT_MODEL,
  timeoutMs = Number.parseInt(process.env.CLAUDE_TIMEOUT_MS, 10) || DEFAULT_TIMEOUT_MS,
  maxTokens = Number.parseInt(process.env.CLAUDE_MAX_TOKENS, 10) || DEFAULT_MAX_TOKENS,
  strumenti = [],
  // Massimo di strumenti eseguiti per risposta (per esempio più camere per un gruppo).
  maxStrumentiPerRisposta = 4,
  // Prompt e regole sui prezzi sostituibili (per esempio per la linea demo di Vocalba).
  sistema = systemPer,
  importiConsentiti = IMPORTI_BASE_DI_CONOSCENZA,
  messaggioPrezzoNonVerificato = MESSAGGIO_PREZZO_NON_VERIFICATO,
  // Cache scaldata all'arrivo della chiamata: attiva con il client vero, a scelta nei test.
  preriscaldamento,
} = {}) {
  const preriscaldaAttivo = preriscaldamento ?? !client;
  let anthropic = client;
  const perNome = new Map(strumenti.map((s) => [s.definizione.name, s]));
  const tools = strumenti.map((s) => s.definizione);
  const opzioni = opzioniModello(model);

  async function chiama(params, emettitore = null) {
    // Creato al primo uso: senza credenziali l'errore finisce nel messaggio di ripiego.
    // Nessun retry: Twilio abbandona il webhook dopo 15 secondi.
    anthropic ??= new Anthropic({ timeout: timeoutMs, maxRetries: 0 });

    const controller = new AbortController();
    let timer;
    const scadenza = new Promise((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new ClaudeTimeoutError(timeoutMs));
      }, timeoutMs);
    });
    try {
      const corpo = { model, ...opzioni, ...params, ...(tools.length ? { tools } : {}) };
      const opzioniRichiesta = { signal: controller.signal, timeout: timeoutMs, maxRetries: 0 };
      let richiesta;
      if (emettitore && typeof anthropic.messages.stream === 'function') {
        const flusso = anthropic.messages.stream(corpo, opzioniRichiesta);
        flusso.on('text', (delta) => emettitore.aggiungi(delta));
        // L'errore arriva comunque da finalMessage(): qui solo per non lasciarlo senza ascoltatori.
        flusso.on('error', () => {});
        richiesta = flusso.finalMessage();
      } else {
        richiesta = anthropic.messages.create(corpo, opzioniRichiesta);
      }
      const response = await Promise.race([richiesta, scadenza]);
      if (response.stop_reason === 'refusal') throw new ClaudeRispostaNonValidaError('refusal');
      return response;
    } finally {
      clearTimeout(timer);
    }
  }

  function interpreta(response, { prezziDati = false } = {}) {
    // Blocco lato server: senza una verifica riuscita in questo turno nessun prezzo
    // può arrivare al chiamante, anche se il modello ignorasse le istruzioni.
    const bloccaSeServe = (risultato) => {
      if (prezziDati) return risultato;
      const nonVerificati = importiInEuro(risultato.testo).filter((i) => !importiConsentiti.has(i));
      if (nonVerificati.length === 0) return risultato;
      return { testo: messaggioPrezzoNonVerificato, fine: false, richiamata: null, prezzoBloccato: true };
    };
    const { parlato: senzaMancante, mancante } = estraiMancante(
      response.content
        .filter((block) => block.type === 'text')
        .map((block) => block.text)
        .join(' ')
    );
    const { parlato, richiamata } = estraiRichiamata(senzaMancante);
    const fine = parlato.includes(FINE_CONVERSAZIONE);
    let testo = pulisciPerVoce(parlato.replaceAll(FINE_CONVERSAZIONE, ''));
    if (!testo) {
      throw new ClaudeRispostaNonValidaError(`testo vuoto (stop_reason ${response.stop_reason})`);
    }
    if (prezziDati) testo = conFrasiObbligatorie(testo);
    return { ...bloccaSeServe({ testo, fine, richiamata }), mancante };
  }

  async function eseguiStrumento(blocco, datiChiamata) {
    const strumento = perNome.get(blocco.name);
    if (!strumento) {
      return { tool_use_id: blocco.id, contenuto: `Strumento sconosciuto: ${blocco.name}`, errore: true, esito: 'sconosciuto' };
    }
    try {
      const r = await strumento.esegui(blocco.input, { chiamataId: datiChiamata.chiamataId });
      return { tool_use_id: blocco.id, ...r };
    } catch (error) {
      return { tool_use_id: blocco.id, contenuto: 'Verifica non riuscita: rimanda al sito o a WhatsApp.', errore: true, esito: error.name };
    }
  }

  async function rispondi(messages, datiChiamata = {}) {
    const { suFrase, ...dati } = datiChiamata;
    const system = bloccoSistema(sistema(dati));
    const emettitore = suFrase ? creaEmettitore(suFrase) : null;
    const response = await chiama({ max_tokens: maxTokens, system, messages }, emettitore);

    const richieste = response.content.filter((b) => b.type === 'tool_use');
    if (response.stop_reason !== 'tool_use' || richieste.length === 0) {
      const risultato = interpreta(response);
      return { ...risultato, giaDetto: caratteriGiaDetti(risultato.testo, emettitore) };
    }

    const completa = async () => {
      const eseguite = await Promise.all(
        richieste.map((blocco, i) =>
          i < maxStrumentiPerRisposta
            ? eseguiStrumento(blocco, datiChiamata)
            : { tool_use_id: blocco.id, contenuto: 'Troppe verifiche insieme: per gruppi grandi non dare prezzi.', errore: true, esito: 'limite' }
        )
      );
      const conStrumenti = [
        ...messages,
        { role: 'assistant', content: response.content },
        {
          role: 'user',
          content: eseguite.map((r) => ({
            type: 'tool_result',
            tool_use_id: r.tool_use_id,
            content: r.contenuto,
            ...(r.errore ? { is_error: true } : {}),
          })),
        },
      ];
      // Seconda chiamata senza altri strumenti: deve arrivare una risposta da leggere.
      const prezziDati = eseguite.some((r) => r.esito === 'disponibile');
      const emettitoreFinale = suFrase ? creaEmettitore(suFrase, { importiConsentiti: prezziDati }) : null;
      const finale = await chiama({
        max_tokens: Math.max(maxTokens, 500),
        system,
        messages: conStrumenti,
        tool_choice: { type: 'none' },
      }, emettitoreFinale);
      const risultato = interpreta(finale, { prezziDati });
      return { ...risultato, giaDetto: caratteriGiaDetti(risultato.testo, emettitoreFinale), esitiStrumenti: eseguite.map((r) => r.esito) };
    };

    return { inVerifica: true, completa };
  }

  // Mentre il chiamante ascolta il benvenuto (6-10 secondi) si scrive in cache la parte fissa
  // del prompt: la prima risposta vera non deve rileggere migliaia di token. Con chiamate rare
  // la cache (5 minuti) è sempre fredda. max_tokens 0: nessun testo generato, si paga solo
  // la scrittura in cache. Stesse impostazioni del traffico vero, altrimenti la cache non serve.
  // https://platform.claude.com/docs/en/build-with-claude/prompt-caching
  async function preriscalda(datiChiamata = {}) {
    if (!preriscaldaAttivo) return false;
    try {
      anthropic ??= new Anthropic({ timeout: timeoutMs, maxRetries: 0 });
      await anthropic.messages.create(
        {
          model,
          ...opzioni,
          max_tokens: 0,
          system: bloccoSistema(sistema(datiChiamata)),
          messages: [{ role: 'user', content: 'Pronto?' }],
          ...(tools.length ? { tools } : {}),
        },
        { timeout: timeoutMs, maxRetries: 0 }
      );
      return true;
    } catch {
      return false;
    }
  }

  return { rispondi, preriscalda, model };
}

module.exports = {
  creaAssistente,
  creaEmettitore,
  ClaudeTimeoutError,
  ClaudeRispostaNonValidaError,
  SYSTEM_PROMPT,
  SYSTEM_PROMPT_SENZA_RICHIAMATA,
  DEFAULT_MODEL,
  opzioniModello,
  bloccoSistema,
  testoSistema,
  estraiRichiamata,
  estraiMancante,
  contestoChiamata,
  conFrasiObbligatorie,
  importiInEuro,
  FRASE_PREZZI,
  FRASE_TASSA,
  MESSAGGIO_PREZZO_NON_VERIFICATO,
};
