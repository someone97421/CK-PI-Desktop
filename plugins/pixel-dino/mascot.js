import { createElement, useEffect, useRef } from 'react';
import { createPet } from './pet.js';

export default function PixelDino({ active, visible, size, theme, getPointer, reducedMotion }) {
  const canvas = useRef(null);
  const pet = useRef(null);
  useEffect(() => {
    if (!visible) return;
    const sprite = pet.current ??= createPet(canvas.current);
    const draw = () => sprite.draw({ size, theme, getPointer, reducedMotion });
    draw();
    if (!active) return;
    const timer = setInterval(draw, 1000 / 12);
    return () => clearInterval(timer);
  }, [active, visible, size, theme, getPointer, reducedMotion]);

  return createElement('button', {
    type: 'button', disabled: reducedMotion,
    'aria-label': document.documentElement.lang.startsWith('en') ? 'Play with Pixel Dino' : '和像素小恐龙玩耍',
    onMouseDown: event => event.preventDefault(),
    onClick: () => { if (active) pet.current?.play(); },
    style: { display: 'block', width: '100%', height: '100%', padding: 0, border: 0, background: 'none',
      cursor: reducedMotion ? 'default' : 'pointer', borderRadius: '20%', outlineOffset: '-3px' },
  }, createElement('canvas', {
    ref: canvas, width: 64, height: 64,
    style: { display: 'block', width: '100%', height: '100%', imageRendering: 'pixelated' },
  }));
}
