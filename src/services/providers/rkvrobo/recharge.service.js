import { rkvroboRequest } from './client.js';
import { rkvroboMapperService } from './mapper.service.js';
import env from '../../../config/env.js';
import { RechargeError } from '../../../helpers/error.helper.js';

const STATUS_LOOKUP_NON_ORDER_ERRORS = new Set([
  'TOKEN_REQUIRED',
  'INVALID_TOKEN_FORMAT',
  'INVALID_TOKEN',
  'IP_NOT_ALLOWED',
  'UNIQUE_ID_REQUIRED',
  'INVALID_UNIQUE_ID',
  'RATE_LIMIT_EXCEEDED',
  'NOT_FOUND',
  'ORDER_NOT_FOUND',
  'SERVICE_PLAN_INACTIVE',
  'SERVICE_NOT_AVAILABLE',
]);

function formatAmount(amount) {
  const num = Number(amount);
  if (!Number.isFinite(num) || num <= 0) {
    throw new Error('Invalid recharge amount for RkvRobo');
  }
  return Number(num.toFixed(2));
}

function sanitizeUniqueId(txnId) {
  const clean = String(txnId || '').replace(/[^A-Za-z0-9_-]/g, '');
  if (!clean) {
    throw new Error('Invalid UniqueId for RkvRobo');
  }
  return clean.slice(0, 100);
}

export const rkvroboRechargeService = {
  async doRecharge({
    mobileNumber,
    amount,
    operatorCode = env.rkvrobo.defaultOpCode,
    txnId,
    correlationId,
    baseUrl = env.rkvrobo.baseUrl,
    apiToken = env.rkvrobo.apiToken,
    timeoutMs = env.rkvrobo.timeoutMs,
  }) {
    const cleanNumber = String(mobileNumber || '').replace(/[^0-9]/g, '');
    if (cleanNumber.length !== 10) {
      throw new Error('RkvRobo requires a valid 10-digit mobile number');
    }

    const cleanOpCode = String(operatorCode || '').trim().toUpperCase();
    if (!cleanOpCode) {
      throw new Error('RkvRobo OpCode is required');
    }

    const params = {
      Number: cleanNumber,
      Amount: formatAmount(amount),
      OpCode: cleanOpCode,
      UniqueId: sanitizeUniqueId(txnId),
    };

    const raw = await rkvroboRequest({
      endpoint: '/api/Recharge',
      params,
      baseUrl,
      apiToken,
      timeoutMs,
      correlationId,
    });

    return rkvroboMapperService.mapRechargeResponse(raw);
  },

  async checkStatus(
    uniqueId,
    {
      baseUrl = env.rkvrobo.baseUrl,
      apiToken = env.rkvrobo.apiToken,
      timeoutMs = env.rkvrobo.timeoutMs,
    } = {},
  ) {
    const cleanUniqueId = sanitizeUniqueId(uniqueId);
    const raw = await rkvroboRequest({
      endpoint: '/api/RechargeStatus',
      params: { UniqueId: cleanUniqueId },
      baseUrl,
      apiToken,
      timeoutMs,
    });

    if (
      raw &&
      typeof raw === 'object' &&
      raw.error_code &&
      STATUS_LOOKUP_NON_ORDER_ERRORS.has(String(raw.error_code).toUpperCase())
    ) {
      throw new RechargeError(raw.message || `RkvRobo status check failed: ${raw.error_code}`);
    }

    return rkvroboMapperService.mapStatusResponse(raw);
  },
};
