// Регрессия голосового звонка: низкая оценка полосы без видео не должна
// включать видеопаузу и уведомления. Сеть подменена, логика Room/Conn настоящая.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Room, turnUrls } from '../web/js/room.js';
import { PAUSE } from '../web/js/adapt.js';

function connection({ cam = false, screen = false } = {}) {
  const state = { mic: true, cam, screen };
  const media = { state: () => ({ ...state }), track: () => null };
  const room = new Room({ identity: { id: 'z' }, media });
  room.phase = 'joined';
  room.members.set('a', { id: 'a' });
  room._syncConns(); // z > a: ждём предложение, не открывая сеть
  const conn = room.conns.get('a');
  clearTimeout(conn.timer);
  const events = [], sent = [], params = [];
  room.addEventListener('vpause', (e) => events.push(e.detail));
  const trs = Array.from({ length: 4 }, (_, i) => ({ mid: String(i), sender: {
    track: null, getParameters: () => ({ encodings: [{}] }),
    setParameters: async (p) => { params.push({ slot: i, ...p }); },
  } }));
  let report = [];
  conn.pc = { connectionState: 'connected', getTransceivers: () => trs,
    getStats: async () => new Map(report.map((s, i) => [s.id || String(i), s])) };
  conn.dc = { readyState: 'open', send: (s) => sent.push(JSON.parse(s)) };
  conn._wireDc(conn.dc);
  const tick = async ({ bwe = 100000, lost = 0, recv = 200, rtt = 0.05 } = {}) => {
    report = [
      { type: 'candidate-pair', nominated: true, state: 'succeeded', availableOutgoingBitrate: bwe, currentRoundTripTime: rtt },
      { type: 'inbound-rtp', kind: 'audio', packetsLost: lost, packetsReceived: recv },
    ];
    await conn.quality();
  };
  const incoming = (msg) => conn.dc.onmessage({ data: JSON.stringify(msg) });
  return { conn, state, events, sent, params, tick, incoming };
}

test('голос без видео: 100 кбит/с не создают ни паузу, ни уведомления', async () => {
  const c = connection();
  for (let i = 0; i < 20; i++) await c.tick({ recv: 200 * (i + 1) });
  assert.equal(c.conn.q, 'good', 'голос идёт без потерь');
  assert.equal(c.conn.adapt.level, 0, 'выключенное видео не адаптируется');
  assert.deepEqual(c.events, [], 'нет уведомлений о выключенном видео');
  assert.ok(!c.sent.some((m) => m.t === 'vpause'), 'нет ложного сигнала собеседнику');
});

test('включённая камера: плохая полоса действительно ставит видео на паузу', async () => {
  const c = connection({ cam: true });
  await c.tick();
  await c.tick();
  assert.equal(c.conn.adapt.level, PAUSE);
  assert.deepEqual(c.events.map((e) => e.on), [true], 'одно уведомление при переходе');
  assert.ok(c.sent.some((m) => m.t === 'vpause' && m.on));
  c.conn.adapt.holdUntil = 0; // выдержка прошла; три хороших замера возвращают видео
  for (let i = 0; i < 3; i++) await c.tick({ bwe: 3000000 });
  assert.deepEqual(c.events.map((e) => e.on), [true, false]);
  assert.equal(c.sent.filter((m) => m.t === 'vpause').at(-1).on, false);
});

test('выключение камеры после паузы очищает паузу без «видео снова идёт»', async () => {
  const c = connection({ cam: true });
  await c.tick();
  c.state.cam = false;
  c.conn.pushTracks();
  assert.equal(c.conn.adapt.level, 0, 'камера снова включится без старой паузы');
  assert.deepEqual(c.events.map((e) => e.on), [true], 'выключение не считается восстановлением видео');
  assert.deepEqual(c.sent.filter((m) => m.t === 'vpause').map((m) => m.on), [true, false]);
  c.state.cam = true;
  c.conn.pushTracks();
  assert.equal(c.params.filter((p) => p.slot === 1).at(-1).encodings[0].active, true);
});

test('экран без камеры подстраивается, но не объявляет паузу камеры', async () => {
  const c = connection({ screen: true });
  await c.tick();
  assert.equal(c.conn.adapt.level, PAUSE, 'показ экрана сохраняет адаптацию');
  assert.ok(c.params.some((p) => p.slot === 2 && p.encodings[0].maxFramerate === 3));
  assert.deepEqual(c.events, []);
  c.state.cam = true;
  c.conn.pushTracks();
  assert.deepEqual(c.events.map((e) => e.on), [true], 'включённая камера честно показывает текущую паузу');
});

test('выключенная камера собеседника сразу снимает старые признаки зависания', () => {
  const c = connection();
  c.incoming({ t: 'state', cam: true, mic: true });
  c.incoming({ t: 'vpause', on: true });
  c.conn.frozen = true;
  c.incoming({ t: 'state', cam: false, mic: true });
  assert.equal(c.conn.frozen, false);
  assert.equal(c.conn.remotePaused, false);
  c.incoming({ t: 'vpause', on: true }); // старая версия собеседника шлёт ложную паузу
  assert.equal(c.conn.remotePaused, false);
});

test('настоящие потери голоса по-прежнему показывают плохую связь', async () => {
  const c = connection();
  await c.tick();
  await c.tick({ lost: 100, recv: 400 });
  assert.equal(c.conn.q, 'bad');
});

test('готовность требует и защищённого соединения, и канала управления', () => {
  const { conn } = connection();
  conn.pc.iceConnectionState = 'connected';
  conn.pc.connectionState = 'connecting';
  assert.equal(conn.ready, false);
  conn.pc.connectionState = 'connected';
  conn.dc.readyState = 'connecting';
  assert.equal(conn.ready, false);
  conn.dc.readyState = 'open';
  assert.equal(conn.ready, true);
  conn.pc.iceConnectionState = 'disconnected';
  assert.equal(conn.ready, false);
});

test('старые и повторные предложения не перезапускают звонок даже через две попытки', async () => {
  const { conn } = connection();
  const accepted = [];
  conn._negotiate = (sid) => accepted.push(sid);
  const send = (sid, started, ts) => conn.room._onSignal({
    type: 'offer', from: conn.id, ts, body: { sid, started, sdp: 'test' },
  });
  await send('third', 300, 300);
  await send('first', 100, 400);
  await send('second', 200, 500);
  await send('third', 300, 600);
  await send('new', 700, 700);
  assert.deepEqual(accepted, ['third', 'new']);
});

test('адрес до предложения сохраняется, чужой сеанс не получает его', async () => {
  const { conn } = connection();
  const c = { candidate: 'candidate:1 1 udp 1 127.0.0.1 2000 typ relay' };
  await conn.onIce({ sid: 'other', c });
  await conn.onIce({ sid: 'next', c });
  assert.equal(conn.pendingIce.length, 0);
  const added = [];
  conn.sid = 'next';
  const pc = conn.pc;
  pc.setRemoteDescription = async (d) => { pc.remoteDescription = d; };
  pc.addIceCandidate = async (addr) => added.push(addr);
  pc.createAnswer = async () => ({ type: 'answer', sdp: '' });
  pc.setLocalDescription = async (d) => { pc.localDescription = d; };
  pc.iceGatheringState = 'complete';
  for (const t of pc.getTransceivers()) t.sender.replaceTrack = async () => {};
  conn._sendDescription = async () => {};
  await conn._answer(pc, conn.sid, 'test');
  assert.deepEqual(added, [c]);
  assert.ok(conn.info.remote.has('relay'));
  assert.ok(!conn.earlyIce.has('next') && conn.earlyIce.has('other'));
});

test('обрыв обеих дорожек запускает одну попытку, выключенная камера и идущий звук её не запускают', async () => {
  const { conn, incoming, tick } = connection();
  let retries = 0;
  conn.retry = () => { retries++; };
  incoming({ t: 'state', mic: true, cam: false });
  for (let i = 0; i < 6; i++) await tick();
  incoming({ t: 'state', mic: true, cam: true });
  for (let i = 1; i <= 6; i++) await tick({ recv: i * 200 });
  assert.equal(retries, 0);
  for (let i = 0; i < 6; i++) await tick({ recv: 1200 });
  assert.equal(retries, 1);
});

test('адреса TURN с явным транспортом сохраняются, обязательный режим исключает прямое соединение', () => {
  const { room } = connection().conn;
  const urls = ['turn:example.org:3478', 'turn:b.org?transport=udp', 'turns:c.org:443'];
  assert.deepEqual(turnUrls(urls), [...urls, 'turn:example.org:3478?transport=tcp']);
  room.relayOnly = true;
  assert.equal(room.iceConfig().iceTransportPolicy, 'relay');
  assert.deepEqual(room.iceConfig().iceServers, []);
  room.turn = { urls, username: 'test', credential: 'test' };
  assert.deepEqual(room.iceConfig().iceServers.map((s) => s.urls), [turnUrls(urls)]);
});
