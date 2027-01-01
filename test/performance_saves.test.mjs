'use strict';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { inspectFile, collect } = require('../scripts/inspect_performance_saves.cjs');
const { copyPerformanceSave } = require('../scripts/copy_performance_save.cjs');

function fixture(dir, name, {info = {}, body = Buffer.from('world'), compression = 0, headerVersion = 1, directory = null} = {}) {
  const header = Buffer.from(JSON.stringify({numberOfCycles: 21, numberOfDuplicants: 8, baseName: 'Synthetic colony', saveMajorVersion: 7, saveMinorVersion: 39, clusterId: 'expansion1::clusters/VanillaSandstoneCluster', worldTraits: [], dlcIds: [], ...info}));
  const prefix = Buffer.alloc(16);
  prefix.writeUInt32LE(766861, 0); prefix.writeInt32LE(header.length, 4); prefix.writeUInt32LE(headerVersion, 8); prefix.writeInt32LE(compression, 12);
  const file = path.join(dir, name);
  const str = value => { const data = Buffer.from(value), length = Buffer.alloc(4); length.writeInt32LE(data.length, 0); return Buffer.concat([length, data]); };
  const emptyDirectory = Buffer.concat([Buffer.from([1, 0, 0, 0]), str('FixtureType'), Buffer.alloc(8)]);
  fs.writeFileSync(file, Buffer.concat([prefix, header, directory || emptyDirectory, body]));
  return file;
}

test('reads bounded save header, keeps raw cycle index, and omits identifiers', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oni-save-')); t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const file = fixture(dir, 'sample.sav', {info: {numberOfCycles: 0}});
  const result = await inspectFile(file);
  assert.equal(result.cycleIndex, 0); assert.equal(result.displayedCycle, 1); assert.equal(result.duplicants, 8); assert.equal(result.compressed, false);
  assert.equal(result.dimensions, null); assert.equal('colonyGuid' in result, false); assert.equal('seed' in result, false);
});

test('distinguishes custom CGM cluster evidence from a mod-only marker', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oni-cgm-')); t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const string = (value) => {
    const data = Buffer.from(value); const length = Buffer.alloc(4); length.writeInt32LE(data.length, 0);
    return Buffer.concat([length, data]);
  };
  const schema = () => {
    const count = Buffer.alloc(4); count.writeInt32LE(2, 0);
    const priorFields = Buffer.alloc(8); priorFields.writeInt32LE(1, 0); priorFields.writeInt32LE(0, 4);
    const fields = Buffer.alloc(8); fields.writeInt32LE(2, 0); fields.writeInt32LE(0, 4);
    return Buffer.concat([count, string('FixtureSettings'), priorFields, string('Map'), Buffer.from([0x93, 2, 0x0c, 0x94, 1, 0x06]),
      string('ClusterTraitGenerationManager.ClusterData.SaveGameData'), fields,
      string('CGM_ClusterTags'), Buffer.from([0x94, 1, 0x0c]), string('_isCustomCluster'), Buffer.from([0x03])]);
  };
  const saveGameData = (custom, tags) => {
    const values = tags.map(string); const listLength = Buffer.alloc(8);
    listLength.writeInt32LE(values.reduce((sum, value) => sum + value.length, 0), 0); listLength.writeInt32LE(values.length, 4);
    const bool = Buffer.from([custom ? 1 : 0]);
    const fields = Buffer.concat([listLength, ...values, bool]); const blockLength = Buffer.alloc(4); blockLength.writeInt32LE(fields.length, 0);
    return Buffer.concat([string('ClusterTraitGenerationManager.ClusterData.SaveGameData'), blockLength, fields]);
  };
  const payload = (custom, tags) => {
    const worldLength = Buffer.alloc(4); worldLength.writeInt32LE(5, 0);
    const rootLength = Buffer.alloc(4); rootLength.writeInt32LE(Buffer.byteLength('Klei.SaveFileRoot'), 0);
    const dimensions = Buffer.alloc(8); dimensions.writeInt32LE(6647, 0); dimensions.writeInt32LE(478, 4);
    return Buffer.concat([worldLength, Buffer.from('world'), rootLength, Buffer.from('Klei.SaveFileRoot'), dimensions, saveGameData(custom, tags)]);
  };
  const make = (name, custom, tags) => fixture(dir, name, {body: zlib.deflateSync(payload(custom, tags)), compression: 1, directory: schema()});
  const custom = make('custom.sav', true, ['CGM_CustomCluster']);
  const enabled = make('enabled.sav', false, ['CeresCluster']);
  const customResult = await inspectFile(custom), enabledResult = await inspectFile(enabled);
  assert.equal(customResult.cgm.classification, 'custom_cluster_evidence');
  assert.equal(customResult.cgm.coordinatePrefix, 'CGM');
  assert.equal(customResult.cgm.customClusterFlag, true);
  assert.equal(customResult.cgm.customClusterFlagSource, 'SaveGameData._isCustomCluster');
  assert.deepEqual(customResult.dimensions, {width: 6647, height: 478, cells: 3177266});
  assert.equal(enabledResult.cgm.classification, 'component_only_evidence'); assert.equal(enabledResult.cgm.modPresenceOnly, true);
  assert.equal(enabledResult.cgm.coordinatePrefix, null);
  assert.equal(enabledResult.cgm.customClusterFlag, false);
  const unknownVersion = await inspectFile(fixture(dir, 'unknown-version.sav', {
    info: {saveMinorVersion: 3}, body: zlib.deflateSync(payload(true, ['CeresCluster'])), compression: 1, directory: schema(),
  }));
  assert.equal(unknownVersion.cgm.customClusterFlag, null);
  assert.equal(unknownVersion.cgm.classification, 'mod_component_evidence');
  assert.equal(unknownVersion.cgm.modPresenceOnly, false);
});

test('a cluster ID alone cannot establish the prefix shown by CGM', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oni-id-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const input = fixture(dir, 'unknown.sav', {info: {clusterId: 'expansion1::clusters/CGMCluster'}});
  const {cgm} = await inspectFile(input);
  assert.equal(cgm.classification, 'possible_custom_cluster');
  assert.equal(cgm.customClusterId, true);
  assert.equal(cgm.customClusterFlag, null);
  assert.equal(cgm.coordinatePrefix, null);
});

test('handles malformed and truncated save files without throwing', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oni-bad-')); t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const short = path.join(dir, 'short.sav'); fs.writeFileSync(short, Buffer.from('bad'));
  const oversized = path.join(dir, 'oversized.sav'); const p = Buffer.alloc(16); p.writeInt32LE(0x7fffffff, 4); p.writeUInt32LE(1, 8); fs.writeFileSync(oversized, p);
  assert.equal((await inspectFile(short)).error, 'truncated_header'); assert.equal((await inspectFile(oversized)).error, 'invalid_header_length');
  const invalidDirectory = Buffer.alloc(4); invalidDirectory.writeInt32LE(-1, 0);
  const badSave = await inspectFile(fixture(dir, 'bad-directory.sav', {directory: invalidDirectory}));
  assert.equal(badSave.error, 'invalid_directory_count'); assert.equal(badSave.file, 'bad-directory.sav');
});

test('directory scans skip auto_save unless requested', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oni-tree-')); t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const nested = path.join(dir, 'nested'); fs.mkdirSync(nested); fixture(nested, 'one.sav');
  const auto = path.join(dir, 'auto_save'); fs.mkdirSync(auto); fixture(auto, 'two.sav');
  fs.writeFileSync(path.join(dir, 'ignore.txt'), 'x');
  const normal = []; await collect(dir, normal); assert.equal(normal.length, 1); assert.equal(normal[0].cycleIndex, 21);
  const withAutos = []; await collect(dir, withAutos, {includeAutoSaves: true}); assert.equal(withAutos.length, 2);
});

test('redacts cloud account directory from reported file names', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oni-cloud-')); t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const cloud = path.join(dir, 'cloud_save_files', '76561198279660519', 'colony'); fs.mkdirSync(cloud, {recursive: true});
  const result = await inspectFile(fixture(cloud, 'save.sav'));
  assert.equal(result.file, 'cloud_save_files/colony/save.sav');
  assert.doesNotMatch(result.file, /76561198279660519/);
});

test('handles a truncated deflate stream and skips invalid zlib candidates safely', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oni-zlib-')); t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const rootLength = Buffer.alloc(4); rootLength.writeInt32LE(Buffer.byteLength('Klei.SaveFileRoot'), 0);
  const longBody = Buffer.concat([Buffer.from([5, 0, 0, 0]), Buffer.from('world'), rootLength, Buffer.from('Klei.SaveFileRoot'), Buffer.alloc(8)]);
  const valid = zlib.deflateSync(longBody);
  const file = fixture(dir, 'truncated.sav', {body: valid.subarray(0, valid.length - 2), compression: 1});
  const result = await inspectFile(file);
  assert.equal(result.dimensions, null);
  assert.equal(result.cgm.classification, 'not_detected');
  const pseudo = Buffer.alloc(512);
  for (let i = 0; i < pseudo.length; i += 2) { pseudo[i] = 0x78; pseudo[i + 1] = 0x9c; }
  const many = await inspectFile(fixture(dir, 'many-candidates.sav', {body: pseudo, compression: 1}));
  assert.equal(many.cgm.classification, 'not_detected');
});

test('reads the fixed world and SaveFileRoot prefix from an uncompressed save', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oni-plain-')); t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const string = (value) => {
    const data = Buffer.from(value); const length = Buffer.alloc(4); length.writeInt32LE(data.length, 0);
    return Buffer.concat([length, data]);
  };
  const schema = Buffer.concat([Buffer.from([2, 0, 0, 0]), string('FixtureSettings'), Buffer.from([1, 0, 0, 0, 0, 0, 0, 0]),
    string('Map'), Buffer.from([0x93, 2, 0x0c, 0x94, 1, 0x06]),
    string('ClusterTraitGenerationManager.ClusterData.SaveGameData'),
    Buffer.from([2, 0, 0, 0, 0, 0, 0, 0]), string('CGM_ClusterTags'), Buffer.from([0x94, 1, 0x0c]),
    string('_isCustomCluster'), Buffer.from([0x03])]);
  const dimensions = Buffer.alloc(8); dimensions.writeInt32LE(400, 0); dimensions.writeInt32LE(300, 4);
  const worldLength = Buffer.alloc(4); worldLength.writeInt32LE(5, 0);
  const rootLength = Buffer.alloc(4); rootLength.writeInt32LE(Buffer.byteLength('Klei.SaveFileRoot'), 0);
  const body = Buffer.concat([worldLength, Buffer.from('world'), rootLength, Buffer.from('Klei.SaveFileRoot'), dimensions]);
  const result = await inspectFile(fixture(dir, 'plain.sav', {body, directory: schema}));
  assert.deepEqual(result.dimensions, {width: 400, height: 300, cells: 120000});
  assert.equal(result.cgm.classification, 'not_detected');
  const shortRoot = Buffer.concat([worldLength, Buffer.from('world'), rootLength, Buffer.from('Klei.SaveFileRoot')]);
  const short = await inspectFile(fixture(dir, 'short-root.sav', {body: shortRoot, directory: schema}));
  assert.equal(short.error, undefined);
  assert.equal(short.dimensions, null);
  const emptyList = Buffer.alloc(8); emptyList.writeInt32LE(0, 0); emptyList.writeInt32LE(0, 4);
  const componentFields = Buffer.concat([emptyList, Buffer.from([0])]);
  const componentLength = Buffer.alloc(4); componentLength.writeInt32LE(componentFields.length, 0);
  const componentType = Buffer.from('ClusterTraitGenerationManager.ClusterData.SaveGameData');
  const componentNameLength = Buffer.alloc(4); componentNameLength.writeInt32LE(componentType.length, 0);
  const component = Buffer.concat([componentNameLength, componentType, componentLength, componentFields]);
  const root = Buffer.concat([worldLength, Buffer.from('world'), rootLength, Buffer.from('Klei.SaveFileRoot'), dimensions]);
  const padding = Buffer.alloc(65530 - root.length);
  const boundary = await inspectFile(fixture(dir, 'split-component.sav', {directory: schema, body: Buffer.concat([root, padding, component])}));
  assert.equal(boundary.cgm.customClusterFlag, false);
  assert.equal(boundary.cgm.classification, 'component_only_evidence');
  // Split the length, the list, or the flag after a complete component name.
  const custom = Buffer.from(component);
  custom[custom.length - 1] = 1;
  for (const compression of [0, 1]) {
    for (const remaining of [1, 5, 10, 12, 13]) {
      const chunkSize = compression ? 16384 : 65536;
      const padding = Buffer.alloc(chunkSize - root.length - custom.length + remaining);
      const raw = Buffer.concat([root, padding, custom]);
      const split = await inspectFile(fixture(dir, 'split-payload.sav', {
        compression, directory: schema, body: compression ? zlib.deflateSync(raw) : raw,
      }));
      assert.equal(split.cgm.customClusterFlag, true, `compression=${compression}, remaining=${remaining}`);
    }
  }
});

test('streams uncompressed bodies beyond one mebibyte and keeps filesystem errors safe', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oni-large-')); t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const rootLength = Buffer.alloc(4); rootLength.writeInt32LE(Buffer.byteLength('Klei.SaveFileRoot'), 0);
  const dimensions = Buffer.alloc(8); dimensions.writeInt32LE(1000, 0); dimensions.writeInt32LE(800, 4);
  const body = Buffer.concat([Buffer.from([5, 0, 0, 0]), Buffer.from('world'), rootLength, Buffer.from('Klei.SaveFileRoot'), dimensions, Buffer.alloc(1100 * 1024)]);
  const large = await inspectFile(fixture(dir, 'large-plain.sav', {body}));
  assert.deepEqual(large.dimensions, {width: 1000, height: 800, cells: 800000});
  assert.ok(large.cgm.decompressedBytes > 1024 * 1024);
  const missing = await inspectFile(path.join(dir, 'missing.sav'));
  assert.equal(missing.error, 'ENOENT');
  assert.equal(missing.file, 'missing.sav');
});

test('makes a new local test slot without changing the original payload or reusing a colony ID', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oni-copy-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'save_files'));
  const info = {baseName: '测试', originalSaveName: '测试.sav', isAutoSave: false, colonyGuid: 'original'};
  const body = Buffer.alloc(1050000, 0xab);
  body.write('tail', body.length - 4);
  const source = fixture(dir, '测试.sav', {info, body});
  const before = fs.readFileSync(source);
  const name = 'LilaPerf-Local';
  const dest = path.join(dir, 'save_files', name, name + '.sav');
  copyPerformanceSave(source, name, dir);
  const copy = fs.readFileSync(dest);
  const offset = b => 16 + b.readInt32LE(4);
  const header = b => JSON.parse(b.toString('utf8', 16, offset(b)));
  assert.notEqual(header(copy).colonyGuid, info.colonyGuid);
  assert.deepEqual(header(copy), {...header(before), baseName: name,
    originalSaveName: name + '.sav', colonyGuid: header(copy).colonyGuid});
  assert.deepEqual(copy.subarray(offset(copy)), before.subarray(offset(before)));
  assert.throws(() => copyPerformanceSave(source, name, dir), {code: 'EEXIST'});
  assert.throws(() => copyPerformanceSave(source, 'LilaPerf-../bad', dir));
  fs.mkdirSync(path.join(dir, 'RetiredColonies', 'LilaPerf-Old'), {recursive: true});
  assert.throws(() => copyPerformanceSave(source, 'LilaPerf-Old', dir), /colony_already_exists/);
  const auto = fixture(dir, 'auto.sav', {info: {...info, baseName: 'auto', isAutoSave: true}});
  assert.throws(() => copyPerformanceSave(auto, 'LilaPerf-Auto', dir), /expected_original_manual_save/);
  assert.deepEqual(fs.readFileSync(source), before);
  assert.deepEqual(fs.readFileSync(dest), copy);
});
