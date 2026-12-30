import {
  getRecommendedInitialPacksForGpu,
  hydrateCuratedModelPacks,
  type BootstrapJobMode,
  type BootstrapModelPackId,
  type ComfyScratchPublicSettings,
  type ComfyScratchSettingsPatchRequest,
  type DiscoveredDistroCandidate,
  type EnvironmentDiagnosticReport,
  type HydratedModelPackCard,
} from '../../shared/index.js';
import type { EnvDrawerTab, EnvModelCategoryFilter } from './studio-types.js';
import { LoraTrainingStore } from './lora-training-store.js';

export const NEEDS_OPERATOR_ENROLL_ERROR_RE =
  /UNTRUSTED|外部附着|执行信任依据|缺少独立授权依据|单文件扩展|custom_nodes|摘要与宿主受管记录不一致|已漂移|信任凭据|冷启/;

export class EnvironmentDiscovery extends LoraTrainingStore {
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
        activeTab: 'existing',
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
        const errMsg = res.error ?? '绑定整合包失败';
        const canAutoEnroll =
          this.hostSettings.data?.staticColdStartOnly !== true &&
          Boolean(this.transport.prepareColdStartEnroll) &&
          NEEDS_OPERATOR_ENROLL_ERROR_RE.test(errMsg);
        if (canAutoEnroll) {
          this.env = { ...this.env, isApplying: false };
          this.emit();
          await this.prepareColdStartEnrollment({
            comfyInstallDir: candidate.comfyCodeDir,
            ...(candidate.pythonExists ? { pythonExecPath: candidate.pythonExecPath } : {}),
            comfySharedDir: candidate.primaryAssetRoot,
          });
          return false;
        }
        this.env = {
          ...this.env,
          isApplying: false,
          lastErrorZh: errMsg,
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
}
