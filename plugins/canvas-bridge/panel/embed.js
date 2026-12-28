// 每个实例只服务于一个 iframe 和一个宿主分配的通道。
class CanvasEmbed {
  constructor(frame, url, channel, onContext, onLost, onConnected, onProgress) {
    this.frame = frame;
    this.onProgress = onProgress;
    // 远端 iframe 是不透明源，只能向已核对窗口和通道的子帧发送端口。
    this.origin = onProgress ? 'null' : new URL(url).origin;
    this.targetOrigin = onProgress ? '*' : this.origin;
    this.channel = channel;
    this.pending = new Map();
    this.captures = new Set();
    this.sequence = 0;
    this.onContext = onContext;
    this.onLost = onLost;
    this.onConnected = onConnected;
    this.newReady();
    this.listener = event => this.handshake(event);
    window.addEventListener('message', this.listener);
    this.timeoutMessage = onProgress ? '远控未收到画布页面响应，请检查网络或反向代理' : '画布没有响应，请检查连接';
    this.deadline = setTimeout(() => this.lose(this.timeoutMessage), 20000);
    frame.src = url;
  }

  newReady() {
    this.readyState = 'pending';
    this.ready = new Promise((resolve, reject) => {
      this.resolveReady = () => { this.readyState = 'resolved'; resolve(); };
      this.rejectReady = error => { this.readyState = 'rejected'; reject(error); };
    });
    this.ready.catch(() => {});
  }

  async handshake(event) {
    const { data } = event;
    if (this.closed || event.source !== this.frame.contentWindow || event.origin !== this.origin || data?.channel !== this.channel) return;
    if (this.onProgress && data.type === 'pi-canvas:load') {
      if (this.readyState !== 'pending') return;
      switch (data.stage) {
        case 'expired': return this.lose('画布入口已失效');
        case 'auth': return this.lose('画布登录已失效，请重新连接账号');
        case 'proxy': return this.lose('主机未能从画布服务获取页面');
        case 'page':
          this.timeoutMessage = '画布页面已打开，但初始化握手超时';
          this.onProgress('正在加载画布资源…');
          break;
        case 'resource': this.timeoutMessage = '画布脚本或样式加载失败'; break;
        case 'script': this.timeoutMessage = '画布页面初始化出错'; break;
      }
      return;
    }
    if (data.type !== 'canvas-embed-ready' || data.version !== 1) return;
    this.onProgress?.('正在连接画布…');
    if (this.port) this.lose('画布页面已刷新，正在重新连接…');
    if (this.readyState !== 'pending') this.newReady();
    const { port1, port2 } = new MessageChannel();
    this.port = port1;
    port1.onmessage = ({ data: message }) => {
      if (this.port !== port1) return;
      if (message?.event === 'context') {
        this.onContext(message.data);
        return;
      }
      const task = this.pending.get(message?.id);
      if (!task) return;
      this.pending.delete(message.id);
      clearTimeout(task.timer);
      if (message.error) task.reject(new Error(message.error.message || '画布操作失败'));
      else task.resolve(message.result);
    };
    port1.onmessageerror = () => { if (this.port === port1) this.lose('画布通信中断'); };
    port1.addEventListener('close', () => { if (this.port === port1) this.lose('画布连接已断开，等待页面重新连接'); });
    try {
      event.source.postMessage({ type: 'canvas-embed-connect', version: 1, channel: this.channel }, this.targetOrigin, [port2]);
      const context = await this.call('context.get');
      if (this.port !== port1 || this.closed) return;
      this.onContext(context);
      clearTimeout(this.deadline);
      this.resolveReady();
      this.onConnected?.();
    } catch (error) {
      if (this.port === port1) this.lose(error.message);
    }
  }

  call(method, params = {}) {
    if (!this.port || this.closed) return Promise.reject(new Error('画布尚未连接'));
    const id = crypto.randomUUID?.() ?? `rpc-${++this.sequence}`;
    return new Promise((resolve, reject) => {
      const timeout = method === 'project.open' || method === 'node.focus' ? 20000 : 12000;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('画布操作响应超时，请检查项目状态'));
      }, timeout);
      this.pending.set(id, { resolve, reject, timer });
      try { this.port.postMessage({ id, method, params }); }
      catch (error) { this.lose(error.message); }
    });
  }

  capture(rect) {
    if (!this.port || this.closed) return Promise.reject(new Error('画布尚未连接'));
    const { port1, port2 } = new MessageChannel();
    let cancel, timer;
    return new Promise((resolve, reject) => {
      cancel = reject;
      this.captures.add(cancel);
      timer = setTimeout(() => cancel(new Error('画布截图超时')), 12000);
      port1.onmessage = ({ data }) => {
        if (data?.mimeType !== 'image/png' || typeof data.data !== 'string' || !data.data ||
            !(data.width > 0 && data.height > 0)) return cancel(new Error(data?.error || '画布截图无效'));
        resolve({ mimeType: data.mimeType, data: data.data, width: data.width, height: data.height });
      };
      port1.onmessageerror = () => cancel(new Error('无法读取画布截图'));
      this.frame.contentWindow.postMessage({ type: 'pi-canvas:capture', channel: this.channel, rect }, this.targetOrigin, [port2]);
    }).finally(() => {
      clearTimeout(timer);
      this.captures.delete(cancel);
      port1.close();
    });
  }

  cancelCaptures(error) {
    for (const cancel of this.captures) cancel(error);
    this.captures.clear();
  }

  releasePort(message) {
    clearTimeout(this.deadline);
    const port = this.port;
    this.port = null;
    if (port) { port.onmessage = null; port.onmessageerror = null; port.close(); }
    const error = new Error(message);
    this.cancelCaptures(error);
    if (this.readyState === 'pending') this.rejectReady(error);
    for (const task of this.pending.values()) {
      clearTimeout(task.timer);
      task.reject(error);
    }
    this.pending.clear();
  }

  close(message = '画布连接已关闭') {
    this.closed = true;
    window.removeEventListener('message', this.listener);
    this.releasePort(message);
  }

  lose(message) {
    if (this.closed) return;
    this.releasePort(message);
    // 已兑现的 ready 无法再次拒绝，断线后不能继续当作可用连接。
    this.readyState = 'lost';
    this.onLost(message);
  }
}
