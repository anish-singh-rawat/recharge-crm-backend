import { TRANSACTION_STATUS } from '../../../constants/transaction.js';

const STATUS_MAP = {
  success: TRANSACTION_STATUS.SUCCESS,
  pending: TRANSACTION_STATUS.PENDING,
  processing: TRANSACTION_STATUS.PENDING,
  failed: TRANSACTION_STATUS.FAILED,
  failure: TRANSACTION_STATUS.FAILED,
};

function buildMessage(raw) {
  const parts = [raw.message ?? raw.msg, raw.error_code].filter(Boolean);
  if (Array.isArray(raw.errors) && raw.errors.length > 0) {
    const fieldMsgs = raw.errors
      .map((e) => (e?.field ? `${e.field}: ${e.message || e.code}` : e?.message))
      .filter(Boolean);
    if (fieldMsgs.length > 0) parts.push(fieldMsgs.join('; '));
  }
  return parts.join(' — ');
}

function resolveStatus(statusVal, fallback = TRANSACTION_STATUS.FAILED) {
  if (typeof statusVal === 'string') {
    const key = statusVal.trim().toLowerCase();
    if (STATUS_MAP[key]) return STATUS_MAP[key];
  }
  return fallback;
}

export const rkvroboMapperService = {
  mapRechargeResponse(raw) {
    if (!raw || typeof raw !== 'object') {
      return {
        status: TRANSACTION_STATUS.FAILED,
        providerStatus: 'unknown',
        providerTxnId: null,
        mroboticsRcId: null,
        operatorRef: null,
        responseCode: null,
        message: 'Invalid response from RkvRobo',
        balance: null,
        rawResponse: raw,
      };
    }

    const providerStatus = String(raw.status ?? '').toLowerCase();
    const internalStatus = resolveStatus(raw.status, TRANSACTION_STATUS.FAILED);

    const providerTxnId = raw.rkv_transaction_id ? String(raw.rkv_transaction_id) : null;
    const operatorRef = raw.optransid ? String(raw.optransid) : null;

    return {
      status: internalStatus,
      providerStatus,
      providerTxnId,
      mroboticsRcId: null,
      operatorRef,
      responseCode: raw.error_code ? String(raw.error_code) : null,
      message: buildMessage(raw),
      balance: raw.lapu_balance ?? null,
      rawResponse: raw,
    };
  },

  mapStatusResponse(raw) {
    if (!raw || typeof raw !== 'object') {
      return {
        status: TRANSACTION_STATUS.PENDING,
        providerStatus: 'unknown',
        providerTxnId: null,
        operatorRef: null,
        responseCode: null,
        message: 'Invalid status response from RkvRobo',
        rawResponse: raw,
      };
    }

    const internalStatus = resolveStatus(raw.status, TRANSACTION_STATUS.PENDING);
    const providerTxnId = raw.rkv_transaction_id ? String(raw.rkv_transaction_id) : null;
    const operatorRef = raw.optransid ? String(raw.optransid) : null;

    return {
      status: internalStatus,
      providerStatus: String(raw.status ?? '').toLowerCase(),
      providerTxnId,
      operatorRef,
      responseCode: raw.error_code ? String(raw.error_code) : null,
      message: buildMessage(raw),
      balance: raw.lapu_balance ?? null,
      rawResponse: raw,
    };
  },

  mapWebhookPayload(payload) {
    if (!payload || typeof payload !== 'object') {
      return {
        internalStatus: TRANSACTION_STATUS.PENDING,
        providerStatus: 'unknown',
        providerTxnId: null,
        internalTxnId: null,
        operatorRef: null,
        message: '',
        raw: payload,
      };
    }

    const rawStatus = payload.status ?? payload.Status;
    const internalStatus = resolveStatus(rawStatus, TRANSACTION_STATUS.PENDING);

    const rawInternalId =
      payload.transid?.toString() ||
      payload.UniqueId?.toString() ||
      payload.uniqueId?.toString() ||
      payload.unique_id?.toString() ||
      payload.req_id?.toString() ||
      payload.order_id?.toString() ||
      null;
    const internalTxnId = rawInternalId ? rawInternalId.replace(/_R\d+$/, '') : null;

    const providerTxnId =
      payload.rkv_transaction_id?.toString() ||
      payload.txid?.toString() ||
      payload.id?.toString() ||
      null;

    const operatorRef =
      payload.optransid?.toString() ||
      payload.operator_ref?.toString() ||
      null;

    return {
      internalStatus,
      providerStatus: String(rawStatus ?? '').toLowerCase(),
      providerTxnId,
      internalTxnId,
      operatorRef,
      message: buildMessage(payload),
      raw: payload,
    };
  },
};
