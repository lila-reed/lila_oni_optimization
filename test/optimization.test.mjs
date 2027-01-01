import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { summarize } from './summarize.mjs';

const header = 'frame,ms,scale,gameSeconds,gc0,focused,world,width,height,dupes,brains,pickups,buildings,delta,maximum,fixedStep,subTicks,positive,zero';
function frame(n, ms, game, scale = 3, focus = 1, world = 0) {
  return [n, ms, scale, game, n > 4 ? 1 : 0, focus, world, 100, 100, 2, 3, 4, 5,
    scale ? 0.1 : 0, 0.1, 0.02, scale ? 6 : 0, scale && n % 2 === 0 ? 1 : 0, scale ? 0 : 1].join(',');
}

test('performance summary retains long frames, uses total wall time, and excludes warmup', () => {
  const input = [header,frame(1,6000,0),frame(2,1000,0.1),frame(3,100,0.2),
    frame(4,50,0.3),frame(5,450,0.4),frame(6,1000,0.5)].join('\n');
  const methods = ['endFrame,method,calls,totalMs','2,Test,3,999','4,Test,2,10','5,Test,1,5','6,Test,1,999'].join('\n');
  const [s] = summarize(input,methods,1,0.5);
  assert.equal(s.frames,3);
  assert.equal(s.fps,5);
  assert.equal(s.simPerSecond,0.5);
  assert.equal(s.deltaSum,0.3);
  assert.equal(s.subTicks,18);
  assert.equal(s.positive,1);
  assert.equal(s.gc,1);
  assert.equal(s.p95,450);
  assert.equal(s.p50,100);
  assert.equal(s.over50ms,2);
  assert.deepEqual(s.methods,[{name:'Test',perFrame:5,calls:3,perCall:5}]);
});

test('separates clocks at pause, focus, world and frame discontinuities', () => {
  const groups = [[1,3,1,0],[3,0,1,0],[5,0,0,0],[7,0,0,1],[11,0,0,1]];
  const input = [header,...groups.flatMap(([n,s,f,w]) => [frame(n,10,0,s,f,w),frame(n+1,10,0,s,f,w)])];
  const result = summarize(input.join('\r\n'),'',0);
  assert.deepEqual(result.map(s => [s.firstFrame,s.scale,s.focused,s.world]),
    groups.map(([n,...group]) => [n+1,...group]));
  assert.ok(result.every(s => s.frames === 1 && !s.simPerSecond && s.positive === undefined));
});

test('rejects partial data or negative durations', () => {
  assert.throws(() => summarize('frame\n1'));
  assert.throws(() => summarize(header + '\n1,2,3'));
  assert.throws(() => summarize(header + '\n' + frame(2,'NaN',0)));
  assert.throws(() => summarize(header + '\n' + frame(2,-1,0)));
  assert.throws(() => summarize(header,'',0,0));
});

const fixture = join(import.meta.dirname,'checks/bin/Release/net10.0/fixture.dll');
test('optimization safeguards and original game IL', {
  skip: existsSync(fixture) ? false : '未构建本地游戏程序集夹具，详见 doc/optimization.md',
}, () => {
  assert.match(execFileSync('dotnet',[fixture], {encoding:'utf8',windowsHide:true,timeout:15000}),
    /Optimization checks passed/);
});
