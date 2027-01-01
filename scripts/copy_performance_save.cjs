#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { readHeader } = require('./inspect_performance_saves.cjs');

// 游戏关闭时使用。每次新建独立本地槽位，不根据“最新存档”推断输入。
function copyPerformanceSave(source, name, dataRoot) {
  if (!dataRoot || !source || !/^LilaPerf-[a-zA-Z0-9-]{1,48}$/.test(name ?? '')) {
    throw Error('expected_manual_save_test_name_and_data_root');
  }
  const parent = path.join(dataRoot, 'save_files');
  const dir = path.join(parent, name);
  if (!fs.lstatSync(parent).isDirectory()) throw Error('expected_local_save_directory');
  if (fs.existsSync(path.join(dataRoot, 'RetiredColonies', name))) throw Error('colony_already_exists');
  const input = fs.openSync(source, 'r');
  try {
    const stat = fs.fstatSync(input);
    if (!stat.isFile()) throw Error('not_a_regular_file');
    const { raw, info, directoryStart } = readHeader(input, stat.size);
    if (info.saveMajorVersion !== 7 || info.isAutoSave !== false || !info.colonyGuid ||
        !info.baseName || path.basename(source) !== info.baseName + '.sav' || directoryStart + 4 >= stat.size) {
      throw Error('expected_original_manual_save');
    }
    const header = Buffer.from(JSON.stringify({
      ...info, baseName: name, originalSaveName: name + '.sav', colonyGuid: randomUUID(),
    }));
    if (header.length > 1024 * 1024) throw Error('invalid_header_length');
    raw.writeInt32LE(header.length, 4);
    fs.mkdirSync(dir); // Existing directories fail, even if they appear empty.
    const dest = path.join(dir, name + '.sav');
    // A short read or a full disk must not leave a loadable, incomplete .sav.
    const pending = dest + '.partial';
    const output = fs.openSync(pending, 'wx');
    try {
      fs.writeFileSync(output, Buffer.concat([raw, header]));
      const bytes = Buffer.alloc(1024 * 1024);
      for (let pos = directoryStart; pos < stat.size;) {
        const n = fs.readSync(input, bytes, 0, Math.min(bytes.length, stat.size - pos), pos);
        if (!n) throw Error('truncated_save');
        fs.writeFileSync(output, bytes.subarray(0, n));
        pos += n;
      }
      const after = fs.fstatSync(input);
      if (after.size !== stat.size || after.mtimeMs !== stat.mtimeMs ||
          fs.fstatSync(output).size !== raw.length + header.length + stat.size - directoryStart) {
        throw Error('save_changed_during_copy');
      }
    } finally { fs.closeSync(output); }
    // Publish only after closing. An existing file always wins the race.
    try { fs.copyFileSync(pending, dest, fs.constants.COPYFILE_EXCL); }
    finally { fs.unlinkSync(pending); }
  } finally { fs.closeSync(input); }
}

if (require.main === module) {
  const [source, name, root] = process.argv.slice(2);
  try {
    copyPerformanceSave(source, name, root);
    console.log('Created save_files/' + name + '/' + name + '.sav');
  } catch (error) {
    console.error(error.code || error.message);
    process.exitCode = 1;
  }
}

module.exports = { copyPerformanceSave };
