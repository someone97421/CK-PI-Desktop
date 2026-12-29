import { createOrb } from '../orb.js';
import { styles } from '../styles.js';

const style = document.createElement('style');
style.textContent = styles;
document.head.append(style);

export function mountPreview(container, label) {
  const orb = createOrb({ size: 170, interactive: true, label });
  container.replaceChildren(orb.element);
  window.addEventListener('pagehide', () => orb.dispose(), { once: true });
  return orb;
}
