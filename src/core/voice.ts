import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { z } from 'zod';
import { createMimoSpeech, mimoPcmRate, mimoVoices } from './mimo-speech.js';

const settingsFile = z.strictObject({ apiKey: z.string().min(1).max(500), voice: z.enum(mimoVoices) });
type Settings = z.infer<typeof settingsFile>;
export const voiceRequest = z.strictObject({ apiKey: z.string().trim().min(1).max(500).optional(), voice: z.enum(mimoVoices).optional() });

/** How the secretary sounds when she reads a reply aloud. */
const delivery = '像秘书当面向老板汇报：自然、平稳、干脆，语速适中，不夸张。';
const maxSpokenChars = 3000;

/** Turns a written reply into something worth hearing: no markdown marks, links or code read out symbol by symbol. */
export function spokenText(reply: string): string {
  return reply
    .replace(/```[\s\S]*?```/g, '（代码略）')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/https?:\/\/\S+/g, '（链接）')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+\.)\s+/gm, '')
    .replace(/(\*\*|__|~~|\*|_)(?=\S)([^\n]*?\S)\1/g, '$2')
    .replace(/^\s*\|?\s*:?-{3,}.*$/gm, '')
    .replace(/\|/g, '，')
    .replace(/\n{2,}/g, '\n')
    .trim()
    .slice(0, maxSpokenChars);
}

/**
 * Desktop speech output. The MiMo key lives in a private file beside the database, not in it.
 * Speech is produced through AI SDK's streaming speech call, so MiMo is one provider behind that interface.
 */
export class Voice {
  private settings: Settings | undefined;
  private loaded = false;

  constructor(private readonly config: { path: string; fetch?: typeof fetch; baseURL?: string }) {}

  private async load() {
    if (this.loaded) return this.settings;
    try { this.settings = settingsFile.parse(JSON.parse(await readFile(this.config.path, 'utf8'))); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') process.stderr.write(`[voice error] settings unreadable: ${(error as Error).message}\n`);
      this.settings = undefined;
    }
    this.loaded = true;
    return this.settings;
  }

  async status() {
    const settings = await this.load();
    return { provider: 'mimo', configured: Boolean(settings), voice: settings?.voice ?? mimoVoices[0], voices: mimoVoices, sampleRate: mimoPcmRate };
  }

  /** Saves the key and voice. A new voice alone keeps the saved key. */
  async configure(input: unknown) {
    const request = voiceRequest.parse(input);
    const current = await this.load();
    const apiKey = request.apiKey ?? current?.apiKey;
    if (!apiKey) return undefined;
    const settings: Settings = { apiKey, voice: request.voice ?? current?.voice ?? mimoVoices[0] };
    await mkdir(dirname(this.config.path), { recursive: true, mode: 0o700 });
    const temporary = `${this.config.path}.${process.pid}.tmp`;
    await writeFile(temporary, JSON.stringify(settings), { mode: 0o600 });
    await chmod(temporary, 0o600);
    await rename(temporary, this.config.path);
    this.settings = settings;
    return this.status();
  }

  async clear() {
    await rm(this.config.path, { force: true });
    this.settings = undefined;
    this.loaded = true;
    return this.status();
  }

  /** 24 kHz mono PCM16LE, as it is produced. Returns undefined when speech is not set up or there is nothing to say. */
  async speak(reply: string, signal: AbortSignal): Promise<AsyncIterable<Uint8Array> | undefined> {
    const settings = await this.load();
    const text = spokenText(reply);
    if (!settings || !text) return;
    const { experimental_streamSpeech: streamSpeech } = await import('ai');
    const model = createMimoSpeech({ apiKey: settings.apiKey, baseURL: this.config.baseURL, fetch: this.config.fetch })();
    let failure: unknown;
    const result = streamSpeech({ model, text, voice: settings.voice, instructions: delivery, abortSignal: signal,
      onError: ({ error }) => { failure ??= error; } });
    const audio = result.audioStream;
    return (async function* () {
      for await (const chunk of audio) yield chunk;
      if (failure) throw failure;
    })();
  }
}
