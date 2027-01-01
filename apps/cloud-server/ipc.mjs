import { ErrorCodes, IPC, err, isAgentLikeMode, isModeId, ok } from '../../packages/shared/dist/index.js';
import { projectKey } from './web/common.mjs';

// 只实现已有网页协议的具体操作。通道名不是 Rust RPC 方法名，不能直接转发。
export function createCloudIpc({ host, agent, root }, handlers) {
  return async function invoke(channel, args) {
    const [input] = args;
    try {
      switch (channel) {
        case IPC.invoke.projectGet:
          return ok(await host.call('workspace.get'));
        case IPC.invoke.projectGroupList:
          return ok(await host.call('project.groups.list'));
        case IPC.invoke.projectList:
          return ok(await host.call('projects.list'));
        case IPC.invoke.sessionList:
          return ok(await host.call('session.list'));
        case IPC.invoke.sessionGet: {
          const request = typeof input === 'string' ? { id: input } : input;
          if (typeof request?.id !== 'string' || !request.id.trim()) {
            return err(ErrorCodes.INVALID_ARGUMENT, '缺少会话 ID');
          }
          const { id, messageBefore, messageAround, messageLimit, contentLimit } = request;
          const result = await host.call('session.get', {
            id: id.trim(),
            ...(Number.isInteger(messageBefore) && messageBefore >= 0 && { messageBefore }),
            ...(typeof messageAround === 'string' && messageAround.trim() && { messageAround }),
            ...(Number.isInteger(messageLimit) && messageLimit > 0 && { messageLimit }),
            ...(Number.isInteger(contentLimit) && contentLimit > 0 && { contentLimit }),
          });
          if (result.session) result.pendingAsks = agent.pendingAsks(result.session.id);
          return ok(result);
        }
        case IPC.invoke.sessionCreate: {
          if (input !== undefined && (!input || typeof input !== 'object' || Array.isArray(input))) {
            return err(ErrorCodes.INVALID_ARGUMENT, '会话创建参数无效');
          }
          const request = input ?? {};
          const mode = request.mode === 'chat' ? 'plan' : request.mode ?? 'agent';
          if (!isModeId(mode)) return err(ErrorCodes.INVALID_ARGUMENT, '工作模式无效');
          // 仅这些内置模式不需要宿主生成模式快照；不能信任客户端传入的快照或临时目录。
          if ((!isAgentLikeMode(mode) && mode !== 'plan') || request.expert || request.isolated || request.temporaryWorkspacePath) {
            return err(ErrorCodes.UNSUPPORTED, '无头宿主尚未接入此类会话');
          }
          const { draftId, title, projectPath, providerId, modelId, thinkingLevel, permissionMode, fastMode } = request;
          return ok(await host.call('session.create', {
            draftId, title, projectPath: projectPath == null ? projectPath : await projectKey(root, projectPath),
            providerId, modelId, mode, thinkingLevel, permissionMode, fastMode,
          }));
        }
        default:
          for (const handle of handlers) {
            const data = await handle(channel, args);
            if (data !== undefined) return ok(data);
          }
          return err(ErrorCodes.UNSUPPORTED, '无头宿主尚未实现此操作');
      }
    } catch (error) {
      return err(error.data?.errorCode ?? error.errorCode ?? error.code ?? ErrorCodes.INTERNAL, error.message);
    }
  };
}
