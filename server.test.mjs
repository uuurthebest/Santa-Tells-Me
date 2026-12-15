import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { handler } from './server.mjs';
import { connectPool, initialize, openStore } from './store.mjs';

const origin = 'https://santa.example';
const testUrl = process.env.TEST_DATABASE_URL;
const open = () => connectPool(testUrl, {local: process.env.TEST_DATABASE_LOCAL === '1'});
const skip = testUrl ? false : 'Set TEST_DATABASE_URL to a disposable PostgreSQL database.';

function client(dispatch) {
  const cookies = new Map();
  const sessions = new Map();
  return async (url, {data, cookie, useSavedParticipant = false, requestOrigin = origin} = {}) => {
    const request = Readable.from(data === undefined ? [] : [Buffer.from(JSON.stringify(data))]);
    const eventId = url.split('/')[2];
    Object.assign(request,{url,method:data === undefined ? 'GET' : 'POST',headers:{
      'x-santa-participant': useSavedParticipant ? '1' : undefined,
      authorization: sessions.has(eventId) ? 'Bearer ' + sessions.get(eventId) : undefined,
      origin:requestOrigin, host:'santa.example','content-type':'application/json',
      cookie:cookie ?? [...cookies.values()].filter(record => url.startsWith(record.path + '/')).map(record => record.value).join('; ')
    }});
    let status, body;
    const headers = {};
    const response = {
      setHeader: (name,value) => { headers[name.toLowerCase()] = value; },
      writeHead: (code, values) => {
        status = code;
        for (const [name,value] of Object.entries(values)) headers[name.toLowerCase()] = value;
      },
      end: value => { body = headers['content-type'].startsWith('application/json') ? JSON.parse(value) : value; }
    };
    await dispatch(request,response);
    if (headers['set-cookie']) {
      const [value, path] = headers['set-cookie'].split('; ');
      cookies.set(path + '/' + value.split('=')[0],{path:path.slice(5),value});
      assert.match(headers['set-cookie'], /HttpOnly; SameSite=Strict; Secure/);
    }
    if (body?.session) sessions.set(eventId,body.session);
    return {status,body,headers};
  };
}

function settings(name) {
  const now = new Date();
  const year = now.getUTCFullYear() + 1;
  return {name,budget:'around ¥300',deadline:new Date(Date.UTC(year,11,24)).toISOString(),exchange:year + '-12-26'};
}

function eventApi(id) {
  return action => '/e/' + id + '/api/' + action;
}

test('five separate participants, role isolation, and results through reopen and fresh devices', {skip}, async () => {
  let pool = open();
  await initialize(pool);
  let store = openStore(pool);
  let dispatch = handler(store,{origin,secure:true});
  const connect = () => client((...args) => dispatch(...args));
  try {
    const organizer = connect(), stranger = connect(), organizerPhone = connect();
    const names = ['小雨','李明','Emma','James','Zoë'];
    const wishes = names.map((name,index) => ({name,wish:'PRIVATE_WISH_' + index,note:index === 3 ? 'Linen' : ''}));
    const replies = await organizer('/api/events',{data:settings('Christmas Club')});
    assert.equal(replies.status,201);
    const {eventId,access:managerLink} = replies.body;
    const URL = eventApi(eventId);
    const code = (await organizer(URL('organizer'))).body.inviteCode;
    assert.equal((await organizerPhone(URL('access'),{data:{role:'manager',access:managerLink}})).status,200);
    assert.equal((await stranger(URL('state'))).body.roster,undefined);
    assert.equal((await stranger(URL('draw'),{data:{}})).status,403);
    assert.equal((await organizer(URL('draw'),{data:{}})).status,409);
    assert.equal((await organizer(URL('close'),{data:{},requestOrigin:'https://other.example'})).status,403);
    const found = await stranger('/api/invitation',{data:{code:code.toLowerCase().match(/.{4}/g).join('-')}});
    assert.equal(found.body.event.id,eventId);
    assert.equal(found.body.event.inviteCode,undefined);
    assert.equal((await stranger(URL('join'),{data:wishes[0]})).status,403);
    assert.equal((await stranger('/api/invitation',{data:{code:'invalid'}})).status,404);
    const people = [organizer,...names.slice(1).map(connect)];
    const credentials = [];
    const legacyCookies = [];
    const savedCookies = [];
    for (const [index,person] of people.entries()) {
      const joined = await person(URL('join'),{data:{...wishes[index],code}});
      assert.equal(joined.status,201);
      credentials.push(joined.body.access);
      savedCookies.push(joined.headers['set-cookie'].split(';')[0]);
      legacyCookies.push('santa_person=' + joined.body.session);
      assert.equal((await person(URL('state'))).body.me.name,names[index]);
    }
    assert.equal((await organizer(URL('join'),{data:wishes[0]})).status,409);
    assert.equal((await stranger(URL('state'),{cookie:legacyCookies[0]})).body.me,null);
    assert.equal((await stranger(URL('edit'),{cookie:legacyCookies[0],data:wishes[1]})).status,403);
    assert.equal((await organizerPhone(URL('edit'),{data:{...wishes[1],code}})).status,403);
    assert.equal((await people[1](URL('state'))).body.me.wish,wishes[1].wish);
    assert.doesNotMatch(JSON.stringify((await people[1](URL('state'))).body),new RegExp(wishes[0].wish));
    assert.equal((await people[1](URL('edit'),{data:{...wishes[1],note:'Blue'}})).status,200);
    assert.equal((await organizer(URL('settings'),{data:settings('December Club')})).status,200);
    const managed = await organizerPhone(URL('state'));
    assert.equal(managed.body.manager,true);
    assert.equal(managed.body.me,null);
    const summary = await organizerPhone(URL('organizer'));
    assert.equal(summary.status,200);
    assert.equal(summary.body.name,'December Club');
    assert.deepEqual(Object.keys(summary.body).sort(),['budget','closed','deadline','drawn','exchange_date','id','inviteCode','name']);
    assert.equal((await people[1](URL('organizer'))).status,403);
    assert.equal((await stranger(URL('organizer'))).status,403);
    assert.deepEqual(managed.body.roster.map(person=>person.name),names);
    assert.ok(managed.body.roster.every(person=>person.submitted === 1));
    assert.doesNotMatch(JSON.stringify(managed.body),/PRIVATE_WISH|Linen|Blue|recipient/);
    assert.equal((await organizerPhone(URL('reveal'),{data:{id:managed.body.roster[0].id}})).status,403);
    assert.equal((await organizerPhone(URL('result'))).status,403);
    assert.equal((await organizerPhone(URL('access'),{data:{role:'person',access:managerLink}})).status,403);
    assert.equal((await people[2](URL('access'),{data:{role:'manager',access:credentials[2]}})).status,403);

    assert.equal((await organizer(URL('close'),{data:{}})).status,200);
    assert.equal((await stranger(URL('join'),{data:wishes[1]})).status,409);
    const draw = await Promise.all([organizer,organizerPhone].map(person=>person(URL('draw'),{data:{}})));
    assert.deepEqual(draw.map(item=>item.status).sort(),[200,409]);
    assert.deepEqual(draw.find(item=>item.status === 200).body,{});
    assert.equal((await organizer(URL('edit'),{data:wishes[0]})).status,409);
    assert.equal((await organizer(URL('remove'),{data:{id:managed.body.roster[0].id}})).status,409);
    assert.equal((await organizerPhone(URL('result'))).status,403);

    assert.equal((await stranger(URL('participant'))).status,403);
    assert.equal((await organizerPhone(URL('participant'),{useSavedParticipant:true})).status,403);
    const received = await Promise.all(people.map(async (person,index) => {
      const returningBrowser = connect();
      const remembered = {cookie:savedCookies[index],useSavedParticipant:true};
      assert.equal((await returningBrowser(URL('state'),{cookie:savedCookies[index]})).body.me,null);
      const listing = await returningBrowser(URL('participant'),remembered);
      assert.equal(listing.status,200);
      assert.equal(listing.body.id,eventId);
      assert.equal(listing.body.drawn,true);
      assert.equal(listing.body.wish,undefined);
      assert.equal((await returningBrowser(URL('state'),remembered)).body.me.name,names[index]);
      assert.equal((await returningBrowser(URL('result'),remembered)).status,409);
      const match = await returningBrowser(URL('reveal'),{
        ...remembered, data:{id:managed.body.roster[(index+1)%5].id}
      });
      assert.equal(match.status,200);
      assert.notEqual(match.body.name,names[index]);
      const recipient = names.indexOf(match.body.name);
      assert.equal(match.body.wish,wishes[recipient].wish);
      assert.equal(match.body.note,recipient === 1 ? 'Blue' : wishes[recipient].note);
      assert.deepEqual(Object.keys(match.body).sort(),['name','note','wish']);
      assert.deepEqual((await person(URL('reveal'),{data:{}})).body,match.body);
      return match.body;
    }));
    assert.deepEqual(received.map(match=>match.name).sort(),names.slice().sort());

    await store.close();
    pool = open();
    await initialize(pool);
    store = openStore(pool);
    dispatch = handler(store,{origin,secure:true});
    assert.equal((await stranger(URL('result'),{cookie:savedCookies[1]})).status,403);
    for (const [index,person] of people.entries()) {
      assert.deepEqual((await person(URL('result'))).body,received[index]);
      const remembered = {cookie:savedCookies[index],useSavedParticipant:true};
      assert.deepEqual((await connect()(URL('result'),remembered)).body,received[index]);
      const phone = connect();
      assert.equal((await phone(URL('access'),{data:{role:'person',access:credentials[index]}})).status,200);
      assert.deepEqual((await phone(URL('result'))).body,received[index]);
    }

    const other = await organizer('/api/events',{data:settings('Separate party')});
    const otherURL = eventApi(other.body.eventId);
    assert.equal((await stranger(otherURL('access'),{data:{role:'person',access:credentials[0]}})).status,403);
    assert.equal((await organizerPhone(otherURL('settings'),{data:settings('Wrong event')})).status,403);
    assert.equal((await organizer(otherURL('result'))).status,403);
    const guest = connect();
    assert.equal((await guest(otherURL('join'),{data:{...wishes[1],code}})).status,403);
    const otherCode = (await organizer(otherURL('organizer'))).body.inviteCode;
    const joined = await guest(otherURL('join'),{data:{...wishes[1],code:otherCode}});
    assert.equal(joined.status,201);
    const guestId = (await organizer(otherURL('state'))).body.roster[0].id;
    assert.equal((await organizer(otherURL('remove'),{data:{id:guestId}})).status,200);
    assert.equal((await guest(otherURL('result'))).status,403);
    assert.equal((await guest(otherURL('access'),{data:{role:'person',access:joined.body.access}})).status,403);
    assert.equal((await organizer(URL('state'))).body.event.exchange_date.endsWith('-12-26'),true);
  } finally {
    await store.close();
  }
});

test('exactly two participants swap gifts and a deadline blocks further joins', {skip}, async () => {
  const pool = open();
  await initialize(pool);
  const store = openStore(pool);
  const dispatch = handler(store,{origin,secure:true});
  const admin = client(dispatch), a = client(dispatch), b = client(dispatch);
  try {
    const {body:{eventId}} = await admin('/api/events',{data:settings('Pair')});
    const URL = eventApi(eventId);
    const code = (await admin(URL('organizer'))).body.inviteCode;
    await a(URL('join'),{data:{name:'小雪',wish:'Scarf',code}});
    await b(URL('join'),{data:{name:'Luke',wish:'Mittens',code}});
    const past = {...settings('Pair'),deadline:new Date(0).toISOString()};
    assert.equal((await admin(URL('settings'),{data:past})).status,200);
    assert.equal((await client(dispatch)(URL('join'),{data:{name:'Third',wish:'Book'}})).status,409);
    assert.equal((await admin(URL('draw'),{data:{}})).status,200);
    assert.equal((await a(URL('reveal'),{data:{}})).body.name,'Luke');
    assert.equal((await b(URL('reveal'),{data:{}})).body.name,'小雪');
  } finally {
    await store.close();
  }
});
