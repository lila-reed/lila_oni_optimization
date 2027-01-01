#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const zlib = require('node:zlib');

const MAX_HEADER_BYTES = 1024 * 1024;
const MAX_DECOMPRESSED_BYTES = 512 * 1024 * 1024;
const MAX_COMPONENT_BYTES = 64 * 1024;
const SAVE_GAME_DATA = 'ClusterTraitGenerationManager.ClusterData.SaveGameData';
const SAVE_GAME_DATA_BYTES = Buffer.from(SAVE_GAME_DATA);

function readExact(fd, length, position) {
  const value = Buffer.alloc(length);
  let offset = 0;
  while (offset < length) {
    const count = fs.readSync(fd, value, offset, length - offset, position + offset);
    if (!count) break;
    offset += count;
  }
  return offset === length ? value : null;
}

class FileCursor {
  constructor(fd, position, fileSize) {
    this.fd = fd; this.position = position; this.fileSize = fileSize;
    this.cacheStart = -1; this.cache = Buffer.alloc(0);
  }
  read(length) {
    if (!Number.isInteger(length) || length < 0 || length > MAX_HEADER_BYTES || this.position + length > this.fileSize) throw new Error('directory_truncated');
    if (length > 65536) {
      const result = readExact(this.fd, length, this.position);
      if (!result) throw new Error('directory_truncated');
      this.position += length;
      return result;
    }
    if (this.cacheStart < 0 || this.position < this.cacheStart || this.position + length > this.cacheStart + this.cache.length) {
      this.cacheStart = this.position;
      this.cache = readExact(this.fd, Math.min(65536, this.fileSize - this.position), this.position) || Buffer.alloc(0);
    }
    const offset = this.position - this.cacheStart;
    if (offset + length > this.cache.length) throw new Error('directory_truncated');
    this.position += length;
    return Buffer.from(this.cache.subarray(offset, offset + length));
  }
  int32() { return this.read(4).readInt32LE(0); }
  byte() { return this.read(1)[0]; }
  string() {
    const length = this.int32();
    if (length < 0 || length > MAX_HEADER_BYTES) throw new Error('invalid_directory_string');
    return this.read(length).toString('utf8');
  }
}

function readType(cursor, depth = 0) {
  if (depth > 16) throw new Error('invalid_directory_type');
  const info = cursor.byte(), kind = info & 0x3f;
  if (info & 0x80) {
    if (kind === 0) cursor.string();
    const count = cursor.byte();
    if (count > 16) throw new Error('invalid_directory_type');
    const args = [];
    for (let index = 0; index < count; index++) args.push(readType(cursor, depth + 1));
    return {info, args};
  }
  if (kind === 0 || kind === 13) cursor.string();
  else if (kind === 17) return {info, args: [readType(cursor, depth + 1)]};
  else if (kind < 1 || kind > 23) throw new Error('invalid_directory_type');
  return {info, args: []};
}

function parseDirectory(fd, start, fileSize, canVerifyCgm) {
  const cursor = new FileCursor(fd, start, fileSize);
  const typeCount = cursor.int32();
  if (typeCount < 1 || typeCount > 10000) throw new Error('invalid_directory_count');
  let cgmSchemaVerified = false;
  for (let index = 0; index < typeCount; index++) {
    const typeName = cursor.string();
    const fieldCount = cursor.int32(), propertyCount = cursor.int32();
    if (fieldCount < 0 || fieldCount > 5000 || propertyCount < 0 || propertyCount > 5000) throw new Error('invalid_directory_member_count');
    const fields = [], properties = [];
    for (let field = 0; field < fieldCount; field++) fields.push({name: cursor.string(), type: readType(cursor)});
    for (let property = 0; property < propertyCount; property++) properties.push({name: cursor.string(), type: readType(cursor)});
    if (typeName === SAVE_GAME_DATA) {
      const list = fields[0]?.type, element = list?.args?.[0];
      cgmSchemaVerified = canVerifyCgm && fieldCount === 2 && propertyCount === 0 &&
        fields[0].name === 'CGM_ClusterTags' && list.info === 0x94 && element?.info === 0x0c &&
        fields[1].name === '_isCustomCluster' && fields[1].type.info === 0x03;
    }
  }
  return {dataOffset: cursor.position, cgmSchemaVerified};
}

function readSaveGameDataRecord(bytes, at) {
  const afterName = at + SAVE_GAME_DATA_BYTES.length;
  if (afterName + 8 > bytes.length) return undefined;
  const blockLength = bytes.readInt32LE(afterName), listLength = bytes.readInt32LE(afterName + 4);
  if (blockLength < 9 || blockLength > MAX_COMPONENT_BYTES || listLength < 0 || listLength > blockLength) return null;
  const payload = afterName + 4;
  if (payload + blockLength > bytes.length) return undefined;
  const count = bytes.readInt32LE(payload + 4);
  if (count < 0 || count > 512) return null;
  let cursor = payload + 8;
  const listEnd = cursor + listLength;
  if (listEnd + 1 > payload + blockLength) return null;
  for (let index = 0; index < count; index++) {
    if (cursor + 4 > listEnd) return null;
    const length = bytes.readInt32LE(cursor); cursor += 4;
    if (length < 0 || length > 4096 || cursor + length > listEnd) return null;
    cursor += length;
  }
  if (cursor !== listEnd || payload + blockLength !== listEnd + 1) return null;
  const flag = bytes[listEnd];
  return flag === 0 || flag === 1 ? flag === 1 : null;
}

async function scanBody(filePath, dataOffset, compressed, cgmSchemaVerified) {
  return new Promise(resolve => {
    const source = fs.createReadStream(filePath, {start: dataOffset});
    const inflater = compressed ? zlib.createInflate() : null;
    const input = inflater ? source.pipe(inflater) : source;
    const state = {width: null, height: null, customId: false, cgmComponent: false, customFlag: null,
      offset: dataOffset, cgmSchemaVerified, decompressedBytes: 0, truncated: false, scanStoppedEarly: false};
    let settled = false, rootPrefix = Buffer.alloc(0), rootValid = false;
    let carry = Buffer.alloc(0), pending = null;
    const finish = value => {
      if (settled) return;
      settled = true;
      source.destroy();
      if (inflater) inflater.destroy();
      resolve(value);
    };
    input.on('data', chunk => {
      state.decompressedBytes += chunk.length;
      if (state.decompressedBytes > MAX_DECOMPRESSED_BYTES) { state.truncated = true; finish(state); return; }
      if (!rootValid) {
        rootPrefix = Buffer.concat([rootPrefix, chunk.subarray(0, Math.max(0, 38 - rootPrefix.length))]);
        if (rootPrefix.length < 38) return;
        rootValid = rootPrefix.readInt32LE(0) === 5 && rootPrefix.toString('ascii', 4, 9) === 'world' &&
          rootPrefix.readInt32LE(9) === 17 && rootPrefix.toString('ascii', 13, 30) === 'Klei.SaveFileRoot';
        if (!rootValid) { finish(null); return; }
        const width = rootPrefix.readInt32LE(30), height = rootPrefix.readInt32LE(34);
        if (width > 0 && width <= 20000 && height > 0 && height <= 20000) { state.width = width; state.height = height; }
      }
      const window = pending ? Buffer.concat([pending, chunk]) : Buffer.concat([carry, chunk]);
      let keepAt = -1;
      for (let at = window.indexOf(SAVE_GAME_DATA_BYTES); at >= 0; at = window.indexOf(SAVE_GAME_DATA_BYTES, at + 1)) {
        if (at < 4 || window.readInt32LE(at - 4) !== SAVE_GAME_DATA_BYTES.length) continue;
        state.cgmComponent = true;
        if (!cgmSchemaVerified) continue;
        const flag = readSaveGameDataRecord(window, at);
        if (flag === true || flag === false) {
          state.customFlag = flag;
          state.scanStoppedEarly = true;
          finish(state);
          return;
        }
        // The next chunk must still see the four-byte type-name length. The
        // payload reader returns undefined only for a bounded, incomplete record.
        if (flag === undefined && keepAt === -1) keepAt = at - 4;
      }
      const text = window.toString('latin1');
      if (text.includes('CGM_CustomCluster') || text.includes('expansion1::clusters/CGMCluster')) state.customId = true;
      if (keepAt >= 0) { pending = Buffer.from(window.subarray(keepAt)); carry = Buffer.alloc(0); }
      else { pending = null; carry = Buffer.from(window.subarray(Math.max(0, window.length - SAVE_GAME_DATA_BYTES.length - 4))); }
    });
    source.on('error', () => finish(null));
    if (inflater) inflater.on('error', () => finish(null));
    input.on('end', () => finish(rootValid ? state : null));
  });
}

function safeDisplayPath(filePath) {
  const parts = path.resolve(filePath).split(/[\\/]+/);
  const cloud = parts.findIndex(part => part.toLowerCase() === 'cloud_save_files');
  if (cloud >= 0) {
    let tail = parts.slice(cloud);
    if (/^\d{15,20}$/.test(tail[1] || '')) tail = [tail[0], ...tail.slice(2)];
    return tail.join('/');
  }
  const local = parts.findIndex(part => part.toLowerCase() === 'save_files');
  return local >= 0 ? parts.slice(local).join('/') : path.basename(path.resolve(filePath));
}

function readHeader(fd, fileSize) {
  const raw = readExact(fd, 16, 0);
  if (!raw) throw new Error('truncated_header');
  const buildVersion = raw.readUInt32LE(0), headerLength = raw.readInt32LE(4);
  const headerVersion = raw.readUInt32LE(8), compression = raw.readInt32LE(12);
  if (headerVersion !== 1) throw new Error('unsupported_header_version');
  if (compression !== 0 && compression !== 1) throw new Error('unsupported_compression');
  if (headerLength < 2 || headerLength > MAX_HEADER_BYTES) throw new Error('invalid_header_length');
  if (16 + headerLength > fileSize) throw new Error('truncated_json_header');
  const headerBytes = readExact(fd, headerLength, 16);
  let info;
  try { info = JSON.parse(headerBytes.toString('utf8')); }
  catch { throw new Error('invalid_json_header'); }
  if (!info || typeof info !== 'object' || Array.isArray(info)) throw new Error('invalid_json_header');
  return {raw, buildVersion, headerVersion, compression, info, directoryStart: 16 + headerLength};
}

async function inspectFile(filePath) {
  let fd;
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) throw new Error('not_a_regular_file');
    fd = fs.openSync(filePath, 'r');
    const {buildVersion, headerVersion, compression, info, directoryStart} = readHeader(fd, stat.size);
    const canVerifyCgm = info.saveMajorVersion === 7 && Number.isInteger(info.saveMinorVersion) && info.saveMinorVersion >= 4;
    const directory = parseDirectory(fd, directoryStart, stat.size, canVerifyCgm);
    const body = await scanBody(filePath, directory.dataOffset, compression === 1, directory.cgmSchemaVerified);
    const clusterId = typeof info.clusterId === 'string' ? info.clusterId : null;
    // CGM 按存档中的布尔字段给显示坐标加前缀。旧格式的名称或标签只够筛出候选档。
    const hasCustomId = clusterId === 'expansion1::clusters/CGMCluster';
    const isCustom = body?.customFlag === true;
    const hasComponent = Boolean(body?.cgmComponent);
    const classification = isCustom ? 'custom_cluster_evidence'
      : body?.customFlag === false ? 'component_only_evidence'
      : hasCustomId || body?.customId ? 'possible_custom_cluster'
      : hasComponent ? 'mod_component_evidence' : 'not_detected';
    const cycleIndex = Number.isFinite(info.numberOfCycles) ? info.numberOfCycles : null;
    return {
      file: safeDisplayPath(filePath), fileBytes: stat.size,
      buildVersion, saveVersion: [info.saveMajorVersion ?? null, info.saveMinorVersion ?? null],
      headerVersion, compressed: compression === 1,
      cycleIndex, displayedCycle: cycleIndex === null ? null : cycleIndex + 1,
      duplicants: Number.isFinite(info.numberOfDuplicants) ? info.numberOfDuplicants : null,
      baseName: typeof info.baseName === 'string' ? info.baseName : null,
      clusterId, worldTraits: Array.isArray(info.worldTraits) ? info.worldTraits.length : null,
      dlcCount: Array.isArray(info.dlcIds) ? info.dlcIds.length : null,
      cgm: {
        classification,
        customClusterId: hasCustomId,
        customClusterFlag: body?.customFlag ?? null,
        customClusterFlagSource: body?.customFlag === null || body?.customFlag === undefined ? null : 'SaveGameData._isCustomCluster',
        coordinatePrefix: isCustom ? 'CGM' : null,
        modPresenceOnly: hasComponent && body?.customFlag === false,
        dataOffset: body?.offset ?? directory.dataOffset,
        decompressedBytes: body?.decompressedBytes ?? null,
        bodyScanTruncated: body?.truncated ?? true,
        scanStoppedEarly: body?.scanStoppedEarly ?? false,
      },
      dimensions: body?.width && body?.height ? {width: body.width, height: body.height, cells: body.width * body.height} : null,
    };
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : null;
    const message = error instanceof Error ? error.message : '';
    return {file: safeDisplayPath(filePath), error: code || (/^[a-z0-9_]+$/.test(message) ? message : 'invalid_or_unsupported_save')};
  } finally { if (fd !== undefined) fs.closeSync(fd); }
}

async function collect(input, output, options = {}) {
  let stat;
  try { stat = fs.statSync(input); }
  catch (error) { output.push({file: safeDisplayPath(input), error: error.code || 'unavailable_path'}); return; }
  if (stat.isFile()) { output.push(await inspectFile(input)); return; }
  if (!stat.isDirectory()) { output.push({file: safeDisplayPath(input), error: 'not_a_file_or_directory'}); return; }
  let entries;
  try { entries = fs.readdirSync(input, {withFileTypes: true}); }
  catch (error) { output.push({file: safeDisplayPath(input), error: error.code || 'unreadable_directory'}); return; }
  for (const entry of entries) {
    const child = path.join(input, entry.name);
    if (entry.isDirectory() && (entry.name.toLowerCase() !== 'auto_save' || options.includeAutoSaves)) await collect(child, output, options);
    else if (entry.isFile() && entry.name.toLowerCase().endsWith('.sav')) output.push(await inspectFile(child));
  }
}

async function main(args) {
  const json = args.includes('--json');
  const includeAutoSaves = args.includes('--autosaves');
  const inputs = args.filter(arg => arg !== '--json' && arg !== '--autosaves');
  const docs = path.join(os.homedir(), 'Documents', 'Klei', 'OxygenNotIncluded');
  const targets = inputs.length ? inputs : [path.join(docs, 'save_files'), path.join(docs, 'cloud_save_files')];
  const results = [];
  for (const target of targets) await collect(target, results, {includeAutoSaves});
  if (json) console.log(JSON.stringify({files: results.length, results}, null, 2));
  else {
    for (const item of results) {
      if (item.error) console.log(`ERROR ${item.file}: ${item.error}`);
      else console.log(`${item.file} | ${item.fileBytes} B | cycle ${item.cycleIndex ?? '?'} (display ${item.displayedCycle ?? '?'}) | dupes ${item.duplicants ?? '?'} | ${item.cgm.classification} | grid ${item.dimensions ? `${item.dimensions.width}x${item.dimensions.height}` : '?'}`);
    }
    console.log(`Inspected ${results.length} save file(s).`);
  }
}

if (require.main === module) main(process.argv.slice(2)).catch(() => { console.error('inspector_failed'); process.exitCode = 1; });
module.exports = {inspectFile, collect, readHeader};
