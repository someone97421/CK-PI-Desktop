// 仅注入镜像内的 V2 插件。外部 MCP 的会话和凭据留在管理中心。
let cloudPeer;
function cloudSend(frame) {
  if (cloudPeer?.readyState === 1) cloudPeer.send(JSON.stringify(frame));
}
function attachCloudPeer(peer) {
  cloudPeer?.terminate();
  cloudPeer = peer;
  const subscriptions = new Set();
  peer.on('error', () => peer.terminate());
  peer.once('close', () => {
    if (cloudPeer === peer) cloudPeer = undefined;
    for (const id of subscriptions) void pi.desktop.unsubscribe(id).catch(() => {});
  });
  peer.on('message', async raw => {
    let id;
    try {
      const request = JSON.parse(raw.toString());
      id = request.id;
      const { method, input } = request;
      if (cloudPeer !== peer) return;
      let value;
      switch (method) {
        case 'invoke': value = await pi.desktop.invoke({ operation: 'connector/call', args: input }); break;
        case 'getSessionSnapshot': value = await pi.desktop.getSessionSnapshot(input); break;
        case 'subscribe': {
          value = await pi.desktop.subscribe(input);
          if (cloudPeer !== peer) return await pi.desktop.unsubscribe(value.subscriptionId);
          subscriptions.add(value.subscriptionId);
          break;
        }
        case 'unsubscribe':
          if (subscriptions.delete(input)) await pi.desktop.unsubscribe(input);
          break;
        default: throw new Error('未知执行操作');
      }
      if (cloudPeer === peer) cloudSend({ id, value });
    } catch (error) {
      if (cloudPeer === peer) cloudSend({ id, error: failure(error) });
    }
  });
}
