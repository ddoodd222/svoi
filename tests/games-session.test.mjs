// Сообщения между настоящими Games: порядок доставки контролируется тестом.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Games } from '../web/js/games/session.js';

function table(t) {
  const queue = [], sent = [], rooms = new Map(), games = new Map();
  for (const id of ['a', 'b', 'c']) {
    const room = new EventTarget();
    Object.assign(room, { me: { id }, members: new Map(['a', 'b', 'c'].map((p) => [p, { id: p, name: p }])),
      conns: new Map(['a', 'b', 'c'].map((p) => [p, { state: 'connected' }])),
      sendGame(to, msg) { const m = { from: id, to, msg: structuredClone(msg) }; queue.push(m); sent.push(m); },
      broadcastGame(msg) { for (const to of rooms.keys()) if (to !== id) this.sendGame(to, msg); },
    });
    rooms.set(id, room);
    games.set(id, new Games(room));
  }
  const flush = () => {
    let n = 0;
    while (queue.length) {
      assert.ok(++n < 100, 'обмен сообщениями не зациклился');
      const { from, to, msg } = queue.shift();
      rooms.get(to).dispatchEvent(new CustomEvent('game', { detail: { from, msg } }));
    }
  };
  const [host, guest, third] = games.values();
  t.after(() => { for (const g of games.values()) g.dispose(); });
  host.create('eights'); flush(); guest.accept(); flush(); host.start(); flush();
  return { host, guest, third, flush, sent, rooms };
}

test('запоздавший ход не меняет расклад, игрок получает актуальное состояние', (t) => {
  const { host, guest, flush } = table(t);
  host.state.turn = 'b'; host._push(); flush();
  const oldSeq = guest.viewSeq;
  host._push(); flush();
  const before = JSON.stringify(host.state);
  host._onMsg('b', { op: 'move', gid: host.lobby.gid, seq: oldSeq, move: 'dr' });
  flush();
  assert.equal(JSON.stringify(host.state), before);
  assert.equal(guest.viewSeq, host.seq);
});

test('ход несёт номер увиденного расклада и применяется ровно один раз', (t) => {
  const { host, guest, flush, sent } = table(t);
  host.state.turn = 'b'; host._push(); flush();
  const seq = guest.viewSeq;
  const size = guest.view.hand.length;
  guest.move({ type: 'draw' });
  const msg = sent.findLast((m) => m.msg.op === 'move').msg;
  assert.equal(msg.seq, seq);
  flush();
  assert.equal(guest.view.hand.length, size + 1);
  assert.equal(guest.pending, false);
  const before = JSON.stringify(host.state);
  host._onMsg('b', msg); flush();
  assert.equal(JSON.stringify(host.state), before);
});

test('ход из прошлой партии не применяется к новой раздаче за тем же столом', (t) => {
  const { host, guest, flush } = table(t);
  const old = { op: 'move', gid: host.lobby.gid, seq: guest.viewSeq, move: 'dr' };
  host.state.phase = 'over'; host._push(); flush();
  host.rematch();
  host.state.turn = 'b'; host._push(); flush();
  const before = JSON.stringify(host.state);
  host._onMsg('b', old); flush();
  assert.equal(JSON.stringify(host.state), before);
  assert.equal(guest.viewSeq, host.seq);
});

test('игрок из старой версии без номера расклада по-прежнему может ходить', (t) => {
  const { host, guest, flush } = table(t);
  host.state.turn = 'b'; host._push(); flush();
  const size = guest.view.hand.length;
  host._onMsg('b', { op: 'move', gid: host.lobby.gid, move: 'dr' }); flush();
  assert.equal(guest.view.hand.length, size + 1);
});

test('повторное нажатие «Ещё раз» не перезапускает уже начатую партию', (t) => {
  const { host, flush } = table(t);
  host.state.phase = 'over'; host._push(); flush();
  host.rematch(); flush();
  const state = host.state, seq = host.seq;
  host.rematch(); flush();
  assert.equal(host.state, state);
  assert.equal(host.seq, seq);
});

test('запрос к старому столу получает ответ, даже если ведущий создал новый', (t) => {
  const { host, guest, flush, sent } = table(t);
  const gid = host.lobby.gid;
  host.leave(); flush();
  host.create('durak'); flush();
  sent.length = 0;
  host._onMsg('b', { op: 'join', gid }); flush();
  assert.ok(sent.some((m) => m.to === 'b' && m.msg.gid === gid && m.msg.op === 'end'));
  assert.equal(guest.lobby, null);
});

test('таймер ожидания старого хода не вмешивается в следующий стол', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { guest } = table(t);
  guest.move({ type: 'draw' });
  guest.leave();
  guest.create('durak');
  let changes = 0;
  guest.addEventListener('change', () => changes++);
  t.mock.timers.tick(5000);
  assert.equal(changes, 0);
});

test('вход за стол подтверждается только после ответа ведущего', (t) => {
  const { host, guest, third, flush } = table(t);
  host.leave(); flush();
  host.create('durak'); flush();
  third.accept(); // join ещё в очереди
  assert.equal(third.lobby.confirmed, false);
  flush();
  assert.equal(third.lobby.confirmed, true);
  assert.equal(host.lobby.players.includes(third.me), true);
});

test('неизвестные игры не создают сломанный стол', (t) => {
  const { host, flush } = table(t);
  host.leave(); flush();
  for (const kind of ['constructor', '__proto__', 'not-a-game']) {
    host.create(kind);
    assert.equal(host.lobby, null, kind);
  }
});

test('приглашение с неизвестной игрой или лишними игроками игнорируется', (t) => {
  const { host, guest, flush } = table(t);
  host.leave(); flush();
  for (const kind of ['constructor', '__proto__', 'not-a-game']) {
    guest._onMsg('a', { op: 'invite', gid: 'bad-table', host: 'a', kind, players: ['a'] });
    assert.equal(guest.invite, null);
  }
  guest._onMsg('a', { op: 'invite', gid: 'bad-table', host: 'a', kind: 'durak', players: ['a', 'b', 'c', 'd', 'e', 'f', 'g'] });
  assert.equal(guest.invite, null);
});
