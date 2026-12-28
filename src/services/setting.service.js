import { settingRepository } from '../repositories/setting.repository.js';
import { buildListQuery } from '../helpers/query.helper.js';
import { auditLogRepository } from '../repositories/log.repository.js';
import { AUDIT_ACTION, AUDIT_SEVERITY } from '../constants/audit.js';
import { NotFoundError, AuthorizationError } from '../helpers/error.helper.js';

const PROTECTED_SETTING_KEYS = new Set(['recharge.rkvrobo.config']);

function sanitizeSetting(setting) {
  if (!setting) return setting;
  if (setting.key === 'recharge.rkvrobo.config' && setting.value && typeof setting.value === 'object') {
    const { encryptedApiToken, apiToken, ...safeVal } = setting.value;
    return {
      ...setting,
      value: {
        ...safeVal,
        hasApiToken: Boolean(encryptedApiToken || apiToken),
      },
    };
  }
  return setting;
}

export const settingService = {
  async list(query = {}) {
    const { filter, pagination, sort } = buildListQuery(query, {
      exactFields: ['group', 'isPublic'],
    });
    const res = await settingRepository.findPaginated(filter, { ...pagination, sort });
    return {
      ...res,
      items: (res.items || []).map(sanitizeSetting),
    };
  },

  async getByKey(key) {
    const setting = await settingRepository.findByKey(key);
    if (!setting) throw new NotFoundError(`Setting '${key}' not found`);
    return sanitizeSetting(setting);
  },

  async update(key, value, performedBy) {
    const normalizedKey = String(key || '').toLowerCase();
    if (PROTECTED_SETTING_KEYS.has(normalizedKey)) {
      throw new AuthorizationError(`Setting '${key}' must be managed via SuperAdmin provider configuration`);
    }

    const existing = await settingRepository.findByKey(key);

    if (existing && !existing.isEditable) {
      throw new Error(`Setting '${key}' is not editable`);
    }

    const updated = await settingRepository.upsert(key, value, performedBy);

    auditLogRepository.create({
      performedBy,
      action: AUDIT_ACTION.SETTINGS_UPDATED,
      severity: AUDIT_SEVERITY.MEDIUM,
      module: 'settings',
      description: `Setting '${key}' updated`,
      previousValue: existing ? { value: existing.value } : null,
      newValue: { value },
    }).catch(() => {});

    return updated;
  },

  async bulkUpdate(settings, performedBy) {
    const filtered = settings.filter(
      ({ key }) => !PROTECTED_SETTING_KEYS.has(String(key || '').toLowerCase()),
    );
    const results = await Promise.allSettled(
      filtered.map(({ key, value }) => settingRepository.upsert(key, value, performedBy)),
    );

    auditLogRepository.create({
      performedBy,
      action: AUDIT_ACTION.SETTINGS_UPDATED,
      severity: AUDIT_SEVERITY.MEDIUM,
      module: 'settings',
      description: `Bulk settings update: ${filtered.map((s) => s.key).join(', ')}`,
    }).catch(() => {});

    return results;
  },

  async getPublic() {
    return settingRepository.findPublicSettings();
  },
};
