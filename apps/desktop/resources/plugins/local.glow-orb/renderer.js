import { createElement, useLayoutEffect, useRef } from 'react';
import { createOrb } from './orb.js';
import { styles } from './styles.js';

function GlowOrb({ size, active, settings = {}, interactive = true, label }) {
  const host = useRef(null);
  const orb = useRef(null);
  useLayoutEffect(() => {
    const instance = createOrb({ size, interactive, label });
    host.current.append(instance.element);
    orb.current = instance;
    return () => instance.dispose();
  }, [size, interactive, label]);
  useLayoutEffect(() => {
    orb.current.update(settings, active);
  }, [size, interactive, label, settings, active]);
  return createElement('div', { ref: host, style: { width: size, height: size } });
}

export function onLoad(pi) {
  pi.ui.injectStyle(styles);
  pi.slots.register({ slot: 'homeMascot', id: 'orb', label: '粉紫小光团', component: GlowOrb });
}
