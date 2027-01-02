import { IPC } from '../../packages/shared/dist/index.js';
import { BrowserReferenceBroker, remote } from './host-modules.mjs';
import { TERMINAL_VIEW } from '../desktop/shared/terminal-view.ts';
import { readFileSync } from 'node:fs';
import { resolvePluginLocalizedString } from '../../packages/plugin-sdk/dist/index.js';

function view(id) {
  const manifest = JSON.parse(readFileSync(new URL(`../desktop/resources/plugins/${id}/manifest.json`, import.meta.url), 'utf8'));
  const [item] = manifest.contributes.views;
  return locale => ({ pluginId: id, pluginName: manifest.name, viewId: item.id, ref: `${id}/${item.id}`,
    title: resolvePluginLocalizedString(item.title, locale, item.id), icon: item.icon,
    placement: 'workPanel', scope: item.scope ?? 'global', order: item.order });
}
const terminalView = view(TERMINAL_VIEW.pluginId);
const browserView = view('pi.browser');

export function createPanels({ host, emit, browser, terminal, extensions }) {
  const handlers = new Map();
  const references = new BrowserReferenceBroker(emit);
  const channel = IPC.invoke;
  for (const [key, method] of [
    [channel.browserReferencesGet, 'snapshot'], [channel.browserReferencesUpdate, 'update'],
    [channel.browserReferencesClient, 'client'], [channel.browserReferencesInsert, 'insert'],
    [channel.browserReferencesClaim, 'claim'], [channel.browserReferencesAcknowledge, 'acknowledge'],
  ]) handlers.set(key, input => { references.sweep(); return references[method](input); });
  for (const [key, method] of [
    [channel.workspaceReviewTurns, 'review.turns'], [channel.workspaceReviewChanges, 'review.changes'],
    [channel.workspaceReviewContext, 'review.context'], [channel.sessionContextFiles, 'review.sessionFiles'],
  ]) handlers.set(key, input => host.call(method, input));
  handlers.set(channel.pluginViews, async ({ sessionId } = {}) => {
    const path = sessionId ? (await remote.remotePluginViewSession(host, sessionId)).projectPath
      : (await host.call('workspace.get')).workspace?.path;
    const { language } = await host.call('settings.get');
    const views = [];
    if (browser.active(path)) views.push(browserView(language));
    if (terminal.active(path)) views.push(terminalView(language));
    return extensions.views(path, language, views);
  });
  return async (name, args) => handlers.get(name)?.(...args);
}
