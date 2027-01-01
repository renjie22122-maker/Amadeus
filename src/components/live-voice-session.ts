import { api } from '../api';
import { playLocalSpeech } from '../read-aloud-stream';
import { speechChunks } from '../../shared/read-aloud';
import {
  LocalTranscript,
  VoiceGate,
  VoiceQueue,
  feedbackMatch,
  voiceWav,
  type VoiceFrame,
} from './live-voice-audio';

interface Recognition {
  processLocally: boolean;
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onstart?: () => void;
  onend?: () => void;
  onresult?: (e: { results: SpeechRecognitionResultList }) => void;
  onerror?: (e: { error: string }) => void;
  start(track: MediaStreamTrack): void;
  abort(): void;
}
export type LocalEngine = {
  new (): Recognition;
  available(options: {
    langs: string[];
    processLocally: true;
    quality: 'dictation';
  }): Promise<string>;
};
export async function localEngine(lang: string) {
  const scope = window as Window & {
    SpeechRecognition?: LocalEngine;
    webkitSpeechRecognition?: LocalEngine;
  };
  const candidate = scope.SpeechRecognition ?? scope.webkitSpeechRecognition;
  if (typeof candidate?.available !== 'function' || !('processLocally' in candidate.prototype))
    return null;
  return (await candidate.available({
    langs: [lang],
    processLocally: true,
    quality: 'dictation',
  })) === 'available'
    ? candidate
    : null;
}

export function systemVoice(lang: string) {
  return (
    window.speechSynthesis
      ?.getVoices()
      .find(
        (v) => v.localService && v.lang.toLowerCase().replace('_', '-') === lang.toLowerCase(),
      ) ??
    window.speechSynthesis
      ?.getVoices()
      .find((v) => v.localService && v.lang.toLowerCase().split(/[-_]/)[0] === lang.split('-')[0])
  );
}

function wait(ms: number, signal: AbortSignal) {
  signal.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const cancel = () => {
      clearTimeout(t);
      reject(signal.reason);
    };
    const t = setTimeout(() => {
      signal.removeEventListener('abort', cancel);
      resolve();
    }, ms);
    signal.addEventListener('abort', cancel, { once: true });
  });
}
export async function transcribeUtterance(
  id: string,
  serviceId: string,
  blob: Blob,
  signal: AbortSignal,
  request: typeof api = api,
) {
  const base = '/conversations/' + encodeURIComponent(id);
  const form = new FormData();
  form.append('file', blob, 'voice.wav');
  signal.throwIfAborted();
  const result = await request(
    base + '/transcribe',
    form,
    undefined,
    { 'X-Operation-Id': crypto.randomUUID(), 'X-Transcription-Service-Id': serviceId },
    signal,
  );
  if (!result?.id) throw Error('voice-receipt');
  const path = base + '/media/' + encodeURIComponent(result.id);
  const cancel = () => void request(path + '/cancel', {}).catch(() => {});
  if (signal.aborted) {
    cancel();
    signal.throwIfAborted();
  }
  signal.addEventListener('abort', cancel, { once: true });
  try {
    const expires = Date.now() + 150000;
    while (Date.now() < expires) {
      signal.throwIfAborted();
      const job = await request(path, undefined, undefined, {}, signal);
      signal.throwIfAborted();
      if (job.connectionId !== serviceId || job.conversationId !== id) throw Error('voice-target');
      if (job.status === 'completed') return typeof job.text === 'string' ? job.text.trim() : '';
      if (!['running', 'queued', 'submitting'].includes(job.status))
        throw Error('voice-incomplete');
      await wait(450, signal);
    }
    cancel();
    throw Error('voice-timeout');
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}

function say(voice: SpeechSynthesisVoice, text: string, signal: AbortSignal) {
  signal.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const tts = window.speechSynthesis;
    if (tts.pending || tts.speaking) {
      reject(Error('voice-busy'));
      return;
    }
    const line = new SpeechSynthesisUtterance(text);
    line.voice = voice;
    line.lang = voice.lang;
    let done = false;
    const finish = (failure?: Error) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', cancel);
      line.onend = null;
      line.onerror = null;
      if (failure) reject(failure);
      else resolve();
    };
    const cancel = () => {
      finish(Error('voice-closed'));
      tts.cancel();
    };
    const timer = setTimeout(cancel, 90000);
    line.onend = () => finish();
    line.onerror = () => finish(Error('voice-playback'));
    signal.addEventListener('abort', cancel, { once: true });
    try {
      tts.speak(line);
    } catch {
      finish(Error('voice-playback'));
    }
  });
}

// Audio is processed on the browser audio thread so background render throttling
// does not drop a word. The node produces silence and never monitors the mic.
const processor = String.raw`
class AmadeusFrames extends AudioWorkletProcessor {
 constructor(options){
   super();this.raw=options.processorOptions.raw;
   this.size=Math.round(sampleRate/50);this.buffer=new Float32Array(this.size);this.i=0;this.power=0;
 }
 process(input){
   const samples=input[0]?.[0];
   if(!samples)return true;
   for(const value of samples){
    this.buffer[this.i++]=value;this.power+=value*value;
    if(this.i===this.size){
      const rms=Math.sqrt(this.power/this.size);
      if(this.raw){
        this.port.postMessage({rms,samples:this.buffer},[this.buffer.buffer]);
        this.buffer=new Float32Array(this.size);
      }else this.port.postMessage({rms});
      this.i=this.power=0;
    }
   }
   return true;
 }
}
registerProcessor('amadeus-voice',AmadeusFrames);
`;

type Options = {
  conversationId: string;
  lang: string;
  engine: LocalEngine | null;
  serviceId?: string;
  volume: (n: number) => void;
  listening: () => void;
  heard: (v: string) => void;
  speaking: (v: boolean) => void;
  talking: (v: boolean) => void;
  pending: (n: number) => void;
  deliver: (v: string) => Promise<void>;
  interrupt: () => void;
  error: (e: unknown) => void;
  playbackIssue: () => void;
};
export function liveVoiceSession(o: Options) {
  const lifetime = new AbortController(),
    signal = lifetime.signal;
  const gate = new VoiceGate();
  let playing: AbortController | undefined,
    answering = false,
    reading = '',
    echo = '',
    armed = false;
  let context: AudioContext | undefined;
  function silence() {
    const active = playing;
    playing = undefined;
    active?.abort();
    reading = '';
    if (!signal.aborted) o.speaking(false);
  }
  const queue = new VoiceQueue(
    signal,
    async (text) => {
      if (text.length > 5000 || /^\s*[/／]/u.test(text)) throw Error('voice-command');
      o.heard(text);
      armed = true;
      answering = true;
      try {
        await o.deliver(text);
      } catch (e) {
        if (answering || !(e instanceof Error && e.name === 'AbortError')) throw e;
      } finally {
        answering = false;
      }
    },
    o.pending,
    o.error,
  );
  function barge() {
    if (playing || answering) {
      // The gate and recognizer can report the same onset. Interrupt once.
      answering = false;
      armed = false;
      echo = reading;
      silence();
      o.interrupt();
    }
  }
  function submit(text: string) {
    if (signal.aborted || !text.trim()) return;
    const ref = echo || reading;
    echo = '';
    if (feedbackMatch(text, ref)) return;
    barge();
    echo = '';
    queue.add(async () => text);
  }
  function local(track: MediaStreamTrack, Native: LocalEngine) {
    let current: Recognition | undefined, timer: ReturnType<typeof setTimeout> | undefined;
    let restart: ReturnType<typeof setTimeout> | undefined,
      shortStops = 0;
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        clearTimeout(restart);
        const r = current;
        current = undefined;
        try {
          r?.abort();
        } catch {
          /* Stopped or never active. */
        }
      },
      { once: true },
    );
    const begin = () => {
      if (signal.aborted) return;
      try {
        const r = new Native(),
          t = new LocalTranscript(),
          began = Date.now();
        current = r;
        r.processLocally = true;
        if (!r.processLocally) throw Error('voice-local');
        r.lang = o.lang;
        r.interimResults = true;
        r.continuous = true;
        const flush = () => {
          clearTimeout(timer);
          if (current === r) submit(t.take());
        };
        r.onstart = () => {
          if (current === r) o.listening();
        };
        r.onresult = ({ results }) => {
          if (current !== r) return;
          const { partial, display } = t.push(results);
          o.heard(display);
          if (display && !feedbackMatch(display, reading)) barge();
          clearTimeout(timer);
          timer = setTimeout(flush, partial.trim() ? 1700 : 460);
        };
        r.onerror = ({ error }) => {
          if (current !== r || error === 'no-speech') return;
          o.error(Error(error === 'not-allowed' ? 'voice-denied' : 'voice-local'));
        };
        r.onend = () => {
          if (current !== r) return;
          flush();
          current = undefined;
          if (signal.aborted) return;
          shortStops = Date.now() - began < 2500 ? shortStops + 1 : 0;
          if (shortStops > 2) {
            o.error(Error('voice-local'));
            return;
          }
          restart = setTimeout(begin, 200);
        };
        r.start(track);
      } catch {
        o.error(Error('voice-local'));
      }
    };
    begin();
  }
  async function start() {
    signal.throwIfAborted();
    if (context) throw Error('voice-started');
    if (!o.engine && !o.serviceId) throw Error('voice-config');
    if (!navigator.mediaDevices?.getUserMedia || !window.AudioContext || !window.AudioWorkletNode)
      throw Error('voice-audio');
    const audio = new AudioContext({ latencyHint: 'interactive' });
    context = audio;
    const deadline = setTimeout(() => {
      lifetime.abort();
      o.error(Error('voice-limit'));
    }, 20 * 60000);
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(deadline);
        gate.reset();
        silence();
        void audio.close().catch(() => {});
      },
      { once: true },
    );
    await audio.resume();
    signal.throwIfAborted();
    const media = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
      video: false,
    });
    const free = () => media.getTracks().forEach((t) => t.stop());
    if (signal.aborted) {
      free();
      return;
    }
    signal.addEventListener('abort', free, { once: true });
    const track = media.getAudioTracks()[0];
    if (!track || track.readyState !== 'live') throw Error('voice-audio');
    track.addEventListener('ended', () => o.error(Error('voice-audio')), { signal });
    const url = URL.createObjectURL(new Blob([processor], { type: 'text/javascript' }));
    try {
      await audio.audioWorklet.addModule(url);
    } finally {
      URL.revokeObjectURL(url);
    }
    signal.throwIfAborted();
    const source = audio.createMediaStreamSource(media);
    const capture = new AudioWorkletNode(audio, 'amadeus-voice', {
      processorOptions: { raw: !o.engine },
    });
    capture.onprocessorerror = () => o.error(Error('voice-audio'));
    let count = 0;
    capture.port.onmessage = ({ data }: { data: VoiceFrame }) => {
      if (signal.aborted) return;
      if (++count % 5 === 0) o.volume(Math.min(1, data.rms * 6));
      const state = gate.push(data, !!playing);
      if (state === 'start') {
        echo = reading;
        barge();
        o.talking(true);
      } else if (state) {
        o.talking(false);
        if (state === 'long' && !o.engine) {
          o.error(Error('voice-long'));
          return;
        }
        if (state === 'end') {
          const frames = gate.take();
          if (o.serviceId && !o.engine) {
            const ref = echo;
            echo = '';
            queue.add(async () => {
              const text = await transcribeUtterance(
                o.conversationId,
                o.serviceId!,
                voiceWav(frames, audio.sampleRate),
                signal,
              );
              return feedbackMatch(text, ref) ? '' : text;
            });
          }
        }
      }
    };
    signal.addEventListener(
      'abort',
      () => {
        capture.port.onmessage = null;
        capture.onprocessorerror = null;
        capture.port.close();
        source.disconnect();
        capture.disconnect();
      },
      { once: true },
    );
    source.connect(capture);
    capture.connect(audio.destination);
    if (o.engine) local(track, o.engine);
    else o.listening();
  }
  async function read(text: string, output: string) {
    if (!armed || signal.aborted || !context || gate.active || !text.trim()) return;
    armed = false;
    silence();
    if (!output) return;
    const control = new AbortController();
    playing = control;
    o.speaking(true);
    try {
      const parts = speechChunks(text.slice(0, 8000), output === 'system' ? 100 : 800, false, true);
      for (const phrase of parts) {
        control.signal.throwIfAborted();
        reading = phrase;
        if (output === 'system') {
          const v = systemVoice(o.lang);
          if (!v) throw Error('voice-output');
          await say(v, phrase, control.signal);
        } else {
          const success = await playLocalSpeech({
            conversationId: o.conversationId,
            serviceId: output,
            text: phrase,
            context,
            rate: 1,
            signal: control.signal,
            onAudio: () => {},
          });
          if (!success) throw Error('voice-output');
        }
      }
    } catch {
      if (!signal.aborted && !control.signal.aborted) o.playbackIssue();
    } finally {
      if (playing === control) silence();
    }
  }
  return { start, read, silence, stop: () => lifetime.abort() };
}
