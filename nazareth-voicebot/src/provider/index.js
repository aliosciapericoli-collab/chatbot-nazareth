// Registro dei provider telefonici. Per aggiungerne uno: crea src/provider/<nome>.js
// con la stessa interfaccia di twilio.js e registralo qui.
const { creaProviderTwilio } = require('./twilio');
const { voceRelay } = require('./twilio-relay');

const PROVIDER = {
  twilio: () =>
    creaProviderTwilio({
      voce: process.env.TTS_VOICE || 'Polly.Bianca-Neural',
      // Da disattivare solo in locale, per provare gli endpoint con curl.
      validaFirma: process.env.TWILIO_VALIDATE_SIGNATURE !== 'false',
      publicBaseUrl: process.env.PUBLIC_BASE_URL,
      // Voce in streaming con ConversationRelay (VOICE_STREAMING=true): risposte più rapide.
      relay: {
        attivo: process.env.VOICE_STREAMING === 'true',
        ...voceRelay(process.env.TTS_VOICE),
        ...(process.env.RELAY_TTS_PROVIDER ? { ttsProvider: process.env.RELAY_TTS_PROVIDER } : {}),
        ...(process.env.RELAY_VOICE ? { voice: process.env.RELAY_VOICE } : {}),
        silenzioMs: Number.parseInt(process.env.RELAY_SILENZIO_MS, 10) || undefined,
        // Regolabili da Render senza toccare il codice.
        // RELAY_INTERRUPT_SENSITIVITY: medium (default) | low | high
        // RELAY_INTERRUPTIBLE: speech (default) | none (il cliente non può interrompere) | any | dtmf
        // RELAY_INPUT_DURING_SPEECH: speech (default: si ascolta anche mentre il bot parla) | none
        // RELAY_ECHO_FILTER: false (default) | true
        // RELAY_TRANSCRIPTION_PROVIDER / RELAY_SPEECH_MODEL: trascrizione (default Google)
        sensibilitaInterruzione: ['low', 'medium', 'high'].includes(process.env.RELAY_INTERRUPT_SENSITIVITY)
          ? process.env.RELAY_INTERRUPT_SENSITIVITY
          : 'medium',
        interrompibile: ['none', 'dtmf', 'speech', 'any'].includes(process.env.RELAY_INTERRUPTIBLE)
          ? process.env.RELAY_INTERRUPTIBLE
          : 'speech',
        ascoltoDuranteRisposta: ['none', 'dtmf', 'speech', 'any'].includes(process.env.RELAY_INPUT_DURING_SPEECH)
          ? process.env.RELAY_INPUT_DURING_SPEECH
          : 'speech',
        filtroEco: process.env.RELAY_ECHO_FILTER === 'true',
        ...(process.env.RELAY_TRANSCRIPTION_PROVIDER ? { transcriptionProvider: process.env.RELAY_TRANSCRIPTION_PROVIDER } : {}),
        ...(process.env.RELAY_SPEECH_MODEL ? { speechModel: process.env.RELAY_SPEECH_MODEL } : {}),
      },
    }),
};

function creaProvider(nome = process.env.TELEPHONY_PROVIDER || 'twilio') {
  const crea = PROVIDER[nome];
  if (!crea) {
    throw new Error(`Provider telefonico sconosciuto: "${nome}". Disponibili: ${Object.keys(PROVIDER).join(', ')}`);
  }
  return crea();
}

module.exports = { creaProvider, PROVIDER_DISPONIBILI: Object.keys(PROVIDER) };
