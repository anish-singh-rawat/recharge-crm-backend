import mongoose from 'mongoose';
import { walletRepository, walletTransactionRepository } from '../repositories/wallet.repository.js';
import { rechargeTransactionRepository } from '../repositories/recharge.repository.js';
import { userRepository } from '../repositories/user.repository.js';
import { notificationRepository } from '../repositories/notification.repository.js';
import { auditLogRepository } from '../repositories/log.repository.js';
import { generateWalletTxnId } from '../utils/id.util.js';
import { buildListQuery } from '../helpers/query.helper.js';
import { assertWalletCanDebit, assertWalletCanCredit } from '../helpers/wallet.helper.js';
import { NotFoundError, WalletError, DatabaseError } from '../helpers/error.helper.js';
import { WALLET_TRANSACTION_TYPE } from '../constants/wallet.js';
import { AUDIT_ACTION, AUDIT_SEVERITY } from '../constants/audit.js';
import { NOTIFICATION_EVENT, NOTIFICATION_TYPE } from '../constants/notification.js';
import { walletLogger } from '../config/logger.js';

export const walletService = {
  async getWallet(userId) {
    const [wallet, commission, user] = await Promise.all([
      walletRepository.findByUserId(userId),
      this.getMyCommission(userId),
      userRepository.model.findById(userId).select('commissionType flatDiscountRate commissionRate').lean(),
    ]);
    if (!wallet) throw new NotFoundError('Wallet not found');
    const walletObj = wallet.toObject ? wallet.toObject() : { ...wallet };
    walletObj.commission = commission;
    walletObj.totalCommission = commission.totalCommission;
    walletObj.commissionType = user?.commissionType || 'PERCENTAGE';
    walletObj.flatDiscountRate = user?.flatDiscountRate ?? 0;
    walletObj.commissionRate = user?.commissionRate ?? 0;
    return walletObj;
  },

  async credit(targetUserId, amount, description, remarks = '', performedBy) {
    const targetUser = await userRepository.findById(targetUserId);
    if (!targetUser) throw new NotFoundError('User not found');

    const wallet = await walletRepository.findByUserId(targetUserId);
    if (!wallet) throw new NotFoundError('Wallet not found');

    const baseAmount = parseFloat(Number(amount).toFixed(2));
    const isFlatMode = targetUser.commissionType === 'FLAT';
    const flatRate = isFlatMode ? Number(targetUser.flatDiscountRate || 0) : 0;
    const flatDiscountAmount =
      isFlatMode && flatRate > 0 ? parseFloat((baseAmount * flatRate).toFixed(2)) : 0;
    const totalCreditAmount = parseFloat((baseAmount + flatDiscountAmount).toFixed(2));

    assertWalletCanCredit(wallet, totalCreditAmount);

    const session = await mongoose.startSession();
    session.startTransaction();

    try {
      const updatedWallet = await walletRepository.creditBalance(
        wallet._id,
        totalCreditAmount,
        session,
      );
      const finalBalance = updatedWallet.balance;
      const balanceBeforeBase = parseFloat((finalBalance - totalCreditAmount).toFixed(2));
      const balanceAfterBase = parseFloat((balanceBeforeBase + baseAmount).toFixed(2));
      const txnId = generateWalletTxnId();

      const txnDocs = [
        {
          wallet: wallet._id,
          user: targetUserId,
          txnId,
          type: WALLET_TRANSACTION_TYPE.CREDIT,
          amount: baseAmount,
          balanceBefore: balanceBeforeBase,
          balanceAfter: balanceAfterBase,
          description,
          remarks,
          referenceType: 'MANUAL',
          performedBy,
          metadata: flatDiscountAmount > 0
            ? {
                flatDiscountApplied: true,
                flatDiscountRate: flatRate,
                flatDiscountAmount,
                totalCredited: totalCreditAmount,
              }
            : {},
        },
      ];

      if (flatDiscountAmount > 0) {
        txnDocs.push({
          wallet: wallet._id,
          user: targetUserId,
          txnId: generateWalletTxnId(),
          type: WALLET_TRANSACTION_TYPE.COMMISSION,
          amount: flatDiscountAmount,
          balanceBefore: balanceAfterBase,
          balanceAfter: finalBalance,
          description: `Flat discount (${(flatRate * 100).toFixed(2)}% on ₹${baseAmount.toFixed(2)})`,
          remarks: `Auto flat discount on credit ${txnId}`,
          referenceId: txnId,
          referenceType: 'FLAT_DISCOUNT',
          performedBy,
          metadata: {
            baseAmount,
            flatDiscountRate: flatRate,
            parentCreditTxnId: txnId,
          },
        });
      }

      const [baseTxn, discountTxn = null] = await walletTransactionRepository.model.create(
        txnDocs,
        { session, ordered: true },
      );

      await session.commitTransaction();

      const notifMsg =
        flatDiscountAmount > 0
          ? `₹${baseAmount.toFixed(2)} + ₹${flatDiscountAmount.toFixed(2)} flat discount (${(flatRate * 100).toFixed(2)}%) = ₹${totalCreditAmount.toFixed(2)} credited to your wallet. New balance: ₹${finalBalance.toFixed(2)}`
          : `₹${baseAmount.toFixed(2)} has been credited to your wallet. New balance: ₹${finalBalance.toFixed(2)}`;

      notificationRepository.create({
        user: targetUserId,
        title: 'Wallet Credited',
        message: notifMsg,
        type: NOTIFICATION_TYPE.SUCCESS,
        event: NOTIFICATION_EVENT.WALLET_CREDITED,
        referenceId: txnId,
        referenceType: 'WalletTransaction',
      }).catch(() => {});

      const auditDesc =
        flatDiscountAmount > 0
          ? `Wallet credited ₹${baseAmount.toFixed(2)} + ₹${flatDiscountAmount.toFixed(2)} flat discount (${(flatRate * 100).toFixed(2)}%) = ₹${totalCreditAmount.toFixed(2)} by admin`
          : `Wallet credited ₹${baseAmount} by admin`;

      auditLogRepository.create({
        performedBy,
        targetUser: targetUserId,
        action: AUDIT_ACTION.WALLET_CREDITED,
        severity: AUDIT_SEVERITY.MEDIUM,
        module: 'wallet',
        description: auditDesc,
        referenceId: txnId,
      }).catch(() => {});

      walletLogger.info('Wallet credited', {
        userId: targetUserId,
        baseAmount,
        flatDiscountAmount,
        totalCreditAmount,
        txnId,
      });
      return {
        wallet: updatedWallet,
        transaction: baseTxn,
        discountTransaction: discountTxn,
        baseAmount,
        flatDiscountAmount,
        flatDiscountRate: flatRate,
        totalCredited: totalCreditAmount,
      };
    } catch (err) {
      await session.abortTransaction();
      throw err;
    } finally {
      session.endSession();
    }
  },

  async debit(targetUserId, amount, description, remarks = '', performedBy) {
    const targetUser = await userRepository.findById(targetUserId);
    if (!targetUser) throw new NotFoundError('User not found');

    const wallet = await walletRepository.findByUserId(targetUserId);
    if (!wallet) throw new NotFoundError('Wallet not found');

    assertWalletCanDebit(wallet, amount);

    const session = await mongoose.startSession();
    session.startTransaction();

    try {
      const updatedWallet = await walletRepository.debitBalance(wallet._id, amount, session);
      const txnId = generateWalletTxnId();

      const txn = await walletTransactionRepository.create({
        wallet: wallet._id,
        user: targetUserId,
        txnId,
        type: WALLET_TRANSACTION_TYPE.DEBIT,
        amount,
        balanceBefore: wallet.balance,
        balanceAfter: updatedWallet.balance,
        description,
        remarks,
        referenceType: 'MANUAL',
        performedBy,
      });

      await session.commitTransaction();

      notificationRepository.create({
        user: targetUserId,
        title: 'Wallet Debited',
        message: `₹${amount.toFixed(2)} has been debited from your wallet. New balance: ₹${updatedWallet.balance.toFixed(2)}`,
        type: NOTIFICATION_TYPE.WARNING,
        event: NOTIFICATION_EVENT.WALLET_DEBITED,
        referenceId: txnId,
      }).catch(() => {});

      auditLogRepository.create({
        performedBy,
        targetUser: targetUserId,
        action: AUDIT_ACTION.WALLET_DEBITED,
        severity: AUDIT_SEVERITY.MEDIUM,
        module: 'wallet',
        description: `Wallet debited ₹${amount} by admin`,
        referenceId: txnId,
      }).catch(() => {});

      return { wallet: updatedWallet, transaction: txn };
    } catch (err) {
      await session.abortTransaction();
      throw err;
    } finally {
      session.endSession();
    }
  },

  async freeze(targetUserId, reason, performedBy) {
    const wallet = await walletRepository.findByUserId(targetUserId);
    if (!wallet) throw new NotFoundError('Wallet not found');
    if (wallet.status === 'FROZEN') throw new WalletError('Wallet is already frozen');

    const updated = await walletRepository.freeze(wallet._id, performedBy, reason);

    auditLogRepository.create({
      performedBy,
      targetUser: targetUserId,
      action: AUDIT_ACTION.WALLET_FROZEN,
      severity: AUDIT_SEVERITY.HIGH,
      module: 'wallet',
      description: `Wallet frozen: ${reason}`,
    }).catch(() => {});

    notificationRepository.create({
      user: targetUserId,
      title: 'Wallet Frozen',
      message: 'Your wallet has been frozen. Contact support for assistance.',
      type: NOTIFICATION_TYPE.ERROR,
      event: NOTIFICATION_EVENT.WALLET_FROZEN,
    }).catch(() => {});

    return updated;
  },

  async unfreeze(targetUserId, performedBy) {
    const wallet = await walletRepository.findByUserId(targetUserId);
    if (!wallet) throw new NotFoundError('Wallet not found');
    if (wallet.status !== 'FROZEN') throw new WalletError('Wallet is not frozen');

    const updated = await walletRepository.unfreeze(wallet._id);

    auditLogRepository.create({
      performedBy,
      targetUser: targetUserId,
      action: AUDIT_ACTION.WALLET_UNFROZEN,
      severity: AUDIT_SEVERITY.MEDIUM,
      module: 'wallet',
      description: 'Wallet unfrozen by admin',
    }).catch(() => {});

    notificationRepository.create({
      user: targetUserId,
      title: 'Wallet Unfrozen',
      message: 'Your wallet has been unfrozen. You can now transact normally.',
      type: NOTIFICATION_TYPE.SUCCESS,
      event: NOTIFICATION_EVENT.WALLET_UNFROZEN,
    }).catch(() => {});

    return updated;
  },

  async getMyCommission(userId) {
    const result = await rechargeTransactionRepository.model.aggregate([
      {
        $match: {
          user: new mongoose.Types.ObjectId(userId),
          status: 'SUCCESS',
        },
      },
      {
        $group: {
          _id: null,
          totalCommission: { $sum: '$commission' },
          totalTransactions: { $sum: 1 },
        },
      },
    ]);

    const totalCommission = parseFloat((result[0]?.totalCommission || 0).toFixed(2));
    const totalTransactions = result[0]?.totalTransactions || 0;

    const [alreadyWithdrawn, walletDoc] = await Promise.all([
      walletTransactionRepository.model.aggregate([
        {
          $match: {
            user: new mongoose.Types.ObjectId(userId),
            type: WALLET_TRANSACTION_TYPE.COMMISSION,
            referenceType: 'COMMISSION_WITHDRAWAL',
          },
        },
        { $group: { _id: null, total: { $sum: '$amount' } } },
      ]),
      walletRepository.model.findOne({ user: userId }).select('withdrawnCommission').lean(),
    ]);

    const ledgerWithdrawn = parseFloat((alreadyWithdrawn[0]?.total || 0).toFixed(2));
    const storedWithdrawn = parseFloat((walletDoc?.withdrawnCommission || 0).toFixed(2));
    const withdrawn = parseFloat(Math.max(ledgerWithdrawn, storedWithdrawn).toFixed(2));
    const available = parseFloat(Math.max(0, totalCommission - withdrawn).toFixed(2));

    return {
      totalCommission,
      totalTransactions,
      withdrawn,
      available,
    };
  },

  async withdrawCommission(userId) {
    const lockResult = await walletRepository.model.findOneAndUpdate(
      { user: userId, withdrawalProcessing: { $ne: true } },
      { $set: { withdrawalProcessing: true } },
      { new: true },
    ).lean();

    if (!lockResult) {
      throw new WalletError('A commission withdrawal is already in progress. Please try again in a moment.');
    }

    try {
      const commissionData = await this.getMyCommission(userId);

      if (commissionData.available <= 0) {
        throw new WalletError('No commission available to withdraw');
      }

      const amount = commissionData.available;
      const session = await mongoose.startSession();
      session.startTransaction();

      try {
        const wallet = await walletRepository.findByUserIdWithLock(userId, session);
        if (!wallet) throw new NotFoundError('Wallet not found');

        assertWalletCanCredit(wallet, amount);

        const updatedWallet = await walletRepository.creditBalance(wallet._id, amount, session);
        const newTotalWithdrawn = parseFloat((commissionData.withdrawn + amount).toFixed(2));
        await walletRepository.model.updateOne(
          { _id: wallet._id },
          { $set: { withdrawnCommission: newTotalWithdrawn } },
          { session },
        );
        const balanceAfter = updatedWallet.balance;
        const balanceBefore = parseFloat((balanceAfter - amount).toFixed(2));
        const txnId = generateWalletTxnId();

        const [txn] = await walletTransactionRepository.model.create(
          [
            {
              wallet: wallet._id,
              user: userId,
              txnId,
              type: WALLET_TRANSACTION_TYPE.COMMISSION,
              amount,
              balanceBefore,
              balanceAfter,
              description: `Commission withdrawal — ₹${amount.toFixed(2)}`,
              referenceType: 'COMMISSION_WITHDRAWAL',
              performedBy: userId,
            },
          ],
          { session },
        );

        await session.commitTransaction();

        notificationRepository.create({
          user: userId,
          title: 'Commission Withdrawn',
          message: `₹${amount.toFixed(2)} commission has been added to your wallet.`,
          type: NOTIFICATION_TYPE.SUCCESS,
          event: NOTIFICATION_EVENT.WALLET_CREDITED,
          referenceId: txnId,
          referenceType: 'WalletTransaction',
        }).catch(() => {});

        walletLogger.info('Commission withdrawn', { userId, amount, txnId });
        return { amount, wallet: updatedWallet, transaction: txn };
      } catch (err) {
        await session.abortTransaction();
        throw err;
      } finally {
        session.endSession();
      }
    } finally {
      await walletRepository.model.findOneAndUpdate(
        { user: userId },
        { $unset: { withdrawalProcessing: 1 } },
      ).catch(() => {});
    }
  },


  async getStatement(userId, query) {
    const { filter, pagination, sort } = buildListQuery(query, {
      exactFields: ['type', 'status'],
      dateField: 'createdAt',
    });

    const wallet = await walletRepository.findByUserId(userId);
    if (!wallet) throw new NotFoundError('Wallet not found');

    return walletTransactionRepository.findByWallet(wallet._id, filter, { ...pagination, sort });
  },

  async getLedger(query) {
    const { filter, pagination, sort } = buildListQuery(query, {
      exactFields: ['type', 'status'],
      dateField: 'createdAt',
    });

    if (query.userId) {
      filter.user = mongoose.Types.ObjectId.isValid(query.userId)
        ? new mongoose.Types.ObjectId(query.userId)
        : query.userId;
    } else if (query.search) {
      const cleanSearch = String(query.search).trim();
      const User = mongoose.model('User');
      const matchingUsers = await User.find({
        $or: [
          { name: { $regex: cleanSearch, $options: 'i' } },
          { phone: { $regex: cleanSearch, $options: 'i' } },
          { email: { $regex: cleanSearch, $options: 'i' } },
        ],
      }).select('_id').lean();

      const userIds = matchingUsers.map((u) => u._id);

      filter.$or = [
        { user: { $in: userIds } },
        { txnId: { $regex: cleanSearch, $options: 'i' } },
        { description: { $regex: cleanSearch, $options: 'i' } },
      ];
    }

    return walletTransactionRepository.findPaginatedWithUser(filter, { ...pagination, sort });
  },

  async debitForRecharge(walletId, amount, txnId, userId, session = null) {
  
    const preUpdateWallet = await walletRepository.model.findOneAndUpdate(
      { _id: walletId, balance: { $gte: amount }, status: 'ACTIVE' },
      {
        $inc: { balance: -amount, totalDebited: amount },
        $set: { lastTransactionAt: new Date() },
      },
      { new: false, runValidators: true, ...(session ? { session } : {}) },
    ).lean();

    if (!preUpdateWallet) {
      throw new DatabaseError('Wallet debit failed: insufficient balance or wallet inactive');
    }

    const balanceBefore = preUpdateWallet.balance;
    const balanceAfter = parseFloat((balanceBefore - amount).toFixed(2));
    const walletTxnId = generateWalletTxnId();

    const walletTxn = await walletTransactionRepository.create({
      wallet: walletId,
      user: userId,
      txnId: walletTxnId,
      type: WALLET_TRANSACTION_TYPE.DEBIT,
      amount,
      balanceBefore,
      balanceAfter,
      description: 'Recharge debit',
      referenceId: txnId,
      referenceType: 'RECHARGE',
    });

    // Return a compatible shape with the old updatedWallet
    const updatedWallet = { ...preUpdateWallet, balance: balanceAfter };
    return { updatedWallet, walletTxn };
  },

  async refundFromRecharge(walletId, amount, txnId, userId) {
    // BUG 1 fix: capture balanceBefore atomically using findOneAndUpdate with {new: false}
    const preUpdateWallet = await walletRepository.model.findOneAndUpdate(
      { _id: walletId },
      {
        $inc: { balance: amount, totalCredited: amount },
        $set: { lastTransactionAt: new Date() },
      },
      { new: false },
    ).lean();

    if (!preUpdateWallet) {
      throw new Error('Wallet not found for refund');
    }

    const balanceBefore = preUpdateWallet.balance;
    const balanceAfter = parseFloat((balanceBefore + amount).toFixed(2));
    const walletTxnId = generateWalletTxnId();

    await walletTransactionRepository.create({
      wallet: walletId,
      user: userId,
      txnId: walletTxnId,
      type: WALLET_TRANSACTION_TYPE.REFUND,
      amount,
      balanceBefore,
      balanceAfter,
      description: 'Recharge refund',
      referenceId: txnId,
      referenceType: 'RECHARGE',
    });

    return { ...preUpdateWallet, balance: balanceAfter };
  },
};
