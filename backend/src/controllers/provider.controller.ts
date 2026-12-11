import { Request, Response } from 'express';
import { AIProviderRegistry } from '../../../ai/providers/registry';
import { scrubSecretsAndUrls, validateModelForRole } from '../../../shared/types/provider';
import { getInMemoryBrainProfile, updateInMemoryBrainProfile } from './brain.controller';
import { SecurityAuditService } from '../services/security-audit.service';
import { isOwnerAuthEnforced } from '../middleware/auth.middleware';

export class ProviderController {
  public static async getStatus(req: Request, res: Response): Promise<void> {
    try {
      const profile = getInMemoryBrainProfile();
      const registry = AIProviderRegistry.getInstance();
      const defaultTextType = registry.getDefaultTextType();
      const isOwner = Boolean(req.auth?.isOwner) || !isOwnerAuthEnforced();
      const status = registry.getStatus(
        false,
        defaultTextType,
        'gemini',
        profile.selectedTextModel,
        profile.selectedBackupModel,
        profile.selectedVoiceModel,
        profile.backupEnabled,
        profile.selectedLiveModel
      );

      res.status(200).json({
        success: true,
        data: {
          gatewayActive: registry.isGatewayActive(),
          text: {
            provider: status.textProvider.type,
            model: status.textProvider.model,
            backupModel: status.textProvider.backupModel,
            backupEnabled: Boolean(status.textProvider.backupEnabled),
            configured: status.textProvider.isConfigured,
            status: status.textProvider.status,
            error: isOwner ? status.textProvider.lastError : undefined,
          },
          voice: {
            provider: status.voiceProvider.type,
            model: status.voiceProvider.model,
            liveModel: status.voiceProvider.liveModel || '',
            configured: status.voiceProvider.isConfigured,
            status: status.voiceProvider.status,
            voiceId: profile.voiceSettings?.voiceId || status.voiceProvider.voiceId,
            error: isOwner ? status.voiceProvider.lastError : undefined,
            lastSuccessfulTest: isOwner ? status.voiceProvider.lastSuccessfulTest : undefined,
          },
          availableText: status.availableTextProviders?.map((p) => ({
            ...p,
            error: isOwner ? p.error : undefined,
          })),
          availableVoice: status.availableVoiceProviders?.map((p) => ({
            ...p,
            error: isOwner ? p.error : undefined,
            lastSuccessfulTest: isOwner ? p.lastSuccessfulTest : undefined,
          })),
        },
        timestamp: new Date().toISOString(),
      });
    } catch (err: any) {
      res.status(500).json({
        success: false,
        error: scrubSecretsAndUrls(err?.message || 'Failed to read provider status.'),
      });
    }
  }

  public static async selectProviders(req: Request, res: Response): Promise<void> {
    try {
      const hasTextModel = req.body?.textModel !== undefined;
      const hasBackupModel = req.body?.backupModel !== undefined;
      const hasBackupEnabled = req.body?.backupEnabled !== undefined;
      const hasVoiceModel = req.body?.voiceModel !== undefined;
      const hasLiveModel = req.body?.liveModel !== undefined;

      const textModel = typeof req.body?.textModel === 'string' ? req.body.textModel.trim() : '';
      const backupModel = typeof req.body?.backupModel === 'string' ? req.body.backupModel.trim() : '';
      const voiceModel = typeof req.body?.voiceModel === 'string' ? req.body.voiceModel.trim() : '';
      const liveModel = typeof req.body?.liveModel === 'string' ? req.body.liveModel.trim() : '';
      const theme: any = req.body?.theme;

      if (hasTextModel && textModel) {
        const check = validateModelForRole(textModel, 'chat');
        if (!check.valid) {
          res.status(400).json({ success: false, code: check.code, error: check.error });
          return;
        }
      }

      if (hasBackupModel && backupModel) {
        const check = validateModelForRole(backupModel, 'backup');
        if (!check.valid) {
          res.status(400).json({ success: false, code: check.code, error: check.error });
          return;
        }
      }

      if (hasVoiceModel && voiceModel) {
        const check = validateModelForRole(voiceModel, 'tts');
        if (!check.valid) {
          res.status(400).json({ success: false, code: check.code, error: check.error });
          return;
        }
      }

      if (hasLiveModel && liveModel) {
        const check = validateModelForRole(liveModel, 'live');
        if (!check.valid) {
          res.status(400).json({ success: false, code: check.code, error: check.error });
          return;
        }
      }

      const registry = AIProviderRegistry.getInstance();
      const activeTextType = registry.getDefaultTextType();
      registry.setDefaultTextType(activeTextType);
      registry.setDefaultVoiceType('gemini');
      registry.setSelectedModels({
        ...(hasTextModel ? { textModel } : {}),
        ...(hasBackupModel ? { backupModel } : {}),
        ...(hasBackupEnabled ? { backupEnabled: Boolean(req.body.backupEnabled) } : {}),
        ...(hasVoiceModel ? { voiceModel } : {}),
        ...(hasLiveModel ? { liveModel } : {}),
      });

      const updated = updateInMemoryBrainProfile({
        selectedTextProvider: activeTextType,
        selectedVoiceProvider: 'gemini',
        ...(hasTextModel ? { selectedTextModel: textModel } : {}),
        ...(hasBackupModel ? { selectedBackupModel: backupModel } : {}),
        ...(hasBackupEnabled ? { backupEnabled: Boolean(req.body.backupEnabled) } : {}),
        ...(hasVoiceModel ? { selectedVoiceModel: voiceModel } : {}),
        ...(hasLiveModel ? { selectedLiveModel: liveModel } : {}),
        ...(hasTextModel || hasBackupModel || hasBackupEnabled || hasVoiceModel || hasLiveModel
          ? { modelSelectionUpdatedAt: new Date().toISOString() }
          : {}),
        ...(theme ? { theme } : {}),
      });

      SecurityAuditService.record({
        eventType: registry.isGatewayActive() ? 'gateway_config_changed' : 'provider_config_changed',
        severity: 'info',
        actorUserId: req.auth?.userId,
        actorEmail: req.auth?.email,
        actorRole: req.auth?.role,
        ip: req.ip || req.socket?.remoteAddress || 'unknown',
        method: req.method,
        path: req.originalUrl || req.path,
        statusCode: 200,
        summary: `Owner updated active provider models (${updated.selectedTextModel || 'unset'} / ${updated.selectedBackupModel || 'unset'} / ${updated.selectedVoiceModel || 'unset'} / ${updated.selectedLiveModel || 'unset'}).`,
        details: {
          textProvider: activeTextType,
          textModel: updated.selectedTextModel,
          backupModel: updated.selectedBackupModel,
          backupEnabled: updated.backupEnabled,
          voiceModel: updated.selectedVoiceModel,
          liveModel: updated.selectedLiveModel,
        },
      });

      res.status(200).json({
        success: true,
        message: 'Active AI models and preferences updated successfully.',
        data: {
          textProvider: activeTextType,
          voiceProvider: 'gemini',
          textModel: updated.selectedTextModel,
          backupModel: updated.selectedBackupModel,
          backupEnabled: Boolean(updated.backupEnabled),
          voiceModel: updated.selectedVoiceModel,
          liveModel: updated.selectedLiveModel || '',
        },
        timestamp: new Date().toISOString(),
      });
    } catch (err: any) {
      console.error('[ProviderController] selectProviders error:', err);
      res.status(500).json({
        success: false,
        error: scrubSecretsAndUrls(err?.message || "Couldn't save. Please try again."),
      });
    }
  }

  public static async testText(req: Request, res: Response): Promise<void> {
    try {
      const requestedModel: string | undefined =
        typeof req.body?.model === 'string' && req.body.model.trim()
          ? req.body.model.trim()
          : undefined;

      const registry = AIProviderRegistry.getInstance();
      const candidateModel = requestedModel ?? registry.getActiveTextModel();
      const check = validateModelForRole(candidateModel, 'chat');
      if (!check.valid) {
        res.status(400).json({
          success: false,
          code: check.code,
          error: check.error,
          timestamp: new Date().toISOString(),
        });
        return;
      }

      const activeTextType = registry.getDefaultTextType();
      const result = await registry.testTextProvider(activeTextType, check.cleaned);

      SecurityAuditService.record({
        eventType: 'provider_tested',
        severity: 'info',
        actorUserId: req.auth?.userId,
        actorEmail: req.auth?.email,
        actorRole: req.auth?.role,
        ip: req.ip || req.socket?.remoteAddress || 'unknown',
        method: req.method,
        path: req.originalUrl || req.path,
        statusCode: 200,
        summary: `Owner tested text provider (${activeTextType}:${result.model}): ${result.success ? 'connected' : 'failed'}.`,
      });

      res.status(200).json({
        success: result.success,
        data: {
          provider: activeTextType,
          model: result.model,
          latencyMs: result.latencyMs,
          status: result.status,
          code: result.code,
          message: result.success ? `${result.model} connected successfully.` : result.error,
          error: result.error,
        },
        timestamp: new Date().toISOString(),
      });
    } catch (err: any) {
      res.status(500).json({
        success: false,
        error: scrubSecretsAndUrls(err?.message || 'Text provider test failed.'),
        timestamp: new Date().toISOString(),
      });
    }
  }

  public static async testVoice(req: Request, res: Response): Promise<void> {
    try {
      const requestedModel: string | undefined =
        typeof req.body?.model === 'string' && req.body.model.trim()
          ? req.body.model.trim()
          : undefined;

      const registry = AIProviderRegistry.getInstance();
      const candidateModel = requestedModel ?? registry.getActiveVoiceModel();
      const check = validateModelForRole(candidateModel, 'tts');
      if (!check.valid) {
        res.status(400).json({
          success: false,
          code: check.code,
          error: check.error,
          timestamp: new Date().toISOString(),
        });
        return;
      }

      const result = await registry.testVoiceProvider('gemini', check.cleaned);

      SecurityAuditService.record({
        eventType: 'provider_tested',
        severity: 'info',
        actorUserId: req.auth?.userId,
        actorEmail: req.auth?.email,
        actorRole: req.auth?.role,
        ip: req.ip || req.socket?.remoteAddress || 'unknown',
        method: req.method,
        path: req.originalUrl || req.path,
        statusCode: 200,
        summary: `Owner tested voice provider (gemini:${result.model}): ${result.success ? 'connected' : 'failed'}.`,
      });

      res.status(200).json({
        success: result.success,
        data: {
          provider: 'gemini',
          model: result.model,
          voiceId: result.voiceId,
          latencyMs: result.latencyMs,
          audioUrl: result.audioUrl,
          status: result.status,
          code: result.code,
          message: result.success ? 'Voice generated successfully' : result.error,
          error: result.error,
        },
        timestamp: new Date().toISOString(),
      });
    } catch (err: any) {
      res.status(500).json({
        success: false,
        error: scrubSecretsAndUrls(err?.message || 'Voice provider test failed.'),
        timestamp: new Date().toISOString(),
      });
    }
  }
}
