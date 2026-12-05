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
const ACTOR_ROLES = ['Customer', 'Creator', 'Admin', 'System'];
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
        message: 'platformFun
