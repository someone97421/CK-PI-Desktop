import { copyFileSync } from 'node:fs';
import { join } from 'node:path';

export function installProjects(replace, root) {
  const main = 'apps/desktop/electron/main/';
  const src = 'apps/desktop/src/';
  const ipc = main + 'ipc/workspace-ipc.ts';
  const slice = src + 'stores/slices/project-slice.ts';
  const dialog = src + 'components/ProjectCreateDialog.tsx';
  const edit = src + 'components/ProjectEditDialog.tsx';
  copyFileSync(new URL('./create.ts', import.meta.url), join(root, main, 'cloud-project.ts'));

  // 主进程一次完成建目录和注册，不把两次写入拆成两个网页请求。
  replace(ipc, 'import { clipboard } from "electron";', `import { clipboard } from "electron";
import { createCloudProject } from '../cloud-project';`);
  replace(ipc, 'async (input: { name?: unknown; folders?: unknown } = {}) => {',
    'async (input: { name?: unknown; folders?: unknown; newFolderIn?: unknown } = {}) => {');
  replace(ipc, '      if (!name || folders.length === 0) {', `      if (input.newFolderIn !== undefined) {
        const created = await createCloudProject(host, name, input.newFolderIn);
        await invalidateCacheWarming();
        void refreshProjectGroups(host);
        return created;
      }
      if (!name || folders.length === 0) {`);
  replace(src + 'lib/api.ts', '  createProjectGroup: (name: string, folders: string[]) =>', `  createCloudProject: (name: string, newFolderIn: string) =>
    invoke<{ group: ProjectGroupRecord }>(IPC.invoke.projectGroupCreate, { name, newFolderIn }),
  createProjectGroup: (name: string, folders: string[]) =>`);
  replace(src + 'stores/app-state.ts', '  createProjectFromFolders: (input: {', `  createCloudProject: (name: string, parent: string) => Promise<void>;
  createProjectFromFolders: (input: {`);
  replace(slice, '  | "createProjectFromFolders"', '  | "createCloudProject"\n  | "createProjectFromFolders"');
  replace(slice, `  const created = await api.createProjectGroup(normalizedName, orderedFolders);`, `  const created = await api.createProjectGroup(normalizedName, orderedFolders);
  await activateCreatedGroup({ get, set, runtime }, created, intent, normalizedName);
}

async function activateCreatedGroup(
  { get, set, runtime }: Pick<ProjectSliceDependencies, 'get' | 'set' | 'runtime'>,
  created: Awaited<ReturnType<typeof api.createProjectGroup>>,
  intent: ReturnType<SessionRuntime['beginNavigationIntent']>, normalizedName: string,
) {`);
  replace(slice, '    createProjectFromFolders: async ({ name, folders, primaryPath }) =>', `    createCloudProject: async (name, parent) => {
      const intent = runtime.beginNavigationIntent();
      const created = await api.createCloudProject(name, parent);
      await activateCreatedGroup({ get, set, runtime }, created, intent, name);
    },
    createProjectFromFolders: async ({ name, folders, primaryPath }) =>`);

  // 复用原表单、文件夹列表和 Git 克隆，只在 Cloud 增加默认来源与折叠入口。
  replace(dialog, 'type ProjectSource = "local"', 'type ProjectSource = "new" | "local"');
  replace(dialog, `  useBlockingOverlay();
  const { t } = useTranslation();`, `  useBlockingOverlay();
  const { t, i18n } = useTranslation();
  const createCloudProject = useAppStore(state => state.createCloudProject);
  const zh = i18n.language.startsWith('zh');
  const [advanced, setAdvanced] = useState(!!initialRemoteHostKey);`);
  replace(dialog, 'useState<ProjectSource>(initialRemoteHostKey ? "remote" : "local")', 'useState<ProjectSource>(initialRemoteHostKey ? "remote" : "new")');
  replace(dialog, 'setSource(initialRemoteHostKey ? "remote" : "local");', 'setSource(initialRemoteHostKey ? "remote" : "new");');
  replace(dialog, 'const [cloneParent, setCloneParent] = useState("");', 'const [cloneParent, setCloneParent] = useState("/data/projects");');
  replace(dialog, '    setCloneParent("");', '    setCloneParent("/data/projects");');
  replace(dialog, '  const defaultName = defaultProjectName({', '  const defaultName = source === "new" ? "" : defaultProjectName({');
  replace(dialog, '      const result = await api.pickProjectFolders();\n      if (result.canceled || result.folders.length === 0) return;\n      setCloneParent',
    '      const result = await api.pickProjectFolders({ single: true, defaultPath: cloneParent });\n      if (result.canceled || result.folders.length === 0) return;\n      setCloneParent');
  replace(dialog, '      if (source === "remote" && remoteProject) {', `      if (source === 'new') {
        await createCloudProject(projectName, cloneParent);
      } else if (source === "remote" && remoteProject) {`);
  replace(dialog, '                  : !projectName || folders.length === 0 || busy', '                  : !projectName || (source === "local" && folders.length === 0) || busy');
  replace(dialog, `            <section
              className="project-create-dialog-section project-create-dialog-source-section"`, `            <Button type="button" variant="ghost" size="sm" style={{ alignSelf: 'flex-start' }}
              aria-expanded={advanced} disabled={busy} onClick={() => setAdvanced(!advanced)}>
              {advanced ? '▾ ' : '▸ '}{zh ? '高级选项' : 'Advanced'}
              {!advanced && source !== 'new' && (' · ' + (source === 'git' ? 'Git' : source === 'remote' ? t('remote:remote') : zh ? '已有目录' : 'Existing folders'))}
            </Button>
            {advanced && <>
            <section
              className="project-create-dialog-section project-create-dialog-source-section"`);
  replace(dialog, `                aria-label={t("project.createSourceLabel")}
              >`, `                aria-label={t("project.createSourceLabel")}
              >
                <Button type="button" data-project-source="new" aria-pressed={source === 'new'}
                  className={'project-create-dialog-source-option' + (source === 'new' ? ' is-active' : '')}
                  disabled={busy} onClick={() => setSource('new')}>
                  <IconFolder size={15} aria-hidden />{zh ? '新建目录' : 'New folder'}
                </Button>`);
  replace(dialog, '{t("project.createComputer")}', `{zh ? '已有目录' : 'Existing folders'}`);
  replace(dialog, '            ) : source === "local" ? (', `            ) : source === 'new' ? (
              <Button type="button" className="project-create-dialog-location is-chosen"
                onClick={() => void chooseCloneParent()} disabled={busy || folderPickerBusy} title={cloneParent}>
                <IconFolder size={17} aria-hidden />
                <span className="project-create-dialog-location-copy">
                  <span className="project-create-dialog-location-title">{zh ? '保存位置' : 'Save in'}</span>
                  <span className="project-create-dialog-location-path">{cloneParent}</span>
                </span>
              </Button>
            ) : source === "local" ? (`);
  replace(dialog, `            )}
          </div>

          <div className="project-create-dialog-actions">`, `            )}
            </>}
          </div>

          <div className="project-create-dialog-actions">`);
  replace(edit, 'const result = await api.pickProjectFolders();', 'const result = await api.pickProjectFolders({ defaultPath: primaryPath });');
  replace(edit, 't("project.createComputer")', `(i18n.language.startsWith('zh') ? '云端' : 'Cloud')`);
  replace(src + 'components/ProjectFolderPicker.tsx', 'const { t } = useTranslation();', 'const { t, i18n } = useTranslation();');
  replace(src + 'components/ProjectFolderPicker.tsx', 't("project.createComputer")', `i18n.language.startsWith('zh') ? '云端' : 'Cloud'`);
}
