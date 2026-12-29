// 坐标以首页光团的边长百分比计，尺寸变化时不需要重算轨迹。
const turn = 2 * Math.PI;
const formations = [
  // 分头出发：三角展开，依次点头。
  (i: number, t: number) => [28 * (i - 1), (i === 1 ? -26 : 15) + 4 * Math.sin(turn * (t - i / 3))],
  // 接力：从左到右依次跃起。
  (i: number, t: number) => {
    const hop = Math.max(0, 1 - Math.abs(t - 0.2 - i * 0.3) / 0.2);
    return [32 * (i - 1), 10 - 34 * Math.sin(hop * Math.PI / 2)];
  },
  // 环绕：保持间距公转，脸始终朝上。
  (i: number, t: number) => {
    const angle = turn * (i / 3 + t);
    return [29 * Math.sin(angle), -29 * Math.cos(angle)];
  },
  // 穿梭：沿横向的 8 字轨道交错换位。
  (i: number, t: number) => {
    const angle = turn * (i / 3 - t);
    return [32 * Math.sin(angle), 19 * Math.sin(2 * angle)];
  },
];

function smooth(value: number) {
  const t = Math.min(1, Math.max(0, value));
  return t * t * (3 - 2 * t);
}

export function splitOrb(button: HTMLButtonElement, round: number) {
  const [main, ...agents] = Array.from(button.children);
  const formation = formations[round % formations.length];
  const duration = 2400;
  const merge = main.animate([
    { offset: 0, transform: "scale(1)", opacity: 1 },
    { offset: 0.07, transform: "scale(1.06, 0.86)", opacity: 1 },
    { offset: 0.16, transform: "scale(0.52)", opacity: 0 },
    { offset: 0.84, transform: "scale(0.52)", opacity: 0 },
    { offset: 0.93, transform: "scale(1.07, 1.04)", opacity: 1 },
    { offset: 1, transform: "scale(1)", opacity: 1 },
  ], { duration });

  // 只在点击时采样，播放交给浏览器，不在每帧更新 React 或读取布局。
  const flights = agents.map((agent, i) => {
    const frames = Array.from({ length: 81 }, (_, frame) => {
      const t = frame / 80;
      const edge = Math.min(t, 1 - t);
      const spread = smooth((edge - 0.09) / 0.16);
      const eyes = smooth((spread - 0.48) / 0.36);
      const [x, y] = formation(i, smooth((t - 0.2) / 0.6));
      const scale = 0.52 - 0.14 * spread;
      return {
        display: "grid", // 只在分身期间启动小球内部的光雾动画。
        opacity: smooth((edge - 0.095) / 0.08),
        color: `rgb(36 20 47 / ${eyes})`,
        transform: `translate(${x * spread}%, ${y * spread}%) scale(${scale})`,
      };
    });
    return agent.animate(frames, { duration });
  });
  return [merge, ...flights];
}
