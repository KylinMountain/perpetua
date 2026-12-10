import { createHash, randomInt, randomUUID } from 'node:crypto';
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { labBriefLines } from '../business/lab/index.js';
import type { SecretaryImage } from './secretary-agent.js';
import { FeishuState, type FeishuAttachments, type InboundRow } from './im-feishu-state.js';
import { formatter, isQuiet, localTime } from './owner-attention.js';
import { secretaryFeed, secretarySchedule } from './secretary.js';
import { PikaMessageStore, scopedMessageId, type DeliveryKind, type DeliveryScope, type MessageSource } from './pika-message-store.js';
import { PikaDelegationStore } from './pika-delegation.js';

/** One message the 老板 sent the bot. Pictures are fetched only for messages from him. */
export type ImInbound = { id: string; userId: string; text: string; threadId?: string; quotedEventId?:string;
  attachments?: FeishuAttachments; images?: () => Promise<SecretaryImage[]> };
/** A picture to send out. The name is what the 老板 sees when it cannot be sent. */
export type ImOutboundImage =
  | { name: string; mime: string; data: Buffer }
  | { name: string; mime: string; url: string };
/** Implementations must tell the 老板 about a picture they could not send instead of throwing it away. */
export type ImConnection = { send(text: string, images?: readonly ImOutboundImage[], threadId?: string, signal?: AbortSignal,
  textMode?: 'plain', replyTo?:string, attemptId?:string): Promise<void|{providerMessageId:string}>;
  fetchImages?(attachment: FeishuAttachments): Promise<SecretaryImage[]>; stop(): Promise<void> };
export type FeishuCredentials = { appId: string; appSecret: string; domain: 'feishu' | 'lark'; ownerOpenId: string };
/** An app he created himself in the Feishu developer console. */
export const feishuAppRequest = z.strictObject({ appId: z.string().trim().min(1).max(200), appSecret: z.string().trim().min(1).max(500),
  domain: z.enum(['feishu', 'lark']).default('feishu') });
export type FeishuRegistration = { appId: string; appSecret: string; domain: 'feishu' | 'lark'; ownerOpenId: string | undefined };
export type ImLog = (level: 'warn' | 'error', message: string) => void;

export type ImChannelsConfig = {
  /** The file holding the app secret and delivery cursor; kept out of the database and its backups. */
  path: string;
  /** Hands a message from the 老板 to the secretary; returns undefined when it was not taken. */
  say: (text: string, messageId: string, images: SecretaryImage[], source: MessageSource) => string | undefined;
  connectFeishu?: (credentials: FeishuCredentials, receive: (message: ImInbound) => Promise<void>, log: ImLog) => Promise<ImConnection>;
  registerFeishu?: (input: { onQRCode: (url: string, expiresInSeconds: number) => void; signal: AbortSignal }) => Promise<FeishuRegistration>;
  qrSvg?: (url: string) => Promise<string>;
  log?: ImLog;
  now?: () => number;
  /** How long to wait before reconnecting after each failed attempt; the last delay repeats. */
  connectRetryMs?: readonly number[];
  /** Bounds a new Feishu operation even if the SDK never settles. */
  transportTimeoutMs?: number;
  /** Folder that relative picture paths in a reply are resolved from. Defaults to the daemon's working directory. */
  imageBase?: () => string;
};

// `notice` is the last brief that existed at binding; `sentNotices` is the legacy file's per-brief receipts.
// New sends have their own binding-scoped claim in SQLite. Neither an old or unknown send nor a desktop delivery
// determines which brief the Feishu adapter may send next.
const cursor = z.strictObject({ messageAt: z.number().int().min(0), messageRowid: z.number().int().min(0), notice: z.number().int().min(0),
  sentNotices: z.array(z.number().int().positive()).default([]), urgent: z.number().int().min(0).optional() });
const feishuSettings = z.strictObject({
  appId: z.string().min(1).max(200), appSecret: z.string().min(1).max(500), domain: z.enum(['feishu', 'lark']),
  ownerOpenId: z.string().min(1).max(200), boundAt: z.number().int().positive(), bindingId: z.string().uuid().optional(), cursor,
});
const settingsFile = z.strictObject({ feishu: feishuSettings.optional() });
type Settings = z.infer<typeof settingsFile>;
type FeishuSettings = z.infer<typeof feishuSettings>;
type InboundEnvelope = { version: 1; thread: string; eventId?: string; quotedEventId?:string; resources?: FeishuAttachments; inline?: boolean };
const ownerDM='owner-dm';
const providerMessageId=(value:unknown):value is string=>typeof value==='string' && /^om_[A-Za-z0-9_-]{1,180}$/.test(value);
type DeliveryLane = 'reply' | 'proactive';
type FeishuTransport = {
  connection: ImConnection;
  cancelled: AbortController;
  delivering: Set<DeliveryLane>;
  /** A timed-out adapter may still be inside an SDK call. Do not pile calls into that lane on this connection. */
  busy: Set<DeliveryLane>;
};


export type FeishuStatus = {
  state: 'off' | 'binding' | 'pairing' | 'connecting' | 'online' | 'error';
  boundAt?: number; qr?: { url: string; svg: string; expiresAt: number }; pairing?: { code: string; expiresAt: number }; error?: string;
};

const pairingMs = 10 * 60_000;
const retryDelays = [5_000, 30_000, 2 * 60_000, 10 * 60_000];
const connectRetryDelays = [10_000, 60_000, 5 * 60_000, 15 * 60_000];
const imageMime = (data: Buffer): SecretaryImage['mime'] | undefined =>
  data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) ? 'image/png'
    : data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff ? 'image/jpeg'
      : data.subarray(0, 4).toString('latin1') === 'GIF8' ? 'image/gif'
        : data.subarray(0, 4).toString('latin1') === 'RIFF' && data.subarray(8, 12).toString('latin1') === 'WEBP' ? 'image/webp' : undefined;
const maxImageBytes = 5 * 1024 * 1024;
const maxInboundImages = 4;
const noticeAge = 36 * 3_600_000;
const digest = (input: unknown) => createHash('sha256').update(JSON.stringify(input)).digest('hex');

/** Keeps a picture the secretary can read: a known image type within the size the desktop also allows. */
export function secretaryImage(data: Buffer): SecretaryImage | undefined {
  const mime = imageMime(data);
  return mime && data.length > 0 && data.length <= maxImageBytes ? { mime, data } : undefined;
}

// Feishu's upload API accepts these formats, at most 10 MB (open.feishu.cn/document/server-docs/im-v1/image/create).
// TIFF and HEIC are converted to JPG by Feishu; sending them is still allowed.
const maxOutboundImageBytes = 10 * 1024 * 1024;
// Feishu sends one picture per message and asks bots to stay under 5 messages/s per person; a reply carries at most
// four, matching what the inbound path accepts.
const maxOutboundImages = 4;
export function outboundImageMime(data: Buffer): string | undefined {
  const known = imageMime(data);
  if (known) return known;
  if (data[0] === 0x42 && data[1] === 0x4d) return 'image/bmp';
  if ((data[0] === 0x49 && data[1] === 0x49 && data[2] === 0x2a && data[3] === 0x00)
    || (data[0] === 0x4d && data[1] === 0x4d && data[2] === 0x00 && data[3] === 0x2a)) return 'image/tiff';
  if (data[0] === 0x00 && data[1] === 0x00 && data[2] === 0x01 && data[3] === 0x00) return 'image/x-icon';
  if (data.subarray(4, 8).toString('latin1') === 'ftyp'
    && ['heic', 'heix', 'hevc', 'hevx', 'mif1', 'msf1'].includes(data.subarray(8, 12).toString('latin1'))) return 'image/heic';
  return undefined;
}

// Ranges of inline code and fenced code: image-looking text there is an example, not a picture to send.
function hiddenCode(text: string): Uint8Array {
  const hidden = new Uint8Array(text.length);
  for (let line = 0; line < text.length;) {
    const lineEnd = text.indexOf('\n', line);
    const end = lineEnd < 0 ? text.length : lineEnd;
    const fence = /^ {0,3}(`{3,}|~{3,})/.exec(text.slice(line, end));
    if (!fence) { line = end + 1; continue; }
    const marker = fence[1]![0]!, size = fence[1]!.length;
    const close = new RegExp('^ {0,3}' + (marker === '`' ? '`' : '~') + '{' + size + ',}\\s*$');
    let at = end + 1, blockEnd = text.length;
    while (at <= text.length) {
      const next = text.indexOf('\n', at);
      const nextEnd = next < 0 ? text.length : next;
      if (close.test(text.slice(at, nextEnd))) { blockEnd = nextEnd; break; }
      if (next < 0) break;
      at = next + 1;
    }
    hidden.fill(1, line, blockEnd);
    line = blockEnd + 1;
  }
  for (let at = 0; at < text.length;) {
    if (hidden[at]) { at++; continue; }
    if (text[at] !== '`') { at++; continue; }
    let size = 0;
    while (text[at + size] === '`') size++;
    const close = text.indexOf('`'.repeat(size), at + size);
    if (close < 0) { at += size; continue; }
    hidden.fill(1, at, close + size);
    at = close + size;
  }
  return hidden;
}

// A backslash-escaped `![` is an example too, the same way markdown renders it literally.
function escapedAt(text: string, at: number) {
  let slashes = 0;
  for (let index = at - 1; index >= 0 && text[index] === '\\'; index--) slashes++;
  return slashes % 2 === 1;
}

// A markdown picture in a reply. The angle-bracket form carries paths with spaces; the plain form is the usual case.
// Destinations are scanned with balanced parentheses so `charts/sales(2026).png` stays whole.
type MarkdownImage = { start: number; end: number; alt: string; source: string };
function markdownImages(text: string): MarkdownImage[] {
  const found: MarkdownImage[] = [];
  const hidden = hiddenCode(text);
  let from = 0;
  while (from < text.length) {
    const start = text.indexOf('![', from);
    if (start < 0) break;
    if (hidden[start] || escapedAt(text, start)) { from = start + 2; continue; }
    const altEnd = text.indexOf(']', start + 2);
    if (altEnd < 0 || text[altEnd + 1] !== '(') { from = start + 2; continue; }
    let at = altEnd + 2;
    while (at < text.length && /\s/.test(text[at]!)) at++;
    let source = '';
    if (text[at] === '<') {
      const close = text.indexOf('>', at + 1);
      if (close < 0 || text.slice(at + 1, close).includes('\n')) { from = start + 2; continue; }
      source = text.slice(at + 1, close);
      at = close + 1;
    } else {
      const begin = at;
      let depth = 0;
      while (at < text.length) {
        const char = text[at]!;
        if (char === '\\') { at += 2; continue; }
        if (char === '(') depth++;
        else if (char === ')') {
          if (!depth) break;
          depth--;
        } else if (/\s/.test(char) && !depth) break;
        at++;
      }
      source = text.slice(begin, at);
    }
    while (at < text.length && /\s/.test(text[at]!)) at++;
    if (text[at] === '"' || text[at] === "'" || text[at] === '(') {
      const end = text[at] === '(' ? ')' : text[at]!;
      at++;
      while (at < text.length && text[at] !== end) at += text[at] === '\\' ? 2 : 1;
      if (at >= text.length) { from = start + 2; continue; }
      at++;
      while (at < text.length && /\s/.test(text[at]!)) at++;
    }
    if (text[at] !== ')') { from = start + 2; continue; }
    found.push({ start, end: at + 1, alt: text.slice(start + 2, altEnd), source: source.replace(/\\([\\()])/g, '$1') });
    from = at + 1;
  }
  return found;
}
// Percent escapes are bytes, not text: decoding through a UTF-8 string would turn %89PNG into the wrong bytes.
function percentDecode(input: string): Buffer {
  const bytes: number[] = [];
  for (let at = 0; at < input.length; at++) {
    if (input[at] === '%' && /^[0-9a-fA-F]{2}$/.test(input.slice(at + 1, at + 3))) {
      bytes.push(parseInt(input.slice(at + 1, at + 3), 16));
      at += 2;
    } else if (input.charCodeAt(at) < 0x80) bytes.push(input.charCodeAt(at));
    else bytes.push(...Buffer.from(input[at]!, 'utf8'));
  }
  return Buffer.from(bytes);
}
const dataImage = (source: string): Buffer | undefined => {
  const match = /^data:([^,]*),([\s\S]*)$/.exec(source);
  if (!match) return undefined;
  return /;base64(?:;|$)/i.test(match[1]!) ? Buffer.from(match[2]!, 'base64') : percentDecode(match[2]!);
};

const stderrLog: ImLog = (level, message) => { process.stderr.write(`[feishu ${level}] ${message}\n`); };
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

/**
 * Lets the 老板 talk to the secretary from an IM app on his phone. Only the person who scanned the setup code, or who sent
 * the pairing code to an app he connected himself, is heard.
 * What reaches him there: the secretary's answers to what he said there, what she raises on her own (department
 * reports she relays), and the morning and evening briefs. Delivery resumes from a saved cursor after a restart.
 */
export class ImChannels {
  private settings: Settings = {};
  private loaded = false;
  private feishu: FeishuStatus = { state: 'off' };
  private transport: FeishuTransport | undefined;
  private binding: AbortController | undefined;
  private admissionRetryAt = 0;
  private generation = 0;
  private reconnect: ReturnType<typeof setTimeout> | undefined;
  private connectFailures = 0;
  private storage: FeishuState;
  private readonly messages: PikaMessageStore;
  private receiving = new Set<string>();
  private pairing: { app: z.infer<typeof feishuAppRequest>; code: string; expiresAt: number; timer: ReturnType<typeof setTimeout> } | undefined;

  constructor(private readonly db: DatabaseSync, private readonly ownerId: string, private readonly config: ImChannelsConfig) {
    this.storage = new FeishuState(db);
    this.messages = new PikaMessageStore(db);
  }

  private get connection() { return this.transport?.connection; }

  /** Give each established connection its own lane tokens, even if a connector reuses the same client object. */
  private replaceTransport(connection?:ImConnection) {
    const retired=this.transport;
    this.transport=connection ? {connection,cancelled:new AbortController(),delivering:new Set(),busy:new Set()} : undefined;
    retired?.cancelled.abort();
    return retired?.connection;
  }

  private scope(settings: FeishuSettings) {
    return { ownerId: this.ownerId, binding: digest([settings.domain, settings.appId, settings.ownerOpenId, settings.bindingId ?? settings.boundAt]) };
  }

  private deliveryScope(settings: FeishuSettings, thread = ownerDM): DeliveryScope {
    return { ...this.scope(settings), channel:'feishu', account:settings.ownerOpenId, thread };
  }

  private now() { return (this.config.now ?? Date.now)(); }
  private async bounded<T>(operation: () => Promise<T>): Promise<T> {
    const ms = Math.min(60_000, Math.max(1, this.config.transportTimeoutMs ?? 15_000));
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([operation(), new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Feishu operation timed out')), ms);
      })]);
    } finally { clearTimeout(timer); }
  }
  private log(level: 'warn' | 'error', message: string) { (this.config.log ?? stderrLog)(level, message); }

  private async load() {
    if (this.loaded) return;
    try {
      this.settings = settingsFile.parse(JSON.parse(await readFile(this.config.path, 'utf8')));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') this.log('error', `channel settings unreadable: ${(error as Error).message}`);
      this.settings = {};
    }
    this.loaded = true;
  }

  private saving: Promise<void> = Promise.resolve();

  /** Writes the settings as they are when the write runs. Writes take turns, so the last change always wins on disk. */
  private save() {
    const write = async () => {
      if (!Object.keys(this.settings).length) return rm(this.config.path, { force: true });
      await mkdir(dirname(this.config.path), { recursive: true, mode: 0o700 });
      const temporary = `${this.config.path}.${process.pid}.tmp`;
      await writeFile(temporary, JSON.stringify(this.settings), { mode: 0o600 });
      await chmod(temporary, 0o600);
      await rename(temporary, this.config.path);
    };
    const turn = this.saving.then(write, write);
    this.saving = turn.catch(() => undefined);
    return turn;
  }

  status(): { feishu: FeishuStatus } {
    const settings = this.settings.feishu;
    if (!settings) return { feishu: { ...this.feishu } };
    const { blocked, retrying, retryingAdmission, unknown } = this.storage.problems(this.scope(settings));
    const issues = [this.feishu.error, retrying && `${retrying} 条飞书消息的图片还在重试，未派活`,
      retryingAdmission && `${retryingAdmission} 条飞书消息正在重试入队，已保留完整附件`,
      blocked && `${blocked} 条飞书消息没能入队，请检查后重新发一条`,
      (unknown + this.messages.unresolvedDeliveries(this.ownerId,'feishu')) > 0
        && `${unknown + this.messages.unresolvedDeliveries(this.ownerId,'feishu')} 条飞书投递结果不明，请在收件箱核对`].filter(Boolean).join('；');
    return { feishu: { ...this.feishu, boundAt: settings.boundAt, ...(issues ? { error: issues } : {}) } };
  }

  /** Connects whatever was bound before. A failure is shown in settings and retried; it never stops the daemon. */
  async start() {
    await this.load();
    if (this.settings.feishu) await this.connect(this.settings.feishu);
  }

  async stop() {
    this.generation++;
    clearTimeout(this.reconnect);
    this.reconnect = undefined;
    this.binding?.abort();
    this.binding = undefined;
    clearTimeout(this.pairing?.timer);
    this.pairing = undefined;
    const connection = this.replaceTransport();
    await connection?.stop().catch(error => this.log('warn', `stop failed: ${(error as Error).message}`));
  }

  private async connect(settings: FeishuSettings) {
    const generation = ++this.generation;
    this.feishu = { state: 'connecting' };
    const retired=this.replaceTransport();
    try {
      const connect = this.config.connectFeishu ?? connectFeishu;
      const connection = await connect(settings, message => this.receive(message, generation), (level, message) => this.log(level, message));
      if (generation !== this.generation) {
        if (connection!==this.connection) await connection.stop().catch(() => undefined);
        return;
      }
      this.replaceTransport(connection);
      this.connectFailures = 0;
      this.feishu = { state: 'online' };
    } catch (error) {
      if (generation !== this.generation) return;
      this.feishu = { state: 'error', error: (error as Error).message.slice(0, 300) };
      this.log('error', `connect failed: ${(error as Error).message}`);
      // Offline at start-up, or Feishu briefly unreachable: keep trying, more slowly each time.
      const delays = this.config.connectRetryMs ?? connectRetryDelays;
      const delay = delays[Math.min(this.connectFailures++, delays.length - 1)];
      this.reconnect = setTimeout(() => {
        this.reconnect = undefined;
        if (generation === this.generation && this.settings.feishu === settings) void this.connect(settings);
      }, delay);
      this.reconnect.unref?.();
    } finally {
      if (retired && retired!==this.connection) void retired.stop().catch(error => this.log('warn',`stop failed: ${errorText(error)}`));
    }
  }

  /** Shows a code to scan in Feishu; whoever scans it creates the bot and becomes the only person it listens to. */
  async bindFeishu(): Promise<{ feishu: FeishuStatus }> {
    await this.load();
    if (this.binding) return this.status();
    await this.stop();
    const generation = this.generation;
    const controller = new AbortController();
    this.binding = controller;
    this.feishu = { state: 'binding' };
    const register = this.config.registerFeishu ?? registerFeishu;
    const qrSvg = this.config.qrSvg ?? renderQr;
    let shown: Promise<void> = Promise.resolve();
    const registration = register({ signal: controller.signal, onQRCode: (url, expiresIn) => {
      shown = qrSvg(url).then(svg => {
        if (this.binding === controller) this.feishu = { state: 'binding', qr: { url, svg, expiresAt: this.now() + expiresIn * 1000 } };
      }).catch(error => this.log('warn', `qr failed: ${(error as Error).message}`));
    } });
    void registration.then(async result => {
      if (this.binding !== controller || generation !== this.generation) return;
      this.binding = undefined;
      if (!result.ownerOpenId) throw new Error('飞书没有返回扫码人的身份，换飞书最新版再扫一次');
      const settings: FeishuSettings = { appId: result.appId, appSecret: result.appSecret, domain: result.domain,
        ownerOpenId: result.ownerOpenId, boundAt: this.now(), bindingId:randomUUID(), cursor: this.startingCursor() };
      this.settings = { ...this.settings, feishu: settings };
      await this.save();
      // Cancelled or shut down while the credentials were being written: the later change has already been saved after it.
      if (generation !== this.generation || this.settings.feishu !== settings) return;
      await this.connect(settings);
    }).catch(error => {
      if (this.binding === controller) this.binding = undefined;
      if (generation !== this.generation) return;
      this.feishu = controller.signal.aborted ? { state: 'off' } : { state: 'error', error: (error as Error).message.slice(0, 300) };
    });
    // The code usually arrives within a moment; answering with it saves the desktop a second request.
    await Promise.race([new Promise(resolve => setTimeout(resolve, 3000)), registration.then(() => undefined, () => undefined),
      (async () => { while (this.binding === controller && !this.feishu.qr) await new Promise(resolve => setTimeout(resolve, 50)); await shown; })()]);
    return this.status();
  }

  /**
   * Connects an app he created himself. Its credentials do not say who he is, so the desktop shows a code and whoever
   * sends that code to the bot within ten minutes becomes the only person it listens to.
   */
  async pairFeishu(raw: unknown): Promise<{ feishu: FeishuStatus }> {
    const app = feishuAppRequest.parse(raw);
    await this.load();
    await this.stop();
    const generation = ++this.generation;
    const code = String(randomInt(0, 1_000_000)).padStart(6, '0'), expiresAt = this.now() + pairingMs;
    const timer = setTimeout(() => {
      if (generation !== this.generation || !this.pairing) return;
      void this.stop().then(() => { this.feishu = { state: 'error', error: '配对码过期了，重新填一次' }; });
    }, pairingMs);
    timer.unref?.();
    this.pairing = { app, code, expiresAt, timer };
    this.feishu = { state: 'connecting' };
    try {
      const connect = this.config.connectFeishu ?? connectFeishu;
      const connection = await connect({ ...app, ownerOpenId: '' }, message => this.receive(message, generation), (level, message) => this.log(level, message));
      if (generation !== this.generation) {
        if (connection!==this.connection) await connection.stop().catch(() => undefined);
        return this.status();
      }
      this.replaceTransport(connection);
      this.feishu = { state: 'pairing', pairing: { code, expiresAt } };
    } catch (error) {
      if (generation !== this.generation) return this.status();
      clearTimeout(timer);
      this.pairing = undefined;
      this.feishu = { state: 'error', error: `连不上这个应用：${(error as Error).message}`.slice(0, 300) };
    }
    return this.status();
  }

  private async completePairing(userId: string) {
    const pairing = this.pairing!, generation = this.generation;
    clearTimeout(pairing.timer);
    this.pairing = undefined;
    const settings: FeishuSettings = { ...pairing.app, ownerOpenId: userId, boundAt: this.now(), bindingId:randomUUID(), cursor: this.startingCursor() };
    this.settings = { ...this.settings, feishu: settings };
    // The pairing connection did not know whom to write to; the bound one does.
    const pairingConnection = this.replaceTransport();
    const boundGeneration=this.generation+1;
    try {
      await this.save();
      if (generation !== this.generation || this.settings.feishu !== settings) return;
      await this.connect(settings);
    } finally {
      if (pairingConnection && pairingConnection!==this.connection)
        void pairingConnection.stop().catch(error => this.log('warn', `stop failed: ${errorText(error)}`));
    }
    const bound = this.transport as FeishuTransport | undefined;
    if (boundGeneration===this.generation && this.settings.feishu===settings && bound) {
      const scope=this.deliveryScope(settings);
      await this.sendClaimed(scope,'reply','binding:'+scope.binding,'已绑定，之后在这里直接跟秘书说话。',[],bound);
    }
  }

  async unbindFeishu(): Promise<{ feishu: FeishuStatus }> {
    await this.load();
    await this.stop();
    this.feishu = { state: 'off' };
    if (this.settings.feishu) {
      const { feishu: _removed, ...rest } = this.settings;
      this.settings = rest;
      await this.save();
    }
    return this.status();
  }

  /** Only what happens after binding is sent; earlier conversation and briefs stay on the desktop. */
  private startingCursor() {
    const message = this.db.prepare(`SELECT coalesce(max(answered_at),0) AS at FROM secretary_messages WHERE owner_id=?`).get(this.ownerId) as { at: number };
    const rowid = this.db.prepare(`SELECT coalesce(max(rowid),0) AS rowid FROM secretary_messages WHERE owner_id=? AND answered_at=?`)
      .get(this.ownerId, message.at) as { rowid: number };
    const notice = this.db.prepare("SELECT coalesce(max(sequence),0) AS sequence FROM secretary_feed WHERE owner_id=? AND kind IN ('morning','evening')")
      .get(this.ownerId) as { sequence: number };
    const urgent = this.db.prepare("SELECT coalesce(max(sequence),0) AS sequence FROM secretary_feed WHERE owner_id=? AND kind='immediate'")
      .get(this.ownerId) as { sequence: number };
    return { messageAt: Number(message.at), messageRowid: Number(rowid.rowid), notice: Number(notice.sequence),
      sentNotices: [], urgent: Number(urgent.sequence) };
  }

  private async receive(message: ImInbound, generation: number) {
    if (generation !== this.generation) return;
    if (this.pairing) {
      if (message.text.trim() === this.pairing.code && this.now() <= this.pairing.expiresAt) await this.completePairing(message.userId);
      return;
    }
    const settings = this.settings.feishu;
    if (!settings || message.userId !== settings.ownerOpenId || !message.id) return;
    const text = message.text.trim().slice(0, 4_000);
    if (!text && !(message.attachments?.fileKeys.length ?? 0) && !message.images) return;
    // Preserve the original namespace without conflating event IDs that differ only in punctuation.
    const eventId = providerMessageId(message.id) || /^[A-Za-z0-9._-]{1,100}$/.test(message.id) ? message.id : digest(message.id);
    const thread = typeof message.threadId === 'string' && message.threadId.length > 0
      && message.threadId.length <= 512 ? message.threadId : ownerDM;
    const quotedEventId=providerMessageId(message.quotedEventId) && message.quotedEventId!==message.id ? message.quotedEventId : undefined;
    const metadata = JSON.stringify({ version:1, thread, eventId, ...(quotedEventId ? {quotedEventId} : {}), ...(message.attachments ? { resources:message.attachments }
      : message.images ? { inline:true } : {}) } satisfies InboundEnvelope);
    const scope = this.scope(settings);
    // Historical rows did not preserve threads. Reuse their exact original admission operation if a
    // provider retries them on that binding; do not invent a new message from already accepted history.
    const historical=this.storage.inbound(scope,eventId);
    if (historical && (historical.attachments===null || !('version' in JSON.parse(historical.attachments)))) {
      const legacyMetadata=message.attachments ? JSON.stringify(message.attachments) : null;
      if (historical.text===text && historical.attachments===legacyMetadata)
        await this.deliverInbound(settings,historical,generation,message.images);
      return;
    }
    const row=providerMessageId(eventId)
      ? this.storage.recordProviderInbound(scope,eventId,digest(['provider-event',eventId]),text,metadata,this.now())
      : this.storage.recordInbound(scope,digest([thread,eventId]),text,metadata,this.now());
    if (!row) { this.log('warn', 'conflicting duplicate Feishu message'); return; }
    await this.deliverInbound(settings, row, generation, message.images);
  }

  private async deliverInbound(settings: FeishuSettings, row: InboundRow, generation: number,
    inlineImages?: () => Promise<SecretaryImage[]>): Promise<boolean> {
    const scope = this.scope(settings);
    const active = () => this.settings.feishu === settings && this.generation === generation && !this.pairing;
    const lock = scope.binding + ':' + row.eventId;
    if (!active() || this.receiving.has(lock) || row.state === 'dispatched' || row.state === 'blocked'
      || this.now() < row.nextAttemptAt || this.now() < this.admissionRetryAt) return false;
    const stored = row.attachments === null ? null : JSON.parse(row.attachments) as InboundEnvelope | FeishuAttachments;
    const envelope = stored && typeof stored==='object' && 'version' in stored ? stored : undefined;
    const metadata = envelope ? envelope.resources : stored as FeishuAttachments | null;
    const source: MessageSource = { channel:'feishu', account:settings.ownerOpenId,
      binding:scope.binding, thread:envelope?.thread ?? ownerDM, eventId:envelope?.eventId ?? row.eventId,
      ...(envelope?.quotedEventId ? {quotedEventId:envelope.quotedEventId} : {}) };
    const messageId=envelope ? scopedMessageId(source) : `feishu-${row.eventId}`;
    this.receiving.add(lock);
    try {
      if (row.state === 'waiting') {
        let images: SecretaryImage[];
        try {
          if (metadata && (metadata.fileKeys.length > maxInboundImages
            || metadata.fileKeys.some(key => typeof key !== 'string' || !key || key.length > 256)
            || (metadata.fileKeys.length > 0 && (!metadata.messageId || metadata.messageId.length > 256)))) {
            this.storage.defer(scope, row.eventId, this.now(), undefined);
            return true;
          }
          if (metadata?.fileKeys.length === 0 || (envelope && !metadata && !envelope.inline)) images = [];
          else if (inlineImages) images = await this.bounded(inlineImages);
          else if (metadata && this.connection?.fetchImages) {
            const connection = this.connection;
            images = await this.bounded(() => connection.fetchImages!(metadata));
          }
          else {
            // Legacy/injected callback had no recoverable resource descriptor.
            this.storage.defer(scope, row.eventId, this.now(), undefined);
            return true;
          }
          if ((metadata && images.length !== metadata.fileKeys.length) || images.length > maxInboundImages
            || images.some(picture => secretaryImage(picture.data)?.mime !== picture.mime)) throw new Error('not all Feishu images are available');
        } catch {
          if (!active()) return false;
          this.storage.defer(scope, row.eventId, this.now(), retryDelays[row.attempts]);
          this.log('warn', 'Feishu message attachments unavailable; not dispatching');
          return true;
        }
        if (!active()) return false;
        this.storage.saveInboundBytes(scope, row.eventId, this.now(), images);
      }
      // say() commits the exact input under a stable ID. A thrown persistence error is not
      // evidence of denial: the commit may even have succeeded. Retry the same ID and bytes.
      try {
        const images = this.storage.bytes(scope, row.eventId);
        const accepted = !row.text && images.length === 0
          || Boolean(this.config.say(row.text, messageId, images, source));
        // An explicit rejection is terminal. If this receipt cannot commit, its transaction
        // rolls back both the state and byte deletion, making another exact admission safe.
        this.storage.finishInbound(scope, row.eventId, this.now(), accepted);
        return true;
      } catch {
        const attempts = row.state === 'ready' ? row.attempts : 0;
        const delay = retryDelays[Math.min(attempts, retryDelays.length - 1)]!;
        try { this.storage.deferAdmission(scope, row.eventId, this.now(), delay); }
        catch {
          // SQLite may still be unavailable. The already committed ready row survives; back
          // off this instance even if we couldn't save the retry time.
          this.admissionRetryAt = Math.max(this.admissionRetryAt, this.now() + delay);
        }
        this.log('warn', 'Feishu inbound receipt could not persist; staged input will be retried');
        return false;
      }
    } finally { this.receiving.delete(lock); }
  }

  private async deliverUrgent(settings: FeishuSettings, transport: FeishuTransport, signal?: AbortSignal): Promise<boolean> {
    const scope=this.deliveryScope(settings), now=this.now();
    const { policy } = secretarySchedule(this.db,this.ownerId);
    if (isQuiet(policy,localTime(formatter(policy.time_zone),now).minute)) return false;
    const sequence=this.storage.urgentNext(scope,settings.cursor.urgent ?? settings.cursor.notice,now-noticeAge);
    if (sequence===undefined) return false;
    const entry=secretaryFeed(this.db,this.ownerId,sequence-1,1,now).entries.find(row=>row.sequence===sequence);
    const report=entry && 'reports' in entry ? entry.reports[0] : undefined;
    const id=String(sequence);
    if (!report || (report.decision && report.state!=='open')) {
      return Boolean(this.messages.claimDelivery(scope,'urgent',id,'',now,'suppressed'));
    }
    const heading=report.decision ? '有一件事需要你决定' : '部门急事';
    return this.sendClaimed(scope,'urgent',id,`${heading}（${report.projectId}）
${report.summary.slice(0,800)}
到工作台收件箱查看。`,[],transport,'proactive',signal);
  }

  private async sendClaimed(scope:DeliveryScope,kind:DeliveryKind,factId:string,text:string, images:readonly ImOutboundImage[],
    transport:FeishuTransport,lane:DeliveryLane='reply',stopping?:AbortSignal,textMode?:'plain',replyTo?:string) {
    if (this.transport!==transport || stopping?.aborted || transport.busy.has(lane)) return false;
    const external=Boolean(text || images.length);
    const fingerprint=JSON.stringify([text,images.map(image=>['data' in image ? createHash('sha256').update(image.data).digest('hex') : image.url,image.name,image.mime]),
      ...(textMode ? [textMode] : []),...(replyTo ? [{replyTo}] : [])]);
    const attempt=this.messages.claimDelivery(scope,kind,factId,fingerprint,this.now(),external ? 'sending' : 'suppressed');
    if (!attempt) return false;
    if (!external) return true;
    transport.busy.add(lane);
    const timeout=new AbortController();
    const timer=setTimeout(()=>timeout.abort(new Error('Feishu delivery timed out')),
      Math.min(60_000,Math.max(1,this.config.transportTimeoutMs ?? 15_000)));
    const signal=AbortSignal.any([timeout.signal,transport.cancelled.signal,...(stopping ? [stopping] : [])]);
    const operation=Promise.resolve().then(()=>{
      signal.throwIfAborted();
      return transport.connection.send(text,images,scope.thread===ownerDM ? undefined : scope.thread,signal,textMode,replyTo,attempt);
    });
    // This closure can outlive a disconnect. It can release only its own connection's token.
    const release=()=>{transport.busy.delete(lane);};
    void operation.then(release,release);
    let accepted=false, acceptedMessageId:string|undefined;
    let onAbort: (()=>void) | undefined;
    try {
      const cancellation=new Promise<never>((_,reject)=>{
        onAbort=()=>reject(signal.reason);
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort',onAbort,{once:true});
      });
      const receipt=await Promise.race([operation,cancellation]);
      accepted=true;
      if (providerMessageId(receipt?.providerMessageId)) acceptedMessageId=receipt.providerMessageId;
    } catch {
      // A transport rejection or timeout is not proof of non-delivery. Do not replay.
      this.log('warn','Feishu delivery outcome unknown; not replaying');
    } finally {
      clearTimeout(timer);
      if (onAbort) signal.removeEventListener('abort',onAbort);
    }
    // An acknowledgement from an old connection settles only its old attempt and never changes a replacement binding.
    this.messages.settleDelivery(scope,attempt,accepted?'accepted':'unknown',this.now(),acceptedMessageId);
    return true;
  }

  private imageBase() {
    try { return this.config.imageBase?.() ?? process.cwd(); } catch { return process.cwd(); }
  }

  private async readOutboundImage(source: string, name: string): Promise<ImOutboundImage | string> {
    if (/^https?:\/\//i.test(source)) {
      try { return { name, mime: 'image/*', url: new URL(source).toString() }; }
      catch { return `${name}：图片链接不对`; }
    }
    let data: Buffer | undefined;
    try {
      if (source.startsWith('data:')) data = dataImage(source);
      else {
        const path = source.startsWith('file:') ? fileURLToPath(source) : resolve(this.imageBase(), source);
        data = await readFile(path);
      }
    } catch (error) {
      const missing = (error as NodeJS.ErrnoException).code === 'ENOENT';
      return `${name}：${missing ? '找不到这张图' : '读不出来（' + errorText(error).slice(0, 120) + '）'}`;
    }
    if (!data) return `${name}：data: 图片内容读不出来`;
    const mime = outboundImageMime(data);
    if (!mime) return `${name}：不是飞书支持的图片格式（支持 JPG、PNG、WEBP、GIF、BMP、ICO、TIFF、HEIC）`;
    if (!data.length) return `${name}：图片是空文件`;
    if (data.length > maxOutboundImageBytes) return `${name}：图片 ${(data.length / 1048576).toFixed(1)} MB，超过飞书 10 MB 上限`;
    return { name, mime, data };
  }

  /**
   * Turns pictures a reply names in markdown into uploadable images. A picture that cannot be sent is replaced by a
   * line the 老板 sees, so a broken path or a file over Feishu's limit never disappears silently.
   */
  private async outbound(text: string): Promise<{ text: string; images: ImOutboundImage[]; problems: string[] }> {
    const links = markdownImages(text);
    if (!links.length) return { text, images: [], problems: [] };
    const images: ImOutboundImage[] = [], problems: string[] = [];
    let rest = '', last = 0, seen = 0;
    for (const link of links) {
      rest += text.slice(last, link.start);
      last = link.end;
      seen++;
      const alt = link.alt.trim();
      const source = link.source.trim();
      const name = alt || basename(source) || '图片';
      if (seen > maxOutboundImages) { problems.push(`${name}：一次最多发 ${maxOutboundImages} 张图`); continue; }
      const image = await this.readOutboundImage(source, name);
      if (typeof image === 'string') problems.push(image); else images.push(image);
    }
    rest += text.slice(last);
    const lines = [rest.replace(/\n{3,}/g, '\n\n').trim(),
      problems.length ? `图片没发出去：\n${problems.map(problem => '- ' + problem).join('\n')}` : ''].filter(Boolean);
    return { text: lines.join('\n\n'), images, problems };
  }

  /** Independent from outbound delivery: image staging never occupies the sender. */
  async admitNext(): Promise<boolean> {
    const settings=this.settings.feishu;
    if (!settings || !this.connection || this.pairing || this.now()<this.admissionRetryAt) return false;
    const row=this.storage.due(this.scope(settings),this.now());
    return row ? this.deliverInbound(settings,row,this.generation) : false;
  }

  /** Both observer lanes share the durable outbox. A slow brief cannot occupy the reply lane. */
  async deliverNext(requestedLane?: DeliveryLane, signal?: AbortSignal): Promise<boolean> {
    const settings=this.settings.feishu, transport=this.transport;
    if (!settings || !transport || this.pairing || signal?.aborted) return false;
    let lane:DeliveryLane|undefined;
    try {
      const select=requestedLane ?? (this.replyReady(settings,transport) ? 'reply' : 'proactive');
      if (transport.delivering.has(select) || transport.busy.has(select)) return false;
      lane=select;
      transport.delivering.add(lane);
      this.messages.recoverDeliveries(this.ownerId,'feishu',this.now());
      this.storage.recoverUrgent(this.scope(settings),this.now());
      if (lane==='proactive' && this.replyReady(settings,transport)) return false;
      if (lane==='proactive' && await this.deliverUrgent(settings,transport,signal)) return true;
      const next = this.nextOutbound(settings,lane);
      if (!next) return false;
      // Read-only output may quote an image reference. It must never become an attachment
      // lookup/upload in this process or a markdown image handled by the SDK.
      let text=next.text;
      if (next.readOnly) for (const image of markdownImages(text).reverse())
        text=text.slice(0,image.start)+'（只读答复未附图）'+text.slice(image.end);
      const outbound=next.readOnly || next.kind==='brief' ? {text,images:[]} : await this.outbound(text);
      if (this.settings.feishu!==settings || this.transport!==transport || signal?.aborted) return false;
      // The source may have been withdrawn/replaced during attachment preparation. Observe the same fact again.
      if (lane==='proactive' && this.replyReady(settings,transport)) return false;
      const current=this.nextOutbound(settings,lane);
      if (!current || current.kind!==next.kind || current.factId!==next.factId
        || current.text!==next.text || current.thread!==next.thread || current.readOnly!==next.readOnly || current.replyTo!==next.replyTo) return false;
      return await this.sendClaimed(this.deliveryScope(settings,next.thread),next.kind,next.factId,outbound.text,outbound.images,
        transport,lane,signal,next.readOnly ? 'plain' : undefined,next.replyTo);
    } catch (error) {
      this.log('error',`delivery failed: ${(error as Error).message}`);
      return false;
    } finally {
      if (lane) transport.delivering.delete(lane);
    }
  }

  private replyReady(settings:FeishuSettings,transport:FeishuTransport) {
    return !transport.busy.has('reply') && Boolean(this.nextOutbound(settings,'reply'));
  }

  private nextOutbound(settings: FeishuSettings,lane:DeliveryLane): { text: string; kind: Exclude<DeliveryKind,'urgent'>; factId: string;
    thread?: string; readOnly?: boolean; replyTo?:string } | undefined {
    const { messageAt, messageRowid, notice, sentNotices } = settings.cursor;
    const { binding,account }=this.deliveryScope(settings);
    const reply = this.db.prepare(`SELECT m.id,m.reply,s.thread,s.event_id,
      EXISTS(SELECT 1 FROM secretary_turn_members r WHERE r.owner_id=m.owner_id AND r.message_id=m.id
        AND r.operation_id IN ('secretary-readonly:' || m.id,'secretary-live-readonly:' || m.id)
        AND r.origin='owner' AND m.origin='owner'
        AND r.position=0 AND r.member_count=1) AS readonly
      FROM secretary_messages m LEFT JOIN pika_message_sources s ON s.owner_id=m.owner_id AND s.message_id=m.id
      WHERE m.owner_id=? AND m.answered_at IS NOT NULL AND m.origin=?
      AND ((m.answered_at>? OR (m.answered_at=? AND m.rowid>?)) AND
          (m.origin='department' AND m.state='answered' AND m.created_at>=?
            AND NOT EXISTS(SELECT 1 FROM pika_web_only_relays w WHERE w.owner_id=m.owner_id AND w.message_id=m.id)
            OR m.origin='owner' AND m.state IN ('answered','failed') AND s.message_id IS NULL AND m.id LIKE 'feishu-%' AND EXISTS
              (SELECT 1 FROM im_feishu_inbound i WHERE i.owner_id=m.owner_id AND i.binding=?
                AND i.event_id=substr(m.id,8) AND i.state='dispatched'))
        OR m.origin='owner' AND m.state IN ('answered','failed') AND s.channel='feishu' AND s.binding=? AND s.account=?)
      AND NOT EXISTS(SELECT 1 FROM pika_channel_deliveries a WHERE a.owner_id=m.owner_id AND a.channel='feishu'
        AND a.kind='reply' AND a.fact_id=m.id)
      ORDER BY m.answered_at,m.rowid LIMIT 1`).get(this.ownerId,lane==='reply' ? 'owner' : 'department',messageAt,messageAt,messageRowid,
      settings.boundAt,binding,binding,account);
    if (reply) return { text:String(reply.reply ?? '').trim(),kind:'reply',factId:String(reply.id),readOnly:reply.readonly===1,
      ...(typeof reply.thread==='string' ? { thread:reply.thread } : {}),
      ...(lane==='reply' && providerMessageId(reply.event_id) ? {replyTo:reply.event_id} : {}) };
    if (lane==='reply') return;
    const {policy}=secretarySchedule(this.db,this.ownerId);
    const now=this.now(), format=formatter(policy.time_zone);
    if (isQuiet(policy,localTime(format,now).minute)) return;
    // A result is not the initial acknowledgement. It has its own durable
    // fact, original destination and priority below direct owner answers.
    const result=new PikaDelegationStore(this.db,this.ownerId).nextResultForChannel(this.deliveryScope(settings),settings.boundAt);
    if (result) {
      const source=this.db.prepare(`SELECT event_id FROM pika_message_sources WHERE owner_id=? AND message_id=?
        AND channel='feishu' AND account=? AND binding=? AND thread=?`).get(this.ownerId,result.sourceMessageId,account,binding,result.thread);
      if (!source) return;
      return {text:result.text,kind:'reply',factId:result.factId,thread:result.thread,readOnly:true,
        ...(providerMessageId(source.event_id) ? {replyTo:source.event_id} : {})};
    }
    // The committed workbench feed is authoritative; a desktop acknowledgment is not a prerequisite.
    // Keep the legacy file cutoff and add the binding time for old settings whose cutoff came from desktop capture.
    const sent=new Set(sentNotices);
    const candidates=this.db.prepare(`SELECT f.sequence,f.created_at FROM secretary_feed f
      WHERE f.owner_id=? AND f.kind IN ('morning','evening') AND f.sequence>? AND f.created_at>=?
        AND f.created_at>? AND NOT EXISTS(SELECT 1 FROM pika_channel_deliveries a WHERE a.owner_id=f.owner_id
          AND a.channel='feishu' AND a.kind='brief' AND a.fact_id=CAST(f.sequence AS TEXT))
      ORDER BY f.sequence`).all(this.ownerId,notice,settings.boundAt,now-noticeAge);
    for (const candidate of candidates) {
      const sequence=Number(candidate.sequence);
      if (sent.has(sequence) || isQuiet(policy,localTime(format,Number(candidate.created_at)).minute)) continue;
      const entry=secretaryFeed(this.db,this.ownerId,sequence-1,1,now).entries.find(row=>row.sequence===sequence);
      if (!entry || !('reports' in entry) || !entry.reports.length) continue;
      const title=entry.kind==='morning' ? '秘书早报' : '秘书日报';
      const lines=labBriefLines(this.db,this.ownerId,entry.reports);
      const decisions=entry.reports.filter(report=>report.decision && report.state==='open').length
        + lines.filter(line=>line.needsDecision).length;
      const count=`${lines.length} 条汇报${decisions ? `，${decisions} 件要你定` : ''}。`;
      // Keep the regular preview short without hiding today's research and test outcomes.
      const summaries=lines.filter((report,index)=>index<8 || report.lab).map(report=>{
        let summary=report.summary.replace(/\s+/g,' ').trim();
        for (const image of markdownImages(summary).reverse())
          summary=summary.slice(0,image.start)+(image.alt || '图片见工作台')+summary.slice(image.end);
        return '- '+summary.slice(0,240);
      });
      const remaining=lines.length-summaries.length;
      const footer=remaining>0 ? `另有 ${remaining} 条见工作台收件箱。` : '到工作台收件箱查看。';
      return { text:[title,count,...summaries,footer].join('\n'),kind:'brief',factId:String(sequence) };
    }
  }
}

async function renderQr(url: string) {
  const { toString } = await import('qrcode');
  return toString(url, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' });
}

async function registerFeishu(input: { onQRCode: (url: string, expiresInSeconds: number) => void; signal: AbortSignal }): Promise<FeishuRegistration> {
  const { registerLarkApp } = await import('@larksuite/vercel-chat-adapter');
  const result = await registerLarkApp({ signal: input.signal, source: 'perpetua', onQRCodeReady: ({ url, expireIn }) => input.onQRCode(url, expireIn) });
  return { appId: result.client_id, appSecret: result.client_secret, domain: result.user_info?.tenant_brand === 'lark' ? 'lark' : 'feishu',
    ownerOpenId: result.user_info?.open_id };
}

type ResourceDescriptor = { type: string; fileKey: string };
type LarkChannel = NonNullable<ReturnType<import('@larksuite/vercel-chat-adapter').LarkAdapter['_getChannel']>>;
type FeishuWire = Pick<LarkChannel['rawClient']['im']['v1']['message'],'reply'|'create'>;
class FeishuUnconfirmedPost extends Error {}

/** Feishu renders a post's single `md` element natively (bold, lists, links, code). Oversized headings are demoted. */
export function feishuMarkdownPost(markdown:string) {
  const fences:string[]=[];
  let text=markdown.replace(/(^|\n)(`{3,})[^\n]*\n[\s\S]*?\n\2(?=\n|$)/g,(block,prefix='')=>
    `${prefix}\u0000${fences.push(block.slice(String(prefix).length))-1}\u0000`);
  if (/^#{1,3} /m.test(text)) text=text.replace(/^#{2,6} (.+)$/gm,'##### $1').replace(/^# (.+)$/gm,'#### $1');
  text=text.replace(/\u0000(\d+)\u0000/g,(_,index:string)=>fences[Number(index)]!).replace(/\n{3,}/g,'\n\n');
  return {zh_cn:{title:'',content:[[{tag:'md',text}]]}};
}

/** The pinned Lark adapter normalizes provider parent_id separately from root_id. */
export function feishuDirectMessage(thread:string,message:import('chat').Message,
  fetchImages:(attachment:FeishuAttachments)=>Promise<SecretaryImage[]>):ImInbound|undefined {
  if (message.author.isMe) return;
  const raw=message.raw as {messageId?:string;replyToMessageId?:unknown;resources?:ResourceDescriptor[]}|undefined;
  const attachments={messageId:raw?.messageId ?? '',fileKeys:(raw?.resources ?? [])
    .filter(item=>item.type==='image').slice(0,maxInboundImages+1).map(item=>item.fileKey ?? '')};
  return {id:message.id,userId:message.author.userId,text:message.text,threadId:thread,attachments,
    ...(providerMessageId(raw?.replyToMessageId) ? {quotedEventId:raw.replyToMessageId} : {}),images:()=>fetchImages(attachments)};
}

/** Use the pinned node SDK's single REST operation, not LarkChannel.send, which
 * retries generic unknown errors and flattens a revoked reply to a new DM. */
export async function postFeishuOnce(client:FeishuWire, packet:{ownerOpenId:string;replyTo?:string;uuid:string;
  type:'text'|'image'|'post';content:Record<string,unknown>}) {
  const data={msg_type:packet.type,content:JSON.stringify(packet.content),uuid:packet.uuid};
  try {
    const result=packet.replyTo ? await client.reply({path:{message_id:packet.replyTo},data})
      : await client.create({params:{receive_id_type:'open_id'},data:{...data,receive_id:packet.ownerOpenId}});
    if ((result.code!==undefined && result.code!==0) || !result.data?.message_id ||
      (packet.replyTo && result.data.parent_id && result.data.parent_id!==packet.replyTo))
      throw new FeishuUnconfirmedPost('飞书未确认这条消息');
    return result.data.message_id;
  } catch {
    throw new FeishuUnconfirmedPost('飞书未确认这条消息');
  }
}

/**
 * Sends a reply and its pictures. A picture that fails is announced in words; if that notice cannot be sent either,
 * the error escapes so the durable attempt records an unknown outcome and is not blindly replayed.
 */
export async function sendFeishuMessage(deps: { post: (markdown: string) => Promise<unknown>;
  image: (image: ImOutboundImage) => Promise<unknown>; log: ImLog; signal?:AbortSignal }, text: string,
  images: readonly ImOutboundImage[] = []): Promise<void> {
  deps.signal?.throwIfAborted();
  if (text) {
    await deps.post(text);
    deps.signal?.throwIfAborted();
  }
  if (!images.length) return;
  const failed: string[] = [];
  for (const image of images) {
    deps.signal?.throwIfAborted();
    try { await deps.image(image); }
    catch (error) {
      deps.signal?.throwIfAborted();
      // A failed upload is known not to have posted a picture. A post without
      // an acknowledgement is different: stop and keep the attempt unknown.
      if (error instanceof FeishuUnconfirmedPost) throw error;
      failed.push(`${image.name}：${errorText(error).slice(0, 200)}`);
      deps.log('warn', `image send failed: ${errorText(error)}`);
    }
  }
  deps.signal?.throwIfAborted();
  if (!failed.length) return;
  try { await deps.post(`图片没发出去：\n${failed.map(item => '- ' + item).join('\n')}`); }
  catch (error) {
    deps.log('warn', `image failure notice not sent: ${errorText(error)}`);
    throw error;
  }
}

/** Feishu through Chat SDK: the official Lark adapter over a long connection, so no public address is needed. */
export async function connectFeishu(credentials: FeishuCredentials, receive: (message: ImInbound) => Promise<void>, log: ImLog): Promise<ImConnection> {
  const [{ Chat }, { createLarkAdapter }, { createMemoryState }] = await Promise.all([
    import('chat'), import('@larksuite/vercel-chat-adapter'), import('@chat-adapter/state-memory')]);
  // Library logs go to stderr: the desktop reads the daemon's stdout as its own protocol.
  const logger = (prefix: string): import('chat').Logger => ({
    child: name => logger(`${prefix}:${name}`), debug: () => undefined, info: () => undefined,
    warn: (message: string) => log('warn', `${prefix} ${message}`), error: (message: string) => log('error', `${prefix} ${message}`),
  });
  const lark = createLarkAdapter({ appId: credentials.appId, appSecret: credentials.appSecret, domain: credentials.domain,
    userName: 'perpetua', logger: logger('lark') });
  const bot = new Chat({ userName: 'perpetua', adapters: { lark }, state: createMemoryState(), logger: logger('chat'), onLockConflict: 'force' });
  const fetchImages = async (attachment: FeishuAttachments): Promise<SecretaryImage[]> => {
    if (!attachment.fileKeys.length) return [];
    const channel = lark._getChannel();
    if (!channel || !attachment.messageId) throw new Error('Feishu attachments temporarily unavailable');
    const found: SecretaryImage[] = [];
    for (const key of attachment.fileKeys) {
      const image = secretaryImage(await channel.downloadResource(attachment.messageId, key, 'image'));
      if (!image) throw new Error('Feishu attachment format or size is unsupported');
      found.push(image);
    }
    return found;
  };
  const handle = async (thread: { id: string }, message: import('chat').Message) => {
    const incoming=feishuDirectMessage(thread.id,message,fetchImages);
    if (incoming) await receive(incoming);
  };
  bot.onDirectMessage(handle);
  await bot.initialize();
  // Both observer lanes share one pacing budget for starts on this binding. Never hold it while awaiting the SDK.
  let nextSend=0;
  const pace=async (signal?:AbortSignal) => {
    for (;;) {
      signal?.throwIfAborted();
      const wait=nextSend-performance.now();
      if (wait<=0) { nextSend=performance.now()+250; return; }
      await delay(Math.ceil(wait),undefined,{signal});
    }
  };
  return {
    send: async (text, images = [], threadId, signal, textMode, replyTo, attemptId=randomUUID()) => {
      signal?.throwIfAborted();
      const channel=lark._getChannel();
      if (!channel) throw new Error('飞书连接还没有准备好');
      const target=replyTo ?? (threadId ? lark.decodeThreadId(threadId).rootId : undefined);
      if ((threadId!==undefined || target!==undefined) && !providerMessageId(target))
        throw new Error('原飞书消息无法定位，没有改发到私聊');
      const raw=channel.rawClient.im.v1;
      let part=0, primary:string|undefined;
      const post=async (type:'text'|'image'|'post',content:Record<string,unknown>)=>{
        await pace(signal);
        signal?.throwIfAborted();
        const sent=await postFeishuOnce(raw.message,{ownerOpenId:credentials.ownerOpenId,replyTo:target,uuid:attemptId+'-'+(++part),type,content});
        if (!primary) primary=sent;
        return sent;
      };
      // Externally hosted pictures remain explicitly labelled links. Raw IM
      // upload accepts bytes only; do not fetch model-named URLs in this path.
      const legacyLinks=images.flatMap(image=>'url' in image ? ['外链图片（未附图）：'+image.name+' '+image.url] : []);
      const body=[text,...legacyLinks].filter(Boolean).join('\n\n');
      await sendFeishuMessage({
        // Ordinary replies keep Feishu's native Markdown rendering; only read-only answers are sent as plain text.
        post: message=>textMode==='plain' ? post('text',{text:message}) : post('post',feishuMarkdownPost(message)),
        image: async image => {
          if (!('data' in image)) return;
          signal?.throwIfAborted();
          const uploaded=await raw.image.create({data:{image_type:'message',image:image.data}});
          signal?.throwIfAborted();
          if (!uploaded?.image_key) throw new Error('飞书未接受图片上传');
          await post('image',{image_key:uploaded.image_key});
        },
        log,signal,
      }, body, images.filter(image=>'data' in image));
      return primary ? {providerMessageId:primary} : undefined;
    },
    fetchImages,
    stop: () => bot.shutdown(),
  };
}
