// 只运行已经核实、暂停的本地测试副本。不会选档、切档或对游戏内弹窗作决定。
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { setTimeout as wait } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const [name, length = '60', speed = '3'] = process.argv.slice(2);
assert.match(name ?? '', /^LilaPerf-[A-Za-z0-9-]{1,48}$/, '只接受 LilaPerf- 开头的独立测试副本');
const seconds = Number(length), level = Number(speed);
assert.ok(Number.isInteger(seconds) && seconds >= 5 && seconds <= 180 && [1, 2, 3].includes(level));
const client = new Client({name:'lila-oni-performance',version:'0.1.0'});
const token = (await readFile(process.env.LOCALAPPDATA + '/Lila.OniMcp/control.txt','utf8')).trim();
const transport = new StreamableHTTPClientTransport(new URL('http://127.0.0.1:18741/mcp/'), {
  requestInit: {headers:{'X-ONI-Control':token},redirect:'error'},
});

async function call(tool, args = {}) {
  const r = await client.callTool({name:tool,arguments:args});
  if (r.isError) throw Error(JSON.stringify(r.structuredContent ?? r.content));
  return r.structuredContent;
}

async function query(...groups) {
  const data = await call('oni_query',{queries:groups.map(group => ({group}))});
  assert.equal(data.ok,true);
  return data.results.map(entry => entry.data);
}

async function execute(...actions) {
  const reply = await call('oni_execute',{requestId:randomUUID(),actions});
  assert.equal(reply.results.length,actions.length);
  return reply.results.map(row => {
    assert.ok(row.result && !row.error,JSON.stringify(row.error));
    return row.result;
  });
}

const id = 'perf-' + randomUUID();
let start, session, saveId, registered = false, interrupted = false;
for (const signal of ['SIGINT','SIGTERM']) process.on(signal, () => { interrupted = true; });
const setSpeed = value => ({action:'speed',args:{level:value}});
function checkIdentity(difficulty) {
  assert.equal(difficulty.colony,name);
  assert.equal(difficulty.session,session);
  assert.equal(difficulty.saveId,saveId);
}

async function finish() {
  let paused, lastError;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const [identity] = await query('difficulty');
      checkIdentity(identity);
      await call('oni_pause');
      await wait(800);
      const [state, same] = await query('status','difficulty');
      checkIdentity(same);
      if (state.paused) {
        paused = state;
        break;
      }
    } catch (error) {
      lastError = error;
      await wait(500);
    }
  }
  if (!paused) throw new Error('未能确认指定测试副本已暂停，请立即核对游戏状态', {cause:lastError});
  if (registered) await call('oni_unwatch',{id});
  assert.equal((await call('oni_watches')).watches.some(w => w.spec.id === id),false);
  const [restored] = await execute(setSpeed(start.speed));
  assert.equal(restored.speed,start.speed);
  const [verified, identity] = await query('status','difficulty');
  checkIdentity(identity);
  assert.ok(verified.paused && verified.speed === start.speed);
  console.log({paused:verified.paused,restoredSpeed:verified.speed,game:verified.timeSeconds});
}

try {
  await client.connect(transport);
  const [status, difficulty, sandbox, view] = await query('status','difficulty','sandbox','view');
  assert.ok(difficulty.session && difficulty.colony === name);
  session = difficulty.session;
  saveId = difficulty.saveId;
  assert.ok(status.paused && !status.pauseLocked && sandbox.paused && sandbox.world === status.activeWorld);
  assert.ok(status.focused && view.overlay === 'none', '请保持游戏前台并关闭叠层');
  const assist = await call('oni_assist');
  assert.ok(assist.mode === 'standby' && !assist.online && !assist.taskActive && !assist.busy);
  assert.equal((await call('oni_watches')).watches.length,0);
  assert.ok(status.cycleSeconds + seconds < 598,'请缩短时长，避免跨周期触发自动保存');
  start = status;
  console.log({name,cycle:start.cycle,game:start.timeSeconds,dupes:start.duplicants,
    width:start.width,height:start.height,world:start.activeWorld,speed:start.speed,
    sandbox:sandbox.enabled,zoom:view.zoom,overlay:view.overlay,focused:start.focused});
  const target = start.timeSeconds + seconds;
  await call('oni_watch',{id,query:{group:'status'},path:'timeSeconds',op:'gte',value:target,once:true,action:'pause'});
  registered = true;
  assert.ok((await call('oni_watches')).watches.some(w => w.spec.id === id));
  const [before, identity] = await query('status','difficulty');
  checkIdentity(identity);
  assert.ok(!interrupted && before.paused && !before.pauseLocked && before.focused &&
    before.speed === start.speed && before.activeWorld === start.activeWorld);
  const [changed, running] = await execute(setSpeed(level),{action:'resume'});
  assert.equal(changed.speed,level);
  assert.equal(running.paused,false);
  const begin = Date.now();
  for (;;) {
    await wait(1000);
    assert.ok(!interrupted,'已中止采样');
    const [current, identity, camera] = await query('status','difficulty','view');
    checkIdentity(identity);
    assert.equal(current.activeWorld,start.activeWorld);
    assert.equal(current.duplicants,start.duplicants);
    assert.equal(current.speed,level);
    assert.equal(current.focused,start.focused);
    assert.equal(camera.overlay,view.overlay,'测试叠层已改变');
    // 暂停解除后，Unity 仍可能完成最后几步单精度插值。容差远低于一个屏幕像素。
    for (const key of ['x','y','zoom']) {
      assert.ok(Math.abs(camera[key]-view[key]) <= 0.0001,'测试视角已改变 ' + key);
    }
    if (current.paused) {
      assert.ok(current.timeSeconds >= target,'测试提前暂停，保持暂停');
      console.log({simulated:current.timeSeconds-start.timeSeconds,wallIncludingPolling:(Date.now()-begin)/1000});
      break;
    }
    assert.ok(Date.now()-begin < seconds*3000+30000,'超过墙钟上限');
  }
} finally {
  try {
    if (start) await finish();
  } finally { await client.close(); }
}
