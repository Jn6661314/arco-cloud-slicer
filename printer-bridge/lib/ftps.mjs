// Minimal IMPLICIT FTPS client for Bambu Lab printers, built on node:tls only.
// Implicit FTPS = TLS from the first byte on port 990 (as opposed to AUTH TLS).
// Bambu's FTP login is user "bblp" / password = printer LAN access code.
//
// Only the subset needed to upload one file is implemented:
//   USER / PASS / TYPE I / EPSV|PASV / STOR / QUIT
// The passive data channel is also TLS and reuses the control session, which
// is required byvsftpd-style servers (Bambu uses a locked-down vsftpd).
import tls from 'node:tls';

export class ImplicitFTPS {
  constructor(host, opts = {}) {
    this.host = host;
    this.port = opts.port || 990;
    this.user = opts.user || 'bblp';
    this.password = opts.password || '';
    this.timeout = opts.timeout || 30000;
    this.tls = opts.tls || tls;
    this.log = opts.log || (() => {});
    this.sock = null;
    this.buf = '';
    this.lines = [];
    this.waiters = [];
    this.closed = false;
  }

  _attach(sock) {
    sock.setEncoding('utf8');
    sock.on('data', (d) => {
      this.buf += d;
      for (;;) {
        const i = this.buf.indexOf('\r\n');
        if (i < 0) break;
        const line = this.buf.slice(0, i);
        this.buf = this.buf.slice(i + 2);
        const w = this.waiters.shift();
        if (w) w(line); else this.lines.push(line);
      }
    });
  }

  _line() {
    if (this.lines.length) return Promise.resolve(this.lines.shift());
    return new Promise((resolve, reject) => {
      let done = false;
      const wrap = (line) => { if (done) return; done = true; clearTimeout(t); resolve(line); };
      const t = setTimeout(() => { if (done) return; done = true; const i = this.waiters.indexOf(wrap); if (i >= 0) this.waiters.splice(i, 1); reject(new Error('FTP 响应超时')); }, this.timeout);
      this.waiters.push(wrap);
    });
  }

  async _response() {
    let text = '', code = 0;
    for (;;) {
      const line = await this._line();
      text += line + '\n';
      const m = /^(\d{3})([ -])/.exec(line);
      if (m) {
        code = parseInt(m[1], 10);
        if (m[2] === ' ') break;
      }
    }
    return { code, text };
  }

  async _cmd(line, { ignoreError = false } = {}) {
    this.log('FTP > ' + line.replace(/^(PASS).*/, '$1 ***'));
    this.sock.write(line + '\r\n');
    const r = await this._response();
    this.log('FTP < ' + r.text.trim().split('\n')[0]);
    if (!ignoreError && r.code >= 400) throw new Error(`${line.split(' ')[0]} 失败: ${r.text.trim()}`);
    return r;
  }

  async connect() {
    this.sock = this.tls.connect({
      host: this.host, port: this.port,
      rejectUnauthorized: false, // printer uses a self-signed cert
      servername: this.host,
    });
    await new Promise((res, rej) => {
      this.sock.once('secureConnect', res);
      this.sock.once('error', rej);
    });
    this._attach(this.sock);
    const greeting = await this._response();
    if (greeting.code !== 220) throw new Error('FTP 连接被拒绝: ' + greeting.text.trim());
    await this._cmd(`USER ${this.user}`);
    await this._cmd(`PASS ${this.password}`);
    await this._cmd('TYPE I');
    // Some FTPS servers require these; ignore if unsupported.
    await this._cmd('PBSZ 0', { ignoreError: true });
    await this._cmd('PROT P', { ignoreError: true });
    return this;
  }

  async _passivePort() {
    // Prefer EPSV (no IP translation issues); fall back to PASV.
    const e = await this._cmd('EPSV', { ignoreError: true });
    const em = /\(\|\|\|(\d+)\|\)/.exec(e.text);
    if (e.code === 229 && em) return parseInt(em[1], 10);
    const r = await this._cmd('PASV');
    const m = /(\d+),(\d+),(\d+),(\d+),(\d+),(\d+)/.exec(r.text);
    if (!m) throw new Error('无法解析 FTP 被动端口');
    return parseInt(m[5], 10) * 256 + parseInt(m[6], 10);
  }

  async upload(remoteName, data) {
    if (!Buffer.isBuffer(data)) data = Buffer.from(data);
    const port = await this._passivePort();
    const session = this.sock.getSession();
    const st = await this._cmd(`STOR ${remoteName}`);
    let final = st;
    if (st.code === 150 || st.code === 125 || st.code === 126) {
      const dsock = this.tls.connect({
        host: this.host, port,
        rejectUnauthorized: false,
        servername: this.host,
        session, // TLS session reuse — required by FTPS data channel
      });
      await new Promise((res, rej) => { dsock.once('secureConnect', res); dsock.once('error', rej); });
      await new Promise((res, rej) => dsock.write(data, (e) => e ? rej(e) : res()));
      dsock.end();
      final = await this._response();
      if (final.code >= 400) throw new Error('FTP 上传失败: ' + final.text.trim());
    }
    return final;
  }

  close() {
    if (this.closed || !this.sock) return;
    this.closed = true;
    try { this.sock.write('QUIT\r\n'); } catch {}
    try { this.sock.end(); } catch {}
  }
}
