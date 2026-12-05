import type {
  Experimental_SpeechModelV4StreamOptions as StreamOptions, Experimental_SpeechModelV4StreamPart as StreamPart,
  Experimental_StreamingSpeechModelV4 as StreamingSpeechModel, SpeechModelV4CallOptions, SpeechModelV4Result,
} from '@ai-sdk/provider';

/**
 * Xiaomi MiMo text-to-speech as an AI SDK speech model, so callers use AI SDK's `generateSpeech` / `streamSpeech`
 * and never MiMo's own request shape. MiMo speaks through chat completions: the words go in an assistant message,
 * the delivery instruction in a user message, and audio comes back base64 in `message.audio` (or `delta.audio`).
 * Streaming always returns 24 kHz mono PCM16LE. MiMo needs the whole text up front, so streamed text is gathered first.
 */
export type MimoSpeechSettings = { apiKey: string; baseURL?: string; fetch?: typeof fetch };
export const mimoBaseURL = 'https://api.xiaomimimo.com/v1';
export const mimoVoices = ['冰糖', '茉莉', '苏打', '白桦', 'Mia', 'Chloe', 'Milo', 'Dean'] as const;
export const mimoPcmRate = 24_000;

export class MimoSpeechError extends Error {
  constructor(readonly status: number | undefined, message: string) { super(message); this.name = 'MimoSpeechError'; }
}

export function createMimoSpeech(settings: MimoSpeechSettings) {
  return (modelId = 'mimo-v2.5-tts'): StreamingSpeechModel => new MimoSpeechModel(modelId, settings);
}

class MimoSpeechModel implements StreamingSpeechModel {
  readonly specificationVersion = 'v4';
  readonly provider = 'mimo.speech';
  constructor(readonly modelId: string, private readonly settings: MimoSpeechSettings) {}

  private body(text: string, options: { voice?: string; instructions?: string }, format: string, stream: boolean) {
    return {
      model: this.modelId, stream,
      messages: [...(options.instructions ? [{ role: 'user', content: options.instructions }] : []), { role: 'assistant', content: text }],
      audio: { format, voice: options.voice ?? 'mimo_default' },
    };
  }

  private async post(body: object, signal?: AbortSignal, headers?: Record<string, string | undefined>) {
    const response = await (this.settings.fetch ?? fetch)(`${(this.settings.baseURL ?? mimoBaseURL).replace(/\/+$/, '')}/chat/completions`, {
      method: 'POST', signal, body: JSON.stringify(body),
      headers: { ...Object.fromEntries(Object.entries(headers ?? {}).filter((entry): entry is [string, string] => entry[1] !== undefined)),
        'content-type': 'application/json', authorization: `Bearer ${this.settings.apiKey}` },
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      throw new MimoSpeechError(response.status, `MiMo speech failed (${response.status}): ${detail.slice(0, 300)}`);
    }
    return response;
  }

  private warnings(options: { speed?: number; language?: string }) {
    return [...(options.speed !== undefined ? [{ type: 'unsupported' as const, feature: 'speed', details: 'Say the pace in instructions.' }] : []),
      ...(options.language !== undefined ? [{ type: 'unsupported' as const, feature: 'language' }] : [])];
  }

  async doGenerate(options: SpeechModelV4CallOptions): Promise<SpeechModelV4Result> {
    const format = options.outputFormat === 'mp3' ? 'mp3' : options.outputFormat === 'pcm' ? 'pcm16' : 'wav';
    const response = await this.post(this.body(options.text, options, format, false), options.abortSignal, options.headers);
    const body = await response.json() as { choices?: Array<{ message?: { audio?: { data?: string } } }> };
    const audio = body.choices?.[0]?.message?.audio?.data;
    if (!audio) throw new MimoSpeechError(response.status, 'MiMo speech returned no audio');
    return { audio, warnings: this.warnings(options), response: { timestamp: new Date(), modelId: this.modelId, headers: Object.fromEntries(response.headers) } };
  }

  async doStream(options: StreamOptions): Promise<{ stream: ReadableStream<StreamPart> }> {
    let text = '';
    const reader = options.text.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.voice !== undefined && value.voice !== options.voice) throw new MimoSpeechError(undefined, 'MiMo speaks one voice per request');
      text += value.text;
    }
    const response = await this.post(this.body(text, options, 'pcm16', true), options.abortSignal, options.headers);
    if (!response.body) throw new MimoSpeechError(response.status, 'MiMo speech returned no stream');
    const warnings = this.warnings(options);
    const modelId = this.modelId;
    const lines = response.body.pipeThrough(new TextDecoderStream()).getReader();
    // Server-sent events may split anywhere; text read past one audio piece waits here for the next pull.
    let buffer = '';
    let spoke = false;
    const status = response.status;
    // A stream that ends without a single audio piece is a failure, not silence: MiMo may answer 200 with a plain error.
    const finish = (controller: ReadableStreamDefaultController<StreamPart>) => {
      if (!spoke) return controller.error(new MimoSpeechError(status, 'MiMo speech returned no audio'));
      controller.enqueue({ type: 'finish' }); controller.close();
    };
    return { stream: new ReadableStream<StreamPart>({
      start(controller) { controller.enqueue({ type: 'stream-start', warnings }); controller.enqueue({ type: 'response-metadata', timestamp: new Date(), modelId }); },
      async pull(controller) {
        for (;;) {
          const newline = buffer.indexOf('\n');
          if (newline < 0) {
            const { done, value } = await lines.read();
            if (done) { if (buffer.trim()) buffer += '\n'; else return finish(controller); continue; }
            buffer += value;
            continue;
          }
          const line = buffer.slice(0, newline).trim();
          buffer = buffer.slice(newline + 1);
          if (!line.startsWith('data:')) continue;
          const data = line.slice(5).trim();
          if (data === '[DONE]') { await lines.cancel(); return finish(controller); }
          let chunk: { choices?: Array<{ delta?: { audio?: { data?: string } } }>; error?: { message?: string } };
          try { chunk = JSON.parse(data) as typeof chunk; } catch { continue; }
          if (chunk.error) return controller.error(new MimoSpeechError(undefined, chunk.error.message ?? 'MiMo speech stream error'));
          const audio = chunk.choices?.[0]?.delta?.audio?.data;
          if (audio) { spoke = true; return controller.enqueue({ type: 'audio', audio, audioFormat: { type: 'audio/pcm', rate: mimoPcmRate } }); }
        }
      },
      cancel() { return lines.cancel(); },
    }) };
  }
}
