import * as art from './sprites.js';

const { round, sin, cos, PI, abs, min, max } = Math;
const lengths = { wave: 19, hop: 14, love: 21, type: 30, dance: 25 };
const actions = Object.keys(lengths);
const sprites = new Map();

// 小图块首次使用时才上色，之后只移动图层，不在每一帧重新解析点阵。
function tile(rows) {
  if (sprites.has(rows)) return sprites.get(rows);
  const canvas = new OffscreenCanvas(max(...rows.map(row => row.length)), rows.length);
  const ctx = canvas.getContext('2d');
  rows.forEach((row, y) => {
    for (let x = 0; x < row.length; x++) {
      if (row[x] === ' ') continue;
      ctx.fillStyle = art.colors[row[x]];
      ctx.fillRect(x, y, 1, 1);
    }
  });
  sprites.set(rows, canvas);
  return canvas;
}

const freckles = [' h  hh', '   h'];
const nostrils = [' d     d', ' #    #', 'h    h'];
const shine = [' y ', 'yWy', ' y '];
const pop = ['   s   s',' s    s', '  s','        s','ss'];
const keys = [' kk   kk', '   k    k'];

export function createPet(canvas) {
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingEnabled = false;
  let tick = 0, start = 0, action, right = false;
  let gaze = .54, pitch = 0, nextBlink = 29;

  function play(name) {
    const choices = actions.filter(a => a !== action);
    action = name ?? choices[Math.floor(Math.random() * choices.length)];
    start = tick;
  }
  function stamp(rows, x, y, flip = false) {
    const image = tile(rows);
    if (flip) {
      ctx.save();
      ctx.translate(x + image.width, y);
      ctx.scale(-1, 1);
      ctx.drawImage(image, 0, 0);
      ctx.restore();
    } else ctx.drawImage(image, x, y);
  }

  function draw({ size, getPointer, theme, reducedMotion }) {
    if (reducedMotion) { action = undefined; tick = 0; gaze = .54; pitch = 0; right = false; }
    const point = reducedMotion ? null : getPointer();
    const dx = point ? point.x / size - .5 : 0;
    const dy = point ? point.y / size - .32 : 0;
    // 正中附近留一点转身余量，避免光标停在中线时来回翻面。
    if (abs(dx) > .105) right = dx > 0;
    gaze += ((point ? Math.tanh(abs(dx) * 2.65) : .54) - gaze) * .55;
    pitch += ((point ? Math.tanh(dy * 2.5) : 0) - pitch) * .57;
    const f = tick - start, duration = lengths[action];
    const doing = f < duration ? action : null;
    const phase = doing ? f / duration : 0;
    const wave = doing === 'wave' && f >= 2 && f < 17;
    const typing = doing === 'type' && f > 1 && f < 29;
    const love = doing === 'love' && f > 2 && f < 19;
    const step = doing === 'dance' ? round(2 * sin(phase * PI * 6)) : 0;
    const hop = doing === 'hop' ? [0,0,0,1,3,5,5,4,2,0,0,0,0,0][f] : 0;
    const squash = doing === 'hop' && [1,2,9,10].includes(f) ? 2 : 0;
    const breath = round(.76 * sin(tick * PI / 15));
    const wag = round(1.63 * sin(tick * PI / (doing ? 4 : 11)));
    if (tick > nextBlink + 1) nextBlink = tick + 28 + Math.floor(Math.random() * 35);
    const blink = tick >= nextBlink;
    const aim = typing ? 1 : round(2 * pitch);
    const turn = round(gaze * 3);
    const happy = love || hop > 2 || abs(step) > 1;

    ctx.clearRect(0, 0, 64, 64);
    ctx.save();
    if (right) { ctx.translate(64, 0); ctx.scale(-1, 1); }
    ctx.fillStyle = theme === 'dark' ? '#080d1c99' : '#2a316425';
    ctx.fillRect(12 + hop, 57, 38 - 2 * hop, 2);
    ctx.fillRect(16 + hop, 59, 29 - 2 * hop, 1);
    ctx.translate(step, -hop);
    stamp(art.spike, 41, 41 + wag);
    stamp(art.crest, 47, 41 + wag);
    stamp(art.tail, 36, 39 + wag);
    stamp(art.ribbon, 34, 32 + breath + Math.sign(wag));
    stamp(art.foot, 14, 48 + min(0, step));
    stamp(art.torso, 17, 31 + squash);
    stamp(art.foot, 30, 49 - max(0, step));
    const bob = squash + (typing ? 2 : breath);
    stamp(art.scarf, 18, 33 + bob);
    stamp(art.knot, 21, 36 + bob);
    if (!typing) {
      if (wave || hop > 0) {
        const swing = wave ? round(sin(f * 1.3)) : 0;
        stamp(art.wave, 9 + swing, 32 + swing + bob);
        if (wave && f % 6 < 3) stamp(pop, 3, 26 + swing);
      } else stamp(art.paw, 15, 37 + bob - (love ? 1 : 0), true);
      if (hop > 0) stamp(art.wave, 36, 33 + bob, true);
      else stamp(art.paw, love ? 26 : 30, 37 + bob - (love ? 1 : 0) + step);
      if (love) stamp(art.heart, 21, 37 + bob - (f % 4 < 2 ? 1 : 0));
    }

    ctx.save();
    ctx.translate(12 - turn + step, max(8 + bob + Math.sign(aim), hop + 5));
    stamp(art.crest, 14 + turn, -4);
    stamp(art.spike, 22 + turn, -1);
    stamp(art.spike, 29, 5);
    stamp(art.spike, 32, 12);
    stamp(art.spike, 28, 19);
    stamp(art.skull, 0, 0);
    stamp(art.glints, 7, 3);
    const eyeY = 7 + aim;
    const nearX = 21 - turn, farX = 7 - turn;
    const mood = happy ? art.joy : blink ? art.squint : art.eye;
    stamp(mood, nearX, eyeY + (happy || blink ? 2 : 0));
    stamp(wave || happy ? art.joy : blink ? art.squint : art.farEye, farX, eyeY + (wave || happy || blink ? 2 : -1));
    stamp(art.cheek, nearX + 5, 15 + aim);
    stamp(art.cheek, farX - 2, 15 + aim);
    const snout = -1 - turn;
    const lift = Math.sign(aim);
    stamp(art.nose, snout, 13 + lift);
    stamp(nostrils, snout + 4, 17 + lift);
    stamp(freckles, snout + 13, 16 + lift);
    stamp(happy || wave ? art.laugh : art.smile, snout + 1, 20 + lift);
    ctx.restore();

    if (typing) {
      stamp(art.keyboard, 8, 52);
      stamp(art.paw, 14, 42 + (f % 2) * 2, true);
      stamp(art.paw, 26, 44 - (f % 2) * 2);
      if (f % 4 < 2) stamp(keys, 20, 49);
    }
    if (doing && f > 1) {
      const symbol = { wave: art.star, hop: art.star, love: art.heart, dance: art.note, type: shine }[doing];
      for (let i = 0; i < 3; i++) {
        const q = (phase - .09 - i * .15) / .59;
        if (q < 0 || q >= 1) continue;
        const x = [52, 4, 53][i] + round(1.5 * cos(q * PI * 2));
        stamp(q < .16 || q > .85 ? shine : symbol, x, [23, 18, 33][i] - round(q * 13));
      }
    }
    ctx.restore();
    tick++;
  }
  return { play, draw };
}
