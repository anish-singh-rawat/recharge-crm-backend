import { rkvroboRequest } from './client.js';
import { rkvroboMapperService } from './mapper.service.js';
import env from '../../../config/env.js';
import { RechargeError } from '../../../helpers/error.helper.js';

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

  async checkStatus() {
    const err = new RechargeError(
      'RkvRobo does not support live status sync API. Please check this order on the RkvRobo dashboard (https://robo.rkvrobo.in) or wait for callback.',
    );
    err.isStatusUnsupported = true;
    throw err;
  },
};
