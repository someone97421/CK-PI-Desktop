import { setTimeout as delay } from 'node:timers/promises';

const lead = 120_000;
const conflict = message => Object.assign(new Error(message), { status: 409 });

// 只持久化主动休眠的意图。没有标记的停止、故障或移除绝不因访问而启动。
export function createPower(engine, instances, save) {
  const states = new WeakMap();
  function state(item) {
    if (!states.has(item)) states.set(item, { last: Date.now(), holds: 0, tail: Promise.resolve() });
    return states.get(item);
  }
  function exclusive(item, work) {
    const s = state(item);
    const result = s.tail.then(() => {
      if (!instances.includes(item)) throw conflict('实例已移除');
      return work();
    });
    s.tail = result.catch(() => {});
    return result;
  }
  function touch(item) { state(item).last = Date.now(); }
  function hold(item) {
    const s = state(item);
    s.holds++;
    return () => { s.holds--; touch(item); };
  }
  async function wake(item) {
    if (item.sleeping) {
      try {
        await engine.start(item);
        // Docker 已接受启动，后续即使应用就绪超时也不能再把运行中的容器当作休眠。
        delete item.sleeping;
        delete item.error;
        touch(item);
        save();
        const deadline = Date.now() + lead;
        while (!await engine.ready(item)) {
          if (Date.now() >= deadline) throw new Error('助手启动超时，请查看日志');
          await delay(750);
        }
      } catch (error) {
        item.error = error.message;
        save();
        throw Object.assign(error, { status: 502 });
      }
    }
    touch(item);
  }
  // 等待唤醒的请求共用同一启动过程。实际业务不占生命周期锁，也不自动重放。
  async function use(item, valid, work) {
    const release = hold(item);
    try {
      await exclusive(item, async () => {
        if (!valid()) throw conflict('访问已失效');
        await wake(item);
      });
      if (!valid()) throw conflict('访问已失效');
      return await work?.();
    } finally { release(); }
  }
  async function sleep(item, automatic, valid = () => true) {
    return exclusive(item, async () => {
      if (item.sleeping) return;
      const s = state(item);
      const idle = () => item.idleMinutes > 0 && Date.now() - s.last >= item.idleMinutes * 60_000;
      if (s.holds || !valid() || (automatic && !idle())) {
        if (automatic) return;
        throw conflict('实例正在使用或授权已变更');
      }
      let report;
      try { report = await engine.control(item, 'activity', {}); }
      catch {
        if (automatic) return;
        throw conflict('无法确认空闲，请检查实例是否运行且已更新镜像');
      }
      const next = report.nextWakeAt;
      if (report.busy !== false || (next !== null && (!Number.isFinite(next) || next <= Date.now() + lead + 60_000))) {
        touch(item);
        if (automatic) return;
        throw conflict('仍有任务运行、即将执行或无法确认空闲');
      }
      if (automatic && !idle()) return;
      if (!valid() || s.holds) throw conflict('实例正在使用或授权已变更');
      item.sleeping = { nextWakeAt: next === null ? null : next - lead };
      // 必须在停机前落盘，避免管理中心中断后丢失定时唤醒。
      try {
        save();
        power.disconnect?.(item);
        await engine.stop(item);
        delete item.error;
      } catch (error) {
        delete item.sleeping;
        item.error = error.message;
        save();
        throw Object.assign(error, { status: 502 });
      }
      save();
    });
  }
  async function sweep() {
    await Promise.all(instances.map(async item => {
      const s = state(item);
      if (s.checking) return;
      s.checking = true;
      try {
        if (item.sleeping) {
          await exclusive(item, async () => {
            const at = item.sleeping?.nextWakeAt;
            if (at != null && Date.now() >= at) await wake(item);
          });
        } else if (item.idleMinutes > 0) await sleep(item, true);
      } catch (error) { console.warn(`实例 ${item.id} 休眠调度：${error.message}`); }
      finally { s.checking = false; }
    }));
  }
  const power = { exclusive, use, touch, hold, sleep, sweep };
  return power;
}
