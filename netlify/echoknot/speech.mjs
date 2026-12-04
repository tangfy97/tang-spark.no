// Natural voices for Echoknot: Azure AI Speech, with word timings so the app can mark each
// word as it's read. Keep VOICES in step with the app's VoiceCatalog.
import { createHash } from "node:crypto";
import sdk from "microsoft-cognitiveservices-speech-sdk";

/** Voice name → the learning language it reads. Standard Neural voices only (HD costs more). */
export const VOICES = {
  "nl-NL-FennaNeural": "nl", "nl-NL-MaartenNeural": "nl", "nl-NL-ColetteNeural": "nl",
  "es-ES-ElviraNeural": "es", "es-ES-AlvaroNeural": "es", "es-ES-IreneNeural": "es",
  "fr-FR-DeniseNeural": "fr", "fr-FR-HenriNeural": "fr", "fr-FR-EloiseNeural": "fr",
  "de-DE-KatjaNeural": "de", "de-DE-ConradNeural": "de", "de-DE-SeraphinaMultilingualNeural": "de",
  "ja-JP-NanamiNeural": "ja", "ja-JP-KeitaNeural": "ja", "ja-JP-AoiNeural": "ja",
  "ko-KR-SunHiNeural": "ko", "ko-KR-InJoonNeural": "ko", "ko-KR-SeoHyeonNeural": "ko",
  "it-IT-ElsaNeural": "it", "it-IT-DiegoNeural": "it", "it-IT-IsabellaNeural": "it",
  "pt-PT-RaquelNeural": "pt", "pt-PT-DuarteNeural": "pt", "pt-PT-FernandaNeural": "pt",
  "zh-CN-XiaoxiaoNeural": "zh-Hans", "zh-CN-YunxiNeural": "zh-Hans", "zh-CN-XiaohanNeural": "zh-Hans",
  "nb-NO-PernilleNeural": "nb", "nb-NO-FinnNeural": "nb", "nb-NO-IselinNeural": "nb",
  "sv-SE-SofieNeural": "sv", "sv-SE-MattiasNeural": "sv", "sv-SE-HilleviNeural": "sv",
  "en-US-AvaNeural": "en", "en-US-AndrewNeural": "en", "en-US-EmmaNeural": "en",
};

/** A story of up to 10 long sentences fits; anything longer isn't from the app. */
export const MAX_SPEAK_CHARS = 2000;

export const validateSpeakInput = (body) => {
  const text = typeof body.text === "string" ? body.text.replace(/\s+/g, " ").trim() : "";
  if (!text) return { ok: false, message: "Nothing to read." };
  if (text.length > MAX_SPEAK_CHARS) return { ok: false, message: "Text is too long." };
  if (!Object.hasOwn(VOICES, body.voice)) return { ok: false, message: "Unsupported voice." };
  return { ok: true, input: { text, voice: body.voice } };
};

/** Same text, same voice, same audio: cached for every user. */
export const speechCacheKey = ({ text, voice }) =>
  `tts/v1/${createHash("sha256").update(`${voice}\n${text}`).digest("hex")}`;

const TICKS_PER_MS = 10_000;

/**
 * Reads `text` with Azure. Returns { ok: true, audio: Buffer (MP3), marks: [[startMs, utf16Offset, utf16Length], ...] }
 * or { ok: false, busy }.
 */
export const synthesizeWithAzure = ({ text, voice, env, log = () => {} }) => {
  const key = env.AZURE_SPEECH_KEY?.trim();
  const region = env.AZURE_SPEECH_REGION?.trim();
  if (!key || !region) {
    log("speech_misconfigured", { hasKey: Boolean(key), hasRegion: Boolean(region) });
    return Promise.resolve({ ok: false, busy: false });
  }
  const config = sdk.SpeechConfig.fromSubscription(key, region);
  config.speechSynthesisVoiceName = voice;
  config.speechSynthesisOutputFormat = sdk.SpeechSynthesisOutputFormat.Audio24Khz48KBitRateMonoMp3;
  const synthesizer = new sdk.SpeechSynthesizer(config, null);
  const marks = [];
  synthesizer.wordBoundary = (_, event) => {
    if (event.boundaryType !== sdk.SpeechSynthesisBoundaryType.Word) return;
    marks.push([Math.round(event.audioOffset / TICKS_PER_MS), event.textOffset, event.wordLength]);
  };
  return new Promise((resolve) => {
    const done = (value) => {
      synthesizer.close();
      resolve(value);
    };
    synthesizer.speakTextAsync(
      text,
      (result) => {
        if (result.reason === sdk.ResultReason.SynthesizingAudioCompleted && result.audioData?.byteLength) {
          done({ ok: true, audio: Buffer.from(result.audioData), marks });
        } else {
          const details = sdk.CancellationDetails.fromResult(result);
          log("speech_failed", { reason: details.reason, code: details.ErrorCode, message: details.errorDetails?.slice(0, 200) });
          done({ ok: false, busy: details.ErrorCode === sdk.CancellationErrorCode.TooManyRequests });
        }
      },
      (error) => {
        log("speech_error", { message: String(error).slice(0, 200) });
        done({ ok: false, busy: false });
      },
    );
  });
};
