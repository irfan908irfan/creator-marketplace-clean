
const mongoose = require('mongoose');

const { Schema } = mongoose;

/**
 * Custom 409 Conflict error for Optimistic Concurrency Control (__v) mismatches.
 */
class OptimisticLockError extends Error {
  constructor(message = 'Order was modified by another operation. Please refresh and retry.') {
    super(message);
    this.name = 'OptimisticLockError';
    this.statusCode = 409;
    this.code = 'OPTIMISTIC_LOCK_CONFLICT';
  }
}

/**
 * Custom domain error for financial, accounting, state machine, or ledger rule violations.
 */
class DomainInvariantError extends Error {
  constructor(message, code = 'DOMAIN_INVARIANT_ERROR', statusCode = 422) {
    super(message);
    this.name = 'DomainInvariantError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

/**
 * Throws OptimisticLockError when an optimistic-locked query update matches 0 documents.
 */
function assertOptimisticUpdate(updatedDoc, message) {
  if (!updatedDoc) {
    throw new OptimisticLockError(message);
  }
  return updatedDoc;
}

/**
 * Normalizes order numbers, SKUs, and coupon codes for case-insensitive lookup & consistency.
 */
function normalizeUpperCode(value) {
  if (typeof value !== 'string') return '';
  return value.trim().toUpperCase();
}

/**
 * Normalizes tenantId consistently across queries, models, and indexes.
 */
function normalizeTenantId(tenantId) {
  if (typeof tenantId === 'string') {
    const trimmed = tenantId.trim().toLowerCase();
    return trimmed || 'default-tenant';
  }
  if (tenantId === null || tenantId === undefined) {
    return 'default-tenant';
  }
  return String(tenantId).trim().toLowerCase() || 'default-tenant';
}

/**
 * Safe minor-unit integer helper (paisa / cents / basis points) for exact financial math.
 */
function isSafeMinorInteger(value) {
  return typeof value === 'number' && Number.isSafeInteger(value);
}

/**
 * Deep clone preserving Date, ObjectId, RegExp, and primitive types.
 */
function clonePreservingTypes(value) {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (value instanceof Date) {
    return new Date(value.getTime());
  }
  if (value instanceof mongoose.Types.ObjectId) {
    return new mongoose.Types.ObjectId(value.toString());
  }
  if (value instanceof RegExp) {
    return new RegExp(value.source, value.flags);
  }
  if (Array.isArray(value)) {
    return value.map((item) => clonePreservingTypes(item));
  }
  const cloned = {};
  for (const [k, v] of Object.entries(value)) {
    cloned[k] = clonePreservingTypes(v);
  }
  return cloned;
}

/**
 * Executes an async unit of work inside a Mongoose transaction when supported,
 * with clean session propagation and fallback on standalone MongoDB instances that
 * do not support multi-document transactions.
 */
async function runInTransaction(workFn, externalSession = null) {
  if (externalSession) {
    return workFn(externalSession);
  }

  const session = await mongoose.startSession();
  try {
    let result;
    await session.withTransaction(async () => {
      result = await workFn(session);
    });
    return result;
  } catch (err) {
    const msg = String(err && err.message ? err.message : '');
    const isStandaloneTxUnsupported =
      msg.includes('Transaction numbers are only allowed on a replica set member or mongos') ||
      msg.includes('This MongoDB deployment does not support retryable writes') ||
      err?.codeName === 'IllegalOperation';

    if (isStandaloneTxUnsupported) {
      return workFn(null);
    }
    throw err;
  } finally {
    await session.endSession();
  }
}

const PAYMENT_METHODS = ['COD', 'JAZZCASH', 'EASYPAISA', 'CARD', 'WALLET', 'SPLIT'];
const PAYMENT_STATUSES = [
  'Pending',
  'Processing',
  'Authorized',
  'Paid',
  'PartiallyRefunded',
  'Refunded',
  'Failed',
  'Cancelled'
];
const PAYOUT_STATUSES = ['Pending', 'Eligible', 'OnHold', 'PaidOut', 'Cancelled'];
const ORDER_STATUSES = ['Pending', 'Confirmed', 'Dispatched', 'Shipped', 'Delivered', 'Cancelled'];
const ACTOR_ROLES = ['Customer', 'Creator', 'Admin', 'SuperAdmin', 'System'];
const LEDGER_ENTRY_TYPES = [
  'ORDER_GROSS_CHARGE',
  'PLATFORM_SUBSIDY',
  'PLATFORM_COMMISSION',
  'CREATOR_EARNING',
  'PAYOUT_DISBURSED',
  'PAYOUT_HOLD',
  'REFUND_ISSUED',
  'COMMISSION_ADJUSTMENT',
  'EARNING_ADJUSTMENT',
  'CLAWBACK_DUE',
  'CLAWBACK_SETTLED',
  'COUPON_REVERSAL_NOTE'
];

const ALLOWED_ORDER_TRANSITIONS = {
  Pending: new Set(['Pending', 'Confirmed', 'Dispatched', 'Shipped', 'Delivered', 'Cancelled']),
  Confirmed: new Set(['Confirmed', 'Dispatched', 'Shipped', 'Cancelled']),
  Dispatched: new Set(['Dispatched', 'Shipped', 'Delivered', 'Cancelled']),
  Shipped: new Set(['Shipped', 'Delivered', 'Cancelled']),
  Delivered: new Set(['Delivered']),
  Cancelled: new Set(['Cancelled'])
};

const ALLOWED_PAYMENT_TRANSITIONS = {
  Pending: new Set(['Pending', 'Processing', 'Authorized', 'Paid', 'Failed', 'Cancelled']),
  Processing: new Set(['Processing', 'Authorized', 'Paid', 'Failed', 'Cancelled']),
  Authorized: new Set(['Authorized', 'Paid', 'PartiallyRefunded', 'Refunded', 'Cancelled']),
  Paid: new Set(['Paid', 'PartiallyRefunded', 'Refunded']),
  PartiallyRefunded: new Set(['PartiallyRefunded', 'Refunded']),
  Refunded: new Set(['Refunded']),
  Failed: new Set(['Failed', 'Pending', 'Processing']),
  Cancelled: new Set(['Cancelled'])
};

/**
 * Payout state machine:
 * - Pending -> Pending, Eligible, OnHold, Cancelled
 * - Eligible -> Eligible, OnHold, PaidOut, Cancelled
 * - OnHold -> OnHold, Eligible, PaidOut, Cancelled
 * - PaidOut -> PaidOut, OnHold (when post-payout refund/clawback occurs; never back to Pending/Cancelled)
 * - Cancelled -> Cancelled
 */
const ALLOWED_PAYOUT_TRANSITIONS = {
  Pending: new Set(['Pending', 'Eligible', 'OnHold', 'Cancelled']),
  Eligible: new Set(['Eligible', 'OnHold', 'PaidOut', 'Cancelled']),
  OnHold: new Set(['OnHold', 'Eligible', 'PaidOut', 'Cancelled']),
  PaidOut: new Set(['PaidOut', 'OnHold']),
  Cancelled: new Set(['Cancelled'])
};

const IMMUTABLE_POST_SETTLEMENT_FIELDS = [
  'subtotal',
  'deliveryCharges',
  'taxAmount',
  'discountAmount',
  'platformCommission',
  'creatorEarnings',
  'totalAmount',
  'shippingPaidBy',
  'discountFundedBy',
  'commissionType',
  'commissionRate'
];

const IMMUTABLE_ALWAYS_FIELDS = new Set([
  'tenantId',
  'orderNumber',
  'creatorId',
  'customerId',
  'currency',
  'cartItems'
]);

const PROTECTED_BULK_UPDATE_FIELDS = new Set([
  ...IMMUTABLE_POST_SETTLEMENT_FIELDS,
  ...IMMUTABLE_ALWAYS_FIELDS,
  'orderStatus',
  'paymentStatus',
  'payoutStatus',
  'refundAmount',
  'clawbackAmount',
  'clawbackSettledAmount',
  'statusHistory',
  'isDeleted'
]);

const FORBIDDEN_UPDATE_OPERATORS = new Set([
  '$rename',
  '$bit',
  '$currentDate'
]);

function isUnsafeKey(key) {
  return key === '__proto__' || key === 'constructor' || key === 'prototype';
}

function setNestedPath(target, path, value) {
  const parts = path.split('.');
  let curr = target;
  for (let i = 0; i < parts.length - 1; i += 1) {
    const key = parts[i];
    if (isUnsafeKey(key)) return;
    const nextKey = parts[i + 1];
    const nextIsIndex = /^\d+$/.test(nextKey);

    if (Array.isArray(curr)) {
      const idx = Number(key);
      if (!Number.isInteger(idx) || idx < 0) return;
      if (!curr[idx] || typeof curr[idx] !== 'object') {
        curr[idx] = nextIsIndex ? [] : {};
      }
      curr = curr[idx];
    } else {
      if (!Object.prototype.hasOwnProperty.call(curr, key) || !curr[key] || typeof curr[key] !== 'object') {
        curr[key] = nextIsIndex ? [] : {};
      }
      curr = curr[key];
    }
  }

  const lastKey = parts[parts.length - 1];
  if (isUnsafeKey(lastKey)) return;
  if (Array.isArray(curr) && /^\d+$/.test(lastKey)) {
    curr[Number(lastKey)] = value;
  } else {
    curr[lastKey] = value;
  }
}

function deleteNestedPath(target, path) {
  const parts = path.split('.');
  let curr = target;
  for (let i = 0; i < parts.length - 1; i += 1) {
    const key = parts[i];
    if (isUnsafeKey(key) || !curr || typeof curr !== 'object') return;
    curr = Array.isArray(curr) ? curr[Number(key)] : curr[key];
  }
  const lastKey = parts[parts.length - 1];
  if (isUnsafeKey(lastKey)) return;
  if (Array.isArray(curr) && /^\d+$/.test(lastKey)) {
    const idx = Number(lastKey);
    if (idx >= 0 && idx < curr.length) {
      delete curr[idx];
    }
  } else if (curr && typeof curr === 'object') {
    delete curr[lastKey];
  }
}

function getNestedPath(source, path) {
  const parts = path.split('.');
  let curr = source;
  for (const key of parts) {
    if (isUnsafeKey(key) || curr === null || curr === undefined) return undefined;
    curr = Array.isArray(curr) ? curr[Number(key)] : curr[key];
  }
  return curr;
}

/**
 * Deeply inspect and normalize ALL MongoDB update operators ($set, $inc, $unset, $pull, $pop, $push, $addToSet, $mul, $min, $max)
 * so no query update can bypass financial, structural, or audit-log invariants.
 */
function parseAndValidateUpdateOperators(update, existingDoc, isBulk = false) {
  if (!update || typeof update !== 'object') {
    return { setUpdates: {}, unsetPaths: [], modifiedPaths: new Set(), error: null };
  }

  if (Array.isArray(update)) {
    return {
      setUpdates: {},
      unsetPaths: [],
      modifiedPaths: new Set(),
      error: new DomainInvariantError('Aggregation pipeline updates are forbidden on Order documents.')
    };
  }

  const setUpdates = {};
  const unsetPaths = [];
  const modifiedPaths = new Set();

  for (const op of Object.keys(update)) {
    if (op.startsWith('$') && FORBIDDEN_UPDATE_OPERATORS.has(op)) {
      return {
        setUpdates,
        unsetPaths,
        modifiedPaths,
        error: new DomainInvariantError(`Update operator "${op}" is forbidden on Order documents.`)
      };
    }
  }

  // 1. Top-level implicit $set fields
  for (const [key, val] of Object.entries(update)) {
    if (!key.startsWith('$')) {
      const root = key.split('.')[0];
      if (!isBulk && IMMUTABLE_ALWAYS_FIELDS.has(root)) {
        return {
          setUpdates,
          unsetPaths,
          modifiedPaths,
          error: new DomainInvariantError(`Field "${root}" is immutable after order creation.`)
        };
      }
      setUpdates[key] = val;
      modifiedPaths.add(root);
    }
  }

  // 2. $set
  if (update.$set && typeof update.$set === 'object') {
    for (const [key, val] of Object.entries(update.$set)) {
      const root = key.split('.')[0];
      if (!isBulk && IMMUTABLE_ALWAYS_FIELDS.has(root)) {
        return {
          setUpdates,
          unsetPaths,
          modifiedPaths,
          error: new DomainInvariantError(`Field "${root}" is immutable after order creation.`)
        };
      }
      if (root === 'statusHistory') {
        return {
          setUpdates,
          unsetPaths,
          modifiedPaths,
          error: new DomainInvariantError('statusHistory is append-only and cannot be overwritten via $set.')
        };
      }
      setUpdates[key] = val;
      modifiedPaths.add(root);
    }
  }

  // 3. $setOnInsert
  if (update.$setOnInsert && typeof update.$setOnInsert === 'object') {
    for (const key of Object.keys(update.$setOnInsert)) {
      modifiedPaths.add(key.split('.')[0]);
    }
  }

  // 4. $inc
  if (update.$inc && typeof update.$inc === 'object') {
    for (const [key, delta] of Object.entries(update.$inc)) {
      const root = key.split('.')[0];
      if (!isBulk && IMMUTABLE_ALWAYS_FIELDS.has(root)) {
        return {
          setUpdates,
          unsetPaths,
          modifiedPaths,
          error: new DomainInvariantError(`Field "${root}" cannot be modified via $inc.`)
        };
      }
      if (typeof delta !== 'number' || !Number.isFinite(delta)) {
        return {
          setUpdates,
          unsetPaths,
          modifiedPaths,
          error: new DomainInvariantError(`Invalid numeric delta for $inc on "${key}".`)
        };
      }
      if (key !== '__v') {
        const currentVal = existingDoc ? Number(getNestedPath(existingDoc, key) || 0) : 0;
        setUpdates[key] = currentVal + delta;
        modifiedPaths.add(root);
      }
    }
  }

  // 5. $mul, $min, $max (numeric mutators that could alter financial fields)
  for (const numOp of ['$mul', '$min', '$max']) {
    if (update[numOp] && typeof update[numOp] === 'object') {
      for (const [key, operand] of Object.entries(update[numOp])) {
        const root = key.split('.')[0];
        if (!isBulk && IMMUTABLE_ALWAYS_FIELDS.has(root)) {
          return {
            setUpdates,
            unsetPaths,
            modifiedPaths,
            error: new DomainInvariantError(`Field "${root}" cannot be modified via ${numOp}.`)
          };
        }
        if (typeof operand !== 'number' || !Number.isFinite(operand)) {
          return {
            setUpdates,
            unsetPaths,
            modifiedPaths,
            error: new DomainInvariantError(`Invalid numeric operand for ${numOp} on "${key}".`)
          };
        }
        const currentVal = existingDoc ? Number(getNestedPath(existingDoc, key) || 0) : 0;
        if (numOp === '$mul') setUpdates[key] = currentVal * operand;
        if (numOp === '$min') setUpdates[key] = Math.min(currentVal, operand);
        if (numOp === '$max') setUpdates[key] = Math.max(currentVal, operand);
        modifiedPaths.add(root);
      }
    }
  }

  // 6. $unset (prevent stripping required, financial, or audit fields)
  if (update.$unset && typeof update.$unset === 'object') {
    for (const key of Object.keys(update.$unset)) {
      const root = key.split('.')[0];
      modifiedPaths.add(root);
      if (
        PROTECTED_BULK_UPDATE_FIELDS.has(root) ||
        IMMUTABLE_ALWAYS_FIELDS.has(root) ||
        root === 'shippingAddress' ||
        root === 'statusHistory'
      ) {
        return {
          setUpdates,
          unsetPaths,
          modifiedPaths,
          error: new DomainInvariantError(`$unset is forbidden on protected field "${key}".`)
        };
      }
      unsetPaths.push(key);
    }
  }

  // 7. Array mutators: $pull, $pullAll, $pop, $push, $addToSet
  for (const arrOp of ['$pull', '$pullAll', '$pop']) {
    if (update[arrOp] && typeof update[arrOp] === 'object') {
      for (const key of Object.keys(update[arrOp])) {
        const root = key.split('.')[0];
        modifiedPaths.add(root);
        if (root === 'cartItems' || root === 'statusHistory') {
          return {
            setUpdates,
            unsetPaths,
            modifiedPaths,
            error: new DomainInvariantError(`${arrOp} is forbidden on "${root}" to preserve order and audit integrity.`)
          };
        }
      }
    }
  }

  for (const pushOp of ['$push', '$addToSet']) {
    if (update[pushOp] && typeof update[pushOp] === 'object') {
      for (const key of Object.keys(update[pushOp])) {
        const root = key.split('.')[0];
        modifiedPaths.add(root);
        if (root === 'cartItems') {
          return {
            setUpdates,
            unsetPaths,
            modifiedPaths,
            error: new DomainInvariantError(`${pushOp} is forbidden on "cartItems" after order creation.`)
          };
        }
      }
    }
  }

  return { setUpdates, unsetPaths, modifiedPaths, error: null };
}

/**
 * 1. ORDER ITEM SCHEMA
 */
const orderItemSchema = new Schema(
  {
    productId: {
      type: Schema.Types.ObjectId,
      ref: 'Product',
      required: true,
      index: true
    },
    categoryId: {
      type: Schema.Types.ObjectId,
      ref: 'Category',
      default: null,
      index: true
    },
    variantId: {
      type: Schema.Types.ObjectId,
      default: null
    },
    creatorId: {
      type: Schema.Types.ObjectId,
      ref: 'Creator',
      default: null
    },
    name: {
      type: String,
      required: true,
      trim: true,
      minlength: 1,
      maxlength: 140
    },
    variantInfo: {
      type: String,
      trim: true,
      maxlength: 140,
      default: ''
    },
    sku: {
      type: String,
      trim: true,
      uppercase: true,
      maxlength: 64,
      default: ''
    },
    fulfillmentType: {
      type: String,
      enum: ['Physical', 'Digital', 'Service'],
      default: 'Physical'
    },
    priceAtPurchase: {
      type: Number,
      required: true,
      min: 0,
      validate: {
        validator: isSafeMinorInteger,
        message: 'priceAtPurchase must be a safe integer in minor units.'
      }
    },
    quantity: {
      type: Number,
      required: true,
      min: 1,
      validate: {
        validator: isSafeMinorInteger,
        message: 'quantity must be a safe integer.'
      }
    },
    itemDiscount: {
      type: Number,
      default: 0,
      min: 0,
      validate: {
        validator: isSafeMinorInteger,
        message: 'itemDiscount must be a safe integer in minor units.'
      }
    },
    itemTax: {
      type: Number,
      default: 0,
      min: 0,
      validate: {
        validator: isSafeMinorInteger,
        message: 'itemTax must be a safe integer in minor units.'
      }
    },
    itemSubtotal: {
      type: Number,
      required: true,
      min: 0,
      validate: {
        validator: isSafeMinorInteger,
        message: 'itemSubtotal must be a safe integer in minor units.'
      }
    },
    returnedQuantity: {
      type: Number,
      default: 0,
      min: 0,
      validate: {
        validator: isSafeMinorInteger,
        message: 'returnedQuantity must be a safe integer.'
      }
    },
    refundedAmount: {
      type: Number,
      default: 0,
      min: 0,
      validate: {
        validator: isSafeMinorInteger,
        message: 'refundedAmount must be a safe integer in minor units.'
      }
    }
  },
  { _id: false, strict: true, minimize: false }
);

/**
 * 2. ADDRESS SNAPSHOT SCHEMA
 */
const addressSnapshotSchema = new Schema(
  {
    fullName: {
      type: String,
      required: true,
      trim: true,
      minlength: 2,
      maxlength: 100
    },
    title: {
      type: String,
      required: true,
      trim: true,
      minlength: 1,
      maxlength: 50
    },
    street: {
      type: String,
      required: true,
      trim: true,
      minlength: 3,
      maxlength: 200
    },
    landmark: {
      type: String,
      trim: true,
      maxlength: 150,
      default: ''
    },
    city: {
      type: String,
      required: true,
      trim: true,
      minlength: 2,
      maxlength: 60
    },
    state: {
      type: String,
      trim: true,
      maxlength: 60,
      default: ''
    },
    postalCode: {
      type: String,
      trim: true,
      maxlength: 20,
      default: ''
    },
    country: {
      type: String,
      required: true,
      trim: true,
      uppercase: true,
      minlength: 2,
      maxlength: 3,
      default: 'PK'
    },
    phone: {
      type: String,
      required: true,
      trim: true,
      match: [/^\+?[0-9\-\s()]{7,20}$/, 'Invalid phone number format.']
    },
    alternatePhone: {
      type: String,
      trim: true,
      default: '',
      validate: {
        validator: (val) => val === '' || /^\+?[0-9\-\s()]{7,20}$/.test(val),
        message: 'Invalid alternate phone number format.'
      }
    },
    deliveryInstructions: {
      type: String,
      trim: true,
      maxlength: 250,
      default: ''
    }
  },
  { _id: false, strict: true, minimize: false }
);

/**
 * 3. APPLIED COUPON SNAPSHOT SCHEMA
 */
const appliedCouponSchema = new Schema(
  {
    couponId: {
      type: Schema.Types.ObjectId,
      ref: 'Coupon',
      default: null
    },
    code: {
      type: String,
      trim: true,
      uppercase: true,
      maxlength: 40,
      default: ''
    },
    scope: {
      type: String,
      enum: ['Platform', 'Creator'],
      default: 'Platform'
    },
    discountType: {
      type: String,
      enum: ['Percentage', 'Fixed'],
      default: 'Fixed'
    },
    discountValue: {
      type: Number,
      min: 0,
      default: 0,
      validate: {
        validator: isSafeMinorInteger,
        message: 'discountValue must be a safe integer (minor units or basis points).'
      }
    },
    fundedBy: {
      type: String,
      enum: ['Platform', 'Creator', 'Shared'],
      default: 'Platform'
    },
    platformFundedAmount: {
      type: Number,
      min: 0,
      default: 0,
      validate: {
        validator: isSafeMinorInteger,
        message: 'platformFundedAmount must be a safe integer.'
      }
    },
    creatorFundedAmount: {
      type: Number,
      min: 0,
      default: 0,
      validate: {
        validator: isSafeMinorInteger,
        message: 'creatorFundedAmount must be a safe integer.'
      }
    }
  },
  { _id: false, strict: true, minimize: false }
);

/**
 * 4. STATUS HISTORY / AUDIT TRAIL SCHEMA
 */
const statusHistorySchema = new Schema(
  {
    previousStatus: {
      type: String,
      enum: ['None', ...ORDER_STATUSES],
      default: 'None'
    },
    status: {
      type: String,
      enum: ORDER_STATUSES,
      required: true
    },
    actorId: {
      type: Schema.Types.ObjectId,
      default: null
    },
    actorRole: {
      type: String,
      enum: ACTOR_ROLES,
      default: 'System'
    },
    note: {
      type: String,
      trim: true,
      maxlength: 300,
      default: ''
    },
    changedAt: {
      type: Date,
      default: () => new Date()
    }
  },
  { _id: false, strict: true, minimize: false }
);

/**
 * 5A. COUPON REDEMPTION LOG SCHEMA (Immutable Audit Ledger)
 */
const couponRedemptionLogSchema = new Schema(
  {
    tenantId: {
      type: String,
      trim: true,
      lowercase: true,
      default: 'default-tenant',
      index: true
    },
    couponId: {
      type: Schema.Types.ObjectId,
      ref: 'Coupon',
      required: true,
      index: true
    },
    code: {
      type: String,
      required: true,
      uppercase: true,
      trim: true
    },
    customerId: {
      type: Schema.Types.ObjectId,
      ref: 'Customer',
      required: true,
      index: true
    },
    orderId: {
      type: Schema.Types.ObjectId,
      ref: 'Order',
      required: true,
      index: true
    },
    discountAmount: {
      type: Number,
      required: true,
      min: 0,
      validate: {
        validator: isSafeMinorInteger,
        message: 'discountAmount must be a safe integer in minor units.'
      }
    },
    platformFundedAmount: {
      type: Number,
      default: 0,
      min: 0,
      validate: {
        validator: isSafeMinorInteger,
        message: 'platformFundedAmount must be a safe integer in minor units.'
      }
    },
    creatorFundedAmount: {
      type: Number,
      default: 0,
      min: 0,
      validate: {
        validator: isSafeMinorInteger,
        message: 'creatorFundedAmount must be a safe integer in minor units.'
      }
    },
    status: {
      type: String,
      enum: ['Applied', 'Reversed'],
      default: 'Applied'
    },
    reversalReason: {
      type: String,
      trim: true,
      maxlength: 200,
      default: ''
    },
    redeemedAt: {
      type: Date,
      default: () => new Date()
    },
    reversedAt: {
      type: Date,
      default: null
    }
  },
  { timestamps: true, strict: true, minimize: false }
);

couponRedemptionLogSchema.index({ tenantId: 1, couponId: 1, customerId: 1, status: 1 });
couponRedemptionLogSchema.index({ tenantId: 1, couponId: 1, orderId: 1 }, { unique: true });

/**
 * 5B. COUPON USER USAGE COUNTER SCHEMA (Atomic Per-User Limit Lock)
 */
const couponUserUsageSchema = new Schema(
  {
    tenantId: {
      type: String,
      trim: true,
      lowercase: true,
      default: 'default-tenant',
      index: true
    },
    couponId: {
      type: Schema.Types.ObjectId,
      ref: 'Coupon',
      required: true
    },
    customerId: {
      type: Schema.Types.ObjectId,
      ref: 'Customer',
      required: true
    },
    appliedCount: {
      type: Number,
      default: 0,
      min: 0,
      validate: {
        validator: isSafeMinorInteger,
        message: 'appliedCount must be a safe integer.'
      }
    }
  },
  { timestamps: true, strict: true, minimize: false }
);

couponUserUsageSchema.index({ tenantId: 1, couponId: 1, customerId: 1 }, { unique: true });

/**
 * 5C. SETTLEMENT & CLAWBACK LEDGER SCHEMA (End-to-End Financial Audit Trail)
 */
const settlementLedgerSchema = new Schema(
  {
    tenantId: {
      type: String,
      trim: true,
      lowercase: true,
      default: 'default-tenant',
      index: true
    },
    orderId: {
      type: Schema.Types.ObjectId,
      ref: 'Order',
      required: true,
      index: true
    },
    creatorId: {
      type: Schema.Types.ObjectId,
      ref: 'Creator',
      required: true,
      index: true
    },
    customerId: {
      type: Schema.Types.ObjectId,
      ref: 'Customer',
      default: null
    },
    currency: {
      type: String,
      required: true,
      uppercase: true,
      trim: true,
      default: 'PKR'
    },
    entryType: {
      type: String,
      enum: LEDGER_ENTRY_TYPES,
      required: true,
      index: true
    },
    direction: {
      type: String,
      enum: ['CREDIT', 'DEBIT', 'MEMO'],
      required: true
    },
    amountMinor: {
      type: Number,
      required: true,
      min: 0,
      validate: {
        validator: isSafeMinorInteger,
        message: 'amountMinor must be a safe integer in minor units.'
      }
    },
    idempotencyKey: {
      type: String,
      required: true,
      trim: true,
      maxlength: 160
    },
    referenceId: {
      type: String,
      trim: true,
      maxlength: 160,
      default: ''
    },
    note: {
      type: String,
      trim: true,
      maxlength: 300,
      default: ''
    },
    actorId: {
      type: Schema.Types.ObjectId,
      default: null
    },
    actorRole: {
      type: String,
      enum: ACTOR_ROLES,
      default: 'System'
    },
    recordedAt: {
      type: Date,
      default: () => new Date()
    }
  },
  { timestamps: true, strict: true, minimize: false }
);

settlementLedgerSchema.index({ tenantId: 1, idempotencyKey: 1 }, { unique: true });
settlementLedgerSchema.index({ tenantId: 1, orderId: 1, createdAt: 1 });
settlementLedgerSchema.index({ tenantId: 1, creatorId: 1, entryType: 1, createdAt: -1 });

settlementLedgerSchema.statics.appendEntry = async function appendEntry({
  tenantId = 'default-tenant',
  orderId,
  creatorId,
  customerId = null,
  currency = 'PKR',
  entryType,
  direction,
  amountMinor,
  idempotencyKey,
  referenceId = '',
  note = '',
  actorId = null,
  actorRole = 'System',
  session = null
}) {
  if (!isSafeMinorInteger(amountMinor) || amountMinor < 0) {
    throw new DomainInvariantError('Ledger amountMinor must be a non-negative safe integer.');
  }

  const normalizedTenantId = normalizeTenantId(tenantId);

  try {
    const [entry] = await this.create(
      [
        {
          tenantId: normalizedTenantId,
          orderId,
          creatorId,
          customerId,
          currency: normalizeUpperCode(currency) || 'PKR',
          entryType,
          direction,
          amountMinor,
          idempotencyKey,
          referenceId,
          note,
          actorId,
          actorRole,
          recordedAt: new Date()
        }
      ],
      { session }
    );
    return entry;
  } catch (err) {
    if (err && err.code === 11000) {
      return this.findOne({ tenantId: normalizedTenantId, idempotencyKey }).session(session);
    }
    throw err;
  }
};

settlementLedgerSchema.statics.getCreatorNetPosition = async function getCreatorNetPosition({
  tenantId = 'default-tenant',
  creatorId,
  session = null
}) {
  const normalizedTenantId = normalizeTenantId(tenantId);
  const pipeline = [
    { $match: { tenantId: normalizedTenantId, creatorId } },
    {
      $group: {
        _id: '$entryType',
        totalMinor: { $sum: '$amountMinor' }
      }
    }
  ];

  const agg = this.aggregate(pipeline);
  if (session) {
    agg.session(session);
  }
  const rows = await agg;
  const byType = new Map(rows.map((r) => [r._id, r.totalMinor]));

  const grossEarned = byType.get('CREATOR_EARNING') || 0;
  const earningAdjustments = byType.get('EARNING_ADJUSTMENT') || 0;
  const payoutDisbursed = byType.get('PAYOUT_DISBURSED') || 0;
  const clawbackDue = byType.get('CLAWBACK_DUE') || 0;
  const clawbackSettled = byType.get('CLAWBACK_SETTLED') || 0;
  const outstandingClawbackMinor = Math.max(0, clawbackDue - clawbackSettled);

  return {
    grossEarned,
    earningAdjustments,
    payoutDisbursed,
    clawbackDue,
    clawbackSettled,
    outstandingClawbackMinor,
    netSettledBalanceMinor: grossEarned - earningAdjustments - payoutDisbursed - outstandingClawbackMinor
  };
};

/**
 * 5D. PAYMENT WEBHOOK / CALLBACK LOG SCHEMA (Idempotent Gateway Reconciliation)
 */
const paymentWebhookLogSchema = new Schema(
  {
    tenantId: {
      type: String,
      trim: true,
      lowercase: true,
      default: 'default-tenant',
      index: true
    },
    provider: {
      type: String,
      enum: PAYMENT_METHODS,
      required: true,
      index: true
    },
    gatewayEventId: {
      type: String,
      required: true,
      trim: true,
      maxlength: 160
    },
    orderId: {
      type: Schema.Types.ObjectId,
      ref: 'Order',
      required: true,
      index: true
    },
    paymentStatus: {
      type: String,
      enum: PAYMENT_STATUSES,
      required: true
    },
    paymentReference: {
      type: String,
      trim: true,
      maxlength: 140,
      default: ''
    },
    amountMinor: {
      type: Number,
      default: 0,
      min: 0,
      validate: {
        validator: isSafeMinorInteger,
        message: 'amountMinor must be a safe integer in minor units.'
      }
    },
    processedAt: {
      type: Date,
      default: () => new Date()
    }
  },
  { timestamps: true, strict: true, minimize: false }
);

paymentWebhookLogSchema.index({ tenantId: 1, provider: 1, gatewayEventId: 1 }, { unique: true });

/**
 * Synchronizes net commission, net creator earnings, clawback, and payout status after refunds.
 */
function synchronizePostRefundSettlement(doc, prevRefundAmount, prevClawbackAmount = 0) {
  const currentRefund = doc.refundAmount || 0;
  if (
    currentRefund === prevRefundAmount &&
    doc.netCreatorEarnings !== null &&
    doc.netPlatformCommission !== null
  ) {
    return;
  }

  if (doc.totalAmount === 0 || currentRefund === 0) {
    doc.netPlatformCommission = doc.platformCommission;
    doc.netCreatorEarnings = doc.creatorEarnings;
    doc.clawbackAmount = prevClawbackAmount || 0;
    return;
  }

  const totalBig = BigInt(doc.totalAmount);
  const refundBig = BigInt(currentRefund);
  const retainedBig = totalBig - refundBig;

  const netComm = Number((BigInt(doc.platformCommission) * retainedBig) / totalBig);
  const netEarn = Number((BigInt(doc.creatorEarnings) * retainedBig) / totalBig);

  doc.netPlatformCommission = netComm;
  doc.netCreatorEarnings = netEarn;

  if (currentRefund > 0) {
    if (doc.payoutStatus === 'PaidOut') {
      const targetClawback = Math.max(0, doc.creatorEarnings - netEarn);
      doc.clawbackAmount = Math.max(prevClawbackAmount || 0, targetClawback);
    } else if (currentRefund >= doc.totalAmount && (prevClawbackAmount || 0) === 0 && doc.payoutStatus !== 'OnHold') {
      doc.payoutStatus = 'Cancelled';
      doc.clawbackAmount = 0;
    } else if (doc.payoutStatus === 'Eligible' || doc.payoutStatus === 'Pending') {
      doc.payoutStatus = 'OnHold';
      doc.clawbackAmount = prevClawbackAmount || 0;
    } else {
      doc.clawbackAmount = prevClawbackAmount || 0;
    }
  }
}

/**
 * Evaluates funding-mode-aware distributable funds and pass-through bounds.
 */
function evaluateFundingAndSettlementInvariants(doc) {
  const extraOrderTax = doc.taxAmount - (doc.cartItems || []).reduce((acc, i) => acc + (i.itemTax || 0), 0);
  const grossOrderValue = doc.subtotal + doc.deliveryCharges + extraOrderTax;

  if (doc.discountAmount > grossOrderValue) {
    return new DomainInvariantError('discountAmount cannot exceed subtotal + deliveryCharges + order-level tax.');
  }

  const platformDiscount = doc.appliedCoupon?.platformFundedAmount || 0;
  const creatorDiscount = doc.appliedCoupon?.creatorFundedAmount || 0;
  const couponSplitSum = platformDiscount + creatorDiscount;

  if (doc.appliedCoupon?.code) {
    if (couponSplitSum !== doc.discountAmount) {
      return new DomainInvariantError(
        'Coupon funding split (platformFundedAmount + creatorFundedAmount) must equal discountAmount.'
      );
    }
    if (doc.appliedCoupon.fundedBy !== doc.discountFundedBy) {
      return new DomainInvariantError('appliedCoupon.fundedBy must match order discountFundedBy.');
    }
  }

  if (doc.discountFundedBy === 'Platform' && creatorDiscount > 0) {
    return new DomainInvariantError('Platform-funded discount cannot have creatorFundedAmount > 0.');
  }
  if (doc.discountFundedBy === 'Creator' && platformDiscount > 0) {
    return new DomainInvariantError('Creator-funded discount cannot have platformFundedAmount > 0.');
  }

  const expectedTotal = grossOrderValue - doc.discountAmount;
  if (doc.totalAmount !== expectedTotal) {
    return new DomainInvariantError(
      `totalAmount (${doc.totalAmount}) does not equal subtotal + deliveryCharges + extraOrderTax - discountAmount (${expectedTotal}).`
    );
  }

  let effectivePlatformSubsidy = 0;
  if (doc.discountFundedBy === 'Platform') {
    effectivePlatformSubsidy = doc.discountAmount;
  } else if (doc.discountFundedBy === 'Shared') {
    effectivePlatformSubsidy = platformDiscount;
  }

  const distributableFunds = doc.totalAmount + effectivePlatformSubsidy;
  const commissionAndEarningsSum = doc.platformCommission + doc.creatorEarnings;

  if (commissionAndEarningsSum > distributableFunds) {
    return new DomainInvariantError(
      `Accounting imbalance: platformCommission + creatorEarnings (${commissionAndEarningsSum}) exceeds distributable funds (${distributableFunds}) for funding mode "${doc.discountFundedBy}".`
    );
  }

  const unallocatedPassThrough = distributableFunds - commissionAndEarningsSum;
  const maxAllowedPassThrough = doc.deliveryCharges + doc.taxAmount;
  if (unallocatedPassThrough > maxAllowedPassThrough) {
    return new DomainInvariantError(
      `Accounting imbalance: unallocated funds (${unallocatedPassThrough}) exceed deliveryCharges + taxAmount (${maxAllowedPassThrough}).`
    );
  }

  return null;
}

/**
 * Validates item-level returns & refunds and keeps order/payment/refund statuses coherent.
 */
function evaluateReturnAndRefundInvariants(doc) {
  let computedItemsRefunded = 0;
  let allItemsReturned = (doc.cartItems || []).length > 0;

  for (const item of doc.cartItems || []) {
    const lineGross = item.priceAtPurchase * item.quantity;
    if (item.itemDiscount > lineGross) {
      return new DomainInvariantError('itemDiscount cannot exceed item gross price * quantity.');
    }
    if (item.returnedQuantity > item.quantity) {
      return new DomainInvariantError('returnedQuantity cannot exceed ordered quantity.');
    }
    if (item.refundedAmount > lineGross) {
      return new DomainInvariantError('refundedAmount cannot exceed item gross amount.');
    }
    if (item.returnedQuantity < item.quantity) {
      allItemsReturned = false;
    }
    if (
      item.returnedQuantity === item.quantity &&
      item.refundedAmount === 0 &&
      item.itemSubtotal > 0 &&
      doc.orderStatus !== 'Cancelled'
    ) {
      return new DomainInvariantError(`Fully returned item "${item.name}" must record a non-zero refundedAmount.`);
    }
    const expectedItemSubtotal = lineGross - item.itemDiscount + item.itemTax;
    if (item.itemSubtotal !== expectedItemSubtotal) {
      return new DomainInvariantError('itemSubtotal does not match priceAtPurchase * quantity - itemDiscount + itemTax.');
    }
    computedItemsRefunded += item.refundedAmount;
  }

  if (doc.refundAmount < 0 || doc.refundAmount > doc.totalAmount) {
    return new DomainInvariantError('refundAmount must be between 0 and totalAmount.');
  }

  if (computedItemsRefunded > doc.refundAmount) {
    return new DomainInvariantError('Sum of cartItems.refundedAmount cannot exceed order refundAmount.');
  }

  if (doc.refundAmount > 0 && doc.refundAmount < doc.totalAmount) {
    if (doc.paymentStatus !== 'PartiallyRefunded' && doc.paymentStatus !== 'Refunded') {
      return new DomainInvariantError(
        `Partial refund (${doc.refundAmount}) requires paymentStatus to be PartiallyRefunded or Refunded, got "${doc.paymentStatus}".`
      );
    }
  } else if (doc.refundAmount > 0 && doc.refundAmount === doc.totalAmount) {
    if (doc.paymentStatus !== 'Refunded') {
      return new DomainInvariantError(
        `Full refund (${doc.refundAmount}) requires paymentStatus to be Refunded, got "${doc.paymentStatus}".`
      );
    }
  }

  if ((doc.clawbackSettledAmount || 0) > (doc.clawbackAmount || 0)) {
    return new DomainInvariantError('clawbackSettledAmount cannot exceed clawbackAmount.');
  }

  if (allItemsReturned && doc.refundAmount === 0 && doc.orderStatus !== 'Cancelled') {
    return new DomainInvariantError('Cannot mark all items as returned without recording a refund or cancelling the order.');
  }

  return { computedItemsRefunded };
}

/**
 * Strict Financial, Accounting & Lifecycle Invariant Validator.
 */
function evaluateOrderInvariants(
  doc,
  isNewDoc,
  prevOrderStatus,
  prevPayoutStatus,
  prevPaymentStatus,
  prevRefundAmount,
  isFieldModified,
  prevClawbackAmount = 0
) {
  let computedSubtotal = 0;
  let computedItemsTax = 0;

  for (const item of doc.cartItems || []) {
    computedSubtotal += item.itemSubtotal;
    computedItemsTax += item.itemTax;
  }

  if (doc.subtotal !== computedSubtotal) {
    return new DomainInvariantError('Order subtotal does not match sum of cartItems.itemSubtotal.');
  }

  if (doc.taxAmount < computedItemsTax) {
    return new DomainInvariantError('Order taxAmount cannot be less than sum of cartItems.itemTax.');
  }

  const fundingErr = evaluateFundingAndSettlementInvariants(doc);
  if (fundingErr) {
    return fundingErr;
  }

  if (doc.refundAmount < (prevRefundAmount || 0)) {
    return new DomainInvariantError('refundAmount cannot decrease once recorded.');
  }

  const refundCheck = evaluateReturnAndRefundInvariants(doc);
  if (refundCheck instanceof Error) {
    return refundCheck;
  }

  if (!isNewDoc) {
    if (prevOrderStatus && !ALLOWED_ORDER_TRANSITIONS[prevOrderStatus]?.has(doc.orderStatus)) {
      return new DomainInvariantError(`Invalid order status transition from ${prevOrderStatus} to ${doc.orderStatus}.`);
    }

    if (
      prevPaymentStatus &&
      doc.paymentStatus &&
      !ALLOWED_PAYMENT_TRANSITIONS[prevPaymentStatus]?.has(doc.paymentStatus)
    ) {
      return new DomainInvariantError(`Invalid payment status transition from ${prevPaymentStatus} to ${doc.paymentStatus}.`);
    }

    const wasSettledOrDelivered =
      prevOrderStatus === 'Delivered' || prevPayoutStatus === 'PaidOut';
    if (wasSettledOrDelivered) {
      for (const field of IMMUTABLE_POST_SETTLEMENT_FIELDS) {
        if (isFieldModified(field)) {
          return new DomainInvariantError(`Cannot modify financial field ${field} after delivery or payout.`);
        }
      }
      if (doc.isDeleted) {
        return new DomainInvariantError('Cannot soft-delete an order that has already been Delivered or PaidOut.');
      }
    }

    if (prevOrderStatus && prevOrderStatus !== doc.orderStatus && Array.isArray(doc.statusHistory)) {
      const lastEntry = doc.statusHistory[doc.statusHistory.length - 1];
      const alreadyRecorded =
        lastEntry &&
        lastEntry.previousStatus === prevOrderStatus &&
        lastEntry.status === doc.orderStatus;

      if (!alreadyRecorded) {
        doc.statusHistory.push({
          previousStatus: prevOrderStatus,
          status: doc.orderStatus,
          actorId: doc.$locals?.statusActorId || null,
          actorRole: doc.$locals?.statusActorRole || 'System',
          note: doc.$locals?.statusNote || `Order status changed from ${prevOrderStatus} to ${doc.orderStatus}`,
          changedAt: new Date()
        });
      }
    }
  }

  synchronizePostRefundSettlement(doc, prevRefundAmount || 0, prevClawbackAmount || 0);

  if (doc.orderStatus === 'Confirmed' && !doc.confirmedAt) {
    doc.confirmedAt = new Date();
  }
  if (doc.orderStatus === 'Dispatched' && !doc.dispatchedAt) {
    doc.dispatchedAt = new Date();
  }
  if (doc.orderStatus === 'Shipped' && !doc.shippedAt) {
    doc.shippedAt = new Date();
  }
  if (doc.orderStatus === 'Delivered' && !doc.deliveredAt) {
    doc.deliveredAt = new Date();
  }
  if (doc.orderStatus === 'Cancelled') {
    if (!doc.cancelledAt) {
      doc.cancelledAt = new Date();
    }
    if (doc.payoutStatus !== 'PaidOut') {
      doc.payoutStatus = 'Cancelled';
    }
    if (
      doc.paymentStatus &&
      !['Paid', 'PartiallyRefunded', 'Refunded'].includes(doc.paymentStatus) &&
      ALLOWED_PAYMENT_TRANSITIONS[doc.paymentStatus]?.has('Cancelled')
    ) {
      doc.paymentStatus = 'Cancelled';
    }
  }

  if (!isNewDoc && prevPayoutStatus && doc.payoutStatus) {
    if (!ALLOWED_PAYOUT_TRANSITIONS[prevPayoutStatus]?.has(doc.payoutStatus)) {
      return new DomainInvariantError(`Invalid payout status transition from ${prevPayoutStatus} to ${doc.payoutStatus}.`);
    }
  }

  if (doc.isDeleted) {
    if (!doc.archivedAt) doc.archivedAt = new Date();
    if (!doc.deletedAt) doc.deletedAt = new Date();
  } else {
    doc.deletedAt = null;
    doc.deletedBy = null;
  }

  if (isNewDoc && Array.isArray(doc.statusHistory) && doc.statusHistory.length === 0) {
    doc.statusHistory.push({
      previousStatus: 'None',
      status: doc.orderStatus,
      actorId: doc.customerId,
      actorRole: 'Customer',
      note: 'Order created',
      changedAt: new Date()
    });
  }

  return null;
}

/**
 * 6. ORDER SCHEMA
 */
const orderSchema = new Schema(
  {
    tenantId: {
      type: String,
      trim: true,
      lowercase: true,
      default: 'default-tenant',
      index: true
    },
    orderNumber: {
      type: String,
      required: true,
      uppercase: true,
      trim: true,
      minlength: 4,
      maxlength: 40
    },
    idempotencyKey: {
      type: String,
      trim: true,
      maxlength: 120,
      default: null
    },
    parentOrderId: {
      type: Schema.Types.ObjectId,
      ref: 'Order',
      default: null,
      index: true
    },
    checkoutGroupId: {
      type: String,
      trim: true,
      maxlength: 120,
      default: ''
    },
    isPrimaryChildOrder: {
      type: Boolean,
      default: false
    },
    isSplitChild: {
      type: Boolean,
      default: false
    },
    creatorId: {
      type: Schema.Types.ObjectId,
      ref: 'Creator',
      required: true,
      index: true
    },
    customerId: {
      type: Schema.Types.ObjectId,
      ref: 'Customer',
      required: true,
      index: true
    },
    currency: {
      type: String,
      required: true,
      uppercase: true,
      trim: true,
      minlength: 3,
      maxlength: 3,
      default: 'PKR'
    },
    cartItems: {
      type: [orderItemSchema],
      required: true,
      validate: {
        validator: (items) => Array.isArray(items) && items.length > 0,
        message: 'Order must contain at least one item.'
      }
    },
    shippingAddress: {
      type: addressSnapshotSchema,
      required: true
    },
    appliedCoupon: {
      type: appliedCouponSchema,
      default: () => ({})
    },
    subtotal: {
      type: Number,
      required: true,
      min: 0,
      validate: {
        validator: isSafeMinorInteger,
        message: 'subtotal must be a safe integer in minor units.'
      }
    },
    deliveryCharges: {
      type: Number,
      required: true,
      min: 0,
      validate: {
        validator: isSafeMinorInteger,
        message: 'deliveryCharges must be a safe integer in minor units.'
      }
    },
    shippingPaidBy: {
      type: String,
      enum: ['Customer', 'Creator', 'Platform'],
      default: 'Customer'
    },
    taxAmount: {
      type: Number,
      default: 0,
      min: 0,
      validate: {
        validator: isSafeMinorInteger,
        message: 'taxAmount must be a safe integer in minor units.'
      }
    },
    discountAmount: {
      type: Number,
      default: 0,
      min: 0,
      validate: {
        validator: isSafeMinorInteger,
        message: 'discountAmount must be a safe integer in minor units.'
      }
    },
    discountFundedBy: {
      type: String,
      enum: ['Platform', 'Creator', 'Shared'],
      default: 'Platform'
    },
    commissionType: {
      type: String,
      enum: ['Percentage', 'Fixed'],
      default: 'Percentage'
    },
    commissionRate: {
      type: Number,
      default: 0,
      min: 0,
      validate: {
        validator: isSafeMinorInteger,
        message: 'commissionRate must be a safe integer (basis points for percentage or minor units for fixed).'
      }
    },
    platformCommission: {
      type: Number,
      required: true,
      min: 0,
      validate: {
        validator: isSafeMinorInteger,
        message: 'platformCommission must be a safe integer in minor units.'
      }
    },
    creatorEarnings: {
      type: Number,
      required: true,
      min: 0,
      validate: {
        validator: isSafeMinorInteger,
        message: 'creatorEarnings must be a safe integer in minor units.'
      }
    },
    netPlatformCommission: {
      type: Number,
      default: null,
      min: 0,
      validate: {
        validator: (val) => val === null || isSafeMinorInteger(val),
        message: 'netPlatformCommission must be a safe integer in minor units.'
      }
    },
    netCreatorEarnings: {
      type: Number,
      default: null,
      min: 0,
      validate: {
        validator: (val) => val === null || isSafeMinorInteger(val),
        message: 'netCreatorEarnings must be a safe integer in minor units.'
      }
    },
    clawbackAmount: {
      type: Number,
      default: 0,
      min: 0,
      validate: {
        validator: isSafeMinorInteger,
        message: 'clawbackAmount must be a safe integer in minor units.'
      }
    },
    clawbackSettledAmount: {
      type: Number,
      default: 0,
      min: 0,
      validate: {
        validator: isSafeMinorInteger,
        message: 'clawbackSettledAmount must be a safe integer in minor units.'
      }
    },
    totalAmount: {
      type: Number,
      required: true,
      min: 0,
      validate: {
        validator: isSafeMinorInteger,
        message: 'totalAmount must be a safe integer in minor units.'
      }
    },
    refundAmount: {
      type: Number,
      default: 0,
      min: 0,
      validate: {
        validator: isSafeMinorInteger,
        message: 'refundAmount must be a safe integer in minor units.'
      }
    },
    refundCount: {
      type: Number,
      default: 0,
      min: 0,
      validate: {
        validator: isSafeMinorInteger,
        message: 'refundCount must be a safe integer.'
      }
    },
    paymentMethod: {
      type: String,
      enum: PAYMENT_METHODS,
      required: true,
      default: 'COD'
    },
    paymentStatus: {
      type: String,
      enum: PAYMENT_STATUSES,
      required: true,
      default: 'Pending'
    },
    paymentReference: {
      type: String,
      trim: true,
      maxlength: 140,
      default: ''
    },
    payoutStatus: {
      type: String,
      enum: PAYOUT_STATUSES,
      required: true,
      default: 'Pending'
    },
    payoutBatchId: {
      type: Schema.Types.ObjectId,
      ref: 'PayoutBatch',
      default: null
    },
    orderStatus: {
      type: String,
      enum: ORDER_STATUSES,
      required: true,
      default: 'Pending'
    },
    statusHistory: {
      type: [statusHistorySchema],
      default: []
    },
    carrierName: {
      type: String,
      trim: true,
      maxlength: 100,
      default: ''
    },
    trackingNumber: {
      type: String,
      trim: true,
      maxlength: 100,
      default: ''
    },
    trackingUrl: {
      type: String,
      trim: true,
      maxlength: 300,
      default: ''
    },
    cancelledBy: {
      type: String,
      enum: ['None', ...ACTOR_ROLES],
      default: 'None'
    },
    cancellationReason: {
      type: String,
      trim: true,
      maxlength: 300,
      default: ''
    },
    orderNotes: {
      type: String,
      trim: true,
      maxlength: 500,
      default: ''
    },
    confirmedAt: {
      type: Date,
      default: null
    },
    dispatchedAt: {
      type: Date,
      default: null
    },
    shippedAt: {
      type: Date,
      default: null
    },
    deliveredAt: {
      type: Date,
      default: null
    },
    cancelledAt: {
      type: Date,
      default: null
    },
    isDeleted: {
      type: Boolean,
      default: false,
      index: true
    },
    deletedAt: {
      type: Date,
      default: null
    },
    deletedBy: {
      type: Schema.Types.ObjectId,
      default: null
    },
    archivedAt: {
      type: Date,
      default: null
    }
  },
  { timestamps: true, strict: true, minimize: false }
);

// Multi-tenant compound unique & lookup indexes
orderSchema.index({ tenantId: 1, orderNumber: 1 }, { unique: true });
orderSchema.index(
  { tenantId: 1, idempotencyKey: 1 },
  { unique: true, partialFilterExpression: { idempotencyKey: { $type: 'string', $gt: '' } } }
);
orderSchema.index({ tenantId: 1, isDeleted: 1, createdAt: 1, orderStatus: 1, paymentStatus: 1 });
orderSchema.index({ tenantId: 1, isDeleted: 1, customerId: 1, createdAt: -1 });
orderSchema.index({ tenantId: 1, isDeleted: 1, creatorId: 1, createdAt: -1, payoutStatus: 1 });
orderSchema.index({ tenantId: 1, parentOrderId: 1, orderStatus: 1 });
orderSchema.index({ tenantId: 1, checkoutGroupId: 1, createdAt: 1 });

/**
 * Normalized lookup helper by tenantId + orderNumber.
 */
orderSchema.statics.findByOrderNumber = function findByOrderNumber({
  tenantId = 'default-tenant',
  orderNumber,
  includeDeleted = false,
  session = null
}) {
  const normalizedTenantId = normalizeTenantId(tenantId);
  const normalized = normalizeUpperCode(orderNumber);
  const query = this.findOne({ tenantId: normalizedTenantId, orderNumber: normalized });
  if (includeDeleted) {
    query.setOptions({ includeDeleted: true });
  }
  if (session) {
    query.session(session);
  }
  return query;
};

/**
 * Full end-to-end checkout workflow:
 * 1) Checks idempotencyKey if provided.
 * 2) Validates coupon eligibility & computes discount against cartItems / order total when couponId is present.
 * 3) Atomically redeems coupon inside a transaction.
 * 4) Creates the Order and records initial ledger entries.
 */
orderSchema.statics.createOrderWithCouponCheckout = async function createOrderWithCouponCheckout({
  tenantId = 'default-tenant',
  orderData,
  actorId = null,
  actorRole = 'Customer',
  session: externalSession = null
}) {
  const OrderModel = this;
  const CouponModel = mongoose.model('Coupon');
  const LedgerModel = mongoose.model('SettlementLedger');
  const normalizedTenantId = normalizeTenantId(tenantId);

  return runInTransaction(async (session) => {
    const normalizedIdem = orderData.idempotencyKey ? String(orderData.idempotencyKey).trim() : null;
    if (normalizedIdem) {
      const existingByIdemQuery = OrderModel.findOne({ tenantId: normalizedTenantId, idempotencyKey: normalizedIdem });
      if (session) existingByIdemQuery.session(session);
      const existingOrder = await existingByIdemQuery;
      if (existingOrder) {
        return { order: existingOrder, couponResult: null, idempotentReplay: true };
      }
    }

    const orderPayload = clonePreservingTypes(orderData);
    orderPayload.tenantId = normalizedTenantId;
    orderPayload.orderNumber = normalizeUpperCode(orderPayload.orderNumber);
    orderPayload.currency = normalizeUpperCode(orderPayload.currency || 'PKR');
    if (orderPayload.shippingAddress && !orderPayload.shippingAddress.country) {
      orderPayload.shippingAddress.country = 'PK';
    }
    if (normalizedIdem) {
      orderPayload.idempotencyKey = normalizedIdem;
    }

    const tempOrderId = new mongoose.Types.ObjectId();
    orderPayload._id = tempOrderId;

    let couponResult = null;
    const couponId = orderPayload.appliedCoupon?.couponId;
    if (couponId) {
      const eligibility = await CouponModel.evaluateEligibilityForOrder({
        tenantId: normalizedTenantId,
        couponId,
        customerId: orderPayload.customerId,
        creatorId: orderPayload.creatorId,
        currency: orderPayload.currency,
        cartItems: orderPayload.cartItems || [],
        subtotal: orderPayload.subtotal || 0,
        session
      });

      if (!eligibility.eligible) {
        throw new DomainInvariantError(
          eligibility.reason || 'Coupon is not eligible for this order.',
          eligibility.code || 'COUPON_INELIGIBLE',
          422
        );
      }

      const discountMinor =
        typeof orderPayload.discountAmount === 'number' && orderPayload.discountAmount > 0
          ? orderPayload.discountAmount
          : eligibility.discountAmount;

      if (discountMinor > eligibility.discountAmount) {
        throw new DomainInvariantError(
          `Requested discountAmount (${discountMinor}) exceeds maximum eligible discount (${eligibility.discountAmount}).`,
          'COUPON_DISCOUNT_EXCEEDED',
          422
        );
      }

      const fundedBy = eligibility.coupon.fundedBy || orderPayload.discountFundedBy || 'Platform';
      let platformFunded = orderPayload.appliedCoupon?.platformFundedAmount ?? 0;
      let creatorFunded = orderPayload.appliedCoupon?.creatorFundedAmount ?? 0;

      if (platformFunded === 0 && creatorFunded === 0 && discountMinor > 0) {
        if (fundedBy === 'Platform') platformFunded = discountMinor;
        else if (fundedBy === 'Creator') creatorFunded = discountMinor;
        else {
          platformFunded = Math.floor(discountMinor / 2);
          creatorFunded = discountMinor - platformFunded;
        }
      }

      orderPayload.discountAmount = discountMinor;
      orderPayload.discountFundedBy = fundedBy;
      orderPayload.appliedCoupon = {
        ...orderPayload.appliedCoupon,
        couponId: eligibility.coupon._id,
        code: eligibility.coupon.code,
        scope: eligibility.coupon.scope,
        discountType: eligibility.coupon.discountType,
        discountValue: eligibility.coupon.discountValue,
        fundedBy,
        platformFundedAmount: platformFunded,
        creatorFundedAmount: creatorFunded
      };

      const extraOrderTax =
        (orderPayload.taxAmount || 0) -
        (orderPayload.cartItems || []).reduce((acc, i) => acc + (i.itemTax || 0), 0);
      orderPayload.totalAmount =
        (orderPayload.subtotal || 0) + (orderPayload.deliveryCharges || 0) + extraOrderTax - discountMinor;

      couponResult = await CouponModel.redeemAtomically({
        tenantId: normalizedTenantId,
        couponId: eligibility.coupon._id,
        customerId: orderPayload.customerId,
        orderId: tempOrderId,
        discountAmount: discountMinor,
        platformFundedAmount: platformFunded,
        creatorFundedAmount: creatorFunded,
        session
      });
    }

    const [createdOrder] = await OrderModel.create([orderPayload], session ? { session } : undefined);

    const baseKey = `order:${createdOrder._id.toString()}`;
    await LedgerModel.appendEntry({
      tenantId: normalizedTenantId,
      orderId: createdOrder._id,
      creatorId: createdOrder.creatorId,
      customerId: createdOrder.customerId,
      currency: createdOrder.currency,
      entryType: 'ORDER_GROSS_CHARGE',
      direction: 'CREDIT',
      amountMinor: createdOrder.totalAmount,
      idempotencyKey: `${baseKey}:gross`,
      referenceId: createdOrder.orderNumber,
      note: `Order ${createdOrder.orderNumber} total charge (${createdOrder.paymentMethod})`,
      actorId,
      actorRole,
      session
    });

    const subsidyMinor =
      createdOrder.discountFundedBy === 'Platform'
        ? createdOrder.discountAmount || 0
        : createdOrder.discountFundedBy === 'Shared'
          ? createdOrder.appliedCoupon?.platformFundedAmount || 0
          : 0;

    if (subsidyMinor > 0) {
      await LedgerModel.appendEntry({
        tenantId: normalizedTenantId,
        orderId: createdOrder._id,
        creatorId: createdOrder.creatorId,
        customerId: createdOrder.customerId,
        currency: createdOrder.currency,
        entryType: 'PLATFORM_SUBSIDY',
        direction: 'CREDIT',
        amountMinor: subsidyMinor,
        idempotencyKey: `${baseKey}:subsidy`,
        referenceId: createdOrder.orderNumber,
        note: `Platform coupon subsidy (${createdOrder.discountFundedBy})`,
        actorId,
        actorRole,
        session
      });
    }

    if (createdOrder.platformCommission > 0) {
      await LedgerModel.appendEntry({
        tenantId: normalizedTenantId,
        orderId: createdOrder._id,
        creatorId: createdOrder.creatorId,
        customerId: createdOrder.customerId,
        currency: createdOrder.currency,
        entryType: 'PLATFORM_COMMISSION',
        direction: 'CREDIT',
        amountMinor: createdOrder.platformCommission,
        idempotencyKey: `${baseKey}:commission`,
        referenceId: createdOrder.orderNumber,
        note: 'Platform commission allocation',
        actorId,
        actorRole,
        session
      });
    }

    if (createdOrder.creatorEarnings > 0) {
      await LedgerModel.appendEntry({
        tenantId: normalizedTenantId,
        orderId: createdOrder._id,
        creatorId: createdOrder.creatorId,
        customerId: createdOrder.customerId,
        currency: createdOrder.currency,
        entryType: 'CREATOR_EARNING',
        direction: 'CREDIT',
        amountMinor: createdOrder.creatorEarnings,
        idempotencyKey: `${baseKey}:creator-earning`,
        referenceId: createdOrder.orderNumber,
        note: 'Creator gross earnings allocation',
        actorId,
        actorRole,
        session
      });
    }

    return { order: createdOrder, couponResult, idempotentReplay: false };
  }, externalSession);
};

/**
 * Updates payment status (e.g. from JazzCash, EasyPaisa, COD, Card, Wallet callbacks)
 * and automatically reconciles coupon redemptions & ledger notes on failure/cancellation.
 */
orderSchema.statics.updatePaymentStatusAndReconcile = async function updatePaymentStatusAndReconcile({
  tenantId = 'default-tenant',
  orderId,
  paymentStatus,
  paymentReference = '',
  actorId = null,
  actorRole = 'System',
  note = '',
  session: externalSession = null
}) {
  const OrderModel = this;
  const CouponModel = mongoose.model('Coupon');
  const LedgerModel = mongoose.model('SettlementLedger');
  const normalizedTenantId = normalizeTenantId(tenantId);

  return runInTransaction(async (session) => {
    const query = OrderModel.findOne({ _id: orderId, tenantId: normalizedTenantId });
    if (session) query.session(session);
    const order = await query;
    if (!order) {
      throw new DomainInvariantError('Order not found for this tenant.', 'ORDER_NOT_FOUND', 404);
    }

    order.$locals.statusActorId = actorId;
    order.$locals.statusActorRole = actorRole;
    order.$locals.statusNote = note || `Payment status updated to ${paymentStatus}`;

    order.paymentStatus = paymentStatus;
    if (paymentReference) {
      order.paymentReference = String(paymentReference).trim();
    }

    const savedOrder = await order.save(session ? { session } : undefined);

    const reversedLog = await CouponModel.reconcileForOrderLifecycle({
      tenantId: normalizedTenantId,
      couponId: savedOrder.appliedCoupon?.couponId || null,
      orderId: savedOrder._id,
      orderStatus: savedOrder.orderStatus,
      paymentStatus: savedOrder.paymentStatus,
      session
    });

    if (reversedLog) {
      await LedgerModel.appendEntry({
        tenantId: normalizedTenantId,
        orderId: savedOrder._id,
        creatorId: savedOrder.creatorId,
        customerId: savedOrder.customerId,
        currency: savedOrder.currency,
        entryType: 'COUPON_REVERSAL_NOTE',
        direction: 'MEMO',
        amountMinor: reversedLog.discountAmount || 0,
        idempotencyKey: `coupon-rev:${savedOrder._id.toString()}:${reversedLog._id.toString()}`,
        referenceId: savedOrder.orderNumber,
        note: `Coupon ${reversedLog.code} reversed due to paymentStatus=${savedOrder.paymentStatus}`,
        actorId,
        actorRole,
        session
      });
    }

    return { order: savedOrder, reversedLog };
  }, externalSession);
};

/**
 * Idempotent gateway/COD webhook reconciliation for JazzCash, EasyPaisa, COD, Card, Wallet, and Split flows.
 */
orderSchema.statics.reconcilePaymentCallback = async function reconcilePaymentCallback({
  tenantId = 'default-tenant',
  provider,
  gatewayEventId,
  orderId = null,
  orderNumber = null,
  paymentStatus,
  paymentReference = '',
  amountMinor = null,
  autoConfirmOnPaid = false,
  actorId = null,
  actorRole = 'System',
  note = '',
  session: externalSession = null
}) {
  const OrderModel = this;
  const WebhookLogModel = mongoose.model('PaymentWebhookLog');
  const CouponModel = mongoose.model('Coupon');
  const LedgerModel = mongoose.model('SettlementLedger');
  const normalizedTenantId = normalizeTenantId(tenantId);

  const normalizedProvider = normalizeUpperCode(provider);
  const eventId = gatewayEventId ? String(gatewayEventId).trim() : '';
  if (!eventId) {
    throw new DomainInvariantError('gatewayEventId is required for idempotent payment reconciliation.', 'MISSING_EVENT_ID', 400);
  }

  return runInTransaction(async (session) => {
    const existingLogQuery = WebhookLogModel.findOne({
      tenantId: normalizedTenantId,
      provider: normalizedProvider,
      gatewayEventId: eventId
    });
    if (session) existingLogQuery.session(session);
    const existingLog = await existingLogQuery;

    if (existingLog) {
      const orderQuery = OrderModel.findOne({ _id: existingLog.orderId, tenantId: normalizedTenantId });
      if (session) orderQuery.session(session);
      const existingOrder = await orderQuery;
      return {
        order: existingOrder,
        webhookLog: existingLog,
        reversedLog: null,
        idempotentReplay: true
      };
    }

    let order = null;
    if (orderId) {
      const q = OrderModel.findOne({ _id: orderId, tenantId: normalizedTenantId });
      if (session) q.session(session);
      order = await q;
    } else if (orderNumber) {
      order = await OrderModel.findByOrderNumber({ tenantId: normalizedTenantId, orderNumber, session });
    }

    if (!order) {
      throw new DomainInvariantError('Target order not found for payment callback.', 'ORDER_NOT_FOUND', 404);
    }

    if (amountMinor !== null && amountMinor !== undefined) {
      if (!isSafeMinorInteger(amountMinor) || amountMinor !== order.totalAmount) {
        throw new DomainInvariantError(
          `Callback amountMinor (${amountMinor}) does not match order totalAmount (${order.totalAmount}).`,
          'PAYMENT_AMOUNT_MISMATCH',
          422
        );
      }
    }

    let createdLog;
    try {
      const [insertedLog] = await WebhookLogModel.create(
        [
          {
            tenantId: normalizedTenantId,
            provider: normalizedProvider,
            gatewayEventId: eventId,
            orderId: order._id,
            paymentStatus,
            paymentReference: paymentReference ? String(paymentReference).trim() : order.paymentReference,
            amountMinor: amountMinor ?? order.totalAmount,
            processedAt: new Date()
          }
        ],
        session ? { session } : undefined
      );
      createdLog = insertedLog;
    } catch (err) {
      if (err && err.code === 11000) {
        const dupLogQuery = WebhookLogModel.findOne({
          tenantId: normalizedTenantId,
          provider: normalizedProvider,
          gatewayEventId: eventId
        });
        if (session) dupLogQuery.session(session);
        const dupLog = await dupLogQuery;
        const dupOrderQuery = OrderModel.findOne({ _id: dupLog?.orderId || order._id, tenantId: normalizedTenantId });
        if (session) dupOrderQuery.session(session);
        const dupOrder = await dupOrderQuery;
        return {
          order: dupOrder,
          webhookLog: dupLog,
          reversedLog: null,
          idempotentReplay: true
        };
      }
      throw err;
    }

    order.$locals.statusActorId = actorId;
    order.$locals.statusActorRole = actorRole;
    order.$locals.statusNote =
      note || `${normalizedProvider} webhook (${eventId}) set paymentStatus=${paymentStatus}`;

    order.paymentStatus = paymentStatus;
    if (paymentReference) {
      order.paymentReference = String(paymentReference).trim();
    }

    if (autoConfirmOnPaid && paymentStatus === 'Paid' && order.orderStatus === 'Pending') {
      order.orderStatus = 'Confirmed';
    }

    const savedOrder = await order.save(session ? { session } : undefined);

    const reversedLog = await CouponModel.reconcileForOrderLifecycle({
      tenantId: normalizedTenantId,
      couponId: savedOrder.appliedCoupon?.couponId || null,
      orderId: savedOrder._id,
      orderStatus: savedOrder.orderStatus,
      paymentStatus: savedOrder.paymentStatus,
      session
    });

    if (reversedLog) {
      await LedgerModel.appendEntry({
        tenantId: normalizedTenantId,
        orderId: savedOrder._id,
        creatorId: savedOrder.creatorId,
        customerId: savedOrder.customerId,
        currency: savedOrder.currency,
        entryType: 'COUPON_REVERSAL_NOTE',
        direction: 'MEMO',
        amountMinor: reversedLog.discountAmount || 0,
        idempotencyKey: `coupon-rev:${savedOrder._id.toString()}:${reversedLog._id.toString()}`,
        referenceId: paymentReference || savedOrder.orderNumber,
        note: `Coupon ${reversedLog.code} reversed via ${normalizedProvider} webhook (${eventId})`,
        actorId,
        actorRole,
        session
      });
    }

    return {
      order: savedOrder,
      webhookLog: createdLog,
      reversedLog,
      idempotentReplay: false
    };
  }, externalSession);
};

/**
 * Cancels an order and atomically reverses any applied coupon redemption so quotas are restored,
 * recording ledger entries for the cancellation lifecycle.
 */
orderSchema.statics.cancelAndReverseCoupon = async function cancelAndReverseCoupon({
  tenantId = 'default-tenant',
  orderId,
  actorId = null,
  actorRole = 'System',
  reason = 'Order cancelled',
  session: externalSession = null
}) {
  const OrderModel = this;
  const CouponModel = mongoose.model('Coupon');
  const LedgerModel = mongoose.model('SettlementLedger');
  const normalizedTenantId = normalizeTenantId(tenantId);

  return runInTransaction(async (session) => {
    const query = OrderModel.findOne({ _id: orderId, tenantId: normalizedTenantId });
    if (session) query.session(session);
    const order = await query;
    if (!order) {
      throw new DomainInvariantError('Order not found for this tenant.', 'ORDER_NOT_FOUND', 404);
    }

    order.$locals.statusActorId = actorId;
    order.$locals.statusActorRole = actorRole;
    order.$locals.statusNote = reason;

    if (order.orderStatus !== 'Cancelled') {
      order.orderStatus = 'Cancelled';
      order.cancelledBy = actorRole;
      order.cancellationReason = reason;
      await order.save(session ? { session } : undefined);
    }

    let reversedLog = null;
    if (order.appliedCoupon?.couponId) {
      reversedLog = await CouponModel.reverseRedemption({
        tenantId: normalizedTenantId,
        couponId: order.appliedCoupon.couponId,
        orderId: order._id,
        reason,
        session
      });

      if (reversedLog) {
        await LedgerModel.appendEntry({
          tenantId: normalizedTenantId,
          orderId: order._id,
          creatorId: order.creatorId,
          customerId: order.customerId,
          currency: order.currency,
          entryType: 'COUPON_REVERSAL_NOTE',
          direction: 'MEMO',
          amountMinor: reversedLog.discountAmount || 0,
          idempotencyKey: `coupon-rev:${order._id.toString()}:${reversedLog._id.toString()}`,
          referenceId: order.orderNumber,
          note: `Coupon ${reversedLog.code} reversed: ${reason}`,
          actorId,
          actorRole,
          session
        });
      }
    }

    return { order, reversedLog };
  }, externalSession);
};

/**
 * End-to-end item return, refund, post-refund settlement recalculation, and clawback ledger recording.
 */
orderSchema.statics.recordRefundAndClawback = async function recordRefundAndClawback({
  tenantId = 'default-tenant',
  orderId,
  additionalRefundAmount,
  itemReturns = [],
  paymentStatus = null,
  refundReference = '',
  actorId = null,
  actorRole = 'Admin',
  note = 'Refund processed',
  session: externalSession = null
}) {
  const OrderModel = this;
  const LedgerModel = mongoose.model('SettlementLedger');
  const normalizedTenantId = normalizeTenantId(tenantId);

  if (!isSafeMinorInteger(additionalRefundAmount) || additionalRefundAmount <= 0) {
    throw new DomainInvariantError('additionalRefundAmount must be a positive safe integer in minor units.');
  }

  return runInTransaction(async (session) => {
    const query = OrderModel.findOne({ _id: orderId, tenantId: normalizedTenantId });
    if (session) query.session(session);
    const order = await query;
    if (!order) {
      throw new DomainInvariantError('Order not found for this tenant.', 'ORDER_NOT_FOUND', 404);
    }

    const prevClawback = order.clawbackAmount || 0;
    const prevNetCommission = order.netPlatformCommission ?? order.platformCommission;
    const prevNetEarnings = order.netCreatorEarnings ?? order.creatorEarnings;

    for (const ret of itemReturns) {
      const idx = Number(ret.itemIndex);
      if (!Number.isInteger(idx) || idx < 0 || idx >= order.cartItems.length) {
        throw new DomainInvariantError(`Invalid cart item index ${ret.itemIndex} for refund.`);
      }
      const targetItem = order.cartItems[idx];
      if (typeof ret.addReturnedQuantity === 'number') {
        targetItem.returnedQuantity += ret.addReturnedQuantity;
      } else if (typeof ret.returnedQuantity === 'number') {
        targetItem.returnedQuantity = ret.returnedQuantity;
      }

      if (typeof ret.addRefundedAmount === 'number') {
        targetItem.refundedAmount += ret.addRefundedAmount;
      } else if (typeof ret.refundedAmount === 'number') {
        targetItem.refundedAmount = ret.refundedAmount;
      }
    }

    const nextRefundTotal = (order.refundAmount || 0) + additionalRefundAmount;
    if (nextRefundTotal > order.totalAmount) {
      throw new DomainInvariantError('Cumulative refundAmount cannot exceed order totalAmount.');
    }

    order.refundAmount = nextRefundTotal;
    order.refundCount = (order.refundCount || 0) + 1;
    if (paymentStatus) {
      order.paymentStatus = paymentStatus;
    } else if (nextRefundTotal === order.totalAmount) {
      order.paymentStatus = 'Refunded';
    } else if (order.paymentStatus === 'Paid' || order.paymentStatus === 'Authorized') {
      order.paymentStatus = 'PartiallyRefunded';
    }

    order.$locals.statusActorId = actorId;
    order.$locals.statusActorRole = actorRole;
    order.$locals.statusNote = note;

    const savedOrder = await order.save(session ? { session } : undefined);

    const refundSeqKey = refundReference
      ? `refund:${savedOrder._id.toString()}:${refundReference}`
      : `refund:${savedOrder._id.toString()}:seq-${savedOrder.refundCount}`;

    const ledgerEntries = [];

    ledgerEntries.push(
      await LedgerModel.appendEntry({
        tenantId: normalizedTenantId,
        orderId: savedOrder._id,
        creatorId: savedOrder.creatorId,
        customerId: savedOrder.customerId,
        currency: savedOrder.currency,
        entryType: 'REFUND_ISSUED',
        direction: 'DEBIT',
        amountMinor: additionalRefundAmount,
        idempotencyKey: `${refundSeqKey}:customer-refund`,
        referenceId: refundReference || savedOrder.orderNumber,
        note,
        actorId,
        actorRole,
        session
      })
    );

    const commissionDelta = Math.max(0, prevNetCommission - (savedOrder.netPlatformCommission ?? savedOrder.platformCommission));
    if (commissionDelta > 0) {
      ledgerEntries.push(
        await LedgerModel.appendEntry({
          tenantId: normalizedTenantId,
          orderId: savedOrder._id,
          creatorId: savedOrder.creatorId,
          customerId: savedOrder.customerId,
          currency: savedOrder.currency,
          entryType: 'COMMISSION_ADJUSTMENT',
          direction: 'DEBIT',
          amountMinor: commissionDelta,
          idempotencyKey: `${refundSeqKey}:commission-adj`,
          referenceId: refundReference || savedOrder.orderNumber,
          note: `Platform commission adjustment on refund (${note})`,
          actorId,
          actorRole,
          session
        })
      );
    }

    const earningDelta = Math.max(0, prevNetEarnings - (savedOrder.netCreatorEarnings ?? savedOrder.creatorEarnings));
    if (earningDelta > 0) {
      ledgerEntries.push(
        await LedgerModel.appendEntry({
          tenantId: normalizedTenantId,
          orderId: savedOrder._id,
          creatorId: savedOrder.creatorId,
          customerId: savedOrder.customerId,
          currency: savedOrder.currency,
          entryType: 'EARNING_ADJUSTMENT',
          direction: 'DEBIT',
          amountMinor: earningDelta,
          idempotencyKey: `${refundSeqKey}:earning-adj`,
          referenceId: refundReference || savedOrder.orderNumber,
          note: `Creator net earning reduction on refund (${note})`,
          actorId,
          actorRole,
          session
        })
      );
    }

    const newClawbackIncremental = Math.max(0, (savedOrder.clawbackAmount || 0) - prevClawback);
    if (newClawbackIncremental > 0) {
      ledgerEntries.push(
        await LedgerModel.appendEntry({
          tenantId: normalizedTenantId,
          orderId: savedOrder._id,
          creatorId: savedOrder.creatorId,
          customerId: savedOrder.customerId,
          currency: savedOrder.currency,
          entryType: 'CLAWBACK_DUE',
          direction: 'DEBIT',
          amountMinor: newClawbackIncremental,
          idempotencyKey: `${refundSeqKey}:clawback-due`,
          referenceId: refundReference || savedOrder.orderNumber,
          note: `Post-payout clawback due from creator (${note})`,
          actorId,
          actorRole,
          session
        })
      );
    } else if (savedOrder.payoutStatus === 'OnHold' && additionalRefundAmount > 0) {
      ledgerEntries.push(
        await LedgerModel.appendEntry({
          tenantId: normalizedTenantId,
          orderId: savedOrder._id,
          creatorId: savedOrder.creatorId,
          customerId: savedOrder.customerId,
          currency: savedOrder.currency,
          entryType: 'PAYOUT_HOLD',
          direction: 'MEMO',
          amountMinor: additionalRefundAmount,
          idempotencyKey: `${refundSeqKey}:payout-hold`,
          referenceId: refundReference || savedOrder.orderNumber,
          note: `Payout placed OnHold due to refund (${note})`,
          actorId,
          actorRole,
          session
        })
      );
    }

    return { order: savedOrder, ledgerEntries };
  }, externalSession);
};

/**
 * Settles an outstanding clawback amount (via wallet deduction, next payout offset, or external recovery)
 * and records a CLAWBACK_SETTLED ledger entry.
 */
orderSchema.statics.settleClawback = async function settleClawback({
  tenantId = 'default-tenant',
  orderId,
  settleAmountMinor,
  settlementReference = '',
  actorId = null,
  actorRole = 'Admin',
  note = 'Clawback recovered',
  session: externalSession = null
}) {
  const OrderModel = this;
  const LedgerModel = mongoose.model('SettlementLedger');
  const normalizedTenantId = normalizeTenantId(tenantId);

  if (!isSafeMinorInteger(settleAmountMinor) || settleAmountMinor <= 0) {
    throw new DomainInvariantError('settleAmountMinor must be a positive safe integer in minor units.');
  }

  return runInTransaction(async (session) => {
    const query = OrderModel.findOne({ _id: orderId, tenantId: normalizedTenantId });
    if (session) query.session(session);
    const order = await query;
    if (!order) {
      throw new DomainInvariantError('Order not found for this tenant.', 'ORDER_NOT_FOUND', 404);
    }

    const remainingClawback = (order.clawbackAmount || 0) - (order.clawbackSettledAmount || 0);
    if (settleAmountMinor > remainingClawback) {
      throw new DomainInvariantError(
        `settleAmountMinor (${settleAmountMinor}) exceeds remaining clawback (${remainingClawback}).`
      );
    }

    order.clawbackSettledAmount = (order.clawbackSettledAmount || 0) + settleAmountMinor;
    const savedOrder = await order.save(session ? { session } : undefined);

    const ledgerEntry = await LedgerModel.appendEntry({
      tenantId: normalizedTenantId,
      orderId: savedOrder._id,
      creatorId: savedOrder.creatorId,
      customerId: savedOrder.customerId,
      currency: savedOrder.currency,
      entryType: 'CLAWBACK_SETTLED',
      direction: 'CREDIT',
      amountMinor: settleAmountMinor,
      idempotencyKey: `clawback-settle:${savedOrder._id.toString()}:${savedOrder.clawbackSettledAmount}`,
      referenceId: settlementReference || savedOrder.orderNumber,
      note,
      actorId,
      actorRole,
      session
    });

    return {
      order: savedOrder,
      ledgerEntry,
      remainingClawback: (savedOrder.clawbackAmount || 0) - (savedOrder.clawbackSettledAmount || 0)
    };
  }, externalSession);
};

/**
 * Soft-Delete Query Middleware:
 * Automatically excludes soft-deleted documents on find/findOne/countDocuments/distinct/aggregate
 * unless caller passes `{ includeDeleted: true }` or `{ onlyDeleted: true }` in query options
 * or explicitly specifies `isDeleted` in the filter.
 */
function applySoftDeleteFilter(queryObj) {
  const opts = queryObj.getOptions ? queryObj.getOptions() : {};
  const filter = queryObj.getFilter ? queryObj.getFilter() : {};

  if (opts.onlyDeleted) {
    queryObj.where({ isDeleted: true });
    return;
  }
  if (opts.includeDeleted || Object.prototype.hasOwnProperty.call(filter, 'isDeleted')) {
    return;
  }
  queryObj.where({ isDeleted: { $ne: true } });
}

function applySoftDeleteToPipelineStages(stages, matchFilter) {
  if (!Array.isArray(stages)) return;
  const firstStage = stages[0];
  const alreadyFiltered =
    firstStage &&
    firstStage.$match &&
    Object.prototype.hasOwnProperty.call(firstStage.$match, 'isDeleted');

  if (!alreadyFiltered) {
    stages.unshift({ $match: { isDeleted: matchFilter } });
  }

  for (const stage of stages) {
    if (stage && stage.$facet && typeof stage.$facet === 'object') {
      for (const branchStages of Object.values(stage.$facet)) {
        if (Array.isArray(branchStages)) {
          applySoftDeleteToPipelineStages(branchStages, matchFilter);
        }
      }
    }
  }
}

orderSchema.pre(['find', 'findOne', 'countDocuments', 'distinct'], function onOrderReadQuery(next) {
  applySoftDeleteFilter(this);
  next();
});

orderSchema.pre('aggregate', function onOrderAggregate(next) {
  const opts = this.options || {};
  if (opts.includeDeleted) {
    return next();
  }
  const matchFilter = opts.onlyDeleted ? true : { $ne: true };
  applySoftDeleteToPipelineStages(this.pipeline(), matchFilter);
  return next();
});

// Soft-delete & restore instance helpers
orderSchema.methods.softDelete = async function softDelete(actorId = null, reason = '') {
  this.isDeleted = true;
  this.deletedAt = new Date();
  this.deletedBy = actorId;
  if (reason) {
    this.orderNotes = this.orderNotes ? `${this.orderNotes} | Archived: ${reason}` : `Archived: ${reason}`;
  }
  return this.save();
};

orderSchema.methods.restore = async function restore() {
  this.isDeleted = false;
  this.deletedAt = null;
  this.deletedBy = null;
  return this.save();
};

orderSchema.pre('validate', function onOrderValidate(next) {
  this.tenantId = normalizeTenantId(this.tenantId);

  const err = evaluateOrderInvariants(
    this,
    this.isNew,
    this.$locals.previousOrderStatus,
    this.$locals.previousPayoutStatus,
    this.$locals.previousPaymentStatus,
    this.$locals.previousRefundAmount,
    (field) => this.isModified(field),
    this.$locals.previousClawbackAmount || 0
  );
  return next(err || undefined);
});

// Prevent bulk updates from bypassing financial, operator, and state machine invariants
orderSchema.pre('updateMany', function onOrderUpdateMany(next) {
  const update = this.getUpdate() || {};
  const { modifiedPaths, error } = parseAndValidateUpdateOperators(update, null, true);
  if (error) {
    return next(error);
  }
  for (const field of modifiedPaths) {
    if (PROTECTED_BULK_UPDATE_FIELDS.has(field)) {
      return next(
        new DomainInvariantError(
          `Bulk updateMany is forbidden on protected order field "${field}". Update orders individually.`
        )
      );
    }
  }
  return next();
});

orderSchema.pre(['findOneAndUpdate', 'updateOne'], async function onOrderQueryUpdate(next) {
  try {
    applySoftDeleteFilter(this);
    const update = this.getUpdate() || {};
    const query = this.getQuery();
    const existing = await this.model.findOne(query).setOptions({ includeDeleted: true }).lean();
    if (!existing) {
      if (this.options?.throwOnLockConflict) {
        return next(new OptimisticLockError());
      }
      return next();
    }

    const { setUpdates, unsetPaths, modifiedPaths, error } = parseAndValidateUpdateOperators(
      update,
      existing,
      false
    );
    if (error) {
      return next(error);
    }

    const merged = clonePreservingTypes(existing);

    for (const [pathKey, val] of Object.entries(setUpdates)) {
      setNestedPath(merged, pathKey, val);
    }
    for (const pathKey of unsetPaths) {
      deleteNestedPath(merged, pathKey);
    }

    const ctx = this.options?.context || {};
    merged.$locals = {
      statusActorId: ctx.actorId || null,
      statusActorRole: ctx.actorRole || 'System',
      statusNote: ctx.note || ''
    };

    const err = evaluateOrderInvariants(
      merged,
      false,
      existing.orderStatus,
      existing.payoutStatus,
      existing.paymentStatus,
      existing.refundAmount || 0,
      (field) => modifiedPaths.has(field),
      existing.clawbackAmount || 0
    );

    if (err) {
      return next(err);
    }

    const setTarget = update.$set && typeof update.$set === 'object' ? update.$set : (update.$set = {});
    for (const [pathKey, val] of Object.entries(setUpdates)) {
      setTarget[pathKey] = val;
    }

    for (const numOp of ['$inc', '$mul', '$min', '$max']) {
      if (update[numOp] && typeof update[numOp] === 'object') {
        for (const key of Object.keys(update[numOp])) {
          if (key !== '__v') {
            delete update[numOp][key];
          }
        }
        if (Object.keys(update[numOp]).length === 0) {
          delete update[numOp];
        }
      }
    }

    if (merged.confirmedAt && !existing.confirmedAt) setTarget.confirmedAt = merged.confirmedAt;
    if (merged.dispatchedAt && !existing.dispatchedAt) setTarget.dispatchedAt = merged.dispatchedAt;
    if (merged.shippedAt && !existing.shippedAt) setTarget.shippedAt = merged.shippedAt;
    if (merged.deliveredAt && !existing.deliveredAt) setTarget.deliveredAt = merged.deliveredAt;
    if (merged.cancelledAt && !existing.cancelledAt) setTarget.cancelledAt = merged.cancelledAt;
    if (merged.archivedAt && !existing.archivedAt) setTarget.archivedAt = merged.archivedAt;
    if (merged.deletedAt && !existing.deletedAt) setTarget.deletedAt = merged.deletedAt;

    if (merged.paymentStatus !== existing.paymentStatus) {
      setTarget.paymentStatus = merged.paymentStatus;
    }
    if (merged.payoutStatus !== existing.payoutStatus) {
      setTarget.payoutStatus = merged.payoutStatus;
    }
    if (merged.netPlatformCommission !== existing.netPlatformCommission) {
      setTarget.netPlatformCommission = merged.netPlatformCommission;
    }
    if (merged.netCreatorEarnings !== existing.netCreatorEarnings) {
      setTarget.netCreatorEarnings = merged.netCreatorEarnings;
    }
    if (merged.clawbackAmount !== existing.clawbackAmount) {
      setTarget.clawbackAmount = merged.clawbackAmount;
    }

    const prevStatus = existing.orderStatus;
    const nextStatus = merged.orderStatus;
    if (prevStatus !== nextStatus) {
      const newEntry = {
        previousStatus: prevStatus,
        status: nextStatus,
        actorId: ctx.actorId || null,
        actorRole: ctx.actorRole || 'System',
        note: ctx.note || `Order status changed from ${prevStatus} to ${nextStatus}`,
        changedAt: new Date()
      };

      if (update.$push && typeof update.$push === 'object') {
        if (Array.isArray(update.$push.statusHistory?.$each)) {
          update.$push.statusHistory.$each.push(newEntry);
        } else if (!update.$push.statusHistory) {
          update.$push.statusHistory = newEntry;
        }
      } else {
        update.$push = { statusHistory: newEntry };
      }
    }

    if (typeof existing.__v === 'number' && query.__v === undefined) {
      this.where({ __v: existing.__v });
      if (!update.$inc) {
        update.$inc = { __v: 1 };
      } else {
        update.$inc.__v = 1;
      }
    }

    return next();
  } catch (err) {
    return next(err);
  }
});

orderSchema.post(['findOneAndUpdate', 'updateOne'], function onOrderQueryUpdatePost(doc, next) {
  if (!doc && this.options?.throwOnLockConflict) {
    return next(new OptimisticLockError());
  }
  return next();
});

orderSchema.post('init', function onOrderInit() {
  this.$locals.previousOrderStatus = this.orderStatus;
  this.$locals.previousPayoutStatus = this.payoutStatus;
  this.$locals.previousPaymentStatus = this.paymentStatus;
  this.$locals.previousRefundAmount = this.refundAmount || 0;
  this.$locals.previousClawbackAmount = this.clawbackAmount || 0;
});

orderSchema.post('save', function onOrderSave() {
  this.$locals.previousOrderStatus = this.orderStatus;
  this.$locals.previousPayoutStatus = this.payoutStatus;
  this.$locals.previousPaymentStatus = this.paymentStatus;
  this.$locals.previousRefundAmount = this.refundAmount || 0;
  this.$locals.previousClawbackAmount = this.clawbackAmount || 0;
});

/**
 * 7. COUPON SCHEMA
 */
const couponSchema = new Schema(
  {
    tenantId: {
      type: String,
      trim: true,
      lowercase: true,
      default: 'default-tenant',
      index: true
    },
    code: {
      type: String,
      required: true,
      uppercase: true,
      trim: true,
      minlength: 3,
      maxlength: 40,
      match: [/^[A-Z0-9_-]{3,40}$/, 'Coupon code may only contain A-Z, 0-9, _ and -.']
    },
    description: {
      type: String,
      trim: true,
      maxlength: 200,
      default: ''
    },
    currency: {
      type: String,
      required: true,
      uppercase: true,
      trim: true,
      minlength: 3,
      maxlength: 3,
      default: 'PKR'
    },
    scope: {
      type: String,
      enum: ['Platform', 'Creator'],
      default: 'Platform',
      required: true
    },
    creatorId: {
      type: Schema.Types.ObjectId,
      ref: 'Creator',
      default: null,
      required() {
        return this.scope === 'Creator';
      }
    },
    fundedBy: {
      type: String,
      enum: ['Platform', 'Creator', 'Shared'],
      default: 'Platform'
    },
    discountType: {
      type: String,
      enum: ['Percentage', 'Fixed'],
      required: true
    },
    discountValue: {
      type: Number,
      required: true,
      min: 0,
      validate: {
        validator: isSafeMinorInteger,
        message: 'discountValue must be a safe integer (minor units or basis points).'
      }
    },
    minOrderAmount: {
      type: Number,
      default: 0,
      min: 0,
      validate: {
        validator: isSafeMinorInteger,
        message: 'minOrderAmount must be a safe integer.'
      }
    },
    maxDiscount: {
      type: Number,
      default: 0,
      min: 0,
      validate: {
        validator: isSafeMinorInteger,
        message: 'maxDiscount must be a safe integer.'
      }
    },
    startsAt: {
      type: Date,
      default: null
    },
    expiryDate: {
      type: Date,
      required: true
    },
    usageLimit: {
      type: Number,
      default: 100,
      min: 1,
      validate: {
        validator: isSafeMinorInteger,
        message: 'usageLimit must be a safe integer.'
      }
    },
    perUserLimit: {
      type: Number,
      default: 1,
      min: 1,
      validate: {
        validator: isSafeMinorInteger,
        message: 'perUserLimit must be a safe integer.'
      }
    },
    usedCount: {
      type: Number,
      default: 0,
      min: 0,
      validate: {
        validator: isSafeMinorInteger,
        message: 'usedCount must be a safe integer.'
      }
    },
    applicableCategories: {
      type: [Schema.Types.ObjectId],
      ref: 'Category',
      default: []
    },
    applicableProducts: {
      type: [Schema.Types.ObjectId],
      ref: 'Product',
      default: []
    },
    isFirstOrderOnly: {
      type: Boolean,
      default: false
    },
    isStackable: {
      type: Boolean,
      default: false
    },
    isActive: {
      type: Boolean,
      default: true
    },
    createdBy: {
      type: Schema.Types.ObjectId,
      default: null
    },
    updatedBy: {
      type: Schema.Types.ObjectId,
      default: null
    }
  },
  { timestamps: true, strict: true, minimize: false }
);

couponSchema.index({ tenantId: 1, code: 1 }, { unique: true });
couponSchema.index({ tenantId: 1, scope: 1, creatorId: 1, isActive: 1, expiryDate: 1 });
couponSchema.index({ tenantId: 1, code: 1, isActive: 1, expiryDate: 1 });

/**
 * Normalized lookup helper by tenantId + normalized coupon code.
 */
couponSchema.statics.findByCode = function findByCode({ tenantId = 'default-tenant', code, session = null }) {
  const normalizedTenantId = normalizeTenantId(tenantId);
  const normalized = normalizeUpperCode(code);
  const query = this.findOne({ tenantId: normalizedTenantId, code: normalized });
  if (session) {
    query.session(session);
  }
  return query;
};

couponSchema.methods.calculateDiscount = function calculateDiscount(eligibleAmountMinor) {
  if (!isSafeMinorInteger(eligibleAmountMinor) || eligibleAmountMinor <= 0) {
    return 0;
  }
  if (this.minOrderAmount > 0 && eligibleAmountMinor < this.minOrderAmount) {
    return 0;
  }

  let rawDiscount = 0;
  if (this.discountType === 'Fixed') {
    rawDiscount = this.discountValue;
  } else {
    rawDiscount = Number((BigInt(eligibleAmountMinor) * BigInt(this.discountValue)) / 10000n);
    if (this.maxDiscount > 0) {
      rawDiscount = Math.min(rawDiscount, this.maxDiscount);
    }
  }

  return Math.min(rawDiscount, eligibleAmountMinor);
};

/**
 * Evaluates full coupon eligibility (active window, currency, creator scope,
 * applicable categories/products, minOrderAmount, and first-order-only rule).
 */
couponSchema.statics.evaluateEligibilityForOrder = async function evaluateEligibilityForOrder({
  tenantId = 'default-tenant',
  couponId,
  customerId,
  creatorId = null,
  currency = 'PKR',
  cartItems = [],
  subtotal = 0,
  now = new Date(),
  session = null
}) {
  const CouponModel = this;
  const OrderModel = mongoose.model('Order');
  const normalizedTenantId = normalizeTenantId(tenantId);

  const q = CouponModel.findOne({ _id: couponId, tenantId: normalizedTenantId });
  if (session) q.session(session);
  const coupon = await q;

  if (!coupon) {
    return { eligible: false, code: 'COUPON_NOT_FOUND', reason: 'Coupon not found for this tenant.', discountAmount: 0, coupon: null };
  }
  if (!coupon.isActive) {
    return { eligible: false, code: 'COUPON_INACTIVE', reason: 'Coupon is inactive.', discountAmount: 0, coupon };
  }
  if (coupon.startsAt && coupon.startsAt > now) {
    return { eligible: false, code: 'COUPON_NOT_STARTED', reason: 'Coupon is not active yet.', discountAmount: 0, coupon };
  }
  if (coupon.expiryDate <= now) {
    return { eligible: false, code: 'COUPON_EXPIRED', reason: 'Coupon has expired.', discountAmount: 0, coupon };
  }

  const normalizedOrderCurrency = normalizeUpperCode(currency || 'PKR');
  if (coupon.currency && normalizeUpperCode(coupon.currency) !== normalizedOrderCurrency) {
    return {
      eligible: false,
      code: 'COUPON_CURRENCY_MISMATCH',
      reason: `Coupon currency (${coupon.currency}) does not match order currency (${normalizedOrderCurrency}).`,
      discountAmount: 0,
      coupon
    };
  }

  if (coupon.scope === 'Creator') {
    if (!creatorId || !coupon.creatorId || String(coupon.creatorId) !== String(creatorId)) {
      return {
        eligible: false,
        code: 'COUPON_CREATOR_MISMATCH',
        reason: 'Creator-scoped coupon is not valid for this creator storefront.',
        discountAmount: 0,
        coupon
      };
    }
  }

  const allowedProductSet = new Set((coupon.applicableProducts || []).map((id) => String(id)));
  const allowedCategorySet = new Set((coupon.applicableCategories || []).map((id) => String(id)));
  const hasProductRestriction = allowedProductSet.size > 0;
  const hasCategoryRestriction = allowedCategorySet.size > 0;

  let eligibleAmountMinor = 0;
  if (!hasProductRestriction && !hasCategoryRestriction) {
    eligibleAmountMinor = subtotal;
  } else {
    for (const item of cartItems || []) {
      const matchesProduct = hasProductRestriction && item.productId && allowedProductSet.has(String(item.productId));
      const matchesCategory = hasCategoryRestriction && item.categoryId && allowedCategorySet.has(String(item.categoryId));
      if (matchesProduct || matchesCategory) {
        eligibleAmountMinor += item.itemSubtotal || 0;
      }
    }
  }

  if (eligibleAmountMinor <= 0) {
    return {
      eligible: false,
      code: 'COUPON_NO_ELIGIBLE_ITEMS',
      reason: 'No items in the cart qualify for this coupon.',
      discountAmount: 0,
      coupon
    };
  }

  if (coupon.minOrderAmount > 0 && eligibleAmountMinor < coupon.minOrderAmount) {
    return {
      eligible: false,
      code: 'COUPON_MIN_ORDER_NOT_MET',
      reason: `Eligible amount (${eligibleAmountMinor}) is below coupon minOrderAmount (${coupon.minOrderAmount}).`,
      discountAmount: 0,
      coupon
    };
  }

  if (coupon.isFirstOrderOnly) {
    const priorOrderQuery = OrderModel.countDocuments({
      tenantId: normalizedTenantId,
      customerId,
      orderStatus: { $ne: 'Cancelled' },
      paymentStatus: { $nin: ['Failed', 'Cancelled'] }
    });
    if (session) priorOrderQuery.session(session);
    const priorOrderCount = await priorOrderQuery;
    if (priorOrderCount > 0) {
      return {
        eligible: false,
        code: 'COUPON_FIRST_ORDER_ONLY',
        reason: 'Coupon is valid only for a customer first order.',
        discountAmount: 0,
        coupon
      };
    }
  }

  const discountAmount = coupon.calculateDiscount(eligibleAmountMinor);
  if (discountAmount <= 0) {
    return {
      eligible: false,
      code: 'COUPON_ZERO_DISCOUNT',
      reason: 'Coupon discount evaluated to zero for this order.',
      discountAmount: 0,
      coupon
    };
  }

  return {
    eligible: true,
    code: 'ELIGIBLE',
    reason: '',
    eligibleAmountMinor,
    discountAmount,
    coupon
  };
};

/**
 * Race-Free Two-Stage Atomic Redemption:
 * 1) Atomically claims per-user quota in CouponUserUsage (with E11000 duplicate-key retry for first-time upsert).
 * 2) Atomically claims global quota on Coupon ($expr: { $lt: ['$usedCount', '$usageLimit'] }).
 * 3) Rolls back per-user quota if global quota fails, then writes immutable CouponRedemptionLog.
 */
couponSchema.statics.redeemAtomically = async function redeemAtomically({
  tenantId = 'default-tenant',
  couponId,
  customerId,
  orderId,
  discountAmount,
  platformFundedAmount = 0,
  creatorFundedAmount = 0,
  session = null
}) {
  const CouponModel = this;
  const LogModel = mongoose.model('CouponRedemptionLog');
  const UserUsageModel = mongoose.model('CouponUserUsage');
  const normalizedTenantId = normalizeTenantId(tenantId);
  const now = new Date();

  const couponQuery = CouponModel.findOne({ _id: couponId, tenantId: normalizedTenantId });
  if (session) couponQuery.session(session);
  const coupon = await couponQuery;

  if (!coupon) {
    throw new DomainInvariantError('Coupon not found for this tenant.', 'COUPON_NOT_FOUND', 404);
  }
  if (!coupon.isActive) {
    throw new DomainInvariantError('Coupon is inactive.', 'COUPON_INACTIVE', 400);
  }
  if (coupon.startsAt && coupon.startsAt > now) {
    throw new DomainInvariantError('Coupon is not active yet.', 'COUPON_NOT_STARTED', 400);
  }
  if (coupon.expiryDate <= now) {
    throw new DomainInvariantError('Coupon has expired.', 'COUPON_EXPIRED', 400);
  }

  let userClaimed = false;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const updatedUsage = await UserUsageModel.findOneAndUpdate(
        {
          tenantId: normalizedTenantId,
          couponId: coupon._id,
          customerId,
          appliedCount: { $lt: coupon.perUserLimit }
        },
        {
          $inc: { appliedCount: 1 },
          $setOnInsert: { tenantId: normalizedTenantId, couponId: coupon._id, customerId }
        },
        { upsert: true, new: true, ...(session ? { session } : {}) }
      );
      if (updatedUsage) {
        userClaimed = true;
      }
      break;
    } catch (err) {
      if (err && err.code === 11000 && attempt === 0) {
        continue;
      }
      if (err && err.code === 11000) {
        userClaimed = false;
        break;
      }
      throw err;
    }
  }

  if (!userClaimed) {
    throw new DomainInvariantError('Customer has reached perUserLimit for this coupon.', 'COUPON_USER_LIMIT', 409);
  }

  const updatedCoupon = await CouponModel.findOneAndUpdate(
    {
      _id: coupon._id,
      tenantId: normalizedTenantId,
      isActive: true,
      expiryDate: { $gt: now },
      $expr: { $lt: ['$usedCount', '$usageLimit'] }
    },
    { $inc: { usedCount: 1 } },
    { new: true, ...(session ? { session } : {}) }
  );

  if (!updatedCoupon) {
    await UserUsageModel.updateOne(
      { tenantId: normalizedTenantId, couponId: coupon._id, customerId, appliedCount: { $gt: 0 } },
      { $inc: { appliedCount: -1 } },
      session ? { session } : undefined
    );
    throw new DomainInvariantError(
      'Coupon global usageLimit reached or coupon became invalid.',
      'COUPON_USAGE_LIMIT',
      409
    );
  }

  try {
    const [logEntry] = await LogModel.create(
      [
        {
          tenantId: normalizedTenantId,
          couponId: coupon._id,
          code: coupon.code,
          customerId,
          orderId,
          discountAmount,
          platformFundedAmount,
          creatorFundedAmount,
          status: 'Applied',
          redeemedAt: now
        }
      ],
      session ? { session } : undefined
    );

    return { coupon: updatedCoupon, redemptionLog: logEntry };
  } catch (err) {
    await Promise.all([
      CouponModel.updateOne(
        { _id: coupon._id, tenantId: normalizedTenantId, usedCount: { $gt: 0 } },
        { $inc: { usedCount: -1 } },
        session ? { session } : undefined
      ),
      UserUsageModel.updateOne(
        { tenantId: normalizedTenantId, couponId: coupon._id, customerId, appliedCount: { $gt: 0 } },
        { $inc: { appliedCount: -1 } },
        session ? { session } : undefined
      )
    ]);
    throw err;
  }
};

/**
 * Reverses an 'Applied' redemption idempotently so BOTH global usedCount and per-user quota are restored.
 */
couponSchema.statics.reverseRedemption = async function reverseRedemption({
  tenantId = 'default-tenant',
  couponId,
  orderId,
  reason = 'Order cancelled or payment failed',
  session = null
}) {
  const CouponModel = this;
  const LogModel = mongoose.model('CouponRedemptionLog');
  const UserUsageModel = mongoose.model('CouponUserUsage');
  const normalizedTenantId = normalizeTenantId(tenantId);

  const reversedLog = await LogModel.findOneAndUpdate(
    { tenantId: normalizedTenantId, couponId, orderId, status: 'Applied' },
    {
      $set: {
        status: 'Reversed',
        reversalReason: reason,
        reversedAt: new Date()
      }
    },
    { new: true, ...(session ? { session } : {}) }
  );

  if (!reversedLog) {
    return null;
  }

  await Promise.all([
    CouponModel.updateOne(
      { _id: couponId, tenantId: normalizedTenantId, usedCount: { $gt: 0 } },
      { $inc: { usedCount: -1 } },
      session ? { session } : undefined
    ),
    UserUsageModel.updateOne(
      {
        tenantId: normalizedTenantId,
        couponId,
        customerId: reversedLog.customerId,
        appliedCount: { $gt: 0 }
      },
      { $inc: { appliedCount: -1 } },
      session ? { session } : undefined
    )
  ]);

  return reversedLog;
};

/**
 * Reconciles coupon usage whenever an order transitions to Cancelled or payment fails before fulfillment.
 */
couponSchema.statics.reconcileForOrderLifecycle = async function reconcileForOrderLifecycle({
  tenantId = 'default-tenant',
  couponId = null,
  orderId,
  orderStatus,
  paymentStatus,
  session = null
}) {
  if (!couponId || !orderId) {
    return null;
  }
  const normalizedTenantId = normalizeTenantId(tenantId);
  const shouldReverse =
    orderStatus === 'Cancelled' ||
    (paymentStatus === 'Failed' && orderStatus !== 'Delivered');

  if (!shouldReverse) {
    return null;
  }

  const reason =
    orderStatus === 'Cancelled'
      ? 'Order cancelled'
      : `Payment ${paymentStatus}`;

  return this.reverseRedemption({
    tenantId: normalizedTenantId,
    couponId,
    orderId,
    reason,
    session
  });
};

couponSchema.pre('validate', function onCouponValidate(next) {
  this.tenantId = normalizeTenantId(this.tenantId);

  if (this.scope === 'Platform') {
    this.creatorId = null;
  }

  if (this.discountType === 'Percentage' && this.discountValue > 10000) {
    return next(new DomainInvariantError('Percentage discount in basis points cannot exceed 10000 (100%).'));
  }

  if (this.discountType === 'Fixed' && this.maxDiscount > 0) {
    return next(new DomainInvariantError('maxDiscount is only applicable to Percentage coupons.'));
  }

  if (
    this.discountType === 'Fixed' &&
    this.minOrderAmount > 0 &&
    this.discountValue > this.minOrderAmount
  ) {
    return next(new DomainInvariantError('Fixed discountValue cannot exceed minOrderAmount.'));
  }

  if (this.usedCount > this.usageLimit) {
    return next(new DomainInvariantError('Coupon usage exceeds its limit.'));
  }

  if (this.startsAt && this.expiryDate && this.expiryDate <= this.startsAt) {
    return next(new DomainInvariantError('Coupon expiryDate must be after startsAt.'));
  }

  const allowPastExpiry = Boolean(this.$locals?.allowPastExpiry);
  const expirySkewMs =
    typeof this.$locals?.expirySkewMs === 'number' && this.$locals.expirySkewMs >= 0
      ? this.$locals.expirySkewMs
      : 0;

  if (!allowPastExpiry && (this.isNew || this.isModified('expiryDate'))) {
    const threshold = new Date(Date.now() - expirySkewMs);
    if (this.expiryDate <= threshold) {
      return next(new DomainInvariantError('Coupon expiryDate must be in the future.'));
    }
  }

  return next();
});

const Order = mongoose.models.Order || mongoose.model('Order', orderSchema);
const Coupon = mongoose.models.Coupon || mongoose.model('Coupon', couponSchema);
const CouponRedemptionLog =
  mongoose.models.CouponRedemptionLog ||
  mongoose.model('CouponRedemptionLog', couponRedemptionLogSchema);
const CouponUserUsage =
  mongoose.models.CouponUserUsage ||
  mongoose.model('CouponUserUsage', couponUserUsageSchema);
const SettlementLedger =
  mongoose.models.SettlementLedger ||
  mongoose.model('SettlementLedger', settlementLedgerSchema);
const PaymentWebhookLog =
  mongoose.models.PaymentWebhookLog ||
  mongoose.model('PaymentWebhookLog', paymentWebhookLogSchema);

/**
 * 8. SINGLE-FILE INTEGRATION TEST RUNNER
 * Run with: node orderAndCoupon.saas.js --test
 */
async function runIntegrationTests() {
  const assert = require('node:assert/strict');
  let mongoServer = null;

  try {
    const { MongoMemoryServer } = require('mongodb-memory-server');
    mongoServer = await MongoMemoryServer.create();
    await mongoose.connect(mongoServer.getUri());
  } catch {
    const uri = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/saas_order_coupon_test';
    await mongoose.connect(uri);
  }

  await Promise.all([
    Order.init(),
    Coupon.init(),
    CouponRedemptionLog.init(),
    CouponUserUsage.init(),
    SettlementLedger.init(),
    PaymentWebhookLog.init()
  ]);
  await Promise.all([
    Order.deleteMany({}),
    Coupon.deleteMany({}),
    CouponRedemptionLog.deleteMany({}),
    CouponUserUsage.deleteMany({}),
    SettlementLedger.deleteMany({}),
    PaymentWebhookLog.deleteMany({})
  ]);

  const oid = () => new mongoose.Types.ObjectId();
  const tenantA = 'tenant-a';
  const tenantB = 'tenant-b';
  const customerId = oid();
  const creatorId = oid();
  const otherCreatorId = oid();
  const actorId = oid();
  const categoryLawn = oid();
  const productLawn = oid();

  // 1. End-to-end checkout with coupon, idempotency replay & ledger entries
  const checkoutCoupon = await Coupon.create({
    tenantId: tenantA,
    code: ' eid50 ',
    scope: 'Platform',
    fundedBy: 'Platform',
    discountType: 'Fixed',
    discountValue: 100000,
    usageLimit: 20,
    perUserLimit: 2,
    expiryDate: new Date(Date.now() + 86400000)
  });

  const checkoutRes = await Order.createOrderWithCouponCheckout({
    tenantId: tenantA,
    actorId: customerId,
    actorRole: 'Customer',
    orderData: {
      orderNumber: 'ord-saas-001',
      idempotencyKey: 'idem-001',
      checkoutGroupId: 'grp-saas-001',
      isPrimaryChildOrder: true,
      creatorId,
      customerId,
      currency: 'pkr',
      cartItems: [
        {
          productId: productLawn,
          categoryId: categoryLawn,
          variantId: oid(),
          creatorId,
          name: 'Embroidered Lawn Suit',
          variantInfo: 'Medium / Emerald',
          sku: 'lwn-m-emr',
          fulfillmentType: 'Physical',
          priceAtPurchase: 400000,
          quantity: 2,
          itemDiscount: 50000,
          itemTax: 20000,
          itemSubtotal: 770000,
          returnedQuantity: 0,
          refundedAmount: 0
        }
      ],
      shippingAddress: {
        fullName: 'Ayesha Khan',
        title: 'Home',
        street: 'Street 4, Satellite Town',
        city: 'Bahawalpur',
        country: 'pk',
        phone: '+92-300-1122334'
      },
      appliedCoupon: {
        couponId: checkoutCoupon._id,
        code: 'EID50',
        scope: 'Platform',
        discountType: 'Fixed',
        discountValue: 100000,
        fundedBy: 'Platform',
        platformFundedAmount: 100000,
        creatorFundedAmount: 0
      },
      subtotal: 770000,
      deliveryCharges: 25000,
      taxAmount: 20000,
      discountAmount: 100000,
      discountFundedBy: 'Platform',
      platformCommission: 71500,
      creatorEarnings: 698500,
      totalAmount: 715000,
      paymentMethod: 'JAZZCASH'
    }
  });

  assert.equal(checkoutRes.idempotentReplay, false);
  const orderA = checkoutRes.order;
  assert.equal(orderA.tenantId, 'tenant-a');
  assert.equal(orderA.orderNumber, 'ORD-SAAS-001');
  assert.equal(orderA.checkoutGroupId, 'grp-saas-001');
  assert.equal(orderA.isPrimaryChildOrder, true);

  // 1a. JazzCash / EasyPaisa webhook reconciliation ('Processing' -> 'Paid') + idempotency replay
  const jcProcessing = await Order.reconcilePaymentCallback({
    tenantId: tenantA,
    provider: 'JAZZCASH',
    gatewayEventId: 'JC-EVT-1000',
    orderId: orderA._id,
    paymentStatus: 'Processing',
    paymentReference: 'JC-TXN-889900',
    amountMinor: 715000
  });
  assert.equal(jcProcessing.order.paymentStatus, 'Processing');

  const jcWebhook = await Order.reconcilePaymentCallback({
    tenantId: tenantA,
    provider: 'JAZZCASH',
    gatewayEventId: 'JC-EVT-1001',
    orderId: orderA._id,
    paymentStatus: 'Paid',
    paymentReference: 'JC-TXN-889911',
    amountMinor: 715000,
    autoConfirmOnPaid: true
  });
  assert.equal(jcWebhook.idempotentReplay, false);
  assert.equal(jcWebhook.order.paymentStatus, 'Paid');
  assert.equal(jcWebhook.order.orderStatus, 'Confirmed');

  const jcWebhookReplay = await Order.reconcilePaymentCallback({
    tenantId: tenantA,
    provider: 'JAZZCASH',
    gatewayEventId: 'JC-EVT-1001',
    orderId: orderA._id,
    paymentStatus: 'Paid',
    amountMinor: 715000
  });
  assert.equal(jcWebhookReplay.idempotentReplay, true);

  // 1b. Coupon eligibility checks (creator mismatch & first-order-only rule)
  const creatorCoupon = await Coupon.create({
    tenantId: tenantA,
    code: 'CREATOR10',
    scope: 'Creator',
    creatorId: otherCreatorId,
    fundedBy: 'Creator',
    discountType: 'Fixed',
    discountValue: 5000,
    expiryDate: new Date(Date.now() + 86400000)
  });

  await assert.rejects(() =>
    Order.createOrderWithCouponCheckout({
      tenantId: tenantA,
      orderData: {
        orderNumber: 'ord-wrong-creator',
        creatorId,
        customerId,
        cartItems: [
          {
            productId: oid(),
            name: 'Item',
            priceAtPurchase: 50000,
            quantity: 1,
            itemSubtotal: 50000
          }
        ],
        shippingAddress: {
          fullName: 'Test User',
          title: 'Home',
          street: 'Street 1',
          city: 'Bahawalpur',
          phone: '+92-300-0000000'
        },
        appliedCoupon: { couponId: creatorCoupon._id },
        subtotal: 50000,
        deliveryCharges: 0,
        platformCommission: 5000,
        creatorEarnings: 45000,
        totalAmount: 50000
      }
    })
  );

  const firstOrderCoupon = await Coupon.create({
    tenantId: tenantA,
    code: 'FIRST5K',
    scope: 'Platform',
    fundedBy: 'Platform',
    discountType: 'Fixed',
    discountValue: 5000,
    isFirstOrderOnly: true,
    expiryDate: new Date(Date.now() + 86400000)
  });

  const firstOrderEval = await Coupon.evaluateEligibilityForOrder({
    tenantId: tenantA,
    couponId: firstOrderCoupon._id,
    customerId,
    creatorId,
    currency: 'PKR',
    cartItems: [{ productId: productLawn, categoryId: categoryLawn, itemSubtotal: 50000 }],
    subtotal: 50000
  });
  assert.equal(firstOrderEval.eligible, false);
  assert.equal(firstOrderEval.code, 'COUPON_FIRST_ORDER_ONLY');

  const replayRes = await Order.createOrderWithCouponCheckout({
    tenantId: tenantA,
    orderData: {
      orderNumber: 'ord-saas-001',
      idempotencyKey: 'idem-001',
      creatorId,
      customerId,
      cartItems: orderA.cartItems,
      shippingAddress: orderA.shippingAddress,
      subtotal: 770000,
      deliveryCharges: 25000,
      taxAmount: 20000,
      discountAmount: 100000,
      platformCommission: 71500,
      creatorEarnings: 698500,
      totalAmount: 715000
    }
  });
  assert.equal(replayRes.idempotentReplay, true);
  assert.equal(replayRes.order._id.toString(), orderA._id.toString());

  const foundByNorm = await Order.findByOrderNumber({ tenantId: tenantA, orderNumber: '  ord-saas-001 ' });
  assert.ok(foundByNorm);
  assert.equal(foundByNorm.orderNumber, 'ORD-SAAS-001');

  // Tenant B isolation with same orderNumber & idempotencyKey
  const orderB = await Order.create({
    tenantId: tenantB,
    orderNumber: 'ord-saas-001',
    idempotencyKey: 'idem-001',
    creatorId,
    customerId,
    currency: 'pkr',
    cartItems: [
      {
        productId: oid(),
        name: 'Cotton Kurta',
        priceAtPurchase: 200000,
        quantity: 1,
        itemSubtotal: 200000
      }
    ],
    shippingAddress: {
      fullName: 'Bilal Ahmed',
      title: 'Office',
      street: 'Model Town B',
      city: 'Bahawalpur',
      phone: '+92-301-9988776'
    },
    subtotal: 200000,
    deliveryCharges: 0,
    platformCommission: 20000,
    creatorEarnings: 180000,
    totalAmount: 200000
  });
  assert.equal(orderB.orderNumber, 'ORD-SAAS-001');

  // 1c. Accounting imbalance rejection
  await assert.rejects(() =>
    Order.create({
      tenantId: tenantA,
      orderNumber: 'ord-bad-math',
      creatorId,
      customerId,
      cartItems: [
        {
          productId: oid(),
          name: 'Test Item',
          priceAtPurchase: 100000,
          quantity: 1,
          itemSubtotal: 100000
        }
      ],
      shippingAddress: {
        fullName: 'Sara Ali',
        title: 'Home',
        street: 'Main Street',
        city: 'Lahore',
        phone: '+92-300-1234567'
      },
      subtotal: 100000,
      deliveryCharges: 0,
      platformCommission: 50000,
      creatorEarnings: 60000,
      totalAmount: 100000
    })
  );

  // 2. Operator bypass protection
  await assert.rejects(() =>
    Order.findOneAndUpdate({ _id: orderA._id }, { $unset: { totalAmount: 1 } })
  );
  await assert.rejects(() =>
    Order.findOneAndUpdate({ _id: orderA._id }, { $pop: { statusHistory: 1 } })
  );
  await assert.rejects(() =>
    Order.findOneAndUpdate({ _id: orderA._id }, { $pull: { cartItems: { sku: 'LWN-M-EMR' } } })
  );
  await assert.rejects(() =>
    Order.findOneAndUpdate({ _id: orderA._id }, { $rename: { totalAmount: 'oldTotal' } })
  );

  // 3. Optimistic Concurrency Control (__v), throwOnLockConflict & OptimisticLockError helper
  const staleUpdate = await Order.findOneAndUpdate(
    { _id: orderA._id, __v: 0 },
    { $set: { orderStatus: 'Dispatched' } }
  );
  assert.equal(staleUpdate, null);
  assert.throws(() => assertOptimisticUpdate(staleUpdate), (err) => {
    return err instanceof OptimisticLockError && err.statusCode === 409;
  });

  await assert.rejects(
    () =>
      Order.findOneAndUpdate(
        { _id: orderA._id, __v: 0 },
        { $set: { orderStatus: 'Dispatched' } },
        { throwOnLockConflict: true }
      ),
    (err) => err instanceof OptimisticLockError && err.statusCode === 409
  );

  // 4. Concurrent perUserLimit race-condition test + failed payment reversal
  const raceCoupon = await Coupon.create({
    tenantId: tenantA,
    code: ' race1 ',
    scope: 'Platform',
    discountType: 'Fixed',
    discountValue: 10000,
    usageLimit: 10,
    perUserLimit: 1,
    expiryDate: new Date(Date.now() + 86400000)
  });

  const raceCustomer = oid();
  const concurrentResults = await Promise.allSettled([
    Coupon.redeemAtomically({
      tenantId: tenantA,
      couponId: raceCoupon._id,
      customerId: raceCustomer,
      orderId: oid(),
      discountAmount: 10000,
      platformFundedAmount: 10000
    }),
    Coupon.redeemAtomically({
      tenantId: tenantA,
      couponId: raceCoupon._id,
      customerId: raceCustomer,
      orderId: oid(),
      discountAmount: 10000,
      platformFundedAmount: 10000
    })
  ]);

  assert.equal(concurrentResults.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal(concurrentResults.filter((r) => r.status === 'rejected').length, 1);

  const wonOrderId = concurrentResults.find((r) => r.status === 'fulfilled').value.redemptionLog.orderId;
  await Coupon.reconcileForOrderLifecycle({
    tenantId: tenantA,
    couponId: raceCoupon._id,
    orderId: wonOrderId,
    orderStatus: 'Cancelled',
    paymentStatus: 'Failed'
  });

  const afterReverse = await Coupon.redeemAtomically({
    tenantId: tenantA,
    couponId: raceCoupon._id,
    customerId: raceCustomer,
    orderId: oid(),
    discountAmount: 10000,
    platformFundedAmount: 10000
  });
  assert.equal(afterReverse.coupon.usedCount, 1);

  // 5. Soft Delete query filtering (including $facet) & restore
  await orderB.softDelete(actorId, 'Duplicate test order');
  assert.equal(await Order.findById(orderB._id), null);
  assert.equal(await Order.countDocuments({ tenantId: tenantB }), 0);
  assert.equal((await Order.aggregate([{ $match: { tenantId: tenantB } }])).length, 0);
  const facetRes = await Order.aggregate([
    { $facet: { tenantBOrders: [{ $match: { tenantId: tenantB } }] } }
  ]);
  assert.equal(facetRes[0].tenantBOrders.length, 0);

  const includedDeletedB = await Order.findById(orderB._id).setOptions({ includeDeleted: true });
  assert.ok(includedDeletedB);
  await includedDeletedB.restore();
  assert.ok(await Order.findById(orderB._id));

  // 6. Payout state machine, PaidOut clawback & clawback settlement ledger flow
  await assert.rejects(() =>
    Order.findOneAndUpdate(
      { _id: orderB._id },
      { $set: { payoutStatus: 'PaidOut' } }
    )
  );

  await Order.findOneAndUpdate({ _id: orderA._id }, { $set: { orderStatus: 'Dispatched' } });
  await Order.findOneAndUpdate(
    { _id: orderA._id },
    { $set: { orderStatus: 'Delivered', paymentStatus: 'Paid', payoutStatus: 'PaidOut' } }
  );

  const refundClawbackRes = await Order.recordRefundAndClawback({
    tenantId: tenantA,
    orderId: orderA._id,
    additionalRefundAmount: 357500,
    itemReturns: [{ itemIndex: 0, addReturnedQuantity: 1, addRefundedAmount: 357500 }],
    refundReference: 'JC-REF-9001',
    actorId,
    actorRole: 'SuperAdmin',
    note: 'Partial item return after JazzCash payout'
  });

  assert.equal(refundClawbackRes.order.payoutStatus, 'OnHold');
  assert.equal(refundClawbackRes.order.netCreatorEarnings, 349250);
  assert.equal(refundClawbackRes.order.netPlatformCommission, 35750);
  assert.equal(refundClawbackRes.order.clawbackAmount, 349250);

  const settleRes = await Order.settleClawback({
    tenantId: tenantA,
    orderId: orderA._id,
    settleAmountMinor: 149250,
    settlementReference: 'CLW-OFFSET-01',
    actorId,
    actorRole: 'SuperAdmin',
    note: 'Recovered via next creator payout cycle'
  });

  assert.equal(settleRes.order.clawbackSettledAmount, 149250);
  assert.equal(settleRes.remainingClawback, 200000);

  const creatorPos = await SettlementLedger.getCreatorNetPosition({
    tenantId: tenantA,
    creatorId
  });
  assert.equal(creatorPos.clawbackDue, 349250);
  assert.equal(creatorPos.clawbackSettled, 149250);
  assert.equal(creatorPos.outstandingClawbackMinor, 200000);
  assert.equal(
    creatorPos.netSettledBalanceMinor,
    creatorPos.grossEarned -
      creatorPos.earningAdjustments -
      creatorPos.payoutDisbursed -
      creatorPos.outstandingClawbackMinor
  );

  await assert.rejects(() =>
    Order.findOneAndUpdate(
      { _id: orderA._id },
      { $set: { payoutStatus: 'Cancelled' } }
    )
  );

  await mongoose.disconnect();
  if (mongoServer) {
    await mongoServer.stop();
  }

  console.log('ALL HARDENED SCHEMAS, HOOKS, RACE CHECKS & INTEGRATION TESTS PASSED.');
}

if (process.argv.includes('--test')) {
  runIntegrationTests().catch((err) => {
    console.error('INTEGRATION TEST FAILED:', err);
    process.exit(1);
  });
}

module.exports = {
  OptimisticLockError,
  DomainInvariantError,
  assertOptimisticUpdate,
  normalizeUpperCode,
  normalizeTenantId,
  runInTransaction,
  Order,
  Coupon,
  CouponRedemptionLog,
  CouponUserUsage,
  SettlementLedger,
  PaymentWebhookLog,
  orderItemSchema,
  addressSnapshotSchema,
  appliedCouponSchema,
  statusHistorySchema,
  couponRedemptionLogSchema,
  couponUserUsageSchema,
  settlementLedgerSchema,
  paymentWebhookLogSchema,
  orderSchema,
  couponSchema,
  runIntegrationTests
};
