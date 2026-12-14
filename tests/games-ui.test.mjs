// Настоящий браузер, реальные модули экрана и правил. Сеть звонка здесь не нужна.
// Проверяет состояние интерфейса при входящем обновлении, отдельно от случайных партий.
import puppeteer from 'puppeteer-core';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';

const URL = process.env.SVOI_URL || 'http://localhost:8787/';
const shots = process.env.SVOI_ARTIFACT_DIR;
const layoutScript = process.env.SVOI_LAYOUT_SCRIPT ? await readFile(process.env.SVOI_LAYOUT_SCRIPT, 'utf8') : null;
if (shots) await mkdir(shots, { recursive: true });
const browser = await puppeteer.launch({
  executablePath: process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  headless: true, args: ['--no-first-run'],
});
let failed = 0;
const check = (label, fn) => { try { fn(); console.log('ok  ' + label); } catch (e) { failed++; console.error('FAIL ' + label, e.message); } };
try {
  for (const [width, height] of [[390, 844], [360, 640], [390, 568], [1200, 800]]) {
    const page = await browser.newPage();
    page.on('pageerror', (e) => { failed++; console.error('PAGE ERROR', e.stack); });
    await page.setViewport({ width, height });
    await page.goto(URL);
    for (const kind of ['durak', 'eights']) {
      await page.evaluate(async (kind) => {
        const { renderGame } = await import('./js/games/ui.js');
        const { durakFrom, viewDurak } = await import('./js/games/durak.js');
        const { viewEights } = await import('./js/games/eights.js');
        const { makeDeck } = await import('./js/games/cards.js');
        const { encodeMove } = await import('./js/games/session.js');
        const cards = makeDeck(kind === 'durak' ? '6' : '2');
        const players = ['me', 'other'];
        const hands = { me: cards.slice(0, 20), other: cards.slice(20, 25) };
        const state = kind === 'durak'
          ? durakFrom({ players, hands, deck: cards.slice(25), trump: 'C', attacker: 'me' })
          : { players, hands, deck: cards.slice(25, -1), pile: cards.slice(-1), suit: 'C', turn: 'me', phase: 'play', drawn: false, last: null };
        const view = kind === 'durak' ? viewDurak(state, 'me') : viewEights(state, 'me');
        view.legal = view.legal.map(encodeMove);
        const g = { me: 'me', lobby: { gid: 'fixture-' + kind, kind, host: 'me', players, started: true },
          view, isHost: true, canRematch: true, pending: false, nameOf: (id) => id === 'me' ? 'Вы' : 'Петя', move() {}, leave() {} };
        const el = document.createElement('div');
        el.style.height = 'calc(100dvh - 32px)';
        document.querySelector('#app').replaceChildren(el);
        window.gameFixture = { g, el, render: () => renderGame(el, g) };
        window.gameFixture.render();
      }, kind);
      await page.click('.g-rules summary');
      const before = await page.evaluate(() => {
        const hand = document.querySelector('.g-hand');
        hand.scrollLeft = hand.scrollWidth;
        return { scroll: hand.scrollLeft, overflow: hand.scrollWidth > hand.clientWidth };
      });
      await page.evaluate(() => window.gameFixture.render());
      if (shots && width === 390 && height === 844) {
        await page.screenshot({ path: `${shots}/${kind}-${width}.png` });
        if (layoutScript) {
          await page.evaluate(layoutScript);
          const report = await page.evaluate(() => window.__layout('.game'));
          await writeFile(`${shots}/${kind}-${width}.json`, JSON.stringify(report, null, 2));
        }
      }
      const after = await page.evaluate(() => ({ scroll: document.querySelector('.g-hand').scrollLeft,
        rules: document.querySelector('.g-rules').open }));
      check(`${kind} ${width}×${height}: раскрытые правила остаются открытыми`, () => assert.ok(after.rules));
      if (width < 700) check(`${kind} ${width}×${height}: большая рука сохраняет прокрутку`, () => {
        assert.ok(before.overflow && before.scroll > 0, 'сценарий действительно требует прокрутки');
        assert.ok(Math.abs(after.scroll - before.scroll) < 2, `${before.scroll} → ${after.scroll}`);
      });
      const layout = await page.evaluate(() => {
        const rect = (s) => document.querySelector(s).getBoundingClientRect();
        const center = rect('.g-center'), status = rect('.g-status');
        const rules = rect('.g-rules'), bar = rect('.g-bar');
        const contentBottom = Math.max(...[...document.querySelectorAll('.g-center .card, .g-center small, .g-center b')].map((e) => e.getBoundingClientRect().bottom));
        return { centerBottom: center.bottom, contentBottom, statusTop: status.top, rulesWidth: rules.width, barWidth: bar.width };
      });
      check(`${kind} ${width}×${height}: карты и колода не перекрывают подсказку`, () => {
        assert.ok(Math.max(layout.centerBottom, layout.contentBottom) <= layout.statusTop, JSON.stringify(layout));
      });
      if (width < 700) check(`${kind} ${width}×${height}: открытые правила занимают ширину стола`, () => {
        assert.ok(layout.rulesWidth >= layout.barWidth - 2, JSON.stringify(layout));
      });
      await page.evaluate(() => { window.gameFixture.g.pending = true; window.gameFixture.render(); });
      const pendingText = await page.$eval('.g-status', (el) => el.textContent);
      check(`${kind} ${width}: статус соответствует ожиданию ответа`, () => assert.match(pendingText, /подтверждения хода/));
      await page.evaluate(() => {
        const f = window.gameFixture;
        f.g.lobby.gid += '-new';
        f.render();
      });
      const fresh = await page.evaluate(() => ({ scroll: document.querySelector('.g-hand').scrollLeft, rules: document.querySelector('.g-rules').open }));
      check(`${kind} ${width}: новый стол начинает с начала руки и закрытых правил`, () => assert.deepEqual(fresh, { scroll: 0, rules: false }));
      await page.evaluate(() => {
        const f = window.gameFixture;
        f.g.view = null; f.g.lobby.started = false; f.g.lobby.confirmed = false; f.g.isHost = false;
        f.render();
      });
      const waiting = await page.$eval('.g-lobby .hint', (e) => e.textContent);
      check(`${kind} ${width}: вход ожидает подтверждения ведущего`, () => assert.match(waiting, /Ждём подтверждения ведущего/));
      if (kind === 'durak') {
        const full = await page.evaluate(async () => {
          const { durakFrom, viewDurak } = await import('./js/games/durak.js');
          const { makeDeck } = await import('./js/games/cards.js');
          const { encodeMove } = await import('./js/games/session.js');
          const cards = makeDeck('6'), f = window.gameFixture;
          const state = durakFrom({ players: ['me', 'other'], hands: { me: cards.slice(0, 6), other: cards.slice(6, 12) }, deck: cards.slice(24), trump: 'C', attacker: 'me' });
          state.table = Array.from({ length: 6 }, (_, i) => ({ a: cards[12 + i * 2], d: cards[13 + i * 2] }));
          f.g.view = viewDurak(state, 'me');
          f.g.view.legal = f.g.view.legal.map(encodeMove);
          f.g.lobby.started = true; f.g.pending = false;
          f.render();
          const bottom = Math.max(...[...document.querySelectorAll('.g-table .card')].map((e) => e.getBoundingClientRect().bottom));
          const status = document.querySelector('.g-status').getBoundingClientRect();
          return { pairs: document.querySelectorAll('.pair').length, bottom, statusTop: status.top };
        });
        check(`durak ${width}×${height}: шесть пар карт не перекрывают подсказку`, () => {
          assert.equal(full.pairs, 6);
          assert.ok(full.bottom <= full.statusTop, JSON.stringify(full));
        });
      }
    }
    await page.close();
  }
} finally { await browser.close(); }
if (failed) console.error(`ПРОВАЛОВ: ${failed}`);
else console.log('ВСЁ ПРОШЛО');
process.exitCode = failed ? 1 : 0;
