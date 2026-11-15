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
const { pipeline } = require('stream/promises');

// @clinth/smb3-client is ESM-only, so it is loaded with import() (confirmed working on Node 22)
let ClientClass = null;
const loadClient = async () => {
  // eslint-disable-next-line node/no-unsupported-features/es-syntax
  if (!ClientClass) ({ Client: ClientClass } = await import('@clinth/smb3-client'));
  return ClientClass;
};

// joins path segments that may contain / or \ into 'share/dir/file'
const joinPath = (...segments) => segments
  .flatMap((s) => (s ? String(s).split(/[\\/]+/) : []))
  .filter((p) => p.length > 0)
  .join('/');

class SmbHelper {
  constructor(app) {
    this.app = app;
    this.clients = new Set();
  }

  _handleError(error) {
    let msg = (error && error.message) || String(error);
    const status = error && typeof error.status === 'number' ? error.status >>> 0 : 0;
    if (status) {
      const statusHex = status.toString(16).toUpperCase();
      msg = `SMB Error 0x${statusHex} : ${error.statusName || msg}`;
      if (statusHex === 'C000006D') msg += ' (Check Username/Password/Domain)';
      else if (statusHex === 'C0000022') msg += ' (Check user rights on the share)';
      else if (statusHex === 'C00000CC') msg += ' (Check Share Name)';
      else if (statusHex === 'C00000BB') msg += ' (NAS might only support SMB1)';
    } else if (msg.includes('ECONNRESET')) {
      msg += ' (Connection reset - NAS might only support SMB1)';
    }
    this.app.error(msg);
    throw new Error(msg);
  }

  // smbShare is //host/share[/dir]; fn gets the client and a path builder rooted at share[/dir]
  async _withClient(smbSettings, fn) {
    let client = null;
    try {
      const parts = joinPath(smbSettings.smbShare).split('/');
      if (parts.length < 2) throw new Error('SMB Share must look like //myNas/share');
      const [host, ...base] = parts;
      const domain = (smbSettings.smbDomain || '').trim();
      const Client = await loadClient();
      client = new Client({
        host,
        port: Number(smbSettings.smbPort) || 445,
        domain: domain.toUpperCase() === 'DOMAIN' ? '' : domain,
        username: (smbSettings.smbUsername || '').trim(),
        password: smbSettings.smbPassword || '',
        connectTimeout: 10000,
        requestTimeout: 30000,
      });
      this.clients.add(client);
      await client.connect();
      return await fn(client, (...segments) => joinPath(...base, ...segments));
    } catch (error) {
      return this._handleError(error);
    } finally {
      if (client) {
        this.clients.delete(client);
        await client.close().catch(() => null);
      }
    }
  }

  async _ensureDir(client, path) {
    try {
      await client.stat(path);
      return;
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
    try {
      await client.mkdir(path);
      this.app.log(`${path} folder created!`);
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
    }
  }

  async _remove(client, path, isDirectory) {
    if (!isDirectory) {
      await client.rm(path);
      return;
    }
    const entries = await client.readdir(path, { withFileTypes: true });
    for (const entry of entries) {
      await this._remove(client, `${path}/${entry.name}`, entry.isDirectory());
    }
    await client.rmdir(path);
  }

  async test(smbSettings) {
    this.app.log('testing SMB settings from frontend');
    return this._withClient(smbSettings, async (client, path) => {
      await client.writeFile(path(smbSettings.smbPath, 'insights2csv.txt'), 'Homey can write to this folder!');
      this.app.log('Connection successful!');
      return true;
    });
  }

  async save(fileName, subfolder, smbSettings, timestamp) {
    const filePath = `/userdata/${fileName}`;
    if (!fs.existsSync(filePath)) {
      throw new Error(`File not found: ${filePath}`);
    }
    return this._withClient(smbSettings, async (client, path) => {
      const folders = joinPath(smbSettings.smbPath, subfolder, smbSettings.smbUseSeperateFolders ? timestamp : '')
        .split('/')
        .filter((p) => p.length > 0);
      for (let idx = 1; idx <= folders.length; idx += 1) {
        await this._ensureDir(client, path(...folders.slice(0, idx)));
      }
      await pipeline(fs.createReadStream(filePath), client.createWriteStream(path(...folders, fileName)));
      this.app.log(`${fileName} has been saved to SMB`);
      return fileName;
    });
  }

  async purge(daysOld, allTypes, smbSettings) {
    return this._withClient(smbSettings, async (client, path) => {
      let entries;
      try {
        entries = await client.readdir(path(smbSettings.smbPath), { withFileTypes: true });
      } catch (err) {
        this.app.log('[DEBUG-SMB] readDirectory error. Skipping purge.', err.message);
        return [];
      }
      const selectList = entries.filter((entry) => {
        if (!allTypes && !entry.name.toLowerCase().endsWith('.zip')) return false;
        const match = entry.name.match(/(\d{8}T\d{6}Z)/);
        if (!match) return false;
        const isoDate = match[1].replace(/(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z/, '$1-$2-$3T$4:$5:$6Z');
        const days = (Date.now() - new Date(isoDate).getTime()) / (1000 * 60 * 60 * 24);
        return days > daysOld;
      });
      for (const entry of selectList) {
        this.app.log(`removing SMB item ${entry.name}`);
        await this._remove(client, path(smbSettings.smbPath, entry.name), entry.isDirectory())
          .catch((err) => this.app.error(`could not remove ${entry.name}:`, err.message));
      }
      return selectList.map((entry) => entry.name);
    });
  }

  close() {
    for (const client of this.clients) {
      try {
        client.abort();
      } catch { /* ignore */ }
    }
    this.clients.clear();
  }
}

module.exports = SmbHelper;
