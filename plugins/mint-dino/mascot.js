import { createElement, useEffect, useRef, useState } from 'react';
import { createStage } from './stage.js';

export default function Awo({ size, theme, active, visible, reducedMotion, getPointer }) {
  const canvas = useRef(null);
  const stage = useRef(null);
  const [error, setError] = useState(null);

  useEffect(() => {
    const element = canvas.current;
    const lost = () => setError(new Error('薄荷龙的 WebGL 上下文已丢失'));
    element.addEventListener('webglcontextlost', lost);
    return () => {
      element.removeEventListener('webglcontextlost', lost);
      stage.current?.dispose();
      stage.current = null;
    };
  }, []);

  useEffect(() => {
    if (!visible) return;
    const rig = stage.current ??= createStage(canvas.current);
    const props = { size, theme, getPointer, reducedMotion };
    let frame, last;
    const tick = now => {
      // 用动画时间而非墙钟时间，切回首页时从暂停处继续。
      if (last === undefined || now - last >= 1000/30 - 1) {
        try {
          rig.draw(last === undefined ? 0 : Math.min(.075, (now-last)/1000), props);
        } catch (cause) {
          setError(cause);
          return;
        }
        last = now;
      }
      if (active) frame = requestAnimationFrame(tick);
    };
    tick(performance.now());
    return () => cancelAnimationFrame(frame);
  }, [size, theme, visible, active, reducedMotion, getPointer]);

  if (error) throw error;
  const label = document.documentElement.lang.startsWith('en') ? 'Play with Awo' : '和薄荷龙嗷呜玩耍';
  return createElement('button', {
    type: 'button', 'aria-label': label, disabled: reducedMotion,
    onMouseDown: event => event.preventDefault(),
    onClick: () => { if (active) stage.current?.play(); },
    style: { display: 'block', width: '100%', height: '100%', padding: 0, border: 0,
      background: 'transparent', borderRadius: '32%', cursor: reducedMotion ? 'default' : 'pointer', outlineOffset: '-3px' },
  }, createElement('canvas', { ref: canvas, style: { display: 'block', width: '100%', height: '100%' } }));
}
