// node test/summarize.mjs <*_frames.csv> [预热秒数] [最多统计秒数]
import { readFileSync, existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

function rows(text, required) {
  const [header, ...lines] = text.trim().split(/\r?\n/);
  const keys = header.split(',');
  if (new Set(keys).size !== keys.length || required.some(key => !keys.includes(key))) throw Error('探针表头不完整');
  return lines.map(line => {
    const values = line.split(',');
    if (values.length !== keys.length) throw Error('探针行的列数不匹配');
    return Object.fromEntries(keys.map((key,i) => {
      if (!values[i].trim() || (key !== 'method' && !Number.isFinite(Number(values[i])))) throw Error('探针字段无效');
      return [key,key === 'method' ? values[i] : Number(values[i])];
    }));
  });
}

// 用连续的帧间隔计算吞吐，避免逐帧 FPS 取算术平均造成偏差。
const round = value => Math.round(value*1000)/1000;
export function summarize(frames, times = '', warmup = 5, limit = Infinity) {
  if (!(warmup >= 0 && limit > 0)) throw Error('无效的采样时长');
  const batches = new Map();
  for (const row of times ? rows(times,['endFrame','method','calls','totalMs']) : []) {
    if (row.calls <= 0 || row.totalMs < 0) throw Error('无效的方法计时');
    if (!batches.has(row.endFrame)) batches.set(row.endFrame,[]);
    batches.get(row.endFrame).push(row);
  }
  const series = rows(frames,['frame','ms','scale','focused','world','width','height','gameSeconds','gc0']);
  if (series.some(row => row.ms < 0)) throw Error('无效的帧耗时');
  const results = [];
  for (let begin = 0, end; begin < series.length; begin = end) {
    const first = series[begin];
    end = begin + 1;
    while (end < series.length && ['scale','focused','world','width','height'].every(k => first[k] === series[end][k])
      && series[end].frame === series[end-1].frame + 1) end++;
    // 首帧没有同窗口的时钟基线。预热之后保留慢帧、GC 和模拟阻塞。
    let start = begin+1;
    for (let skipped = 0; start < end && skipped < warmup*1000; start++) skipped += series[start].ms;
    let stop = start, wall = 0;
    while (stop < end && wall < limit*1000) wall += series[stop++].ms;
    if (stop <= start || wall <= 0) continue;
    const sample = series.slice(start,stop);
    const sorted = sample.map(s => s.ms).sort((a,b) => a-b);
    const previous = series[start-1], last = series[stop-1];
    const n = sorted.length;
    let prior, timed = 0;
    const totals = new Map();
    for (const [frame,entries] of batches) {
      if (frame > last.frame) break;
      if (prior >= previous.frame) {
        timed += frame-prior;
        for (const row of entries) {
          const t = totals.get(row.method) ?? {calls:0,ms:0};
          t.ms += row.totalMs;
          t.calls += row.calls;
          totals.set(row.method,t);
        }
      }
      prior = frame;
    }
    const methods = [...totals].sort((a,b) => b[1].ms-a[1].ms)
      .map(([name,t]) => ({name,perFrame:round(t.ms/timed),calls:t.calls,perCall:round(t.ms/t.calls)}));
    const sum = key => sample.reduce((total,row) => total + row[key],0);
    const distinct = key => [...new Set(sample.map(row => row[key]))].sort((a,b) => a-b);
    const clocks = first.delta === undefined ? {} : {
      deltaSum:round(sum('delta')),fixedSteps:distinct('fixedStep'),maximums:distinct('maximum'),
      ...(!times ? {} : {subTicks:sum('subTicks'),positive:sum('positive'),zero:sum('zero')}),
    };
    results.push({scale:first.scale,focused:first.focused,world:first.world,width:first.width,height:first.height,
      dupes:first.dupes,brains:first.brains,pickups:first.pickups,buildings:first.buildings,
      firstFrame:series[start].frame,lastFrame:last.frame,frames:n,wall:round(wall/1000),fps:round(n*1000/wall),
      mean:round(wall/n),p50:sorted[Math.ceil(n*0.5)-1],p95:sorted[Math.ceil(n*0.95)-1],p99:sorted[Math.ceil(n*0.99)-1],
      peak:sorted.at(-1),over50ms:sorted.filter(value => value > 50).length,
      simulated:round(last.gameSeconds-previous.gameSeconds),simPerSecond:round((last.gameSeconds-previous.gameSeconds)*1000/wall),
      gc:last.gc0-previous.gc0,...clocks,timed,methods});
  }
  return results;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [file,warmup,limit] = process.argv.slice(2);
  if (!file?.endsWith('_frames.csv')) throw Error('请提供探针生成的 *_frames.csv');
  const methods = file.replace(/_frames\.csv$/,'_methods.csv');
  const results = summarize(readFileSync(file,'utf8'),existsSync(methods) ? readFileSync(methods,'utf8') : '',
    Number(warmup ?? 5),Number(limit ?? Infinity));
  console.log(JSON.stringify(results,null,2));
}
