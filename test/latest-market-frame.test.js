import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync,readdirSync} from 'node:fs';
import {latestMarketFrameRows} from '../src/index.js';
import worker from '../src/index-v029.js';

test('latest accepted frame follows capture order without scanning the run ledger',async t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const migrations=new URL('../migrations/',import.meta.url);
  for(const name of readdirSync(migrations).filter(n=>n.endsWith('.sql')).sort())
    db.exec(readFileSync(new URL(name,migrations),'utf8'));
  const now=Date.now();
  t.mock.method(Date,'now',()=>now);
  let query;
  const prepare=(sql,args=[])=>({
    bind:(...values)=>prepare(sql,values),
    async first(){
      if(sql.includes('FROM trending_snapshot_frames'))query=sql;
      return db.prepare(sql).get(...args)??null;
    },
    async all(){return {results:db.prepare(sql).all(...args)};}
  });
  const env={DB:{prepare}};
  assert.deepEqual(await latestMarketFrameRows(env),[]);
  const original=query.replace('CROSS JOIN','JOIN');
  const compare=()=>assert.deepEqual(db.prepare(query).get(),db.prepare(original).get());
  compare();
  db.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<11600)
    INSERT INTO watcher_runs(id,run_type,started_at,finished_at,ok)
    SELECT i,'trending:scheduled',${now-100},${now},1 FROM n;
    UPDATE watcher_runs SET ok=0 WHERE id=2;
    UPDATE watcher_runs SET finished_at=NULL WHERE id=3;
    PRAGMA foreign_keys=OFF;`);
  const insert=db.prepare('INSERT INTO trending_snapshot_frames VALUES(?,?,?,?,?)');
  const rows=Array.from({length:101},(_,i)=>({player_id:String(i),adds_1h:1,adds_3h:2}));
  for(const [at,id] of [[50,20000],[40,3],[30,2]])insert.run(at,id,0,'[]','[]');
  db.exec('PRAGMA foreign_keys=ON');
  assert.deepEqual(await latestMarketFrameRows(env),[]);
  compare();
  insert.run(10,11000,0,'[]','[]');
  insert.run(20,100,rows.length,JSON.stringify(rows),'[]');
  assert.throws(()=>insert.run(20,101,0,'[]','[]'),/UNIQUE/);
  const plan=db.prepare('EXPLAIN QUERY PLAN '+query).all().map(r=>r.detail).join(' ');
  assert.match(plan,/SEARCH r USING INTEGER PRIMARY KEY/);
  assert.doesNotMatch(plan,/SCAN r\b|TEMP B-TREE/);
  compare();
  db.exec(`UPDATE watcher_runs SET ok=0 WHERE id BETWEEN 1000 AND 1999;
    INSERT INTO trending_snapshot_frames SELECT id,id,0,'[]','[]' FROM watcher_runs
    WHERE id BETWEEN 1000 AND 1999`);
  compare();
  for(let limit=1;limit<=100;limit++){
    const result=await latestMarketFrameRows(env,limit);
    assert.deepEqual(result.map(r=>r.player_id),rows.slice(0,limit).map(r=>r.player_id));
  }
  const response=await worker.fetch(new Request('https://local.test/companion-feed'),env,{});
  const feed=await response.json();
  assert.equal(feed.gate.market,'PASS');
  assert.equal(feed.market.length,50);
  assert.deepEqual(feed.market,await latestMarketFrameRows(env,50));
});
