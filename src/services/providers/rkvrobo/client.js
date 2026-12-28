import axios from 'axios';
import env from '../../../config/env.js';
import { providerLogger } from '../../../config/logger.js';

function assertSafeHttpsUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl || env.rkvrobo.baseUrl);
  } catch {
    throw new Error('Invalid RkvRobo base URL');
  }
  if (parsed.protocol !== 'https:') {
    throw new Error('RkvRobo base URL must use HTTPS');
  }
  return parsed.origin;
}

export const rkvroboRequest = async ({
  endpoint = '/api/Recharge',
  params = {},
  baseUrl = env.rkvrobo.baseUrl,
  apiToken = env.rkvrobo.apiToken,
  timeoutMs = env.rkvrobo.timeoutMs,
  correlationId = null,
}) => {
  const startTime = Date.now();
  const safeBaseUrl = assertSafeHttpsUrl(baseUrl);

  if (!apiToken || typeof apiToken !== 'string' || !apiToken.trim()) {
    const err = new Error('RkvRobo API token is not configured');
    err.statusCode = 422;
    err.isRetryable = false;
    throw err;
  }

  const cleanToken = apiToken.trim();

  try {
    providerLogger.info('RkvRobo request', {
      endpoint,
      baseUrl: safeBaseUrl,
      correlationId,
      params: {
        Number: params.Number,
        Amount: params.Amount,
        OpCode: params.OpCode,
        UniqueId: params.UniqueId,
        hasLoginMobile: Boolean(params.LoginMobile),
      },
    });

    const response = await axios.get(`${safeBaseUrl}${endpoint}`, {
      params,
      timeout: timeoutMs,
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${cleanToken}`,
      },
    });

    const raw = response.data;

    providerLogger.info('RkvRobo response', {
      endpoint,
      statusCode: response.status,
      status: raw?.status,
      rkv_transaction_id: raw?.rkv_transaction_id ?? null,
      error_code: raw?.error_code ?? null,
      duration: Date.now() - startTime,
    });

    return raw;
  } catch (err) {
    const statusCode = err.response?.status ?? null;
    const rawResponse = err.response?.data ?? null;

    // RkvRobo returns structured JSON even on HTTP 401/403/405/409/422 in http-status mode
    if (
      rawResponse &&
      typeof rawResponse === 'object' &&
      typeof rawResponse.status === 'string' &&
      statusCode !== null &&
      statusCode < 500
    ) {
      providerLogger.warn('RkvRobo rejected request with structured response', {
        endpoint,
        statusCode,
        status: rawResponse.status,
        error_code: rawResponse.error_code ?? null,
        message: rawResponse.message ?? null,
        duration: Date.now() - startTime,
      });
      return rawResponse;
    }

    const errorMessage =
      rawResponse?.message ||
      rawResponse?.msg ||
      (typeof rawResponse?.error === 'string' ? rawResponse.error : null) ||
      err.message ||
      'RkvRobo request failed';

    providerLogger.error('RkvRobo request failed', {
      endpoint,
      statusCode,
      error: errorMessage,
      duration: Date.now() - startTime,
    });

    const error = new Error(errorMessage);
    error.statusCode = statusCode;
    error.rawResponse = rawResponse;
    error.code = err.code;
    error.isTimeout = err.code === 'ECONNABORTED' || /timeout/i.test(errorMessage);
    error.isRetryable = error.isTimeout || statusCode === null || statusCode >= 500;
    throw error;
  }
};
