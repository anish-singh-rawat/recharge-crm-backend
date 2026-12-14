import mongoose from 'mongoose';
import { RechargeTransaction } from '../models/index.js';
import { BaseRepository } from './base.repository.js';
import { TRANSACTION_STATUS } from '../constants/transaction.js';

class RechargeTransactionRepository extends BaseRepository {
  constructor() {
    super(RechargeTransaction);
  }

  async findByTxnId(txnId, userId = null) {
    if (!txnId) return null;
    const isObjId = mongoose.Types.ObjectId.isValid(String(txnId)) && String(txnId).length === 24;
    const orConditions = [{ txnId: String(txnId) }, { clientTxnId: String(txnId) }];
    if (isObjId) orConditions.push({ _id: txnId });

    const query = userId
      ? { user: userId, $or: orConditions }
      : { $or: orConditions };

    return RechargeTransaction.findOne(query).lean();
  }

  async findByTxnIdFull(txnId, userId = null) {
    if (!txnId) return null;
    const isObjId = mongoose.Types.ObjectId.isValid(String(txnId)) && String(txnId).length === 24;
    const orConditions = [{ txnId: String(txnId) }, { clientTxnId: String(txnId) }];
    if (isObjId) orConditions.push({ _id: txnId });

    const query = userId
      ? { user: userId, $or: orConditions }
      : { $or: orConditions };

    return RechargeTransaction.findOne(query)
      .select('+providerRequest +providerResponse')
      .populate('operator', 'name code type primaryProvider secondaryProvider')
      .populate('circle', 'name code')
      .lean();
  }

  async findByClientTxnId(userId, clientTxnId) {
    if (!userId || !clientTxnId) return null;
    return RechargeTransaction.findOne({ user: userId, clientTxnId: String(clientTxnId).trim() }).lean();
  }

  async findByProviderTxnId(providerTxnId) {
    return RechargeTransaction.findOne({ providerTxnId }).lean();
  }

  async findByUser(userId, filter = {}, paginationOptions = {}) {
    return this.findPaginated(
      { user: userId, ...filter },
      {
        ...paginationOptions,
        sort: paginationOptions.sort || { createdAt: -1 },
        populate: [
          { path: 'operator', select: 'name code type logo' },
          { path: 'circle', select: 'name code' },
        ],
      },
    );
  }

  async findPaginatedWithDetails(filter = {}, paginationOptions = {}) {
    return this.findPaginated(filter, {
      ...paginationOptions,
      sort: paginationOptions.sort || { createdAt: -1 },
      populate: [
        { path: 'user', select: 'name email phone businessName' },
        { path: 'operator', select: 'name code type logo' },
        { path: 'circle', select: 'name code' },
      ],
    });
  }

  async updateStatus(txnId, status, updateData = {}) {
    if (!txnId) return null;
    const query = mongoose.Types.ObjectId.isValid(String(txnId)) && String(txnId).length === 24
      ? { $or: [{ txnId: String(txnId) }, { _id: txnId }] }
      : { txnId: String(txnId) };

    const setFields = {
      status,
      ...updateData,
      ...(status === TRANSACTION_STATUS.SUCCESS && { completedAt: new Date() }),
      ...(status === TRANSACTION_STATUS.REFUNDED && { refundedAt: new Date() }),
    };

    if (updateData.commission === undefined) {
      if ([
        TRANSACTION_STATUS.FAILED,
        TRANSACTION_STATUS.REFUNDED,
        TRANSACTION_STATUS.REVERSED,
        TRANSACTION_STATUS.TIMEOUT,
      ].includes(status)) {
        setFields.commission = 0;
      } else if (status === TRANSACTION_STATUS.SUCCESS) {
        const existing = await RechargeTransaction.findOne(query, {
          amount: 1,
          commissionRate: 1,
          commission: 1,
        }).lean();
        if (existing && !(existing.commission > 0) && existing.commissionRate > 0) {
          setFields.commission = parseFloat(
            ((existing.amount || 0) * existing.commissionRate).toFixed(2),
          );
        }
      }
    }

    return RechargeTransaction.findOneAndUpdate(
      query,
      { $set: setFields },
      { new: true },
    )
      .populate('operator', 'name code type')
      .populate('circle', 'name code')
      .lean();
  }

  async markRetry(txnId, nextRetryAt) {
    return RechargeTransaction.findOneAndUpdate(
      { txnId },
      {
        $inc: { retryCount: 1 },
        $set: {
          lastRetryAt: new Date(),
          nextRetryAt,
          isRetryable: true,
        },
      },
      { new: true },
    ).lean();
  }

  async moveToDeadLetter(txnId) {
    return RechargeTransaction.findOneAndUpdate(
      { txnId },
      {
        $set: {
          isInDeadLetter: true,
          isRetryable: false,
          status: TRANSACTION_STATUS.FAILED,
          commission: 0,
        },
      },
      { new: true },
    ).lean();
  }

  async findRetryable() {
    return RechargeTransaction.find({
      isRetryable: true,
      isInDeadLetter: false,
      nextRetryAt: { $lte: new Date() },
      status: {
        $in: [TRANSACTION_STATUS.FAILED, TRANSACTION_STATUS.TIMEOUT, TRANSACTION_STATUS.PENDING],
      },
    })
      .limit(50)
      .lean();
  }

  async findPending() {
    return RechargeTransaction.find({
      status: { $in: [TRANSACTION_STATUS.PENDING, TRANSACTION_STATUS.PROCESSING] },
      initiatedAt: { $lt: new Date(Date.now() - 5 * 60 * 1000) },
    })
      .populate('operator', 'name code type primaryProvider secondaryProvider')
      .limit(100)
      .lean();
  }

  async findUnsettled() {
    return RechargeTransaction.find({
      status: TRANSACTION_STATUS.SUCCESS,
      isSettled: false,
    })
      .limit(500)
      .lean();
  }

  async markSettled(txnId) {
    return RechargeTransaction.findOneAndUpdate(
      { txnId },
      { $set: { isSettled: true, settledAt: new Date() } },
      { new: true },
    ).lean();
  }


  async getSalesSummary(filter = {}) {
    return RechargeTransaction.aggregate([
      { $match: filter },
      {
        $group: {
          _id: null,
          totalTransactions: { $sum: 1 },
          // totalAmount: { $sum: '$amount' },
          // totalCommission: { $sum: '$commission' },

          totalAmount: {
            $sum: {
              $cond: [{ $eq: ['$status', TRANSACTION_STATUS.SUCCESS] }, '$amount', 0],
            },
          },
          totalCommission: {
            $sum: {
              $cond: [{ $eq: ['$status', TRANSACTION_STATUS.SUCCESS] }, '$commission', 0],
            },
          },

          successCount: {
            $sum: { $cond: [{ $eq: ['$status', 'SUCCESS'] }, 1, 0] },
          },
          failedCount: {
            $sum: { $cond: [{ $eq: ['$status', 'FAILED'] }, 1, 0] },
          },
          refundedCount: {
            $sum: { $cond: [{ $eq: ['$status', 'REFUNDED'] }, 1, 0] },
          },
          successAmount: {
            $sum: {
              $cond: [{ $eq: ['$status', 'SUCCESS'] }, '$amount', 0],
            },
          },
        },
      },
    ]);
  }

  async getSalesByDay(filter = {}) {
    return RechargeTransaction.aggregate([
      { $match: filter },
      {
        $group: {
          _id: {
            year: { $year: { date: '$createdAt', timezone: '+05:30' } },
            month: { $month: { date: '$createdAt', timezone: '+05:30' } },
            day: { $dayOfMonth: { date: '$createdAt', timezone: '+05:30' } },
          },
          count: { $sum: 1 },
          amount: {
            $sum: { $cond: [{ $eq: ['$status', 'SUCCESS'] }, '$amount', 0] },
          },
          commission: {
            $sum: { $cond: [{ $eq: ['$status', 'SUCCESS'] }, '$commission', 0] },
          },
          successCount: {
            $sum: { $cond: [{ $eq: ['$status', 'SUCCESS'] }, 1, 0] },
          },
          failedCount: {
            $sum: { $cond: [{ $eq: ['$status', 'FAILED'] }, 1, 0] },
          },
        },
      },
      { $sort: { '_id.year': 1, '_id.month': 1, '_id.day': 1 } },
    ]);
  }


  async getSalesByOperator(filter = {}) {
    return RechargeTransaction.aggregate([
      { $match: filter },
      {
        $group: {
          _id: '$operator',
          count: { $sum: 1 },
          amount: { $sum: '$amount' },
          successCount: {
            $sum: { $cond: [{ $eq: ['$status', 'SUCCESS'] }, 1, 0] },
          },
        },
      },
      {
        $lookup: {
          from: 'operatormasters',
          localField: '_id',
          foreignField: '_id',
          as: 'operator',
        },
      },
      { $unwind: '$operator' },
      { $sort: { amount: -1 } },
    ]);
  }

  async getCommissionByUser(filter = {}) {
    return RechargeTransaction.aggregate([
      { $match: { ...filter, status: TRANSACTION_STATUS.SUCCESS } },
      {
        $group: {
          _id: '$user',
          totalCommission: { $sum: '$commission' },
          totalAmount: { $sum: '$amount' },
          transactionCount: { $sum: 1 },
          totalTransactions: { $sum: 1 },
        },
      },
      {
        $lookup: {
          from: 'users',
          localField: '_id',
          foreignField: '_id',
          as: 'user',
        },
      },
      { $unwind: '$user' },
      {
        $project: {
          'user.password': 0,
          'user.refreshTokens': 0,
        },
      },
      {
        $addFields: {
          totalCommission: { $round: ['$totalCommission', 2] },
          totalAmount: { $round: ['$totalAmount', 2] },
        },
      },
      { $sort: { totalCommission: -1 } },
    ]);
  }


  async getMostFrequentAmounts(operatorId, lookback = 500, topN = 5) {
    return RechargeTransaction.aggregate([
      {
        $match: {
          operator: typeof operatorId === 'string'
            ? new mongoose.Types.ObjectId(operatorId)
            : operatorId,
          status: TRANSACTION_STATUS.SUCCESS,
        },
      },
      { $sort: { createdAt: -1 } },
      { $limit: lookback },
      {
        $group: {
          _id: '$amount',
          count: { $sum: 1 },
        },
      },
      { $sort: { count: -1 } },
      { $limit: topN },
    ]);
  }
}

export const rechargeTransactionRepository = new RechargeTransactionRepository();
