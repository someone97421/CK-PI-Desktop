import { copyFileSync } from 'node:fs';

export function installActivity(replace) {
  const main = 'apps/desktop/electron/main/';
  copyFileSync(new URL('./cloud-activity.ts', import.meta.url), main + 'cloud-activity.ts');

  const shutdown = 'registerShutdownHandlers({';
  replace(main + 'index.ts', shutdown, `import { bindCloudActivity } from "./cloud-activity";
bindCloudActivity(mainState, plugins, () =>
    activeTurns.size > 0 || sessionCoordination.turnFinalizations.size > 0 ||
    sessionCoordination.sessionOperationTails.size > 0 || scheduledRunsBySession.size > 0 ||
    claimedExecutionSessions.size > 0 || approvedExecutionIdsBySession.size > 0 ||
    dispatchingApprovedExecutions.size > 0 || pendingExecutionFinishes.size > 0 ||
    inFlightExecutionFinishes.size > 0 || persistenceOutbox.size() > 0 ||
    subagentContinuations.hasOutstandingWork() || plugins.hasVoiceRecording() ||
    updater.getState().status === 'downloading');
${shutdown}`);
}
