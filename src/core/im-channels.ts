import { randomInt } from 'node:crypto';
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import type { SecretaryImage } from './secretary-agent.js';

/** One message the 老板 sent the bot. Pictures are fetched only for messages from him. */
export type ImInbound = { id: string; userId: string; text: string; images: () => Promise<SecretaryImage[]> };
/** A picture to send out. The name is what the 老板 sees when it cannot be sent. */
export type ImOutboundImage =
  | { name: string; mime: string; data: Buffer }
  | { name: string; mime: string; url: string };
/** Implementations must tell the 老板 about a picture they could not send instead of throwing it away. */
export type ImConnection = { send(text: string, images?: readonly ImOutboundImage[]): Promise<void>; stop(): Promise<void> };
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
  say: (text: string, messageId: string, images: SecretaryImage[]) => string | undefined;
  connectFeishu?: (credentials: FeishuCredentials, receive: (message: ImInbound) => Promise<void>, log: ImLog) => Promise<ImConnection>;
  registerFeishu?: (input: { onQRCode: (url: string, expiresInSeconds: number) => void; signal: AbortSignal }) => Promise<FeishuRegistration>;
  qrSvg?: (url: string) => Promise<string>;
  log?: ImLog;
  now?: () => number;
  /** How long to wait before reconnecting after each failed attempt; the last delay repeats. */
  connectRetryMs?: readonly number[];
  /** Folder that relative picture paths in a reply are resolved from. Defaults to the daemon's working directory. */
  imageBase?: () => string;
};

// `notice` is the last brief that existed at binding; `sentNotices` the briefs sent since. A brief can be accepted out
// of order (an older one retried after a newer one went out), so sent briefs are tracked one by one, not as a watermark.
const cursor = z.strictObject({ messageAt: z.number().int().min(0), messageRowid: z.number().int().min(0), notice: z.number().int().min(0),
  sentNotices: z.array(z.number().int().positive()).max(50).default([]) });
const feishuSettings = z.strictObject({
  appId: z.string().min(1).max(200), appSecret: z.string().min(1).max(500), domain: z.enum(['feishu', 'lark']),
  ownerOpenId: z.string().min(1).max(200), boundAt: z.number().int().positive(), cursor,
});
const settingsFile = z.strictObject({ feishu: feishuSettings.optional() });
type Settings = z.infer<typeof settingsFile>;
type FeishuSettings = z.infer<typeof feishuSettings>;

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

// A markdown picture in a reply. The angle-bracket form carries paths with spaces; the plain form is the usual case.
// Destinations are scanned with balanced parentheses so `charts/sales(2026).png` stays whole.
type MarkdownImage = { start: number; end: number; alt: string; source: string };
function markdownImages(text: string): MarkdownImage[] {
  const found: MarkdownImage[] = [];
  let from = 0;
  while (from < text.length) {
    const start = text.indexOf('![', from);
    if (start < 0) break;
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
const dataImage = (source: string): Buffer | undefined => {
  const match = /^data:[^;,]*?(;base64)?,(.*)$/s.exec(source);
  if (!match) return undefined;
  try { return match[1] ? Buffer.from(match[2]!, 'base64') : Buffer.from(decodeURIComponent(match[2]!), 'utf8'); } catch { return undefined; }
};

const stderrLog: ImLog = (level, message) => { process.stderr.write(`[feishu ${level}] ${message}\n`); };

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
  private connection: ImConnection | undefined;
  private binding: AbortController | undefined;
  private failures = 0;
  private retryAt = 0;
  private generation = 0;
  private reconnect: ReturnType<typeof setTimeout> | undefined;
  private connectFailures = 0;
  private pairing: { app: z.infer<typeof feishuAppRequest>; code: string; expiresAt: number; timer: ReturnType<typeof setTimeout> } | undefined;

  constructor(private readonly db: DatabaseSync, private readonly ownerId: string, private readonly config: ImChannelsConfig) {}

  private now() { return (this.config.now ?? Date.now)(); }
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
    return { feishu: { ...this.feishu, ...(this.settings.feishu ? { boundAt: this.settings.feishu.boundAt } : {}) } };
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
    const connection = this.connection;
    this.connection = undefined;
    await connection?.stop().catch(error => this.log('warn', `stop failed: ${(error as Error).message}`));
  }

  private async connect(settings: FeishuSettings) {
    const generation = ++this.generation;
    this.feishu = { state: 'connecting' };
    try {
      const connect = this.config.connectFeishu ?? connectFeishu;
      const connection = await connect(settings, message => this.receive(message), (level, message) => this.log(level, message));
      if (generation !== this.generation) { await connection.stop().catch(() => undefined); return; }
      this.connection = connection;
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
        ownerOpenId: result.ownerOpenId, boundAt: this.now(), cursor: this.startingCursor() };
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
      const connection = await connect({ ...app, ownerOpenId: '' }, message => this.receive(message), (level, message) => this.log(level, message));
      if (generation !== this.generation) { await connection.stop().catch(() => undefined); return this.status(); }
      this.connection = connection;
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
    const settings: FeishuSettings = { ...pairing.app, ownerOpenId: userId, boundAt: this.now(), cursor: this.startingCursor() };
    this.settings = { ...this.settings, feishu: settings };
    await this.save();
    if (generation !== this.generation || this.settings.feishu !== settings) return;
    // The pairing connection did not know whom to write to; the bound one does.
    const pairingConnection = this.connection;
    this.connection = undefined;
    await this.connect(settings);
    void pairingConnection?.stop().catch(error => this.log('warn', `stop failed: ${(error as Error).message}`));
    const bound = this.connection as ImConnection | undefined;
    await bound?.send('已绑定，之后在这里直接跟秘书说话。').catch((error: Error) => this.log('warn', `send failed: ${error.message}`));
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
    const notice = this.db.prepare('SELECT coalesce(max(feed_sequence),0) AS sequence FROM secretary_notification_deliveries WHERE owner_id=?')
      .get(this.ownerId) as { sequence: number };
    return { messageAt: Number(message.at), messageRowid: Number(rowid.rowid), notice: Number(notice.sequence), sentNotices: [] };
  }

  private async receive(message: ImInbound) {
    if (this.pairing) {
      if (message.text.trim() === this.pairing.code && this.now() <= this.pairing.expiresAt) await this.completePairing(message.userId);
      return;
    }
    const settings = this.settings.feishu;
    if (!settings || message.userId !== settings.ownerOpenId) return;
    const id = `feishu-${message.id.replace(/[^A-Za-z0-9._-]/g, '').slice(0, 100)}`;
    let images: SecretaryImage[] = [];
    try { images = (await message.images()).slice(0, 4); } catch (error) { this.log('warn', `image download failed: ${(error as Error).message}`); }
    const text = message.text.trim();
    if (!text && !images.length) return;
    try { this.config.say(text, id, images); } catch (error) { this.log('error', `secretary refused message: ${(error as Error).message}`); }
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
      return `${name}：${missing ? '找不到这张图' : '读不出来（' + (error as Error).message.slice(0, 120) + '）'}`;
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

  /** Runtime observer: sends the next thing the 老板 should see on his phone. Never throws. */
  async deliverNext(): Promise<boolean> {
    try {
      const settings = this.settings.feishu;
      if (!settings || !this.connection || this.pairing || this.now() < this.retryAt) return false;
      const next = this.nextOutbound(settings);
      if (!next) return false;
      try {
        const outbound = await this.outbound(next.text);
        if (outbound.text || outbound.images.length) await this.connection.send(outbound.text, outbound.images);
      } catch (error) {
        this.retryAt = this.now() + retryDelays[Math.min(this.failures, retryDelays.length - 1)];
        this.failures++;
        this.log('warn', `send failed: ${(error as Error).message}`);
        return false;
      }
      this.failures = 0;
      if (this.settings.feishu !== settings) return true;
      settings.cursor = { ...settings.cursor, ...next.cursor,
        ...(next.notice ? { sentNotices: [...settings.cursor.sentNotices, next.notice].slice(-20) } : {}) };
      await this.save();
      return true;
    } catch (error) {
      this.log('error', `delivery failed: ${(error as Error).message}`);
      this.retryAt = this.now() + retryDelays[retryDelays.length - 1];
      return false;
    }
  }

  private nextOutbound(settings: FeishuSettings): { text: string; cursor?: Partial<FeishuSettings['cursor']>; notice?: number } | undefined {
    const { messageAt, messageRowid, notice, sentNotices } = settings.cursor;
    // His own words from Feishu are answered there, failures included, so he is never left waiting. What the secretary
    // raises herself reaches him too. Desktop conversation stays on the desktop.
    const reply = this.db.prepare(`SELECT rowid,reply,answered_at AS answeredAt FROM secretary_messages WHERE owner_id=?
      AND answered_at IS NOT NULL AND (answered_at>? OR (answered_at=? AND rowid>?))
      AND ((id LIKE 'feishu-%' AND state IN ('answered','failed')) OR (origin='department' AND state='answered'))
      ORDER BY answered_at,rowid LIMIT 1`).get(this.ownerId, messageAt, messageAt, messageRowid) as
      { rowid: number; reply: string | null; answeredAt: number } | undefined;
    if (reply) return { text: (reply.reply ?? '').trim(), cursor: { messageAt: Number(reply.answeredAt), messageRowid: Number(reply.rowid) } };
    // Only recent briefs: one that took more than a day and a half to go out is no longer worth sending to the phone.
    const sent = new Set(sentNotices);
    const brief = (this.db.prepare(`SELECT feed_sequence AS sequence,title,body FROM secretary_notification_deliveries WHERE owner_id=?
      AND kind IN ('morning','evening') AND state='accepted' AND feed_sequence>? AND feed_created_at>? ORDER BY feed_sequence`)
      .all(this.ownerId, notice, this.now() - 36 * 3_600_000) as Array<{ sequence: number; title: string | null; body: string | null }>)
      .find(row => !sent.has(Number(row.sequence)));
    if (brief) return { text: [brief.title, brief.body].filter(Boolean).join('\n'), notice: Number(brief.sequence) };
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
type DownloadChannel = { downloadResource(messageId: string, fileKey: string, type: 'image' | 'file'): Promise<Buffer> };
// The channel uploads the buffer through im/v1/images first and then posts a message with the returned image_key.
type SendChannel = DownloadChannel & { send(to: string, input: { image: { source: Buffer | string } }): Promise<unknown> };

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
  const images = async (raw: unknown): Promise<SecretaryImage[]> => {
    const message = raw as { messageId?: string; resources?: ResourceDescriptor[] } | undefined;
    const channel = lark._getChannel() as unknown as SendChannel | null;
    if (!channel || !message?.messageId) return [];
    const found: SecretaryImage[] = [];
    for (const resource of (message.resources ?? []).filter(item => item.type === 'image').slice(0, 4)) {
      const image = secretaryImage(await channel.downloadResource(message.messageId, resource.fileKey, 'image'));
      if (image) found.push(image);
    }
    return found;
  };
  const handle = async (_thread: unknown, message: import('chat').Message) => {
    if (message.author.isMe) return;
    await receive({ id: message.id, userId: message.author.userId, text: message.text, images: () => images(message.raw) });
  };
  bot.onDirectMessage(handle);
  bot.onNewMention(handle);
  await bot.initialize();
  return {
    send: async (text, images = []) => {
      const thread = await lark.openDM(credentials.ownerOpenId);
      if (text) await lark.postMessage(thread, { markdown: text });
      if (!images.length) return;
      const channel = lark._getChannel() as unknown as SendChannel | null;
      if (!channel) throw new Error('飞书连接还没有准备好，图片没有发出去');
      const to = lark.decodeThreadId(thread).chatId;
      const failed: string[] = [];
      for (const image of images) {
        try { await channel.send(to, { image: { source: 'data' in image ? image.data : image.url } }); }
        catch (error) { failed.push(`${image.name}：${(error as Error).message.slice(0, 200)}`); log('warn', `image send failed: ${(error as Error).message}`); }
      }
      if (!failed.length) return;
      // A picture that failed is announced in words; if even that cannot be sent, the log is the only place left.
      await lark.postMessage(thread, { markdown: `图片没发出去：\n${failed.map(item => '- ' + item).join('\n')}` })
        .catch((error: Error) => log('warn', `image failure notice not sent: ${error.message}`));
    },
    stop: () => bot.shutdown(),
  };
}
