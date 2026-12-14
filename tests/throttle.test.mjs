// Звонок через системные настройки хозяина и без прокси у гостя.
// Аргумент — адрес сайта (по умолчанию локальная копия с новым кодом).
// SVOI_DROP=answer или offer теряет первое сообщение после допуска.
// SVOI_TURN_PORT — порт локального тестового TURN с TCP, без UDP.
// SVOI_FALLBACK=1 — с этим портом, первая попытка не находит рабочий путь.
// SVOI_HANDOVER=1 — потеря старого пути и события смены сети у обеих сторон.
// SVOI_STALL=1 — звук и камера перестали поступать, канал управления жив.
// Запуск: python3 -m http.server 8799 --directory web, потом node tests/throttle.test.mjs
import puppeteer from 'puppeteer-core';
import assert from 'node:assert/strict';

const URL = process.argv[2] || 'http://localhost:8799/';
const CHROME = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const drop = process.env.SVOI_DROP;
const port = Number(process.env.SVOI_TURN_PORT);
const fallback = process.env.SVOI_FALLBACK === '1';
const handover = process.env.SVOI_HANDOVER === '1';
const stall = process.env.SVOI_STALL === '1';
if (drop) assert.ok(['answer', 'offer'].includes(drop));
if (process.env.SVOI_TURN_PORT) assert.ok(Number.isInteger(port) && port > 0 && port <= 65535);
if (fallback) assert.ok(port && !drop, 'для проверки перехода нужен SVOI_TURN_PORT без SVOI_DROP');
const ARGS = ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required', '--no-first-run'];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const t0 = Date.now();
const log = (...a) => console.log(`[${((Date.now() - t0) / 1000).toFixed(0)} с]`, ...a);

const bHost = await puppeteer.launch({ executablePath: CHROME, headless: 'new', args: ARGS });
const bGuest = await puppeteer.launch({ executablePath: CHROME, headless: 'new', args: [...ARGS, '--no-proxy-server'] });
const errors = [];
const page = async (b, tag) => {
  const p = await b.newPage();
  await p.setViewport({ width: 1100, height: 760 });
  p.on('pageerror', (e) => errors.push(tag + ': ' + e.message));
  await p.evaluateOnNewDocument((port, handover, fallback, host) => {
    if (handover) {
      const connection = Object.assign(new EventTarget(), { type: 'wifi' });
      Object.defineProperty(navigator, 'connection', { value: connection });
    }
    window.pcs = [];
    window.RTCPeerConnection = class extends RTCPeerConnection {
      constructor(conf) { super(conf); if (conf?.bundlePolicy === 'max-bundle') window.pcs.push(this); }
      // Пока не выбран режим ретрансляции, описания приходят, но использовать
      // ни один из предложенных адресов нельзя. Сам WebRTC остаётся настоящим.
      setRemoteDescription(d) {
        if (fallback && this.getConfiguration().iceTransportPolicy !== 'relay') {
          d = { type: d.type, sdp: d.sdp.replace(/^a=candidate:.*\r?\n/gm, '') };
        }
        return super.setRemoteDescription(d);
      }
      async addIceCandidate(c) {
        if (!fallback || this.getConfiguration().iceTransportPolicy === 'relay') await super.addIceCandidate(c);
      }
    };
    // В обычном режиме у гостя есть только приглашение, собственных настроек нет.
    if (port && (host || !fallback)) localStorage.setItem('svoi.net', JSON.stringify({ relayOnly: !fallback,
      turn: { urls: ['turn:127.0.0.1:' + port], username: 'test', credential: 'test-only-on-loopback' } }));
  }, port || null, handover, fallback, tag === 'host');
  return p;
};
async function loseOnce(p) {
  if (!drop) return;
  await p.evaluate(async (drop) => {
    const { SecureChannel } = await import('./js/signal.js');
    const send = SecureChannel.prototype.send;
    window.skipped = 0;
    SecureChannel.prototype.send = function (type, ...args) {
      if (type === drop && !window.skipped) { window.skipped++; return Promise.resolve(true); }
      return send.call(this, type, ...args);
    };
  }, drop);
}
const clickText = async (p, sel, text) => {
  await p.waitForFunction((s, t) => [...document.querySelectorAll(s)].some((b) => b.textContent.replace(/ /g, ' ').includes(t) && !b.disabled), { timeout: 30000 }, sel, text);
  await p.evaluate((s, t) => [...document.querySelectorAll(s)].find((b) => b.textContent.replace(/ /g, ' ').includes(t) && !b.disabled).click(), sel, text);
};
const typeInto = async (p, ph, v) => { const s = `input[placeholder="${ph}"]`; await p.waitForSelector(s); await p.$eval(s, (e) => { e.value = ''; }); await p.type(s, v); };
// Один старый кадр остаётся видимым и после обрыва. Проверяем прирост за интервал.
const sample = (p) => p.evaluate(async () => {
  const pc = window.pcs.at(-1);
  if (pc?.connectionState !== 'connected') return null;
  const stats = await pc.getStats();
  let audio = 0, frames = 0, relay = false;
  for (const s of stats.values()) {
    if (s.type === 'inbound-rtp' && s.kind === 'audio') audio += s.packetsReceived || 0;
    if (s.type === 'inbound-rtp' && s.kind === 'video') frames += s.framesDecoded || 0;
    if (s.type === 'transport' && s.selectedCandidatePairId) {
      const pair = stats.get(s.selectedCandidatePairId);
      relay = stats.get(pair.localCandidateId)?.candidateType === 'relay';
    }
  }
  const visible = [...document.querySelectorAll('.tile.remote video')].some((v) => v.videoWidth && !v.paused && !v.hidden);
  const track = pc.getTransceivers()[0].receiver.track;
  const player = [...document.querySelectorAll('audio')].find((a) => a.srcObject?.getAudioTracks()[0] === track);
  const played = player && !player.muted && !player.paused && player.volume > 0 ? player.currentTime : 0;
  return { audio, frames, played, relay, visible, attempt: window.pcs.indexOf(pc) };
});
async function checkMedia(pages, seconds) {
  let prev = await Promise.all(pages.map(sample));
  for (let i = 0; i < seconds; i++) {
    await sleep(1000);
    const now = await Promise.all(pages.map(sample));
    if (now.every((s, j) => s?.visible && prev[j]?.attempt === s.attempt && s.played > prev[j].played &&
        s.frames > prev[j].frames && s.audio > prev[j].audio)) {
      if (port) assert.ok(now.every((s) => s.relay), 'у обоих выбран ретранслятор');
      log('у обоих идут звук в плеере и новые кадры', now);
      return;
    }
    prev = now;
  }
  throw Error('нет двустороннего звука и видео за ' + seconds + ' с ' + JSON.stringify(prev));
}

let result = 'НЕ СОЕДИНИЛИСЬ';
try {
  const host = await page(bHost, 'host');
  await host.goto(URL);
  await loseOnce(host);
  await clickText(host, 'button', 'Создать комнату');
  await typeInto(host, 'Как вас зовут', 'Хозяйка');
  await clickText(host, 'button', 'Создать и войти');
  await host.waitForSelector('.linkbox', { timeout: 20000 });
  const link = await host.$eval('.linkbox', (e) => e.textContent);
  log('комната создана');

  const guest = await page(bGuest, 'guest');
  await guest.goto(link.replace('https://ddoodd222.github.io/svoi/', URL));
  await loseOnce(guest);
  await typeInto(guest, 'Как вас зовут', 'Денчик');
  await clickText(guest, 'button', 'Попроситься войти');
  await host.waitForFunction(() => document.querySelector('.toast .receipt b'), { timeout: 60000 });
  log('хозяйка видит стук');
  await clickText(host, '.toast button', 'Впустить');
  await guest.waitForSelector('.call', { timeout: 60000 });
  log('гостя впустили');
  const pages = [host, guest];
  await checkMedia(pages, fallback ? 32 : drop || port ? 14 : 90);
  if (fallback) {
    for (const p of pages) {
      const policies = await p.evaluate(() => window.pcs.map((pc) => pc.getConfiguration().iceTransportPolicy));
      assert.equal(policies[0], 'all');
      assert.equal(policies.at(-1), 'relay');
    }
    log('после неудачной попытки оба перешли на ретранслятор');
    await guest.click('button[aria-label="Настройки"]');
    await guest.click('button[data-v="net"]');
    await clickText(guest, '.panel button', 'Проверить');
    await guest.waitForFunction(() => document.querySelector('.modal')?.textContent.replace(/\s/g, ' ').includes('Ретранслятор выдал адрес'), { timeout: 55000 });
    const report = await guest.$eval('.modal', (node) => node.textContent.replace(/\s/g, ' '));
    assert.match(report, /Соединений с участниками — 1 из 1/);
    assert.doesNotMatch(report.replace(/Chrome\/[\d.]+/g, ''), /127\.0\.0\.1|test-only-on-loopback|\b\d{1,3}(?:\.\d{1,3}){3}\b/);
    await guest.keyboard.press('Escape');
    log('у гостя проверен сервер из ссылки, адрес и пароль скрыты');
  }
  if (drop) {
    const skipped = await Promise.all(pages.map((p) => p.evaluate(() => window.skipped)));
    assert.equal(skipped[0] + skipped[1], 1, 'первое сообщение действительно потеряно');
    assert.deepEqual(await Promise.all(pages.map((p) => p.evaluate(() => window.pcs.length))), [1, 1], 'первый сеанс сохранён');
  }
  if (stall) {
    const old = await guest.evaluate(() => window.pcs.length);
    await host.evaluate(async () => {
      const pc = window.pcs.at(-1);
      // Собеседник по-прежнему объявляет обе дорожки включёнными.
      await Promise.all(pc.getTransceivers().slice(0, 2).map((t) => t.sender.replaceTrack(null)));
    });
    await sleep(2000);
    const a = await sample(guest);
    await sleep(1500);
    const b = await sample(guest);
    assert.ok(a && b && b.audio === a.audio && b.frames === a.frames, 'при открытом соединении оба потока стоят');
    await guest.waitForFunction((n) => window.pcs.length > n, { timeout: 26000 }, old);
    await checkMedia(pages, 14);
    log('зависшие дорожки восстановлены автоматически');
  }
  if (handover) {
    const counts = () => Promise.all(pages.map((p) => p.evaluate(() => window.pcs.length)));
    const first = await counts();
    await guest.evaluate(() => window.dispatchEvent(new Event('online')));
    await checkMedia(pages, 5);
    assert.deepEqual(await counts(), first, 'рабочий звонок не прерывается при возврате сети');
    for (const [p, type] of [[guest, 'cellular'], [guest, 'wifi'], [host, 'online']]) {
      await sleep(2000);
      const before = await counts();
      await p.evaluate((type) => {
        // Оборвать именно медиасоединение. Эмуляция offline в Chrome затрагивает
        // HTTP, но сама по себе не доказывает потери пути между участниками.
        window.pcs.at(-1).close();
        if (type === 'online') window.dispatchEvent(new Event('online'));
        else {
          navigator.connection.type = type;
          navigator.connection.dispatchEvent(new Event('change'));
        }
      }, type);
      await checkMedia(pages, 14);
      const after = await counts();
      assert.ok(after.every((n, i) => n > before[i]), 'заработало новое соединение с обеих сторон');
      log('звонок восстановлен без перезагрузки', type);
    }
    await guest.click('button[aria-label="Настройки"]');
    await guest.click('button[data-v="net"]');
    const before = await counts();
    await clickText(guest, '.panel button', 'Повторить');
    await guest.waitForFunction((n) => window.pcs.length > n, { timeout: 10000 }, before[1]);
    await checkMedia(pages, 14);
    log('кнопка повторного подключения создала рабочий звонок');
  }
  await sleep(60000);
  await checkMedia(pages, 5);
  assert.deepEqual(errors, []);
  result = 'СОЕДИНИЛИСЬ';
} catch (e) { log('ошибка', e.message, errors); }
log(result);
await bHost.close(); await bGuest.close();
process.exit(result === 'СОЕДИНИЛИСЬ' ? 0 : 1);
