// ZENIX VideoCover — WhatsApp link (Baileys, unofficial). One account, one message at a time.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import pino from 'pino';
import QRCode from 'qrcode';
import makeWASocket, {
  useMultiFileAuthState, fetchLatestBaileysVersion, DisconnectReason, Browsers,
  prepareWAMessageMedia, generateWAMessageFromContent, jidNormalizedUser,
} from 'baileys';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class WhatsApp extends EventEmitter {
  constructor(authDir) {
    super();
    this.authDir = authDir;
    this.sock = null;
    this.gen = 0;
    this.retries = 0;
    this.wantPair = null;
    this.s = { status: 'disconnected', qr: null, pairingCode: null, me: null, error: null };
  }

  get state() { return { ...this.s, hasSession: this.hasSession() }; }
  _set(patch) { Object.assign(this.s, patch); this.emit('state', this.s); }

  hasSession() {
    try { return !!JSON.parse(fs.readFileSync(path.join(this.authDir, 'creds.json'), 'utf8')).me; } catch { return false; }
  }

  async start({ pair } = {}) {
    if (['connecting', 'qr', 'connected'].includes(this.s.status) && !pair) return;
    this.wantPair = pair ? String(pair).replace(/\D/g, '') : null;
    this.retries = 0;
    await this._open();
  }

  async _open() {
    const gen = ++this.gen;
    try { this.sock?.end(undefined); } catch { /* already closed */ }
    this.sock = null;
    this._set({ status: 'connecting', error: null, qr: null, pairingCode: null });
    const { state, saveCreds } = await useMultiFileAuthState(this.authDir);
    const { version } = await Promise.race([fetchLatestBaileysVersion(), sleep(8000).then(() => ({}))]).catch(() => ({}));
    if (gen !== this.gen) return;

    const sock = makeWASocket({
      version, auth: state, browser: Browsers.windows('Chrome'), logger: pino({ level: 'silent' }),
      markOnlineOnConnect: false, syncFullHistory: false,
    });
    this.sock = sock;
    sock.ev.on('creds.update', saveCreds);
    let pairAsked = false;
    let sawCode = false;

    sock.ev.on('connection.update', async (u) => {
      if (gen !== this.gen) return;
      const { connection, lastDisconnect, qr } = u;
      if (qr) {
        sawCode = true;
        if (this.wantPair) {
          if (!pairAsked) {
            pairAsked = true;
            try { this._set({ status: 'qr', qr: null, pairingCode: await sock.requestPairingCode(this.wantPair) }); }
            catch (e) { this._set({ status: 'disconnected', error: `Could not get a pairing code: ${e.message}` }); }
          }
        } else {
          const img = await QRCode.toDataURL(qr, { margin: 2, width: 360, color: { dark: '#0b0b0c', light: '#ffffff' } });
          if (gen === this.gen) this._set({ status: 'qr', qr: img, pairingCode: null });
        }
      }
      if (connection === 'open') {
        this.retries = 0; this.wantPair = null;
        this._set({ status: 'connected', qr: null, pairingCode: null, error: null, me: jidNormalizedUser(sock.user.id).split('@')[0].split(':')[0] });
      }
      if (connection === 'close') {
        const code = lastDisconnect?.error?.output?.statusCode;
        this.sock = null;
        if (code === DisconnectReason.restartRequired) return void this._open().catch(() => {});
        if (code === DisconnectReason.loggedOut) {
          await fsp.rm(this.authDir, { recursive: true, force: true });
          return this._set({ status: 'disconnected', me: null, qr: null, pairingCode: null, error: 'This computer was unlinked from WhatsApp. Connect again to link it.' });
        }
        if (this.hasSession() && this.retries < 5) {
          this.retries++;
          this._set({ status: 'connecting', error: null });
          return void setTimeout(() => { if (gen === this.gen) this._open().catch(() => {}); }, 3000 * this.retries);
        }
        this._set({
          status: 'disconnected', qr: null, pairingCode: null,
          error: this.hasSession() ? 'Lost the connection to WhatsApp. Check the internet, then connect again.'
            : code === 408 && sawCode ? 'The code expired before it was used. Connect again for a new one.'
              : 'Could not reach WhatsApp. Check the internet, then connect again.',
        });
      }
    });

    sock.ev.on('messages.update', (ups) => {
      for (const u of ups) if (u.update?.status !== undefined && u.update.status !== null) this.emit('msg-status', { id: u.key.id, status: u.update.status });
    });
  }

  /** Unlinks this computer and deletes the saved login. */
  async logout() {
    this.gen++;
    const sock = this.sock; this.sock = null;
    let unlinked = false;
    if (sock && this.s.status === 'connected') {
      try { await Promise.race([sock.logout().then(() => { unlinked = true; }), sleep(6000)]); } catch { /* still delete below */ }
    }
    try { sock?.end(undefined); } catch { /* ignore */ }
    await fsp.rm(this.authDir, { recursive: true, force: true });
    this._set({ status: 'disconnected', me: null, qr: null, pairingCode: null, error: null });
    return { unlinked };
  }

  async checkNumber(num) {
    if (!this.sock || this.s.status !== 'connected') throw new Error('WhatsApp is not connected.');
    const [r] = await this.sock.onWhatsApp(num);
    return !!r?.exists;
  }

  /** Sends ONE video message to ONE chat. thumb = JPEG buffer of the inline cover. */
  async send({ to, self, file, sha256, thumb, caption, width, height, seconds }) {
    const sock = this.sock;
    if (!sock || this.s.status !== 'connected') throw new Error('WhatsApp is not connected.');
    let jid;
    if (self) jid = jidNormalizedUser(sock.user.id);
    else {
      const [r] = await sock.onWhatsApp(to);
      if (!r?.exists) throw new Error(`${to} is not on WhatsApp.`);
      jid = r.jid;
    }
    const media = await prepareWAMessageMedia({
      video: { url: file },
      jpegThumbnail: thumb.toString('base64'), // supplying this makes Baileys skip its own thumbnail
      caption: caption || undefined,
      mimetype: 'video/mp4',
      width, height, seconds: Math.round(seconds),
    }, { upload: sock.waUploadToServer, mediaUploadTimeoutMs: 15 * 60 * 1000 });
    const msg = generateWAMessageFromContent(jid, media, { userJid: sock.user.id });
    const vm = msg.message.videoMessage;
    const checks = {
      thumbnailIsCover: Buffer.from(vm.jpegThumbnail).equals(thumb),
      videoIsExpectedFile: Buffer.from(vm.fileSha256).toString('hex') === sha256,
    };
    if (!checks.thumbnailIsCover || !checks.videoIsExpectedFile) throw new Error('The message did not match the prepared files, so it was not sent.');
    await sock.relayMessage(jid, msg.message, { messageId: msg.key.id });
    return { messageId: msg.key.id, jid, checks };
  }
}
