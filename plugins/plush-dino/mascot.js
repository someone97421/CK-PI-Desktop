import { createElement, useEffect, useRef, useState } from 'react';
import { createStage } from './stage.js';

export default function PlushDino({ active, visible, size, theme, getPointer, reducedMotion }) {
  const canvas = useRef(null);
  const stage = useRef(null);
  const [error, setError] = useState(null);

  useEffect(() => {
    const element = canvas.current;
    const lost = () => setError(new Error('像素毛绒龙的 WebGL 上下文已丢失'));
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
    function tick(now) {
      if (last === undefined || now - last >= 1000 / 30 - 1) {
        try {
          rig.draw(last === undefined ? 0 : Math.min(.075, (now - last) / 1000), props);
        } catch (cause) {
          // 帧回调不在 React 错误边界内，转入下一次渲染让宿主接管回退。
          setError(cause);
          return;
        }
        last = now;
      }
      if (active) frame = requestAnimationFrame(tick);
    }
    tick(performance.now());
    return () => cancelAnimationFrame(frame);
  }, [active, visible, size, theme, getPointer, reducedMotion]);

  if (error) throw error;
  return createElement('button', {
    type: 'button', disabled: reducedMotion,
    'aria-label': document.documentElement.lang.startsWith('en') ? 'Play with Voxel Plush Awo' : '和像素毛绒龙玩耍',
    onMouseDown: event => event.preventDefault(),
    onClick: () => { if (active) stage.current?.play(); },
    style: { display: 'block', width: '100%', height: '100%', padding: 0, border: 0, background: 'none',
      cursor: reducedMotion ? 'default' : 'pointer', borderRadius: '20%', outlineOffset: '-3px' },
  }, createElement('canvas', { ref: canvas, style: { display: 'block', width: '100%', height: '100%' } }));
}
