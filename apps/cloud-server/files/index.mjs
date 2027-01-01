import { readFile } from 'node:fs/promises';
import { prompt } from '../host-modules.mjs';
import { basename, join } from 'node:path';
import { ErrorCodes, IPC } from '../../../packages/shared/dist/index.js';
import {
  getWorkspaceFileIndex, listDir, readOpenableFile, readOpenableImage, resolveChatFileRef,
  resolveRealPathForCreateWithinRoot, searchWorkspaceFiles,
} from '../../../packages/host-runtime/dist/index.js';
import { saveComposerPasteFiles } from '../../desktop/electron/main/composer-paste.ts';
import { createRendererFileReader } from '../../desktop/electron/main/renderer-file-reader.ts';
import { resolveSessionWorkspace } from '../../desktop/electron/main/runtime/session-workspace.ts';
import { fail, localPath, required } from '../web/common.mjs';

export function createFiles({ host, root, dataDir }) {
  const channel = IPC.invoke;
  const scratch = join(dataDir, 'scratch');
  const blobs = join(dataDir, 'attachments');

  const instancePath = path => localPath(root, path);

  async function workspace(input) {
    let path;
    if (input.sessionId) path = (await resolveSessionWorkspace(host, required(input.sessionId, 'sessionId'))).path;
    else if ('temporaryWorkspacePath' in input) path = input.temporaryWorkspacePath;
    else path = (await host.call('workspace.get')).workspace?.path;
    return path ? instancePath(path) : null;
  }

  // 存储目录可能尚未创建；在共享模块读写前验证已有祖先，防止目录链接指向实例外。
  async function stores(owner, subdir) {
    await localPath(root, dataDir);
    if (owner && !/^[A-Za-z0-9_-]+$/.test(owner)) fail('附件所属会话无效');
    const paths = ['scratch', 'attachments'];
    if (owner) paths.push(join('scratch', owner));
    if (subdir) paths.push(join('scratch', owner, subdir));
    await Promise.all(paths.map(async path => {
      if (!await resolveRealPathForCreateWithinRoot(dataDir, path)) fail('附件目录不在实例内');
    }));
    return [scratch, blobs];
  }

  async function resolveRef(input) {
    const path = await workspace(input);
    await stores(input.sessionId);
    const match = await resolveChatFileRef(required(input.ref, 'ref'), {
      project: path ? [{ path, name: basename(path), primary: true }] : [],
      scratch: input.sessionId ? join(scratch, input.sessionId) : null,
      containment: [{ kind: 'scratch', path: scratch }],
      attachments: blobs,
    }, { allowDirectory: input.allowDirectory === true });
    if (match) match.absolutePath = await instancePath(match.absolutePath);
    return { match };
  }

  const rendererFile = createRendererFileReader({
    isRemote: async () => false,
    resolve: ({ path, sessionId }) => resolveRef({ ref: path, sessionId }),
  });

  async function paste({ sessionId, draftId, files }) {
    let owner;
    if (draftId) {
      if (typeof draftId !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(draftId)) fail('草稿 ID 无效');
      owner = draftId.toLowerCase();
    } else {
      owner = required(sessionId, 'sessionId');
      const { session } = await host.call('session.get', { id: owner, messageLimit: 1, contentLimit: 1 });
      if (!session) fail('会话不存在', ErrorCodes.NOT_FOUND);
    }
    await stores(owner, 'pasted');
    return { files: await saveComposerPasteFiles(dataDir, owner, files) };
  }

  async function rendererUpload({ sessionId, draftId, files }) {
    // 远控在回调结束后删除暂存文件，保留浏览器给出的原名而非暂存名。
    const imported = await Promise.all(files.map(async ({ name, mimeType, path }) => ({
      name, mimeType, data: await readFile(await instancePath(path)),
    })));
    return paste({ sessionId, draftId, files: imported });
  }

  async function prepareAttachments({ sessionId, projectPath, content, attachments, capabilities }) {
    await stores(sessionId, 'replayed');
    const path = projectPath ? await instancePath(projectPath) : await workspace({ sessionId });
    for (const attachment of attachments) {
      if (attachment.localReference !== undefined) fail('网页不能使用桌面本地文件令牌');
      if (attachment.lineRange) await instancePath(attachment.path);
    }
    const prepared = await prompt.preparePromptAttachments(
      dataDir, sessionId, path, attachments, capabilities.supportsVision === true, capabilities, content,
    );
    return {
      content: prompt.appendPromptFallbackPaths(content, prepared),
      messages: prepared.map(item => item.message),
      attachments: prepared.filter(item => item.mediaRef || item.inlineData || item.message.lineRange)
        .map(({ message, mediaRef, inlineData, fallbackPath }) => ({
          path: message.ref, name: message.name, kind: message.kind, size: message.size,
          mimeType: message.mimeType, lineRange: message.lineRange, inlinePath: message.inlinePath,
          data: inlineData, mediaRef,
          ...(mediaRef && message.kind === 'file' ? { mediaSourcePath: fallbackPath } : {}),
        })),
    };
  }

  async function invoke(key, [input = {}]) {
    switch (key) {
      case channel.fsList: {
        const path = await workspace(input);
        if (!path) fail('需要工作区');
        return { entries: await listDir(path, input.path ?? '') };
      }
      case channel.fsIndex:
      case channel.fsSearch: {
        const path = await workspace(input);
        if (!path) return { entries: [], truncated: false };
        return key === channel.fsIndex ? getWorkspaceFileIndex(path) : searchWorkspaceFiles(path, input.query ?? '');
      }
      case channel.fsRead:
        return readOpenableFile(required(input.path, 'path'), await workspace(input), await stores(), input.mimeType);
      case channel.fsReadImageDataUrl:
        return readOpenableImage(required(input.ref, 'ref'), await workspace(input), await stores(), input.mimeType);
      case channel.sessionGetScratchPath: {
        const sessionId = required(input.sessionId, 'sessionId');
        await stores(sessionId);
        const { path } = await host.call('session.getScratchPath', { sessionId });
        return { path: await instancePath(path) };
      }
      case channel.fsResolveRef:
        return resolveRef(input);
      case channel.composerPasteFiles:
        if (!Array.isArray(input.files)) fail('缺少粘贴文件');
        return paste({ ...input, files: input.files.map(({ name, mimeType, data }) => ({
          name, mimeType, data: Buffer.from(data, 'base64'),
        })) });
    }
  }

  return { invoke, rendererFile, rendererUpload, prepareAttachments };
}
