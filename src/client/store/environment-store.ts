import {
  getRecommendedInitialPacksForGpu,
  hydrateCuratedModelPacks,
  type BootstrapJobMode,
  type BootstrapModelPackId,
  type ComfyScratchPublicSettings,
  type ComfyScratchSettingsPatchRequest,
  type CuratedCustomNodeId,
  type CustomTwinGpuProfileInput,
  type DiscoveredDistroCandidate,
  type EnvironmentDiagnosticReport,
  type HydratedModelPackCard,
  type TwinGpuProfileId,
} from '../../shared/index.js';
import type { EnvDrawerTab, EnvModelCategoryFilter, ManualEnvironmentPathsInput } from './studio-types.js';
import { LoraTrainingStore } from './lora-training-store.js';

export class EnvironmentStore extends LoraTrainingStore {
  // ==================== T011: Distro Compatibility & Auto-Adaptive Bootstrap ====================

  openEnvDrawer(options?: {
    readonly tab?: EnvDrawerTab;
    readonly categoryFilter?: EnvModelCategoryFilter;
    readonly bootstrapMode?: BootstrapJobMode;
  }): void {
    const inferredMode: BootstrapJobMode =
      options?.bootstrapMode ??
      (this.health.simulatorMode === 'disabled' ? 'models_only' : 'full_engine_and_models');
    const inferredTab: EnvDrawerTab =
      options?.tab ??
      (this.env.job &&
      (this.env.job.status === 'running' || this.env.job.status === 'awaiting_confirmation')
        ? 'bootstrap'
        : this.health.hasExistingLocalDistro && this.health.simulatorMode === 'rx9070xt_twin'
          ? 'existing'
          : 'bootstrap');

    this.env = {
      ...this.env,
      open: true,
      activeTab: inferredTab,
      bootstrapMode: inferredMode,
      ...(options?.categoryFilter ? { categoryFilter: options.categoryFilter } : {}),
      unreadAgentPlanCount: 0,
      lastErrorZh: null,
    };
    this.emit();
    void this.refreshEnvironmentInspection();
    if (inferredTab === 'settings' || this.hostCapabilities.showBuiltinSettingsTab) {
      void this.refreshHostSettings();
    }
  }

  closeEnvDrawer(): void {
    if (!this.env.open) return;
    this.env = {
      ...this.env,
      open: false,
      lastErrorZh: null,
      enrollmentTicket: null,
    };
    this.emit();
  }

  clearEnvError(): void {
    if (!this.env.lastErrorZh) return;
    this.env = {
      ...this.env,
      lastErrorZh: null,
    };
    this.emit();
  }

  dismissEnrollmentTicket(): void {
    if (!this.env.enrollmentTicket) return;
    this.env = {
      ...this.env,
      enrollmentTicket: null,
    };
    this.emit();
  }

  dismissEnvBanner(): void {
    if (this.env.bannerDismissed) return;
    this.env = {
      ...this.env,
      bannerDismissed: true,
    };
    this.emit();
  }

  setEnvTab(tab: EnvDrawerTab): void {
    if (this.env.activeTab === tab) return;
    this.env = {
      ...this.env,
      activeTab: tab,
      lastErrorZh: null,
    };
    this.emit();
    if (tab === 'settings') {
      void this.refreshHostSettings();
    }
  }

  async refreshHostSettings(): Promise<ComfyScratchPublicSettings | null> {
    if (!this.transport.fetchHostSettings) return this.hostSettings.data;
    this.hostSettings = {
      ...this.hostSettings,
      isLoading: true,
      lastErrorZh: null,
    };
    this.emit();
    try {
      const res = await this.transport.fetchHostSettings();
      if (res.ok && res.settings) {
        this.hostCapabilities = this.mergeHostCapabilities(res.settings.hostCapabilities);
        this.hostSettings = {
          ...this.hostSettings,
          data: res.settings,
          isLoading: false,
          lastErrorZh: null,
        };
        this.emit();
        return res.settings;
      }
      this.hostSettings = {
        ...this.hostSettings,
        isLoading: false,
        lastErrorZh: res.error ?? '读取运行设置失败',
      };
      this.emit();
      return null;
    } catch {
      this.hostSettings = {
        ...this.hostSettings,
        isLoading: false,
        lastErrorZh: '无法连接宿主读取运行设置',
      };
      this.emit();
      return null;
    }
  }

  async saveHostSettings(patch: ComfyScratchSettingsPatchRequest): Promise<boolean> {
    if (!this.transport.updateHostSettings) return false;
    this.hostSettings = {
      ...this.hostSettings,
      isSaving: true,
      lastErrorZh: null,
    };
    this.emit();
    try {
      const res = await this.transport.updateHostSettings(patch);
      if (res.ok && res.settings) {
        if (res.health) {
          this.health = res.health;
        }
        this.hostCapabilities = this.mergeHostCapabilities(res.settings.hostCapabilities);
        this.hostSettings = {
          data: res.settings,
          isLoading: false,
          isSaving: false,
          lastErrorZh: null,
          lastSavedAt: new Date(this.now()).toISOString(),
        };
        this.flashStatus('运行设置已保存并热生效');
        this.emit();
        return true;
      }
      this.hostSettings = {
        ...this.hostSettings,
        isSaving: false,
        lastErrorZh: res.error ?? '保存设置失败，请检查输入项',
      };
      this.emit();
      return false;
    } catch {
      this.hostSettings = {
        ...this.hostSettings,
        isSaving: false,
        lastErrorZh: '保存设置请求异常',
      };
      this.emit();
      return false;
    }
  }

  setEnvCategoryFilter(categoryFilter: EnvModelCategoryFilter): void {
    this.env = {
      ...this.env,
      categoryFilter,
    };
    this.emit();
  }

  setEnvBootstrapMode(bootstrapMode: BootstrapJobMode): void {
    this.env = {
      ...this.env,
      bootstrapMode,
      lastErrorZh: null,
    };
    this.emit();
  }

  setEnvTargetRootDir(targetRootDirInput: string): void {
    this.env = {
      ...this.env,
      targetRootDirInput,
    };
    this.emit();
  }

  setEnvCustomScanDir(customScanDirInput: string): void {
    this.env = {
      ...this.env,
      customScanDirInput,
    };
    this.emit();
  }

  protected recomputeHydratedCuratedPacks(selectedIds: readonly BootstrapModelPackId[]): readonly HydratedModelPackCard[] {
    if (!this.env.report) return this.env.curatedPacks;
    return hydrateCuratedModelPacks({
      gpu: this.env.report.detectedGpu,
      installedFiles: this.env.report.installedModelFiles,
      selectedPackIds: selectedIds,
    });
  }

  toggleSelectedModelPack(packId: BootstrapModelPackId): void {
    const exists = this.env.selectedPackIds.includes(packId);
    const nextSelected = exists
      ? this.env.selectedPackIds.filter((id) => id !== packId)
      : [...this.env.selectedPackIds, packId];
    this.env = {
      ...this.env,
      selectedPackIds: nextSelected,
      curatedPacks: this.recomputeHydratedCuratedPacks(nextSelected),
      lastErrorZh: null,
    };
    this.emit();
  }

  selectQuickPackBundle(
    bundle: 'gpu_recommended' | 'anime_starter' | 'photoreal_oriental' | 'engine_only',
  ): void {
    let nextSelected: BootstrapModelPackId[];
    if (bundle === 'engine_only') {
      nextSelected = [];
    } else if (bundle === 'anime_starter') {
      nextSelected = ['illustrious_xl_v20', 'noobai_xl_v11', 'essential_upscale_vae_kit'];
    } else if (bundle === 'photoreal_oriental') {
      nextSelected = ['juggernaut_xl_v11', 'helloworld_xl_70', 'essential_upscale_vae_kit'];
    } else if (this.env.report) {
      nextSelected = [...getRecommendedInitialPacksForGpu(this.env.report.detectedGpu)];
    } else {
      nextSelected = ['illustrious_xl_v20', 'juggernaut_xl_v11', 'essential_upscale_vae_kit'];
    }

    this.env = {
      ...this.env,
      selectedPackIds: nextSelected,
      curatedPacks: this.recomputeHydratedCuratedPacks(nextSelected),
      lastErrorZh: null,
    };
    this.emit();
  }

  async refreshEnvironmentInspection(): Promise<EnvironmentDiagnosticReport | null> {
    if (!this.transport.inspectEnvironment) return null;
    this.env = { ...this.env, isLoading: true, lastErrorZh: null };
    this.emit();

    try {
      const res = await this.transport.inspectEnvironment();
      if (!res.ok || !res.report) {
        this.env = {
          ...this.env,
          isLoading: false,
          lastErrorZh: res.error ?? '读取环境体检报告失败',
        };
        this.emit();
        return null;
      }

      const recVol =
        res.report.diskVolumes.find((v) => v.recommended) ?? res.report.diskVolumes[0];
      const nextTargetInput =
        this.env.targetRootDirInput.trim() || recVol?.defaultInstallRoot || '';

      const autoSelected =
        this.env.report === null && res.report.detectedGpu.canBootstrapLocal
          ? [...getRecommendedInitialPacksForGpu(res.report.detectedGpu)]
          : this.env.selectedPackIds;

      const hydratedPacks = hydrateCuratedModelPacks({
        gpu: res.report.detectedGpu,
        installedFiles: res.report.installedModelFiles,
        selectedPackIds: autoSelected,
      });

      this.env = {
        ...this.env,
        isLoading: false,
        report: res.report,
        discoveredDistros: res.discoveredDistros ?? this.env.discoveredDistros,
        curatedPacks: hydratedPacks,
        selectedPackIds: autoSelected,
        targetRootDirInput: nextTargetInput,
        bootstrapMode:
          res.report.simulatorMode === 'disabled' ? 'models_only' : this.env.bootstrapMode,
        job: res.bootstrapJob !== undefined ? res.bootstrapJob : this.env.job,
        customNodes:
          res.customNodes ?? res.report.installedCustomNodes ?? this.env.customNodes,
        customNodeJob:
          res.customNodeJob !== undefined ? res.customNodeJob : this.env.customNodeJob,
        ...(res.twinProfiles
          ? {
              twinActiveProfileId: res.twinProfiles.activeProfileId,
              twinProfiles: res.twinProfiles.profiles,
            }
          : {}),
        localModels: res.report.installedModelFiles,
      };
      this.lora = {
        ...this.lora,
        allLocalLoras: res.report.installedModelFiles.loras,
      };
      this.emit();
      return res.report;
    } catch (err) {
      this.env = {
        ...this.env,
        isLoading: false,
        lastErrorZh: err instanceof Error ? err.message : '环境体检请求失败',
      };
      this.emit();
      return null;
    }
  }

  async scanForLocalDistros(customDir?: string): Promise<void> {
    if (!this.transport.scanExistingDistros) return;
    const dir = (customDir ?? this.env.customScanDirInput).trim() || undefined;
    this.env = { ...this.env, isLoading: true, lastErrorZh: null };
    this.emit();

    try {
      const res = await this.transport.scanExistingDistros(dir);
      if (!res.ok) {
        this.env = {
          ...this.env,
          isLoading: false,
          lastErrorZh: res.error ?? '扫描整合包失败',
        };
        this.emit();
        return;
      }
      this.env = {
        ...this.env,
        isLoading: false,
        discoveredDistros: res.candidates ?? [],
      };
      this.emit();
    } catch (err) {
      this.env = {
        ...this.env,
        isLoading: false,
        lastErrorZh: err instanceof Error ? err.message : '扫描整合包异常',
      };
      this.emit();
    }
  }

  /**
   * BUG-6 Primary Path: External attach for untrusted portable / Qiuye distributions.
   * Reuses `primaryAssetRoot` models/outputs & connects to `:8188` WITHOUT sending
   * `comfyInstallDir` / `pythonExecPath`, avoiding `E_ENV_UNTRUSTED_ENTRYPOINT` 400 errors.
   */
  async attachDiscoveredDistroExternal(
    candidate: DiscoveredDistroCandidate,
    comfyBaseUrl?: string,
  ): Promise<boolean> {
    if (!this.transport.applyEnvironmentConfig) return false;
    this.env = { ...this.env, isApplying: true, lastErrorZh: null };
    this.emit();

    try {
      const trimmedBase = comfyBaseUrl?.trim();
      const res = await this.transport.applyEnvironmentConfig({
        simulatorMode: 'disabled',
        comfySharedDir: candidate.primaryAssetRoot,
        ...(trimmedBase ? { comfyBaseUrl: trimmedBase } : {}),
        hardwareProfile: 'auto',
      });
      if (!res.ok) {
        this.env = {
          ...this.env,
          isApplying: false,
          lastErrorZh: res.error ?? '外部附着接入整合包失败',
        };
        this.emit();
        return false;
      }
      if (res.health) {
        this.health = res.health;
      }
      if (res.workspace) {
        this.adoptAuthoritativeWorkspace(res.workspace, {
          workspaceRevision: (res as { workspaceRevision?: number }).workspaceRevision,
        });
      }
      this.env = {
        ...this.env,
        isApplying: false,
        bootstrapMode: 'models_only',
        ...(res.report
          ? {
              report: res.report,
              localModels: res.report.installedModelFiles,
              curatedPacks: hydrateCuratedModelPacks({
                gpu: res.report.detectedGpu,
                installedFiles: res.report.installedModelFiles,
                selectedPackIds: this.env.selectedPackIds,
              }),
            }
          : {}),
      };
      const reachable = Boolean(res.report?.externalEndpointReachable);
      this.flashStatus(
        reachable
          ? `已外部附着接入「${candidate.labelZh}」（共用模型库 · :8188 在线）`
          : `已外部附着接入「${candidate.labelZh}」（共用模型库已绑定；请启动本地启动器后自动连接 :8188）`,
      );
      this.emit();
      return true;
    } catch (err) {
      this.env = {
        ...this.env,
        isApplying: false,
        lastErrorZh: err instanceof Error ? err.message : '外部附着接入请求异常',
      };
      this.emit();
      return false;
    }
  }

  /**
   * BUG-6 Advanced Optional Path Step 1: Prepare explicit operator cold-start enrollment ticket.
   */
  async prepareColdStartEnrollment(params: {
    readonly comfyInstallDir: string;
    readonly pythonExecPath?: string;
    readonly comfySharedDir?: string;
  }): Promise<boolean> {
    if (!this.transport.prepareColdStartEnroll) return false;
    this.env = { ...this.env, isEnrollingColdStart: true, lastErrorZh: null };
    this.emit();
    try {
      const res = await this.transport.prepareColdStartEnroll({
        comfyInstallDir: params.comfyInstallDir,
        ...(params.pythonExecPath ? { pythonExecPath: params.pythonExecPath } : {}),
        ...(params.comfySharedDir ? { comfySharedDir: params.comfySharedDir } : {}),
        hardwareProfile: 'auto',
      });
      if (!res.ok || !res.ticket) {
        this.env = {
          ...this.env,
          isEnrollingColdStart: false,
          lastErrorZh: res.error ?? '生成冷启授权确认单失败',
        };
        this.emit();
        return false;
      }
      this.env = {
        ...this.env,
        isEnrollingColdStart: false,
        enrollmentTicket: res.ticket,
      };
      this.emit();
      return true;
    } catch (err) {
      this.env = {
        ...this.env,
        isEnrollingColdStart: false,
        lastErrorZh: err instanceof Error ? err.message : '冷启授权预检异常',
      };
      this.emit();
      return false;
    }
  }

  /**
   * BUG-6 Advanced Optional Path Step 2: Claim single-use token & confirm operator enrollment.
   */
  async confirmColdStartEnrollment(options?: {
    readonly acknowledgeCustomNodes?: boolean;
  }): Promise<boolean> {
    const ticket = this.env.enrollmentTicket;
    if (
      !ticket ||
      !this.transport.claimColdStartEnrollToken ||
      !this.transport.confirmColdStartEnroll
    ) {
      return false;
    }
    this.env = { ...this.env, isEnrollingColdStart: true, lastErrorZh: null };
    this.emit();
    try {
      const claim = await this.transport.claimColdStartEnrollToken(ticket.ticketId);
      if (!claim.ok || !claim.confirmationToken) {
        this.env = {
          ...this.env,
          isEnrollingColdStart: false,
          lastErrorZh: claim.error ?? '领取冷启授权凭证失败',
        };
        this.emit();
        return false;
      }
      const res = await this.transport.confirmColdStartEnroll({
        ticketId: ticket.ticketId,
        confirmationToken: claim.confirmationToken,
        userConfirmed: true,
        acknowledgeCustomNodes: options?.acknowledgeCustomNodes === true,
      });
      if (!res.ok) {
        this.env = {
          ...this.env,
          isEnrollingColdStart: false,
          lastErrorZh: res.error ?? '确认冷启授权失败',
        };
        this.emit();
        return false;
      }
      if (res.health) {
        this.health = res.health;
      }
      if (res.workspace) {
        this.adoptAuthoritativeWorkspace(res.workspace, {
          workspaceRevision: res.workspaceRevision,
        });
      }
      this.env = {
        ...this.env,
        isEnrollingColdStart: false,
        enrollmentTicket: null,
        bootstrapMode: 'models_only',
        ...(res.discoveredDistros ? { discoveredDistros: res.discoveredDistros } : {}),
        ...(res.report
          ? {
              report: res.report,
              localModels: res.report.installedModelFiles,
              curatedPacks: hydrateCuratedModelPacks({
                gpu: res.report.detectedGpu,
                installedFiles: res.report.installedModelFiles,
                selectedPackIds: this.env.selectedPackIds,
              }),
            }
          : {}),
      };
      this.flashStatus('已完成人工授权并建立 SHA-256 冷启信任锚，现可由插件按需自动冷启 ComfyUI');
      this.emit();
      return true;
    } catch (err) {
      this.env = {
        ...this.env,
        isEnrollingColdStart: false,
        lastErrorZh: err instanceof Error ? err.message : '冷启授权提交异常',
      };
      this.emit();
      return false;
    }
  }

  async bindDiscoveredDistro(candidate: DiscoveredDistroCandidate): Promise<boolean> {
    if (candidate.coldStartTrusted === false) {
      return await this.attachDiscoveredDistroExternal(candidate);
    }
    if (!this.transport.applyEnvironmentConfig) return false;
    this.env = { ...this.env, isApplying: true, lastErrorZh: null };
    this.emit();

    try {
      const res = await this.transport.applyEnvironmentConfig({
        simulatorMode: 'disabled',
        comfyInstallDir: candidate.comfyCodeDir,
        comfySharedDir: candidate.primaryAssetRoot,
        pythonExecPath: candidate.pythonExecPath,
        hardwareProfile: 'auto',
      });
      if (!res.ok) {
        this.env = {
          ...this.env,
          isApplying: false,
          lastErrorZh: res.error ?? '绑定整合包失败',
        };
        this.emit();
        return false;
      }
      if (res.health) {
        this.health = res.health;
      }
      if (res.workspace) {
        this.adoptAuthoritativeWorkspace(res.workspace, {
          workspaceRevision: (res as { workspaceRevision?: number }).workspaceRevision,
        });
      }
      this.env = {
        ...this.env,
        isApplying: false,
        bootstrapMode: 'models_only',
        ...(res.report
          ? {
              report: res.report,
              localModels: res.report.installedModelFiles,
              curatedPacks: hydrateCuratedModelPacks({
                gpu: res.report.detectedGpu,
                installedFiles: res.report.installedModelFiles,
                selectedPackIds: this.env.selectedPackIds,
              }),
            }
          : {}),
      };
      this.flashStatus(`已无损接入「${candidate.labelZh}」（原位模型互通已激活）`);
      this.emit();
      return true;
    } catch (err) {
      this.env = {
        ...this.env,
        isApplying: false,
        lastErrorZh: err instanceof Error ? err.message : '绑定整合包请求异常',
      };
      this.emit();
      return false;
    }
  }

  /**
   * v0.2.3 Wave 2B: applies manually typed / pasted paths (install dir, shared assets,
   * Python interpreter, ComfyUI base URL) through `POST /comfy-scratch/api/env/apply`.
   */
  async applyManualEnvironmentPaths(input: ManualEnvironmentPathsInput): Promise<boolean> {
    if (!this.transport.applyEnvironmentConfig) return false;
    const clean = (v: string | undefined) =>
      typeof v === 'string' ? v.trim().replace(/^"(.*)"$/, '$1').trim() : '';
    const comfyInstallDir = clean(input.comfyInstallDir);
    const comfySharedDir = clean(input.comfySharedDir);
    const pythonExecPath = clean(input.pythonExecPath);
    const comfyBaseUrl = clean(input.comfyBaseUrl);
    const fail = (msg: string): false => {
      this.env = { ...this.env, lastErrorZh: msg };
      this.emit();
      return false;
    };
    if (!comfyInstallDir && !comfySharedDir && !pythonExecPath && !comfyBaseUrl) {
      return fail('至少填一项路径或地址再应用');
    }
    const absolutePathRe = /^(?:[a-zA-Z]:[\\/]|\/)/;
    for (const [label, value] of [
      ['ComfyUI 安装目录', comfyInstallDir],
      ['共享模型目录', comfySharedDir],
      ['Python 解释器', pythonExecPath],
    ] as const) {
      if (value && !absolutePathRe.test(value)) {
        return fail(`「${label}」需要填完整的绝对路径（以盘符开头，如 E:\\...）`);
      }
      if (value && /(^|[\\/])\.\.([\\/]|$)/.test(value)) {
        return fail(`「${label}」里不能包含 .. 上级目录跳转`);
      }
    }
    let normalizedBaseUrl = '';
    let isRemoteBaseUrl = false;
    if (comfyBaseUrl) {
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(comfyBaseUrl);
      } catch {
        return fail('ComfyUI 地址格式无效，需要以 http:// 或 https:// 开头');
      }
      if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
        return fail('ComfyUI 地址需要以 http:// 或 https:// 开头');
      }
      if (parsedUrl.username !== '' || parsedUrl.password !== '') {
        return fail('ComfyUI 地址不能包含内嵌用户名或密码');
      }
      if ((parsedUrl.pathname !== '/' && parsedUrl.pathname !== '') || parsedUrl.search !== '' || parsedUrl.hash !== '') {
        return fail('ComfyUI 地址只能填协议加主机与端口，不能带子路径、查询串或锚点');
      }
      const host = parsedUrl.hostname.replace(/^\[|\]$/g, '').toLowerCase();
      const isLoopback =
        host === 'localhost' ||
        host === '127.0.0.1' ||
        host === '::1' ||
        /^127\.(?:\d{1,3}\.){2}\d{1,3}$/.test(host);
      isRemoteBaseUrl = !isLoopback;
      if (isRemoteBaseUrl && input.allowRemoteBaseUrl !== true) {
        return fail(
          `非本机地址（${parsedUrl.origin}）会将提示词和工作流发往该主机；如确认连接，请勾选「允许连接非本机 ComfyUI 地址」`,
        );
      }
      normalizedBaseUrl = parsedUrl.origin;
    }

    this.env = { ...this.env, isApplying: true, lastErrorZh: null };
    this.emit();
    try {
      const res = await this.transport.applyEnvironmentConfig({
        ...(input.exitSimulator !== false ? { simulatorMode: 'disabled' as const } : {}),
        ...(comfyInstallDir ? { comfyInstallDir } : {}),
        ...(comfySharedDir ? { comfySharedDir } : {}),
        ...(pythonExecPath ? { pythonExecPath } : {}),
        ...(normalizedBaseUrl ? { comfyBaseUrl: normalizedBaseUrl } : {}),
        ...(isRemoteBaseUrl && input.allowRemoteBaseUrl === true
          ? { allowRemoteComfyBaseUrl: true }
          : {}),
      });
      if (!res.ok) {
        this.env = { ...this.env, isApplying: false, lastErrorZh: res.error ?? '应用手动路径失败' };
        this.emit();
        return false;
      }
      if (res.health) this.health = res.health;
      if (res.workspace) {
        this.adoptAuthoritativeWorkspace(res.workspace, {
          workspaceRevision: (res as { workspaceRevision?: number }).workspaceRevision,
        });
      }
      this.env = {
        ...this.env,
        isApplying: false,
        ...(res.report
          ? {
              report: res.report,
              localModels: res.report.installedModelFiles,
              curatedPacks:
                res.curatedPacks ??
                hydrateCuratedModelPacks({
                  gpu: res.report.detectedGpu,
                  installedFiles: res.report.installedModelFiles,
                  selectedPackIds: this.env.selectedPackIds,
                }),
            }
          : {}),
      };
      const warn = res.report && (!res.report.mainPyExists || !res.report.pythonExists);
      this.flashStatus(
        warn
          ? '路径已保存，但体检发现 main.py 或 Python 解释器不存在，请核对后重新填写'
          : '已应用手动填写的路径并完成重新体检',
      );
      this.emit();
      return true;
    } catch (err) {
      this.env = {
        ...this.env,
        isApplying: false,
        lastErrorZh: err instanceof Error ? err.message : '应用手动路径请求异常',
      };
      this.emit();
      return false;
    }
  }

  async switchBackToSimulator(): Promise<boolean> {
    if (!this.transport.applyEnvironmentConfig) return false;
    this.env = { ...this.env, isApplying: true, lastErrorZh: null };
    this.emit();

    try {
      const res = await this.transport.applyEnvironmentConfig({
        simulatorMode: 'rx9070xt_twin',
      });
      if (!res.ok) {
        this.env = {
          ...this.env,
          isApplying: false,
          lastErrorZh: res.error ?? '切换仿真器失败',
        };
        this.emit();
        return false;
      }
      if (res.health) {
        this.health = res.health;
      }
      this.env = {
        ...this.env,
        isApplying: false,
        bootstrapMode: 'full_engine_and_models',
        ...(res.report ? { report: res.report } : {}),
      };
      this.flashStatus('已切回内置零显存体验沙盒（0 显存占用）');
      this.emit();
      return true;
    } catch (err) {
      this.env = {
        ...this.env,
        isApplying: false,
        lastErrorZh: err instanceof Error ? err.message : '切换零显存沙盒异常',
      };
      this.emit();
      return false;
    }
  }

  async uploadReferenceImageForBlock(
    blockId: string,
    file: { readonly name: string; readonly dataBase64: string },
  ): Promise<boolean> {
    if (!this.transport.uploadInputImage) return false;
    try {
      const res = await this.transport.uploadInputImage({
        filename: file.name,
        dataBase64: file.dataBase64,
      });
      if (!res.ok || !res.relativePath) {
        this.flashStatus(res.error ?? '参考图安全校验未通过');
        return false;
      }
      this.updateBlockParam(blockId, 'imagePath', res.relativePath);
      if (res.frozenRelPath) {
        this.updateBlockParam(blockId, 'imageFrozenPath', res.frozenRelPath);
        this.updateBlockParam(blockId, 'imageMeasuredSource', res.relativePath);
      }
      const targetBlock = this.workspace.blocks[blockId];
      if (targetBlock?.kind === 'image_load_inpaint_mask' && res.maskAreaKnown === true) {
        this.updateBlockParam(blockId, 'maskPath', res.relativePath);
        this.updateBlockParam(blockId, 'maskAreaKnown', true);
        if (typeof res.maskAreaRatio === 'number') {
          this.updateBlockParam(blockId, 'maskAreaRatio', res.maskAreaRatio);
        }
        this.updateBlockParam(blockId, 'maskMeasuredSource', res.relativePath);
        if (res.maskFrozenPath) {
          this.updateBlockParam(blockId, 'maskFrozenPath', res.maskFrozenPath);
        }
        if (res.maskFingerprint) {
          this.updateBlockParam(blockId, 'maskFingerprint', res.maskFingerprint);
        }
      }
      this.flashStatus(`参考图已通过安全校验并导入：${res.relativePath}`);
      return true;
    } catch (err) {
      this.flashStatus(err instanceof Error ? err.message : '上传参考图异常');
      return false;
    }
  }

  toggleSelectedCustomNode(nodeId: CuratedCustomNodeId): void {
    const exists = this.env.selectedNodeIds.includes(nodeId);
    const nextSelected = exists
      ? this.env.selectedNodeIds.filter((id) => id !== nodeId)
      : [...this.env.selectedNodeIds, nodeId];
    this.env = {
      ...this.env,
      selectedNodeIds: nextSelected,
      lastErrorZh: null,
    };
    this.emit();
  }

  async prepareCustomNodeInstallTicket(): Promise<boolean> {
    if (!this.transport.prepareCustomNodes) return false;
    this.env = { ...this.env, isApplying: true, lastErrorZh: null };
    this.emit();
    try {
      const res = await this.transport.prepareCustomNodes(this.env.selectedNodeIds);
      if (!res.ok || !res.job) {
        this.env = {
          ...this.env,
          isApplying: false,
          lastErrorZh: res.error ?? '生成扩展节点确认单失败',
        };
        this.emit();
        return false;
      }
      this.env = {
        ...this.env,
        isApplying: false,
        customNodeJob: res.job,
      };
      this.emit();
      return true;
    } catch (err) {
      this.env = {
        ...this.env,
        isApplying: false,
        lastErrorZh: err instanceof Error ? err.message : '生成扩展节点确认单异常',
      };
      this.emit();
      return false;
    }
  }

  async confirmAndStartCustomNodeInstall(): Promise<boolean> {
    if (!this.transport.startApprovedCustomNodes) return false;
    let ticket = this.env.customNodeJob?.ticket;
    if (ticket && !ticket.confirmationToken && this.transport.claimCustomNodeToken) {
      const claimed = await this.transport.claimCustomNodeToken(ticket.ticketId);
      if (claimed.ok && claimed.confirmationToken && this.env.customNodeJob?.ticket) {
        ticket = {
          ...this.env.customNodeJob.ticket,
          confirmationToken: claimed.confirmationToken,
        };
        this.env = {
          ...this.env,
          customNodeJob: {
            ...this.env.customNodeJob,
            ticket,
          },
        };
      }
    }
    if (!ticket?.confirmationToken) {
      this.env = {
        ...this.env,
        lastErrorZh: '当前确认单缺少单会话 confirmationToken，请点击重新生成确认单后再确认安装。',
      };
      this.emit();
      return false;
    }
    this.env = { ...this.env, isApplying: true, lastErrorZh: null };
    this.emit();
    try {
      const res = await this.transport.startApprovedCustomNodes({
        ticketId: ticket.ticketId,
        confirmationToken: ticket.confirmationToken,
        userConfirmed: true,
      });
      if (!res.ok) {
        this.env = {
          ...this.env,
          isApplying: false,
          lastErrorZh: res.error ?? '扩展节点安装失败',
        };
        this.emit();
        return false;
      }
      this.env = {
        ...this.env,
        isApplying: false,
        ...(res.job ? { customNodeJob: res.job } : {}),
        ...(res.nodes ? { customNodes: res.nodes } : {}),
      };
      if (res.compiled) {
        this.compiled = res.compiled;
      }
      this.flashStatus('✓ 扩展节点安装完成（PyTorch GPU 环境已受锁保护）');
      this.emit();
      return true;
    } catch (err) {
      this.env = {
        ...this.env,
        isApplying: false,
        lastErrorZh: err instanceof Error ? err.message : '安装扩展节点异常',
      };
      this.emit();
      return false;
    }
  }

  async recoverCustomNodeInstall(): Promise<void> {
    const job = this.env.customNodeJob;
    if (!job?.rollbackRecovery || this.env.isApplying || !this.transport.recoverCustomNode) return;
    this.env = { ...this.env, isApplying: true, lastErrorZh: null };
    this.emit();
    try {
      const res = await this.transport.recoverCustomNode(job.jobId);
      if (!res.ok) throw new Error(res.error ?? '扩展回滚未完成');
      if (res.job && this.env.customNodeJob?.jobId === job.jobId) {
        this.env = { ...this.env, customNodeJob: res.job };
      }
      this.flashStatus('已恢复扩展安装前的状态');
    } catch (err) {
      this.env = { ...this.env, lastErrorZh: err instanceof Error ? err.message : '恢复扩展失败' };
    } finally {
      this.env = { ...this.env, isApplying: false };
      this.emit();
    }
  }

  async toggleInstalledCustomNode(
    nodeId: CuratedCustomNodeId,
    enabled: boolean,
  ): Promise<boolean> {
    if (!this.transport.toggleCustomNode) return false;
    this.env = { ...this.env, isApplying: true, lastErrorZh: null };
    this.emit();
    try {
      const res = await this.transport.toggleCustomNode({ nodeId, enabled });
      if (!res.ok) {
        this.env = {
          ...this.env,
          isApplying: false,
          lastErrorZh: res.error ?? '切换扩展节点启停状态失败',
        };
        this.emit();
        return false;
      }
      this.env = {
        ...this.env,
        isApplying: false,
        ...(res.nodes ? { customNodes: res.nodes } : {}),
      };
      if (res.compiled) {
        this.compiled = res.compiled;
      }
      this.flashStatus(enabled ? '已重新启用扩展节点包' : '已将扩展节点包隔离停用 (.disabled)');
      this.emit();
      return true;
    } catch (err) {
      this.env = {
        ...this.env,
        isApplying: false,
        lastErrorZh: err instanceof Error ? err.message : '切换扩展节点状态异常',
      };
      this.emit();
      return false;
    }
  }

  async selectTwinGpuProfile(profileId: TwinGpuProfileId): Promise<boolean> {
    if (!this.transport.selectTwinProfile) return false;
    this.env = { ...this.env, isApplying: true, lastErrorZh: null };
    this.emit();
    try {
      const res = await this.transport.selectTwinProfile(profileId);
      if (!res.ok) {
        this.env = {
          ...this.env,
          isApplying: false,
          lastErrorZh: res.error ?? '切换仿真显卡画像失败',
        };
        this.emit();
        return false;
      }
      if (res.health) this.health = res.health;
      this.env = {
        ...this.env,
        isApplying: false,
        ...(res.activeProfileId ? { twinActiveProfileId: res.activeProfileId } : {}),
        ...(res.profiles ? { twinProfiles: res.profiles } : {}),
        ...(res.report ? { report: res.report } : {}),
        ...(res.curatedPacks ? { curatedPacks: res.curatedPacks } : {}),
      };
      this.flashStatus(`已切换零显存沙盒仿真显卡：${res.report?.detectedGpu.modelName ?? profileId}`);
      this.emit();
      return true;
    } catch (err) {
      this.env = {
        ...this.env,
        isApplying: false,
        lastErrorZh: err instanceof Error ? err.message : '切换仿真显卡画像异常',
      };
      this.emit();
      return false;
    }
  }

  async saveCustomTwinGpuProfile(input: CustomTwinGpuProfileInput): Promise<boolean> {
    if (!this.transport.saveCustomTwinProfile) return false;
    this.env = { ...this.env, isApplying: true, lastErrorZh: null };
    this.emit();
    try {
      const res = await this.transport.saveCustomTwinProfile(input);
      if (!res.ok) {
        this.env = {
          ...this.env,
          isApplying: false,
          lastErrorZh: res.error ?? '保存自定义仿真显卡失败',
        };
        this.emit();
        return false;
      }
      if (res.health) this.health = res.health;
      this.env = {
        ...this.env,
        isApplying: false,
        ...(res.activeProfileId ? { twinActiveProfileId: res.activeProfileId } : {}),
        ...(res.profiles ? { twinProfiles: res.profiles } : {}),
        ...(res.report ? { report: res.report } : {}),
        ...(res.curatedPacks ? { curatedPacks: res.curatedPacks } : {}),
      };
      this.flashStatus(`✓ 已新增并激活自定义仿真显卡：${res.created?.modelName ?? input.modelName}`);
      this.emit();
      return true;
    } catch (err) {
      this.env = {
        ...this.env,
        isApplying: false,
        lastErrorZh: err instanceof Error ? err.message : '保存自定义仿真显卡异常',
      };
      this.emit();
      return false;
    }
  }

  async deleteCustomTwinGpuProfile(profileId: TwinGpuProfileId): Promise<boolean> {
    if (!this.transport.deleteCustomTwinProfile) return false;
    this.env = { ...this.env, isApplying: true, lastErrorZh: null };
    this.emit();
    try {
      const res = await this.transport.deleteCustomTwinProfile(profileId);
      if (!res.ok) {
        this.env = {
          ...this.env,
          isApplying: false,
          lastErrorZh: res.error ?? '删除自定义仿真显卡失败',
        };
        this.emit();
        return false;
      }
      if (res.health) this.health = res.health;
      this.env = {
        ...this.env,
        isApplying: false,
        ...(res.activeProfileId ? { twinActiveProfileId: res.activeProfileId } : {}),
        ...(res.profiles ? { twinProfiles: res.profiles } : {}),
        ...(res.report ? { report: res.report } : {}),
        ...(res.curatedPacks ? { curatedPacks: res.curatedPacks } : {}),
      };
      this.flashStatus('已移除自定义仿真显卡画像');
      this.emit();
      return true;
    } catch (err) {
      this.env = {
        ...this.env,
        isApplying: false,
        lastErrorZh: err instanceof Error ? err.message : '删除自定义仿真显卡异常',
      };
      this.emit();
      return false;
    }
  }

  async importLocalModelWeight(artifactKey: string, sourceFilePath: string): Promise<void> {
    if (this.env.isApplying || !this.transport.importLocalModelWeight) return;
    this.env = { ...this.env, isApplying: true, lastErrorZh: null };
    this.emit();
    try {
      const result = await this.transport.importLocalModelWeight({ artifactKey, sourceFilePath });
      if (!result.ok || !result.curatedPacks) throw new Error(result.error || '权重核验失败');
      this.env = { ...this.env, curatedPacks: result.curatedPacks };
      await this.refreshEnvironmentInspection();
    } catch (err) {
      this.env = { ...this.env, lastErrorZh: err instanceof Error ? err.message : '导入权重失败' };
    } finally {
      this.env = { ...this.env, isApplying: false };
      this.emit();
    }
  }

  setLocalReleaseZipPath(localReleaseZipPath: string): void {
    this.env = { ...this.env, localReleaseZipPath };
    this.emit();
  }

  async prepareBootstrapTicket(overrideMode?: BootstrapJobMode): Promise<boolean> {
    if (!this.transport.prepareBootstrapPlan) return false;
    const mode = overrideMode ?? this.env.bootstrapMode;
    this.env = { ...this.env, isApplying: true, lastErrorZh: null };
    this.emit();

    try {
      const targetRootDir =
        mode === 'full_engine_and_models'
          ? this.env.targetRootDirInput.trim() || undefined
          : undefined;
      const res = await this.transport.prepareBootstrapPlan({
        localReleaseZipPath: mode === 'full_engine_and_models' ? this.env.localReleaseZipPath?.trim() : undefined,
        mode,
        ...(targetRootDir ? { targetRootDir } : {}),
        selectedPacks: this.env.selectedPackIds,
      });
      if (!res.ok || !res.job) {
        this.env = {
          ...this.env,
          isApplying: false,
          lastErrorZh: res.error ?? '生成确认单失败',
        };
        this.emit();
        return false;
      }
      this.env = {
        ...this.env,
        isApplying: false,
        job: res.job,
      };
      this.emit();
      return true;
    } catch (err) {
      this.env = {
        ...this.env,
        isApplying: false,
        lastErrorZh: err instanceof Error ? err.message : '生成确认单请求失败',
      };
      this.emit();
      return false;
    }
  }

  async confirmAndStartBootstrap(): Promise<boolean> {
    if (!this.transport.startApprovedBootstrap) return false;
    let ticket = this.env.job?.ticket;
    if (ticket && !ticket.confirmationToken && this.transport.claimBootstrapToken) {
      const claimed = await this.transport.claimBootstrapToken(ticket.planId);
      if (claimed.ok && claimed.confirmationToken && this.env.job?.ticket) {
        ticket = {
          ...this.env.job.ticket,
          confirmationToken: claimed.confirmationToken,
        };
        this.env = {
          ...this.env,
          job: {
            ...this.env.job,
            ticket,
          },
        };
      }
    }
    if (!ticket || !ticket.confirmationToken) {
      // If ticket came from Agent Tool (stripped token) and claim unavailable, refresh via UI prepare first!
      const prepared = await this.prepareBootstrapTicket(this.env.job?.mode);
      if (!prepared || !this.env.job?.ticket?.confirmationToken) {
        return false;
      }
    }
    const activeTicket = this.env.job!.ticket!;
    this.env = { ...this.env, isApplying: true, lastErrorZh: null };
    this.emit();

    try {
      const res = await this.transport.startApprovedBootstrap({
        planId: activeTicket.planId,
        confirmationToken: activeTicket.confirmationToken!,
        userConfirmed: true,
      });
      if (!res.ok || !res.job) {
        this.env = {
          ...this.env,
          isApplying: false,
          lastErrorZh: res.error ?? '启动部署被拦截',
        };
        this.emit();
        return false;
      }
      this.env = {
        ...this.env,
        isApplying: false,
        job: res.job,
      };
      this.emit();
      return true;
    } catch (err) {
      this.env = {
        ...this.env,
        isApplying: false,
        lastErrorZh: err instanceof Error ? err.message : '启动部署请求异常',
      };
      this.emit();
      return false;
    }
  }

  async cancelActiveBootstrapJob(): Promise<void> {
    if (!this.transport.cancelBootstrap) return;
    const res = await this.transport.cancelBootstrap().catch(() => ({ ok: false, job: null }));
    if (res.ok && res.job) {
      this.env = { ...this.env, job: res.job };
      this.emit();
    }
  }

  async applyBasePackToCanvas(packId: BootstrapModelPackId): Promise<boolean> {
    if (!this.transport.useInstalledBasePack) return false;
    const res = await this.transport.useInstalledBasePack(packId);
    if (!res.ok || !res.workspace) {
      this.env = {
        ...this.env,
        lastErrorZh: res.error ?? '切换画布底座失败',
      };
      this.emit();
      return false;
    }
    this.adoptAuthoritativeWorkspace(res.workspace, {
      ...(res.compiled ? { compiled: res.compiled } : {}),
      workspaceRevision: (res as { workspaceRevision?: number }).workspaceRevision,
    });
    this.flashStatus(`已切换当前画布底座并应用推荐采样参数`);
    this.emit();
    return true;
  }

}
