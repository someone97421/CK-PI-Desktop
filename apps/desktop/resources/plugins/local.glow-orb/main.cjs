module.exports = {
  async onPanelInvoke(channel, values) {
    if (channel !== "orb.save") throw new Error(`未知光团操作：${channel}`);
    const settings = {};
    for (const { key } of pi.plugin.getManifest().contributes.settings) {
      if (!Number.isFinite(values[key])) throw new Error(`无效的光团参数：${key}`);
      settings[key] = values[key];
    }
    await pi.plugin.setSettings(settings);
    return settings;
  },
};
