import env from '../config/env.js';
import { Setting } from '../models/index.js';
import { auditLogRepository } from '../repositories/log.repository.js';
import { AUDIT_ACTION, AUDIT_SEVERITY } from '../constants/audit.js';
import { encryptAES, decryptAES } from '../utils/crypto.util.js';
import { ValidationError } from '../helpers/error.helper.js';

export const RKVROBO_CONFIG_KEY = 'recharge.rkvrobo.config';

const DEFAULT_JIO_AMOUNTS = [349, 399];
const DEFAULT_OPERATOR_CODES = ['JIO'];

function isPrivateOrDisallowedHost(hostname) {
  const host = String(hostname || '').toLowerCase();
  if (!host) return true;
  if (
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '::1' ||
    host === '[::1]' ||
    host === '0.0.0.0' ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    return true;
  }
  if (/^(10\.|127\.|169\.254\.|192\.168\.)/.test(host)) return true;
  const m172 = host.match(/^172\.(\d+)\./);
  if (m172) {
    const second = parseInt(m172[1], 10);
    if (second >= 16 && second <= 31) return true;
  }
  return false;
}

function validateBaseUrl(rawUrl) {
  const candidate = String(rawUrl || env.rkvrobo.baseUrl).trim();
  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new ValidationError('Invalid RkvRobo Base URL');
  }
  if (parsed.protocol !== 'https:') {
    throw new ValidationError('RkvRobo Base URL must start with https://');
  }
  if (isPrivateOrDisallowedHost(parsed.hostname)) {
    throw new ValidationError('RkvRobo Base URL host is not allowed');
  }
  return parsed.origin;
}

function normalizeAmounts(rawAmounts) {
  if (!Array.isArray(rawAmounts)) {
    throw new ValidationError('jioAmounts must be an array of plan amounts');
  }
  const seen = new Set();
  const normalized = [];
  for (const item of rawAmounts) {
    const num = Number(item);
    if (!Number.isFinite(num) || num < 0.01 || num > 10000) {
      throw new ValidationError(`Invalid Jio plan amount "${item}" (must be between ₹0.01 and ₹10,000)`);
    }
    const rounded = Number(num.toFixed(2));
    if (!seen.has(rounded)) {
      seen.add(rounded);
      normalized.push(rounded);
    }
  }
  return normalized.sort((a, b) => a - b);
}

function normalizeOperatorCodes(rawCodes) {
  if (!Array.isArray(rawCodes) || rawCodes.length === 0) {
    throw new ValidationError('At least one Jio operator code (e.g. JIO) is required');
  }
  const cleaned = [...new Set(
    rawCodes
      .map((c) => String(c || '').trim().toUpperCase())
      .filter((c) => /^[A-Z0-9_]{1,20}$/.test(c)),
  )];
  if (cleaned.length === 0) {
    throw new ValidationError('Valid operatorCodes (e.g. JIO) are required');
  }
  return cleaned;
}

function maskToken(token) {
  if (!token) return '';
  if (token.length <= 8) return '••••••••';
  return `${token.slice(0, 4)}••••••••${token.slice(-4)}`;
}

function safelyDecryptToken(encrypted) {
  if (!encrypted || typeof encrypted !== 'string') return '';
  try {
    return decryptAES(encrypted) || '';
  } catch {
    return '';
  }
}

export const rkvroboConfigService = {
  async _readRawStored() {
    const doc = await Setting.findOne({ key: RKVROBO_CONFIG_KEY }).lean();
    const val = doc?.value && typeof doc.value === 'object' ? doc.value : {};
    return {
      enabled: Boolean(val.enabled),
      baseUrl: val.baseUrl || env.rkvrobo.baseUrl,
      opCode: (val.opCode || env.rkvrobo.defaultOpCode || 'JIV').toUpperCase(),
      jioAmounts: Array.isArray(val.jioAmounts) ? val.jioAmounts : DEFAULT_JIO_AMOUNTS,
      operatorCodes:
        Array.isArray(val.operatorCodes) && val.operatorCodes.length > 0
          ? val.operatorCodes
          : DEFAULT_OPERATOR_CODES,
      fallbackOnFail: val.fallbackOnFail !== undefined ? Boolean(val.fallbackOnFail) : true,
      loginMobile: val.loginMobile ?? env.rkvrobo.loginMobile ?? '',
      encryptedApiToken: val.encryptedApiToken || '',
    };
  },

  async getDecryptedConfig() {
    const raw = await this._readRawStored();
    const dbToken = safelyDecryptToken(raw.encryptedApiToken);
    const apiToken = dbToken || env.rkvrobo.apiToken || '';
    return {
      enabled: raw.enabled,
      baseUrl: raw.baseUrl,
      opCode: raw.opCode,
      jioAmounts: raw.jioAmounts,
      operatorCodes: raw.operatorCodes,
      fallbackOnFail: raw.fallbackOnFail,
      loginMobile: raw.loginMobile,
      apiToken,
      tokenSource: dbToken ? 'database' : (env.rkvrobo.apiToken ? 'env' : 'none'),
    };
  },

  async getSanitizedConfig() {
    const cfg = await this.getDecryptedConfig();
    return {
      enabled: cfg.enabled,
      baseUrl: cfg.baseUrl,
      opCode: cfg.opCode,
      jioAmounts: cfg.jioAmounts,
      operatorCodes: cfg.operatorCodes,
      fallbackOnFail: cfg.fallbackOnFail,
      loginMobile: cfg.loginMobile,
      hasApiToken: Boolean(cfg.apiToken),
      maskedToken: maskToken(cfg.apiToken),
      tokenSource: cfg.tokenSource,
    };
  },

  async updateConfig(payload = {}, performedBy) {
    const existing = await this._readRawStored();

    const enabled = payload.enabled !== undefined ? Boolean(payload.enabled) : existing.enabled;
    const baseUrl =
      payload.baseUrl !== undefined ? validateBaseUrl(payload.baseUrl) : validateBaseUrl(existing.baseUrl);

    let opCode = existing.opCode;
    if (payload.opCode !== undefined) {
      const cleanOp = String(payload.opCode || '').trim().toUpperCase();
      if (!/^[A-Z0-9_]{1,20}$/.test(cleanOp)) {
        throw new ValidationError('Invalid RkvRobo OpCode (use 1-20 uppercase letters/digits, e.g. JIV)');
      }
      opCode = cleanOp;
    }

    const jioAmounts =
      payload.jioAmounts !== undefined ? normalizeAmounts(payload.jioAmounts) : existing.jioAmounts;

    const operatorCodes =
      payload.operatorCodes !== undefined
        ? normalizeOperatorCodes(payload.operatorCodes)
        : existing.operatorCodes;

    const fallbackOnFail =
      payload.fallbackOnFail !== undefined ? Boolean(payload.fallbackOnFail) : existing.fallbackOnFail;

    let loginMobile = existing.loginMobile || '';
    if (payload.loginMobile !== undefined) {
      const cleanMob = String(payload.loginMobile || '').trim();
      if (cleanMob && !/^\d{10}$/.test(cleanMob)) {
        throw new ValidationError('LoginMobile must be empty or a 10-digit mobile number');
      }
      loginMobile = cleanMob;
    }

    let encryptedApiToken = existing.encryptedApiToken || '';
    if (payload.clearApiToken === true) {
      encryptedApiToken = '';
    } else if (typeof payload.apiToken === 'string' && payload.apiToken.trim().length > 0) {
      const cleanToken = payload.apiToken.trim();
      if (/\s/.test(cleanToken) || cleanToken.length < 20 || cleanToken.length > 255) {
        throw new ValidationError('RkvRobo API token must be 20–255 non-whitespace characters');
      }
      encryptedApiToken = encryptAES(cleanToken);
    }

    const effectiveToken = safelyDecryptToken(encryptedApiToken) || env.rkvrobo.apiToken || '';
    if (enabled && !effectiveToken) {
      throw new ValidationError('Please configure a valid RkvRobo API token before enabling dynamic routing');
    }

    const newValue = {
      enabled,
      baseUrl,
      opCode,
      jioAmounts,
      operatorCodes,
      fallbackOnFail,
      loginMobile,
      encryptedApiToken,
    };

    await Setting.findOneAndUpdate(
      { key: RKVROBO_CONFIG_KEY },
      {
        $set: {
          value: newValue,
          displayName: 'RkvRobo MyJio Dynamic Plan Routing',
          description: 'Routes configured Jio plan amounts to RkvRobo /api/Recharge',
          group: 'provider',
          dataType: 'json',
          isPublic: false,
          isEditable: false,
          updatedBy: performedBy,
        },
      },
      { new: true, upsert: true, runValidators: true },
    ).lean();

    auditLogRepository.create({
      performedBy,
      action: AUDIT_ACTION.SETTINGS_UPDATED,
      severity: AUDIT_SEVERITY.HIGH,
      module: 'provider',
      description: `RkvRobo MyJio routing updated (enabled=${enabled}, opCode=${opCode}, amounts=[${jioAmounts.join(',')}], operators=[${operatorCodes.join(',')}], fallback=${fallbackOnFail})`,
    }).catch(() => {});

    const sanitized = await this.getSanitizedConfig();
    console.log('[RkvRoboConfig] Saved settings:', {
      enabled: sanitized.enabled,
      baseUrl: sanitized.baseUrl,
      opCode: sanitized.opCode,
      jioAmounts: sanitized.jioAmounts,
      operatorCodes: sanitized.operatorCodes,
      fallbackOnFail: sanitized.fallbackOnFail,
      loginMobile: sanitized.loginMobile || '(auto)',
      hasApiToken: sanitized.hasApiToken,
      tokenSource: sanitized.tokenSource,
    });

    return sanitized;
  },

  matchesDynamicRouting(config, operatorCode, amount) {
    if (!config?.enabled || !config?.apiToken) return false;
    const upperOp = String(operatorCode || '').trim().toUpperCase();
    if (!config.operatorCodes?.includes(upperOp)) return false;
    const amtPaise = Math.round(Number(amount) * 100);
    if (!Number.isFinite(amtPaise) || amtPaise <= 0) return false;
    return (config.jioAmounts || []).some((planAmt) => Math.round(Number(planAmt) * 100) === amtPaise);
  },
};
