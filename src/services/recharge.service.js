import mongoose from 'mongoose';
import { rechargeTransactionRepository } from '../repositories/recharge.repository.js';
import { walletRepository, walletTransactionRepository } from '../repositories/wallet.repository.js';
import { operatorRepository, circleRepository } from '../repositories/operator.repository.js';
import { notificationRepository } from '../repositories/notification.repository.js';
import { auditLogRepository } from '../repositories/log.repository.js';
import { walletService } from './wallet.service.js';
import { mroboticsProvider } from './providers/mrobotics/index.js';
import { realroboProvider } from './providers/realrobo/index.js';
import { rkvroboProvider } from './providers/rkvrobo/index.js';
import { rkvroboConfigService } from './rkvroboConfig.service.js';
import { generateTxnId, generateCorrelationId, generateWalletTxnId } from '../utils/id.util.js';
import { buildListQuery } from '../helpers/query.helper.js';
import { assertWalletCanDebit } from '../helpers/wallet.helper.js';
import { assertRetryable, assertRefundable, calcNextRetryAt } from '../helpers/recharge.helper.js';
import { NotFoundError, RechargeError, WalletError } from '../helpers/error.helper.js';
import { TRANSACTION_STATUS } from '../constants/transaction.js';
import { WALLET_TRANSACTION_TYPE } from '../constants/wallet.js';
import { AUDIT_ACTION, AUDIT_SEVERITY } from '../constants/audit.js';
import { NOTIFICATION_EVENT, NOTIFICATION_TYPE } from '../constants/notification.js';
import { rechargeLogger } from '../config/logger.js';
import env from '../config/env.js';
import { Setting } from '../models/index.js';

const MROBOTICS_OPERATOR_CODE_MAP = {
  JIO: '5', AIRTEL: '2', VI: '1', IDEA: '3', BSNL: '4',
  JIO_POST: '17', AIRTEL_POST: '2',
};

const REALROBO_OPERATOR_CODE_MAP = {
  AIRTEL: '1', BSNL: '2', JIO: '3', VI: '4', IDEA: '4',
};

const RKVROBO_OPERATOR_CODE_MAP = {
  JIO: 'JIV', JIO_POST: 'JIOP', AIRTEL: 'AT', AIRTEL_POST: 'ATP',
  BSNL: 'BS', VI: 'VI', IDEA: 'VI',
};


async function getProviderPriority() {
  try {
    const setting = await Setting.findOne({ key: 'recharge.provider.priority' }).lean();
    if (setting && Array.isArray(setting.value) && setting.value.length > 0) {
      return setting.value;
    }
  } catch {
  }
  return ['mrobotics'];
}

export async function resolveProviderNameForTxn(txn) {
  if (['realrobo', 'mrobotics', 'rkvrobo'].includes(txn?.usedProvider)) {
    return txn.usedProvider;
  }
  if (txn?.operator?.primaryProvider) {
    return txn.operator.primaryProvider;
  }
  if (txn?.operator) {
    const op = await operatorRepository.findById(txn.operator).catch(() => null);
    if (op?.primaryProvider) return op.primaryProvider;
  }
  const priority = await getProviderPriority();
  return priority[0] || 'mrobotics';
}

async function getRealroboOperatorCodes() {
  try {
    const setting = await Setting.findOne({ key: 'recharge.realrobo.operatorCodes' }).lean();
    if (setting && setting.value && typeof setting.value === 'object') {
      return setting.value;
    }
  } catch {
  }
  return REALROBO_OPERATOR_CODE_MAP;
}

async function callProviderWithFallback({
  mobileNumber,
  amount,
  operator,
  circle,
  txnId,
  correlationId,
  type,
  rkvUniqueId = null,
}) {
  // --- Per-operator & dynamic Jio plan routing ---
  // If operator has explicit primaryProvider set, build priority from that.
  // Otherwise fall back to the global setting.
  let basePriority;

  if (operator.primaryProvider) {
    basePriority = [operator.primaryProvider];
    if (operator.secondaryProvider && operator.secondaryProvider !== operator.primaryProvider) {
      basePriority.push(operator.secondaryProvider);
    }
  } else {
    basePriority = await getProviderPriority();
  }

  const rkvConfig = await rkvroboConfigService.getDecryptedConfig().catch(() => null);
  const isRkvRoboPlanMatch = rkvroboConfigService.matchesDynamicRouting(
    rkvConfig,
    operator.code,
    amount,
  );

  let priority = basePriority;
  if (isRkvRoboPlanMatch) {
    priority = [
      'rkvrobo',
      ...(rkvConfig.fallbackOnFail ? basePriority.filter((p) => p !== 'rkvrobo') : []),
    ];
  }

  console.log('[RechargeRouting]', {
    txnId,
    mobileNumber,
    operatorCode: operator.code,
    amount,
    rkvEnabled: Boolean(rkvConfig?.enabled),
    hasRkvToken: Boolean(rkvConfig?.apiToken || env.rkvrobo.apiToken),
    rkvConfiguredPlans: rkvConfig?.jioAmounts || [],
    isRkvRoboPlanMatch,
    fallbackOnFail: rkvConfig?.fallbackOnFail ?? null,
    priority,
  });

  const realroboCodesMap = await getRealroboOperatorCodes();

  const mroboticsOperatorCode =
    operator.providerCode ||
    MROBOTICS_OPERATOR_CODE_MAP[operator.code?.toUpperCase()] ||
    operator.code;

  const realroboOperatorCode =
    operator.realroboProviderCode ||
    realroboCodesMap[operator.code?.toUpperCase()] ||
    REALROBO_OPERATOR_CODE_MAP[operator.code?.toUpperCase()] ||
    operator.code;

  const rkvroboOperatorCode = isRkvRoboPlanMatch
    ? (rkvConfig.opCode || operator.rkvroboProviderCode || 'JIV')
    : (
        operator.rkvroboProviderCode ||
        RKVROBO_OPERATOR_CODE_MAP[operator.code?.toUpperCase()] ||
        rkvConfig?.opCode ||
        operator.code
      );

  const circleCode = circle?.providerCode || circle?.code || '';

  let lastError = null;

  for (let i = 0; i < priority.length; i++) {
    const providerName = priority[i];
    const hasNextProvider = i < priority.length - 1;
    try {
      rechargeLogger.info('Trying provider', {
        provider: providerName,
        txnId,
        amount,
        operatorCode: operator.code,
        isRkvRoboPlanMatch,
      });
      await rechargeTransactionRepository.updateOne(
        { txnId },
        { $set: { usedProvider: providerName } },
      ).catch(() => {});

      let result;

      if (providerName === 'rkvrobo') {
        const token = rkvConfig?.apiToken || env.rkvrobo.apiToken;
        if (!token) {
          const cfgErr = new Error('RkvRobo API token is not configured');
          cfgErr.isRetryable = false;
          if (!hasNextProvider) throw cfgErr;
          rechargeLogger.warn('RkvRobo token not configured, skipping to next provider', { txnId });
          lastError = cfgErr;
          lastError.usedProvider = 'rkvrobo';
          continue;
        }
        result = await rkvroboProvider.recharge({
          mobileNumber,
          amount,
          operatorCode: rkvroboOperatorCode,
          txnId: rkvUniqueId || txnId,
          correlationId,
          baseUrl: rkvConfig?.baseUrl || env.rkvrobo.baseUrl,
          apiToken: token,
        });
      } else if (providerName === 'realrobo') {
        if (!env.realrobo.apiToken) {
          rechargeLogger.warn('RealRobo token not configured, skipping', { txnId });
          continue;
        }
        result = await realroboProvider.recharge({
          mobileNumber,
          amount,
          operatorCode: realroboOperatorCode,
          circleCode,
          txnId,
          correlationId,
        });
      } else {
        result = await mroboticsProvider.recharge({
          mobileNumber,
          amount,
          operatorCode: mroboticsOperatorCode,
          circleCode,
          txnId,
          correlationId,
          type,
        });
      }

      rechargeLogger.info('Provider responded', {
        provider: providerName,
        txnId,
        status: result.status,
      });

      if (result.status === 'FAILED') {
        const failMsg = result.message || `${providerName} recharge failed`;
        const isDuplicateRkv =
          providerName === 'rkvrobo' && result.responseCode === 'DUPLICATE_UNIQUE_ID';
        const isTransient =
          !isDuplicateRkv &&
          /generating txn|txn no|transaction number|try again|timeout|temporarily/i.test(failMsg);

        rechargeLogger.warn(`Provider ${providerName} returned FAILED, ${isTransient ? 'transient — will retry' : hasNextProvider ? 'trying next provider' : 'no fallback provider'}`, {
          txnId,
          provider: providerName,
          message: failMsg,
          isTransient,
        });

        lastError = new Error(failMsg);
        lastError.isRetryable = isTransient;
        lastError.rawResponse = result.rawResponse;
        lastError.providerResult = result;
        lastError.usedProvider = providerName;

        if (isTransient || !hasNextProvider) {
          return { result, usedProvider: providerName };
        }

        continue;
      }

      return { result, usedProvider: providerName };
    } catch (err) {
      const errMsg = typeof err.message === 'string'
        ? err.message
        : err.errorMessage || 'Provider error';

      // ── Timeout recovery: check live status before failing/refunding ─────────
      if (err.isTimeout && (providerName === 'rkvrobo' || providerName === 'realrobo')) {
        const label = providerName === 'rkvrobo' ? 'RkvRobo' : 'RealRobo';
        rechargeLogger.warn(`${label} timed out for ${txnId} — checking status before failing`, { txnId });
        try {
          const statusResult =
            providerName === 'rkvrobo'
              ? await rkvroboProvider.checkStatus(rkvUniqueId || txnId, {
                  baseUrl: rkvConfig?.baseUrl || env.rkvrobo.baseUrl,
                  apiToken: rkvConfig?.apiToken || env.rkvrobo.apiToken,
                })
              : await realroboProvider.checkStatus(txnId);

          rechargeLogger.info(`${label} post-timeout status check`, { txnId, status: statusResult.status });

          if (statusResult.status === TRANSACTION_STATUS.SUCCESS) {
            return {
              result: {
                ...statusResult,
                rawResponse: statusResult.rawResponse || statusResult,
              },
              usedProvider: providerName,
            };
          }

          if (statusResult.status === TRANSACTION_STATUS.FAILED) {
            lastError = new Error(statusResult.message || errMsg);
            lastError.rawResponse = statusResult.rawResponse || err.rawResponse;
            lastError.providerResult = statusResult;
            lastError.usedProvider = providerName;
            if (!hasNextProvider) {
              return { result: statusResult, usedProvider: providerName };
            }
            continue;
          }

          err.isPendingTimeout = true;
          err.usedProvider = providerName;
          err.statusCheckResult = statusResult;
          throw err;
        } catch (statusErr) {
          if (statusErr.isPendingTimeout) throw statusErr;
          rechargeLogger.warn(`${label} status check failed after timeout`, { txnId, error: statusErr.message });
          err.isPendingTimeout = true;
          err.usedProvider = providerName;
          throw err;
        }
      }

      rechargeLogger.warn(`Provider ${providerName} failed, trying next`, {
        txnId,
        provider: providerName,
        error: errMsg,
      });

      lastError = err;
      lastError.usedProvider = providerName;
      if (err.rawResponse) {
        lastError.rawResponse = err.rawResponse;
      }
    }
  }

  const finalErr = lastError || new Error('All providers failed');
  finalErr.isRetryable = false;
  if (!finalErr.rawResponse && lastError?.rawResponse) {
    finalErr.rawResponse = lastError.rawResponse;
  }
  if (!finalErr.providerResult && lastError?.providerResult) {
    finalErr.providerResult = lastError.providerResult;
  }
  if (!finalErr.usedProvider && lastError?.usedProvider) {
    finalErr.usedProvider = lastError.usedProvider;
  }
  throw finalErr;
}

export const rechargeService = {
  async initiateRecharge({ mobileNumber, amount, operatorId, circleId, type, clientTxnId }, user, requestMeta = {}) {
    const cleanClientTxnId = clientTxnId ? String(clientTxnId).trim() : null;

    if (cleanClientTxnId) {
      const existingTxnWithClientTxnId = await rechargeTransactionRepository.model.findOne({
        user: user._id,
        clientTxnId: cleanClientTxnId,
      }).lean();

      if (existingTxnWithClientTxnId) {
        throw new RechargeError(
          `Duplicate clientTxnId. Transaction with ID '${cleanClientTxnId}' already exists for your account.`
        );
      }
    }

    const operator = await operatorRepository.findById(operatorId);
    if (!operator || !operator.isActive) throw new RechargeError('Invalid or inactive operator');

    let circle = null;
    if (circleId) {
      circle = await circleRepository.findById(circleId);
      if (!circle || !circle.isActive) throw new RechargeError('Invalid or inactive circle');
    }

    if (amount < operator.minAmount) throw new RechargeError(`Minimum recharge amount for this operator is ₹${operator.minAmount}`);
    if (amount > operator.maxAmount) throw new RechargeError(`Maximum recharge amount for this operator is ₹${operator.maxAmount}`);
    if (amount < env.wallet.minRechargeAmount) throw new RechargeError(`Minimum recharge amount is ₹${env.wallet.minRechargeAmount}`);
    if (amount > env.wallet.maxRechargeAmount) throw new RechargeError(`Maximum recharge amount is ₹${env.wallet.maxRechargeAmount}`);

    const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000);
    const recentDuplicate = await rechargeTransactionRepository.model.findOne({
      user: user._id,
      mobileNumber,
      amount,
      status: 'SUCCESS',
      createdAt: { $gte: oneHourAgo },
    }).lean();
    if (recentDuplicate) {
      const minutesAgo = Math.ceil((Date.now() - new Date(recentDuplicate.createdAt).getTime()) / 60000);
      const waitMinutes = 60 - minutesAgo;
      throw new RechargeError(
        `Duplicate recharge detected. ₹${amount} was successfully recharged to ${mobileNumber} ${minutesAgo} min ago. Please wait ${waitMinutes} more minute${waitMinutes !== 1 ? 's' : ''} before retrying.`,
      );
    }

    const wallet = await walletRepository.findByUserId(user.id);
    if (!wallet) throw new WalletError('Wallet not found');
    assertWalletCanDebit(wallet, amount);

    const txnId = generateTxnId();
    const correlationId = generateCorrelationId();
    const isFlatCommissionUser = user.commissionType === 'FLAT';
    const operatorCommissionEntry = user.operatorCommissions?.find(
      (c) => c.operator?.toString() === operator._id.toString(),
    );
    const commissionRate = isFlatCommissionUser
      ? 0
      : (operatorCommissionEntry?.rate ?? user.commissionRate ?? 0);

    await rechargeTransactionRepository.create({
      txnId,
      clientTxnId: cleanClientTxnId,
      correlationId,
      user: user._id,
      wallet: wallet._id,
      operator: operator._id,
      circle: circle?._id || null,
      mobileNumber,
      amount,
      type,
      status: TRANSACTION_STATUS.INITIATED,
      commissionRate,
      commission: 0,
      netAmount: amount,        // actual recharge value delivered — commission is earned, not deducted
      maxRetries: env.retry.maxAttempts,
      ipAddress: requestMeta.ipAddress || '',
      userAgent: requestMeta.userAgent || '',
      requestId: requestMeta.requestId || null,
    });

    rechargeLogger.info('Recharge initiated', { txnId, userId: user.id, amount, mobileNumber });

    let walletTxn;
    try {
      const result = await walletService.debitForRecharge(wallet._id, amount, txnId, user._id);
      walletTxn = result.walletTxn;
    } catch (err) {
      await rechargeTransactionRepository.updateStatus(txnId, TRANSACTION_STATUS.FAILED, {
        statusMessage: `Wallet debit failed: ${err.message}`,
      });
      throw err;
    }

    await rechargeTransactionRepository.updateOne(
      { txnId },
      { $set: { walletTxn: walletTxn._id, status: TRANSACTION_STATUS.PROCESSING } },
    );

    let providerResult;
    let usedProvider;

    try {
      ({ result: providerResult, usedProvider } = await callProviderWithFallback({
        mobileNumber,
        amount,
        operator,
        circle,
        txnId,
        correlationId,
        type,
      }));
    } catch (providerErr) {
      const errMsg = typeof providerErr.message === 'string'
        ? providerErr.message
        : 'Recharge failed';

      // ── Timeout / unconfirmed: keep funds on hold, mark PENDING ──────────────
      if (providerErr.isPendingTimeout) {
        const pendingUsedProvider = providerErr.usedProvider || null;
        rechargeLogger.warn('Recharge status unconfirmed after timeout — marking PENDING', {
          txnId,
          usedProvider: pendingUsedProvider,
        });

        const pendingTxn = await rechargeTransactionRepository.updateStatus(txnId, TRANSACTION_STATUS.PENDING, {
          statusMessage: 'Provider timed out — awaiting confirmation via webhook/cron',
          isRetryable: false,
          usedProvider: pendingUsedProvider,
        });

        notificationRepository.create({
          user: user._id,
          title: 'Recharge Pending',
          message: `Your recharge of ₹${amount} for ${mobileNumber} is pending confirmation. Funds are on hold.`,
          type: NOTIFICATION_TYPE.INFO,
          event: NOTIFICATION_EVENT.RECHARGE_FAILED,
          referenceId: txnId,
        }).catch(() => {});

        const pendingErr = new RechargeError('Recharge is pending confirmation. Your wallet will be updated automatically.');
        pendingErr.transaction = pendingTxn;
        pendingErr.statusCode = 202;
        throw pendingErr;
      }

      // ── All providers failed definitively — refund immediately ────────────────
      rechargeLogger.error('All providers failed', { txnId, error: errMsg });

      const isRetryable = providerErr.isRetryable === true;
      const nextRetryAt = isRetryable ? calcNextRetryAt(0) : null;

      const providerResultOnErr = providerErr.providerResult || {};
      const providerTxnId = providerResultOnErr.providerTxnId || null;
      const operatorRef = providerResultOnErr.operatorRef || null;
      const usedProvider = providerErr.usedProvider || null;

      const failedTxn = await rechargeTransactionRepository.updateStatus(txnId, TRANSACTION_STATUS.FAILED, {
        statusMessage: errMsg,
        isRetryable,
        nextRetryAt,
        providerTxnId,
        operatorRef,
        providerResponse: providerErr.rawResponse || null,
        usedProvider,
      });

      await walletService.refundFromRecharge(wallet._id, amount, txnId, user._id);
      await rechargeTransactionRepository.updateOne(
        { txnId },
        { $set: { refundAmount: amount } },
      );

      notificationRepository.create({
        user: user._id,
        title: 'Recharge Failed',
        message: `Your recharge of ₹${amount} for ${mobileNumber} failed. Amount refunded to wallet.`,
        type: NOTIFICATION_TYPE.ERROR,
        event: NOTIFICATION_EVENT.RECHARGE_FAILED,
        referenceId: txnId,
      }).catch(() => {});

      const err = new RechargeError(errMsg || 'Recharge failed. Amount has been refunded.');
      err.transaction = failedTxn;
      err.providerRawResponse = providerErr.rawResponse ?? null;
      throw err;
    }

    const finalStatus = providerResult.status;
    const updatedTxn = await rechargeTransactionRepository.updateStatus(txnId, finalStatus, {
      providerTxnId: providerResult.providerTxnId,
      mroboticsRcId: providerResult.mroboticsRcId ?? null,
      providerStatus: providerResult.providerStatus,
      providerMessage: providerResult.message,
      providerResponseCode: providerResult.responseCode,
      operatorRef: providerResult.operatorRef,
      providerRequest: providerResult.rawRequest,
      providerResponse: providerResult.rawResponse,
      usedProvider,
    });

    if (finalStatus === TRANSACTION_STATUS.FAILED && !updatedTxn?.refundAmount) {
      // BUG 3 guard: only refund if not already refunded (double-refund protection)
      await walletService.refundFromRecharge(wallet._id, amount, txnId, user._id);
      await rechargeTransactionRepository.updateOne(
        { txnId },
        { $set: { refundAmount: amount } },
      );
      updatedTxn.refundAmount = amount;
    }

    const isSuccess = finalStatus === TRANSACTION_STATUS.SUCCESS;

    auditLogRepository.create({
      performedBy: user._id,
      action: isSuccess ? AUDIT_ACTION.RECHARGE_SUCCESS : AUDIT_ACTION.RECHARGE_FAILED,
      severity: AUDIT_SEVERITY.LOW,
      module: 'recharge',
      description: `Recharge ${txnId}: ₹${amount} for ${mobileNumber} via ${usedProvider} — ${finalStatus}`,
      referenceId: txnId,
    }).catch(() => {});

    notificationRepository.create({
      user: user._id,
      title: isSuccess ? 'Recharge Successful' : 'Recharge Failed',
      message: isSuccess
        ? `Your recharge of ₹${amount} for ${mobileNumber} was successful. Ref: ${providerResult.operatorRef || txnId}`
        : `Your recharge of ₹${amount} for ${mobileNumber} failed. Amount refunded to wallet.`,
      type: isSuccess ? NOTIFICATION_TYPE.SUCCESS : NOTIFICATION_TYPE.ERROR,
      event: isSuccess ? NOTIFICATION_EVENT.RECHARGE_SUCCESS : NOTIFICATION_EVENT.RECHARGE_FAILED,
      referenceId: txnId,
    }).catch(() => {});

    rechargeLogger.info('Recharge completed', { txnId, status: finalStatus, usedProvider });

    updatedTxn.providerRawResponse = providerResult.rawResponse ?? null;

    return updatedTxn;
  },

  async getStatus(txnId, userId = null) {
    const txn = await rechargeTransactionRepository.findByTxnIdFull(txnId, userId);
    if (!txn) throw new NotFoundError('Transaction not found');
    if (userId) {
      const txnUserId = txn.user?._id?.toString() || txn.user?.toString();
      if (txnUserId && txnUserId !== userId.toString()) {
        throw new NotFoundError('Transaction not found');
      }
    }

    if ([TRANSACTION_STATUS.PENDING, TRANSACTION_STATUS.PROCESSING].includes(txn.status)) {
      try {
        const providerName = await resolveProviderNameForTxn(txn);
        const provider = providerName === 'realrobo' ? realroboProvider : mroboticsProvider;
        const checkId = providerName === 'mrobotics'
          ? (txn.providerTxnId || txn.txnId)
          : txn.txnId;
        const statusResult = providerName === 'realrobo'
          ? await provider.checkStatus(checkId)
          : await provider.checkStatus(checkId, txn.txnId);
        if (statusResult.status !== txn.status) {
          await rechargeTransactionRepository.updateStatus(txn.txnId, statusResult.status, {
            providerStatus: statusResult.providerStatus,
            providerMessage: statusResult.message,
            ...(!txn.usedProvider && { usedProvider: providerName }),
            ...(statusResult.providerTxnId && { providerTxnId: statusResult.providerTxnId }),
            ...(statusResult.operatorRef && { operatorRef: statusResult.operatorRef }),
          });
          txn.status = statusResult.status;
          if (!txn.usedProvider) txn.usedProvider = providerName;
          if (statusResult.providerTxnId) txn.providerTxnId = statusResult.providerTxnId;
          if (statusResult.operatorRef) txn.operatorRef = statusResult.operatorRef;
        }
      } catch (err) {
        rechargeLogger.warn('Status check from provider failed', { txnId: txn.txnId, error: err.message });
      }
    }

    return txn;
  },

  async listByUser(userId, query) {
    const { filter, pagination, sort } = buildListQuery(query, {
      exactFields: ['status', 'type'],
      searchFields: ['mobileNumber', 'txnId', 'providerTxnId'],
      dateField: 'createdAt',
    });
    filter.user = userId;
    return rechargeTransactionRepository.findByUser(userId, filter, { ...pagination, sort });
  },

  async listAll(query) {
    const { filter, pagination, sort } = buildListQuery(query, {
      exactFields: ['status', 'type', 'user', 'operator'],
      searchFields: ['mobileNumber', 'txnId', 'providerTxnId'],
      dateField: 'createdAt',
    });
    return rechargeTransactionRepository.findPaginatedWithDetails(filter, { ...pagination, sort });
  },

  async retry(txnId, performedBy) {
    const txn = await rechargeTransactionRepository.findByTxnId(txnId);
    if (!txn) throw new NotFoundError('Transaction not found');

    assertRetryable(txn);

    const operator = await operatorRepository.findById(txn.operator);
    const circle   = txn.circle ? await circleRepository.findById(txn.circle) : null;
    const nextRetryAt = calcNextRetryAt(txn.retryCount);
    await rechargeTransactionRepository.markRetry(txnId, nextRetryAt);
    await rechargeTransactionRepository.updateStatus(txnId, TRANSACTION_STATUS.PROCESSING);

    const wallet = await walletRepository.findByUserId(txn.user.toString());
    assertWalletCanDebit(wallet, txn.amount);
    await walletService.debitForRecharge(wallet._id, txn.amount, txnId, txn.user);

    try {
      const { result: providerResult, usedProvider } = await callProviderWithFallback({
        mobileNumber: txn.mobileNumber,
        amount: txn.amount,
        operator,
        circle,
        txnId,
        correlationId: txn.correlationId,
        type: txn.type,
        rkvUniqueId: `${txnId}_R${(txn.retryCount || 0) + 1}`,
      });

      const updatedTxn = await rechargeTransactionRepository.updateStatus(txnId, providerResult.status, {
        providerTxnId: providerResult.providerTxnId,
        mroboticsRcId: providerResult.mroboticsRcId ?? null,
        providerStatus: providerResult.providerStatus,
        providerMessage: providerResult.message,
        isRetryable: false,
        usedProvider,
      });

      if (providerResult.status === TRANSACTION_STATUS.FAILED) {
        await walletService.refundFromRecharge(wallet._id, txn.amount, txnId, txn.user);
      }

      auditLogRepository.create({
        performedBy,
        targetUser: txn.user,
        action: AUDIT_ACTION.RECHARGE_RETRY,
        severity: AUDIT_SEVERITY.MEDIUM,
        module: 'recharge',
        description: `Recharge retry #${txn.retryCount + 1} for txnId ${txnId} via ${usedProvider}`,
        referenceId: txnId,
      }).catch(() => {});

      return updatedTxn;
    } catch (err) {
      const shouldDeadLetter = txn.retryCount + 1 >= txn.maxRetries;
      if (shouldDeadLetter) {
        await rechargeTransactionRepository.moveToDeadLetter(txnId);
      } else {
        await rechargeTransactionRepository.updateStatus(txnId, TRANSACTION_STATUS.FAILED, {
          statusMessage: err.message,
          isRetryable: true,
          nextRetryAt: calcNextRetryAt(txn.retryCount + 1),
        });
      }
      await walletService.refundFromRecharge(wallet._id, txn.amount, txnId, txn.user);
      throw new RechargeError(err.message || 'Retry failed');
    }
  },

  async refund(txnId, reason, performedBy, { forceRefundSuccess = false } = {}) {
    const txn = await rechargeTransactionRepository.findByTxnId(txnId);
    if (!txn) throw new NotFoundError('Transaction not found');

    assertRefundable(txn, { forceRefundSuccess });

    const wallet = await walletRepository.findByUserId(txn.user.toString());
    await walletService.refundFromRecharge(wallet._id, txn.amount, txn.txnId || txnId, txn.user);

    const updated = await rechargeTransactionRepository.updateStatus(txn.txnId || txnId, TRANSACTION_STATUS.REFUNDED, {
      refundAmount: txn.amount,
    });


    auditLogRepository.create({
      performedBy,
      targetUser: txn.user,
      action: AUDIT_ACTION.RECHARGE_REFUNDED,
      severity: AUDIT_SEVERITY.HIGH,
      module: 'recharge',
      description: `Manual refund for txnId ${txnId}: ${reason}`,
      referenceId: txnId,
    }).catch(() => {});

    notificationRepository.create({
      user: txn.user,
      title: 'Recharge Refunded',
      message: `₹${txn.amount} has been refunded for transaction ${txnId}`,
      type: NOTIFICATION_TYPE.INFO,
      event: NOTIFICATION_EVENT.RECHARGE_REFUNDED,
      referenceId: txnId,
    }).catch(() => {});

    return updated;
  },

  /**
   * Admin-only: force-sync the live status from the provider for any transaction.
   * Useful to recover transactions marked FAILED due to timeout but actually succeeded.
   */
  async syncStatusAdmin(txnId, performedBy) {
    const txn = await rechargeTransactionRepository.findByTxnIdFull(txnId);
    if (!txn) throw new NotFoundError('Transaction not found');

    const providerName = await resolveProviderNameForTxn(txn);
    let statusResult;

    if (providerName === 'rkvrobo') {
      const rkvConfig = await rkvroboConfigService.getDecryptedConfig().catch(() => null);
      const token = rkvConfig?.apiToken || env.rkvrobo.apiToken;
      if (!token) {
        throw new RechargeError('RkvRobo API token is not configured');
      }
      const checkId =
        txn.providerResponse?.transid ||
        (txn.retryCount > 0 ? `${txn.txnId}_R${txn.retryCount}` : txn.txnId);
      statusResult = await rkvroboProvider.checkStatus(checkId, {
        baseUrl: rkvConfig?.baseUrl || env.rkvrobo.baseUrl,
        apiToken: token,
      });
    } else {
      const provider = providerName === 'realrobo' ? realroboProvider : mroboticsProvider;
      const checkId = providerName === 'mrobotics'
        ? (txn.providerTxnId || txn.txnId)
        : txn.txnId;
      statusResult = await provider.checkStatus(checkId, txn.txnId);
    }

    rechargeLogger.info('Admin sync-status result', {
      txnId,
      previousStatus: txn.status,
      newStatus: statusResult.status,
      providerStatus: statusResult.providerStatus,
      rawResponse: statusResult.rawResponse,
      performedBy,
    });

    if (statusResult.status === txn.status) {
      return { txn, changed: false, newStatus: statusResult.status, statusResult };
    }

    // If provider says SUCCESS but we previously failed+refunded — re-debit the refund atomically
    if (
      statusResult.status === TRANSACTION_STATUS.SUCCESS &&
      txn.status === TRANSACTION_STATUS.FAILED &&
      txn.refundAmount > 0
    ) {
      const wallet = await walletRepository.findByUserId(txn.user?._id?.toString() || txn.user?.toString());
      if (!wallet) throw new WalletError('Wallet not found for re-debit');

      const preWallet = await walletRepository.model.findOneAndUpdate(
        { _id: wallet._id, balance: { $gte: txn.refundAmount } },
        {
          $inc: { balance: -txn.refundAmount, totalDebited: txn.refundAmount },
          $set: { lastTransactionAt: new Date() },
        },
        { new: false },
      ).lean();

      if (!preWallet) {
        throw new WalletError(
          `Cannot mark SUCCESS: insufficient wallet balance to re-debit refunded ₹${txn.refundAmount}`,
        );
      }

      const balanceBefore = preWallet.balance;
      const balanceAfter = parseFloat((balanceBefore - txn.refundAmount).toFixed(2));

      await walletTransactionRepository.create({
        wallet: wallet._id,
        user: txn.user,
        txnId: generateWalletTxnId(),
        type: WALLET_TRANSACTION_TYPE.DEBIT,
        amount: txn.refundAmount,
        balanceBefore,
        balanceAfter,
        description: `Admin sync: recharge confirmed SUCCESS — reversal of timeout refund`,
        referenceId: txn.txnId,
        referenceType: 'RECHARGE',
      });

      await rechargeTransactionRepository.updateOne(
        { txnId: txn.txnId },
        { $set: { refundAmount: 0 } },
      );

      rechargeLogger.info('Admin sync: re-debited wallet after timeout refund reversal', {
        txnId,
        amount: txn.refundAmount,
        performedBy,
      });
    }

    const updatedTxn = await rechargeTransactionRepository.updateStatus(txn.txnId, statusResult.status, {
      providerStatus: statusResult.providerStatus,
      providerMessage: statusResult.message,
      ...(!txn.usedProvider && { usedProvider: providerName }),
      ...(statusResult.providerTxnId && { providerTxnId: statusResult.providerTxnId }),
      ...(statusResult.operatorRef && { operatorRef: statusResult.operatorRef }),
    });

    auditLogRepository.create({
      performedBy,
      targetUser: txn.user,
      action: AUDIT_ACTION.RECHARGE_STATUS_SYNCED || 'RECHARGE_STATUS_SYNCED',
      severity: AUDIT_SEVERITY.MEDIUM,
      module: 'recharge',
      description: `Admin synced txn ${txnId} status: ${txn.status} → ${statusResult.status}`,
      referenceId: txnId,
    }).catch(() => {});

    return { txn: updatedTxn, changed: true, newStatus: statusResult.status, statusResult };
  },
};
