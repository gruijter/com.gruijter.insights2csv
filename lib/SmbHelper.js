/*
Copyright 2017 - 2026 Robin de Gruijter

This file is part of com.gruijter.insights2csv.

com.gruijter.insights2csv is free software: you can redistribute it and/or
modify it under the terms of the GNU General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.

com.gruijter.insights2csv is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
GNU General Public License for more details.

You should have received a copy of the GNU General Public License along
with com.gruijter.insights2csv. If not, see <http://www.gnu.org/licenses/>.
*/

'use strict';

const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const { isOlderThan } = require('./purgeAge');

const IDLE_CLOSE_MS = 30 * 1000;
const UPLOAD_CHUNK = 256 * 1024;
const REPARSE_POINT = 0x400;

// NTSTATUS / socket error -> key under errors.smb in locales
const STATUS_KEYS = {
  0xC000006D: 'logonFailure',
  0xC0000022: 'accessDenied',
  0xC00000CC: 'badShare',
  0xC00000BB: 'smb1Only',
  0xC000007F: 'diskFull',
};
const CODE_KEYS = {
  ENOTFOUND: 'hostNotFound',
  EAI_AGAIN: 'hostNotFound',
  ECONNREFUSED: 'noConnection',
  EHOSTUNREACH: 'noConnection',
  ENETUNREACH: 'noConnection',
};

// The library offers SMB 2.1 and newer only. Also offering 2.0.2 works (tested against Samba with
// server max protocol = SMB2_02). Patches an internal file, so it is skipped if that file changes.
let smb202Patch = null;
const enableSmb202 = () => {
  if (!smb202Patch) {
    const file = path.join(__dirname, '..', 'node_modules', '@clinth', 'smb3-client', 'dist', 'connection', 'connection.js');
    // eslint-disable-next-line node/no-unsupported-features/es-syntax
    smb202Patch = import(pathToFileURL(file).href)
      .then(({ Connection }) => {
        const { open } = Connection.prototype;
        if (typeof open !== 'function') return;
        Connection.prototype.open = function openWithSmb202(opts = {}) {
          return open.call(this, { dialects: [0x0202, 0x0210, 0x0300, 0x0302, 0x0311], ...opts });
        };
      })
      .catch(() => null);
  }
  return smb202Patch;
};

// path segments that may contain / or \ -> ['dir', 'sub', 'file']
const segmentsOf = (...segments) => segments
  .flatMap((s) => (s ? String(s).split(/[\\/]+/) : []))
  .map((p) => p.trim())
  .filter((p) => p.length > 0);

class SmbHelper {
  constructor(app) {
    this.app = app;
    this.Client = null;
    this.clients = new Set();
    this.conn = null;
    this.busy = false;
    this.closeWhenIdle = false;
    this.idleTimer = null;
    this._mutex = Promise.resolve();
  }

  async _loadSmb() {
    if (!this.Client) {
      await enableSmb202();
      // eslint-disable-next-line node/no-unsupported-features/es-syntax, import/no-unresolved, node/no-missing-import
      const smb = await import('@clinth/smb3-client');
      this.Client = smb.Client;
    }
  }

  async _lock() {
    let release;
    const nextMutex = new Promise((resolve) => {
      release = resolve;
    });
    const currentMutex = this._mutex;
    this._mutex = currentMutex.then(() => nextMutex);
    await currentMutex;
    return release;
  }

  _t(key, tokens) {
    return this.app.homey.__(`errors.smb.${key}`, tokens);
  }

  _error(key, tokens) {
    return Object.assign(new Error(this._t(key, tokens)), { localized: true });
  }

  _handleError(error, connecting) {
    const message = (error && error.message) || String(error);
    this.app.error(`SMB error: ${message}`);
    if (error && error.localized) throw error;
    const status = error && typeof error.status === 'number' ? error.status >>> 0 : 0;
    const code = error && error.code;
    let key = STATUS_KEYS[status] || CODE_KEYS[code];
    if (!key && connecting) {
      // an SMB1-only server drops the connection on an SMB2 negotiate (tested against Samba)
      if (code === 'ECONNRESET' || message.includes('connection closed')) key = 'smb1Only';
      else if (code === 'ETIMEDOUT' || message.includes('connect timeout')) key = 'noConnection';
    }
    if (!key && (code === 'ECONNRESET' || code === 'ETIMEDOUT' || message.includes('connection closed'))) key = 'connectionLost';
    throw new Error(key ? this._t(key) : this._t('other', { error: message }));
  }

  // smbShare is //host/share[/dir]; path(...) builds 'share/dir/...'
  _config(settings) {
    const parts = segmentsOf(String(settings.smbShare || '').trim().replace(/^smb:/i, ''));
    if (parts.length < 2) throw this._error('shareFormat');
    const [host, ...base] = parts;
    const domain = (settings.smbDomain || '').trim();
    const options = {
      host,
      port: Number(settings.smbPort) || 445,
      domain: domain.toUpperCase() === 'DOMAIN' ? '' : domain,
      username: (settings.smbUsername || '').trim(),
      password: settings.smbPassword || '',
      connectTimeout: 10000,
      requestTimeout: 30000,
    };
    return {
      options,
      key: JSON.stringify(options),
      path: (...segments) => [...base, ...segmentsOf(...segments)].join('/'),
    };
  }

  async _connect(options) {
    await this._loadSmb();
    const client = new this.Client(options);
    this.clients.add(client);
    try {
      await client.connect();
    } catch (error) {
      this._dispose(client);
      throw error;
    }
    return client;
  }

  _dispose(client) {
    this.clients.delete(client);
    client.close().catch(() => null);
  }

  _drop() {
    const { conn } = this;
    this.conn = null;
    if (conn) this._dispose(conn.client);
  }

  // export and purge share one connection, closed after IDLE_CLOSE_MS without use
  async _withConnection(settings, fn) {
    const release = await this._lock();
    this.app.homey.clearTimeout(this.idleTimer);
    this.busy = true;
    let connecting = false;
    try {
      const config = this._config(settings);
      if (this.conn && this.conn.key !== config.key) this._drop();
      if (!this.conn) {
        connecting = true;
        const client = await this._connect(config.options);
        connecting = false;
        this.conn = { key: config.key, client, dirs: new Set() };
      }
      return await fn(this.conn.client, config.path, this.conn.dirs);
    } catch (error) {
      this._drop();
      return this._handleError(error, connecting);
    } finally {
      this.busy = false;
      if (this.closeWhenIdle) this.close();
      else if (this.conn) this.idleTimer = this.app.homey.setTimeout(() => this._drop(), IDLE_CLOSE_MS);
      release();
    }
  }

  async _ensureDir(client, dir) {
    const stat = await client.stat(dir).catch((err) => {
      if (err.code === 'ENOENT') return null;
      throw err;
    });
    if (stat) {
      if (!stat.isDirectory) throw this._error('notFolder', { name: dir });
      return;
    }
    await client.mkdir(dir).catch((err) => {
      if (err.code !== 'EEXIST') throw err;
    });
    this.app.log(`${dir} folder created!`);
  }

  async _ensureFolders(client, toPath, folders, dirs) {
    for (let idx = 1; idx <= folders.length; idx += 1) {
      const dir = toPath(...folders.slice(0, idx));
      if (!dirs.has(dir)) {
        await this._ensureDir(client, dir);
        dirs.add(dir);
      }
    }
  }

  // createWriteStream of the library ignores a failed CLOSE; this way every failure is reported
  async _upload(client, localPath, remotePath) {
    await client.writeFile(remotePath, Buffer.alloc(0));
    const handle = await client.openStorage(remotePath, { write: true, directory: false });
    try {
      const pipe = handle.writePipe(0);
      for await (const chunk of fs.createReadStream(localPath, { highWaterMark: UPLOAD_CHUNK })) {
        await pipe.write(chunk);
      }
      await pipe.flush();
    } catch (error) {
      await handle.close().catch(() => null);
      throw error;
    }
    await handle.close();
  }

  // links (symlink, junction) are skipped: readdir and delete would follow them to their target
  async _remove(client, target, entry) {
    if (entry.attributes & REPARSE_POINT) {
      this.app.log(`skipping SMB link ${target}`);
      return;
    }
    if (!entry.isDirectory()) {
      await client.rm(target);
      return;
    }
    const entries = await client.readdir(target, { withFileTypes: true });
    for (const child of entries) {
      await this._remove(client, `${target}/${child.name}`, child);
    }
    await client.rmdir(target);
  }

  async test(settings) {
    this.app.log('testing SMB settings from frontend');
    let client = null;
    let connecting = true;
    try {
      const config = this._config(settings);
      client = await this._connect(config.options);
      connecting = false;
      const folders = segmentsOf(settings.smbPath);
      await this._ensureFolders(client, config.path, folders, new Set());
      await client.writeFile(config.path(...folders, 'insights2csv.txt'), 'Homey can write to this folder!');
      this.app.log('Connection successful!');
      return true;
    } catch (error) {
      return this._handleError(error, connecting);
    } finally {
      if (client) this._dispose(client);
    }
  }

  async save(fileName, subfolder, settings, timestamp) {
    const filePath = `/userdata/${fileName}`;
    if (!fs.existsSync(filePath)) {
      throw new Error(`File not found: ${filePath}`);
    }
    return this._withConnection(settings, async (client, toPath, dirs) => {
      const folders = segmentsOf(settings.smbPath, subfolder, settings.smbUseSeperateFolders ? timestamp : '');
      await this._ensureFolders(client, toPath, folders, dirs);
      await this._upload(client, filePath, toPath(...folders, fileName));
      this.app.log(`${fileName} has been saved to SMB`);
      return fileName;
    });
  }

  async purge(daysOld, allTypes, settings) {
    return this._withConnection(settings, async (client, toPath, dirs) => {
      let entries;
      try {
        entries = await client.readdir(toPath(settings.smbPath), { withFileTypes: true });
      } catch (err) {
        this.app.log('[DEBUG-SMB] readDirectory error. Skipping purge.', err.message);
        return [];
      }
      const selectList = entries.filter((entry) => (allTypes || entry.name.toLowerCase().endsWith('.zip'))
        && isOlderThan(entry.name, daysOld));
      for (const entry of selectList) {
        this.app.log(`removing SMB item ${entry.name}`);
        await this._remove(client, toPath(settings.smbPath, entry.name), entry)
          .catch((err) => this.app.error(`could not remove ${entry.name}:`, err.message));
      }
      dirs.clear();
      return selectList.map((entry) => entry.name);
    });
  }

  // closes the shared connection once it is idle; never interrupts a running action
  close() {
    this.app.homey.clearTimeout(this.idleTimer);
    this.closeWhenIdle = this.busy;
    if (!this.busy) this._drop();
  }

  // app shutdown: drops every connection, also running ones
  abort() {
    this.app.homey.clearTimeout(this.idleTimer);
    this.conn = null;
    for (const client of this.clients) {
      try {
        client.abort();
      } catch { /* ignore */ }
    }
    this.clients.clear();
  }
}

module.exports = SmbHelper;
