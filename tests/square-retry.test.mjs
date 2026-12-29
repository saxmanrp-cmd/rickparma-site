import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { onRequest } from '../functions/api/[[path]].js';

function fixture() {
  const sql = new DatabaseSync(':memory:');
  sql.exec(`CREATE TABLE payment_intents (
    id TEXT PRIMARY KEY, type TEXT, status TEXT, amount_cents INTEGER, currency TEXT,
    title TEXT, description TEXT, reference TEXT, customer_name TEXT, customer_email TEXT,
    customer_phone TEXT, metadata_json TEXT, created_at TEXT, updated_at TEXT,
    origin_app TEXT, fulfillment_status TEXT, provider TEXT, provider_payment_id TEXT,
    provider_order_id TEXT, paid_at TEXT
  ); CREATE TABLE payment_events (
    id TEXT PRIMARY KEY, intent_id TEXT, event_type TEXT, provider TEXT, provider_id TEXT,
    amount_cents INTEGER, payload_json TEXT, created_at TEXT
  );`);
  sql.prepare(`INSERT INTO payment_intents
    (id,type,status,amount_cents,currency,title,description,created_at,metadata_json)
    VALUES ('12345678-1234-4234-8234-123456789abc','test','OPEN',500,'USD','Test','Song','2026-12-28T00:00:00Z','{}')`).run();
  const env = { SQUARE_ACCESS_TOKEN:'test', SQUARE_LOCATION_ID:'location-1', SQUARE_ENV:'sandbox',
    PAYMENT_DB:{ prepare(query){ return {bind(...values){ const statement=sql.prepare(query); return {
      async run(){return statement.run(...values);}, async first(){return statement.get(...values);}
    }; }}; }} };
  const pay = sourceId => onRequest({env, request:new Request('https://rickparma.com/api/square/pay',
    {method:'POST',body:JSON.stringify({intentId:'12345678-1234-4234-8234-123456789abc',sourceId})})});
  return {sql,env,pay};
}

test('new payment tokens get distinct Square keys while a repeated token keeps its key', async () => {
  const {sql,pay}=fixture();
  const keys=[];
  const originalFetch=globalThis.fetch;
  globalThis.fetch=async (url,options={}) => {
    if(options.method === 'POST') {
      keys.push(JSON.parse(options.body).idempotency_key);
      return Response.json({errors:[{detail:'Declined'}]},{status:400});
    }
    return Response.json({payments:[]});
  };
  try {
    assert.equal((await pay('first-token')).status,400);
    assert.equal((await pay('first-token')).status,400);
    assert.equal((await pay('second-token')).status,400);
    assert.equal(keys[0],keys[1]);
    assert.notEqual(keys[0],keys[2]);
    assert.ok(keys.every(key => key.length <= 45));
  } finally {globalThis.fetch=originalFetch;sql.close();}
});

test('a completed Square payment for the open intent is reconciled before another charge', async () => {
  const {sql,pay}=fixture();
  let posts=0;
  const originalFetch=globalThis.fetch;
  globalThis.fetch=async (_url,options={}) => {
    if(options.method === 'POST') { posts++; throw new Error('Duplicate charge'); }
    return Response.json({payments:[{id:'payment-1',reference_id:'12345678-1234-4234-8234-123456789abc',location_id:'location-1',
      total_money:{amount:500,currency:'USD'},status:'COMPLETED'}]});
  };
  try {
    const result=await pay('new-token');
    assert.equal(result.status,200);
    assert.equal((await result.json()).alreadyPaid,true);
    assert.equal(posts,0);
    assert.equal(sql.prepare(`SELECT status FROM payment_intents WHERE id='12345678-1234-4234-8234-123456789abc'`).get().status,'PAID');
  } finally {globalThis.fetch=originalFetch;sql.close();}
});

test('uncertain earlier payment blocks a new charge', async () => {
  const {sql,pay}=fixture();
  let posts=0;
  const originalFetch=globalThis.fetch;
  globalThis.fetch=async (_url,options={}) => {
    if(options.method === 'POST') posts++;
    return Response.json({payments:[{id:'pending-1',reference_id:'12345678-1234-4234-8234-123456789abc',location_id:'location-1',
      total_money:{amount:500,currency:'USD'},status:'PENDING'}]});
  };
  try {
    assert.equal((await pay('new-token')).status,409);
    assert.equal(posts,0);
  } finally {globalThis.fetch=originalFetch;sql.close();}
});
