'use strict';

const dotenv = require('dotenv');
const express = require('express');
const mongoose = require('mongoose');
const cors = require('cors');
const helmet = require('helmet');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const rateLimit = require('express-rate-limit');
const crypto = require('crypto');

const { Creator, Customer } = require('./models/UserModels');
const Product = require('./models/Product');
const Payout = require('./models/Payout');
const AuditLogModule = require('./models/AuditLog');
const AuditLog = AuditLogModule.AuditLog || AuditLogModule;

const {
  Order,
  Coupon,
  DomainInvariantError,
  OptimisticLockError
} = require('./models/orderAndCoupon.saas');

dotenv.config();

// ==================================================
// PART 1: APPLICATION CONFIGURATION & CONSTANTS
// ==================================================

class ApiError extends Error {
  constructor(statusCode, message, details = null) {
    super(message);
    this.name = 'ApiError';
    this.statusCode = statusCode;
    this.isOperational = true;
    if (details) {
      this.details = details;
    }
  }
}

const PORT = Number(process.env.PORT) || 5000;
const NODE_ENV = process.env.NODE_ENV || 'development';
const MONGO_URI =
  process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/creator_storefront_saas';
const DEFAULT_TENANT_ID =
  (process.env.DEFAULT_TENANT_ID || 'default-tenant')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '')
    .slice(0, 64) || 'default-tenant';

const parsedProxyHops = Number(process.env.TRUST_PROXY_HOPS);
const TRUST_PROXY_HOPS =
  Number.isSafeInteger(parsedProxyHops) && parsedProxyHops >= 0
    ? parsedProxyHops
    : 1;

const ENFORCE_HTTPS_IN_PROD = process.env.ENFORCE_HTTPS_IN_PROD !== 'false';

const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || '')
  .split(',')
  .map((o) => o.trim())
  .filter(Boolean);

const MINOR_UNIT_FACTOR = Number(process.env.MINOR_UNIT_FACTOR) || 100;
const PRICE_IS_IN_PKR = process.env.PRICE_IS_IN_PKR === 'true';
const COMMISSION_BPS = Number(process.env.COMMISSION_BPS) || 1000;
const DELIVERY_CHARGES_MINOR =
  Number(process.env.DELIVERY_CHARGES_MINOR) || 200 * MINOR_UNIT_FACTOR;
const MIN_PAYOUT_AMOUNT_MINOR =
  Number(process.env.MIN_PAYOUT_AMOUNT_MINOR) || 500 * MINOR_UNIT_FACTOR;
const RETAIN_DELIVERY_ON_PRE_DELIVERY_REFUND =
  process.env.RETAIN_DELIVERY_ON_PRE_DELIVERY_REFUND === 'true';

const RESET_TOKEN_TTL_MS =
  (Number(process.env.RESET_TOKEN_TTL_MINUTES) || 15) * 60 * 1000;
const OTP_COOLDOWN_MS =
  (Number(process.env.OTP_COOLDOWN_SECONDS) || 60) * 1000;

const BUILTIN_PROMO_COUPONS = {
  WELCOME10: {
    code: 'WELCOME10',
    discountType: 'Percentage',
    discountValue: 1000,
    maxDiscountAmount: 1000 * MINOR_UNIT_FACTOR,
    minSubtotal: 500 * MINOR_UNIT_FACTOR,
    creatorId: null,
    expiresAt: null,
    isActive: true
  },
  FLAT200: {
    code: 'FLAT200',
    discountType: 'Fixed',
    discountValue: 200 * MINOR_UNIT_FACTOR,
    maxDiscountAmount: 200 * MINOR_UNIT_FACTOR,
    minSubtotal: 1000 * MINOR_UNIT_FACTOR,
    creatorId: null,
    expiresAt: null,
    isActive: true
  }
};

const JWT_SECRET = process.env.JWT_SECRET || 'dev_secret_change_in_production';

if (
  NODE_ENV === 'production' &&
  (!process.env.JWT_SECRET ||
    JWT_SECRET === 'dev_secret_change_in_production' ||
    Buffer.byteLength(JWT_SECRET, 'utf8') < 32)
) {
  throw new Error('Production requires a strong JWT_SECRET of at least 32 bytes.');
}

const SUBSCRIPTION_PLANS = {
  FREE: {
    code: 'FREE',
    name: 'Free Starter',
    price: 0,
    durationDays: 0,
    maxProducts: Number(process.env.PLAN_FREE_MAX_PRODUCTS) || 10
  },
  STARTER: {
    code: 'STARTER',
    name: 'Creator Starter',
    price: Number(process.env.PLAN_STARTER_PRICE) || 1999,
    durationDays: Number(process.env.PLAN_STARTER_DAYS) || 30,
    maxProducts: Number(process.env.PLAN_STARTER_MAX_PRODUCTS) || 100
  },
  PRO: {
    code: 'PRO',
    name: 'Creator Pro',
    price: Number(process.env.PLAN_PRO_PRICE) || 4999,
    durationDays: Number(process.env.PLAN_PRO_DAYS) || 30,
    maxProducts: Number(process.env.PLAN_PRO_MAX_PRODUCTS) || 1000
  }
};

const VALID_PLAN_CODES = Object.keys(SUBSCRIPTION_PLANS);

const rawStorefrontMode = (
  process.env.EXPIRED_PLAN_STOREFRONT_MODE || 'ALL_ACTIVE'
)
  .trim()
  .toUpperCase();
const EXPIRED_PLAN_STOREFRONT_MODE = ['ALL_ACTIVE', 'QUOTA_CAPPED'].includes(
  rawStorefrontMode
)
  ? rawStorefrontMode
  : 'ALL_ACTIVE';

const STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY || '';
const STRIPE_WEBHOOK_SECRET = process.env.STRIPE_WEBHOOK_SECRET || '';
const STRIPE_CURRENCY = (process.env.STRIPE_CURRENCY || 'pkr').toLowerCase();
const STRIPE_AMOUNT_MULTIPLIER =
  Number(process.env.STRIPE_AMOUNT_MULTIPLIER) || 1;
const STRIPE_WEBHOOK_TOLERANCE_SEC =
  Number(process.env.STRIPE_WEBHOOK_TOLERANCE_SEC) || 300;
const STRIPE_PAYMENT_INTENTS_URL = 'https://api.stripe.com/v1/payment_intents';
const STRIPE_REFUNDS_URL = 'https://api.stripe.com/v1/refunds';

const JAZZCASH_MERCHANT_ID = process.env.JAZZCASH_MERCHANT_ID || '';
const JAZZCASH_PASSWORD = process.env.JAZZCASH_PASSWORD || '';
const JAZZCASH_INTEGRITY_SALT = process.env.JAZZCASH_INTEGRITY_SALT || '';
const JAZZCASH_RETURN_URL = process.env.JAZZCASH_RETURN_URL || '';
const JAZZCASH_MWALLET_URL =
  process.env.JAZZCASH_MWALLET_URL ||
  'https://sandbox.jazzcash.com.pk/ApplicationAPI/API/2.0/Purchase/DoMWalletTransaction';
const JAZZCASH_REFUND_URL = process.env.JAZZCASH_REFUND_URL || '';
const JAZZCASH_AMOUNT_MULTIPLIER =
  Number(process.env.JAZZCASH_AMOUNT_MULTIPLIER) || 1;
const JAZZCASH_VERIFY_RESPONSE_HASH =
  process.env.JAZZCASH_VERIFY_RESPONSE_HASH !== 'false';
const JAZZCASH_VERIFY_RESPONSE_AMOUNT =
  process.env.JAZZCASH_VERIFY_RESPONSE_AMOUNT !== 'false';

const EASYPAISA_STORE_ID = process.env.EASYPAISA_STORE_ID || '';
const EASYPAISA_USERNAME = process.env.EASYPAISA_USERNAME || '';
const EASYPAISA_PASSWORD = process.env.EASYPAISA_PASSWORD || '';
const EASYPAISA_HASH_KEY = process.env.EASYPAISA_HASH_KEY || '';
const EASYPAISA_MA_PAYMENT_URL =
  process.env.EASYPAISA_MA_PAYMENT_URL ||
  'https://easypayments.easypaisa.com.pk/easypay-service/rest/v4/initiate-ma-transaction';
const EASYPAISA_REFUND_URL = process.env.EASYPAISA_REFUND_URL || '';
const EASYPAISA_AMOUNT_MULTIPLIER =
  Number(process.env.EASYPAISA_AMOUNT_MULTIPLIER) || 1;
const EASYPAISA_VERIFY_RESPONSE_HASH =
  process.env.EASYPAISA_VERIFY_RESPONSE_HASH !== 'false';
const EASYPAISA_VERIFY_RESPONSE_AMOUNT =
  process.env.EASYPAISA_VERIFY_RESPONSE_AMOUNT !== 'false';

const PAYOUT_DISBURSEMENT_URL = process.env.PAYOUT_DISBURSEMENT_URL || '';
const PAYOUT_DISBURSEMENT_API_KEY = process.env.PAYOUT_DISBURSEMENT_API_KEY || '';
const PAYOUT_ALLOW_MANUAL_DISBURSEMENT =
  process.env.PAYOUT_ALLOW_MANUAL_DISBURSEMENT === 'true' ||
  !PAYOUT_DISBURSEMENT_URL;

const GLOBAL_RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000;
const GLOBAL_RATE_LIMIT_MAX = Number(process.env.GLOBAL_RATE_LIMIT_MAX) || 200;
const AUTH_RATE_LIMIT_MAX = Number(process.env.AUTH_RATE_LIMIT_MAX) || 10;
const CHECKOUT_RATE_LIMIT_MAX = Number(process.env.CHECKOUT_RATE_LIMIT_MAX) || 30;
const WEBHOOK_RATE_LIMIT_MAX = Number(process.env.WEBHOOK_RATE_LIMIT_MAX) || 300;

const VALID_ORDER_STATUSES = [
  'Pending',
  'Confirmed',
  'Dispatched',
  'Shipped',
  'Delivered',
  'Cancelled'
];
const VALID_PAYMENT_STATUSES = [
  'Pending',
  'Processing',
  'Paid',
  'Failed',
  'PartiallyRefunded',
  'Refunded'
];
const VALID_PAYMENT_METHODS = ['COD', 'JAZZCASH', 'EASYPAISA', 'CARD'];
const VALID_SUBSCRIPTION_PAYMENT_METHODS = ['JAZZCASH', 'EASYPAISA', 'CARD'];
const VALID_REFUNDABLE_PAYMENT_METHODS = ['CARD', 'JAZZCASH', 'EASYPAISA'];
const VALID_PAYOUT_METHODS = ['BANK_TRANSFER', 'JAZZCASH', 'EASYPAISA'];
const VALID_PAYOUT_STATUSES = ['Pending', 'Processing', 'Paid', 'Rejected', 'Failed'];

const AUDIT_ALLOWED_TARGET_MODELS = [
  'Creator',
  'Customer',
  'Order',
  'Product',
  'Coupon',
  'System'
];
const AUDIT_ALLOWED_ACTOR_ROLES = [
  'Creator',
  'Admin',
  'SuperAdmin',
  'Customer',
  'System'
];

const processedWebhookEventsMemory = new Map();

// ==================================================
// PART 2: CORE HELPERS, VALIDATORS & GATEWAYS
// ==================================================

function normalizeTenantId(value) {
  if (typeof value !== 'string' || !value.trim()) return DEFAULT_TENANT_ID;
  const cleaned = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '')
    .slice(0, 64);
  return cleaned || DEFAULT_TENANT_ID;
}

function getCustomerDisplayName(customerDoc) {
  return customerDoc?.fullName || customerDoc?.name || '';
}

function isSuperAdminRole(role) {
  return ['SuperAdmin', 'SUPER_ADMIN'].includes(role);
}

function isAdminRole(role) {
  return ['Admin', 'SuperAdmin', 'ADMIN', 'SUPER_ADMIN'].includes(role);
}

function isCreatorRole(role) {
  return ['Creator', 'CREATOR'].includes(role);
}

function toMinorUnits(amount) {
  if (typeof amount !== 'number' || !Number.isFinite(amount) || amount < 0) {
    throw new ApiError(400, 'Invalid monetary amount.');
  }
  const minor = Math.round(amount * MINOR_UNIT_FACTOR);
  if (!Number.isSafeInteger(minor)) {
    throw new ApiError(400, 'Monetary amount exceeds safe integer bounds.');
  }
  return minor;
}

function normalizeStoredAmountToMinor(amount) {
  if (typeof amount !== 'number' || !Number.isFinite(amount) || amount < 0) {
    throw new ApiError(400, 'Invalid stored monetary amount.');
  }
  const minor = PRICE_IS_IN_PKR
    ? Math.round(amount * MINOR_UNIT_FACTOR)
    : Math.round(amount);
  if (!Number.isSafeInteger(minor)) {
    throw new ApiError(400, 'Stored monetary amount exceeds safe integer bounds.');
  }
  return minor;
}

function resolveProductUnitPriceMinor(product, variant = null) {
  const baseMinor = normalizeStoredAmountToMinor(product.price);
  const extraMinor = variant
    ? normalizeStoredAmountToMinor(variant.additionalPrice || 0)
    : 0;
  const totalMinor = baseMinor + extraMinor;
  if (!Number.isSafeInteger(totalMinor) || totalMinor < 0) {
    throw new ApiError(400, 'Invalid product unit price.');
  }
  return totalMinor;
}

function validEmail(value) {
  return (
    typeof value === 'string' &&
    value.length <= 254 &&
    /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim())
  );
}

function validPassword(value) {
  return (
    typeof value === 'string' &&
    Buffer.byteLength(value, 'utf8') >= 8 &&
    Buffer.byteLength(value, 'utf8') <= 72
  );
}

function safeInteger(value, minimum = 0) {
  return Number.isSafeInteger(value) && value >= minimum;
}

function computeGatewayMinorAmount(amountMinor, multiplier) {
  if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0) {
    throw new ApiError(400, 'Invalid transaction amount.');
  }
  if (!Number.isFinite(multiplier) || multiplier <= 0) {
    throw new ApiError(500, 'Invalid gateway amount multiplier configuration.');
  }
  const minor = Math.round(amountMinor * multiplier);
  if (!Number.isSafeInteger(minor) || minor <= 0) {
    throw new ApiError(400, 'Computed gateway amount is out of safe bounds.');
  }
  return minor;
}

function validObjectId(value) {
  return mongoose.isValidObjectId(value);
}

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function createToken(payload, expiresIn) {
  return jwt.sign(payload, JWT_SECRET, { expiresIn });
}

function hashResetToken(rawToken) {
  return crypto
    .createHash('sha256')
    .update(String(rawToken), 'utf8')
    .digest('hex');
}

function validDateString(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

function validImageUrl(value) {
  if (value === undefined || value === '') return true;
  if (typeof value !== 'string') return false;
  try {
    const parsed = new URL(value);
    if (NODE_ENV === 'production') {
      return parsed.protocol === 'https:' && Boolean(parsed.hostname);
    }
    return ['http:', 'https:'].includes(parsed.protocol) && Boolean(parsed.hostname);
  } catch {
    return false;
  }
}

function validPkMobile(value) {
  return typeof value === 'string' && /^03\d{9}$/.test(value.trim());
}

function maskPkMobile(mobile) {
  if (typeof mobile !== 'string' || !/^03\d{9}$/.test(mobile.trim())) {
    return '';
  }
  const clean = mobile.trim();
  return `${clean.slice(0, 4)}***${clean.slice(-4)}`;
}

function validCnicLast6(value) {
  return typeof value === 'string' && /^\d{6}$/.test(value.trim());
}

function timingSafeEqualStrings(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

function sanitizeSensitiveData(input) {
  const sensitiveKeyPattern =
    /(password|secret|token|mpin|pin|cvv|cvc|card|pan|cnic|hash|auth|authorization|cookie|key)/i;

  if (input === null || input === undefined) {
    return input;
  }
  if (Array.isArray(input)) {
    return input.slice(0, 50).map((item) => sanitizeSensitiveData(item));
  }
  if (typeof input === 'object') {
    const out = {};
    for (const [key, val] of Object.entries(input)) {
      if (sensitiveKeyPattern.test(key)) {
        out[key] = '[REDACTED]';
      } else {
        out[key] = sanitizeSensitiveData(val);
      }
    }
    return out;
  }
  return input;
}

function validatePaymentMethodAndDetails(
  method,
  paymentDetails,
  allowedMethods = VALID_PAYMENT_METHODS
) {
  if (typeof method !== 'string' || !allowedMethods.includes(method)) {
    throw new ApiError(
      400,
      `Invalid payment method. Supported: ${allowedMethods.join(', ')}.`
    );
  }

  if (
    paymentDetails &&
    typeof paymentDetails === 'object' &&
    ('cardNumber' in paymentDetails ||
      'cvv' in paymentDetails ||
      'cvc' in paymentDetails ||
      'mpin' in paymentDetails ||
      'pin' in paymentDetails)
  ) {
    throw new ApiError(
      400,
      'Raw card numbers, CVV, or MPINs are not accepted by this server.'
    );
  }

  if (method === 'JAZZCASH') {
    if (
      !validPkMobile(paymentDetails?.mobileNumber) ||
      !validCnicLast6(paymentDetails?.cnicLast6)
    ) {
      throw new ApiError(
        400,
        'Valid JazzCash mobileNumber (03XXXXXXXXX) and cnicLast6 are required.'
      );
    }
    return {
      mobileNumber: paymentDetails.mobileNumber.trim(),
      cnicLast6: paymentDetails.cnicLast6.trim(),
      maskedMobile: maskPkMobile(paymentDetails.mobileNumber.trim())
    };
  }

  if (method === 'EASYPAISA') {
    if (!validPkMobile(paymentDetails?.mobileNumber)) {
      throw new ApiError(
        400,
        'Valid EasyPaisa mobileNumber (03XXXXXXXXX) is required.'
      );
    }
    const email =
      typeof paymentDetails?.email === 'string' && paymentDetails.email.trim()
        ? paymentDetails.email.trim().toLowerCase()
        : '';
    if (email && !validEmail(email)) {
      throw new ApiError(400, 'Invalid EasyPaisa customer email.');
    }
    return {
      mobileNumber: paymentDetails.mobileNumber.trim(),
      email,
      maskedMobile: maskPkMobile(paymentDetails.mobileNumber.trim())
    };
  }

  return {};
}

function normalizeStoreSlug(rawSlug) {
  if (typeof rawSlug !== 'string') return '';
  return rawSlug.trim().toLowerCase();
}

function validateStoreSlug(rawSlug) {
  const cleanSlug = normalizeStoreSlug(rawSlug);
  if (
    !cleanSlug ||
    cleanSlug.length > 80 ||
    !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(cleanSlug)
  ) {
    throw new ApiError(400, 'Invalid store slug.');
  }
  return cleanSlug;
}

function buildPublicStoreProfile(creatorDoc) {
  const resolvedSub = resolveEffectiveSubscription(creatorDoc);
  return {
    id: creatorDoc._id,
    tenantId: normalizeTenantId(creatorDoc.tenantId),
    storeName: creatorDoc.storeName,
    storeSlug: creatorDoc.storeSlug,
    ownerName: creatorDoc.ownerName,
    isVerified: Boolean(creatorDoc.isVerified),
    accountStatus: creatorDoc.accountStatus,
    subscriptionPlan: resolvedSub.effectivePlanCode,
    storefrontVisibilityPolicy: EXPIRED_PLAN_STOREFRONT_MODE
  };
}

function parsePagination(query, defaultLimit = 20, maxLimit = 100) {
  const page = Number(query?.page ?? 1);
  const limit = Number(query?.limit ?? defaultLimit);
  if (
    !Number.isSafeInteger(page) ||
    page < 1 ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > maxLimit
  ) {
    throw new ApiError(400, 'Invalid pagination values.');
  }
  return { page, limit, skip: (page - 1) * limit };
}

function buildPaginationMeta(page, limit, total) {
  return { page, limit, total, pages: Math.ceil(total / limit) };
}

function validateCreatorSignupInput(body) {
  const { storeName, storeSlug, ownerName, email, password, phone, tenantId } =
    body || {};
  if (
    typeof storeName !== 'string' ||
    storeName.trim().length < 2 ||
    storeName.trim().length > 100 ||
    typeof ownerName !== 'string' ||
    ownerName.trim().length < 2 ||
    ownerName.trim().length > 100 ||
    typeof storeSlug !== 'string' ||
    !validEmail(email) ||
    !validPassword(password)
  ) {
    throw new ApiError(400, 'Invalid signup information.');
  }
  const cleanPhone =
    typeof phone === 'string' && phone.trim() ? phone.trim() : '03000000000';
  if (!validPkMobile(cleanPhone) && !/^\+?[0-9]{10,15}$/.test(cleanPhone)) {
    throw new ApiError(400, 'Valid phone number is required.');
  }
  const cleanSlug = validateStoreSlug(storeSlug);
  return {
    tenantId: normalizeTenantId(tenantId),
    storeName: storeName.trim(),
    storeSlug: cleanSlug,
    ownerName: ownerName.trim(),
    email: email.trim().toLowerCase(),
    phone: cleanPhone,
    password
  };
}

function validateAddressPayload(body, { requireAll = true } = {}) {
  const updates = {};
  const fields = ['title', 'street', 'city', 'phone'];
  const limits = { title: 50, street: 150, city: 50, phone: 20 };

  for (const field of fields) {
    const val = body?.[field];
    if (requireAll || val !== undefined) {
      if (
        typeof val !== 'string' ||
        !val.trim() ||
        val.trim().length > limits[field]
      ) {
        throw new ApiError(400, `Invalid ${field} in address.`);
      }
      updates[field] = val.trim();
    }
  }

  if (body?.isDefault !== undefined) {
    if (typeof body.isDefault !== 'boolean') {
      throw new ApiError(400, 'isDefault must be a boolean.');
    }
    updates.isDefault = body.isDefault;
  }

  if (!requireAll && Object.keys(updates).length === 0) {
    throw new ApiError(400, 'No valid address fields provided.');
  }

  return updates;
}

function validateProductPayload(body, req) {
  const {
    creatorId,
    name,
    sku,
    imageUrl,
    images,
    category,
    subcategory,
    price,
    stock,
    description,
    variants,
    brand,
    tags,
    weight,
    lowStockThreshold
  } = body || {};
  if (
    typeof name !== 'string' ||
    name.trim().length < 2 ||
    name.trim().length > 100 ||
    typeof sku !== 'string' ||
    typeof category !== 'string' ||
    !category.trim() ||
    category.trim().length > 80 ||
    !safeInteger(price) ||
    !safeInteger(stock)
  ) {
    throw new ApiError(400, 'Invalid product information.');
  }
  const cleanSku = sku.trim().toUpperCase();
  if (!/^[A-Z0-9_-]{2,50}$/.test(cleanSku)) {
    throw new ApiError(400, 'Invalid SKU format.');
  }
  if (!validImageUrl(imageUrl || '')) {
    throw new ApiError(400, 'Invalid image URL.');
  }
  if (
    images !== undefined &&
    (!Array.isArray(images) || images.length > 10 || !images.every(validImageUrl))
  ) {
    throw new ApiError(400, 'Invalid images list.');
  }
  if (variants !== undefined && (!Array.isArray(variants) || variants.length > 50)) {
    throw new ApiError(400, 'Invalid variants list.');
  }
  if (
    tags !== undefined &&
    (!Array.isArray(tags) || tags.length > 20 || !tags.every((v) => typeof v === 'string'))
  ) {
    throw new ApiError(400, 'Invalid tags list.');
  }
  if (
    weight !== undefined &&
    (typeof weight !== 'number' || !Number.isFinite(weight) || weight < 0)
  ) {
    throw new ApiError(400, 'Invalid product weight.');
  }
  if (lowStockThreshold !== undefined && !safeInteger(lowStockThreshold)) {
    throw new ApiError(400, 'Invalid low stock threshold.');
  }

  let targetCreatorId = req.creatorId;
  if (isAdminRole(req.creatorRole)) {
    if (!validObjectId(creatorId)) {
      throw new ApiError(400, 'Admin must provide a valid creatorId.');
    }
    targetCreatorId = creatorId;
  }

  return {
    targetCreatorId,
    doc: {
      name: name.trim(),
      sku: cleanSku,
      imageUrl: imageUrl || '',
      images: images || [],
      category: category.trim(),
      subcategory: subcategory || '',
      price,
      stock,
      description: description || '',
      variants: variants || [],
      brand: brand || '',
      tags: tags || [],
      weight: weight || 0,
      lowStockThreshold: lowStockThreshold ?? 3
    }
  };
}

function applyProductIdentityAndPricingFields(body, updates) {
  if (body.name !== undefined) {
    if (
      typeof body.name !== 'string' ||
      body.name.trim().length < 2 ||
      body.name.trim().length > 100
    ) {
      throw new ApiError(400, 'Invalid product name.');
    }
    updates.name = body.name.trim();
  }

  if (body.sku !== undefined) {
    if (typeof body.sku !== 'string') {
      throw new ApiError(400, 'Invalid SKU format.');
    }
    const cleanSku = body.sku.trim().toUpperCase();
    if (!/^[A-Z0-9_-]{2,50}$/.test(cleanSku)) {
      throw new ApiError(400, 'Invalid SKU format.');
    }
    updates.sku = cleanSku;
  }

  if (body.category !== undefined) {
    if (
      typeof body.category !== 'string' ||
      !body.category.trim() ||
      body.category.trim().length > 80
    ) {
      throw new ApiError(400, 'Invalid product category.');
    }
    updates.category = body.category.trim();
  }

  if (body.subcategory !== undefined) {
    if (typeof body.subcategory !== 'string' || body.subcategory.trim().length > 80) {
      throw new ApiError(400, 'Invalid product subcategory.');
    }
    updates.subcategory = body.subcategory.trim();
  }

  if (body.price !== undefined) {
    if (!safeInteger(body.price)) {
      throw new ApiError(400, 'Invalid product price.');
    }
    updates.price = body.price;
  }
}

function applyProductStockAndMediaFields(body, updates) {
  if (body.stock !== undefined) {
    if (!safeInteger(body.stock)) {
      throw new ApiError(400, 'Invalid product stock.');
    }
    updates.stock = body.stock;
  }

  if (body.lowStockThreshold !== undefined) {
    if (!safeInteger(body.lowStockThreshold)) {
      throw new ApiError(400, 'Invalid low stock threshold.');
    }
    updates.lowStockThreshold = body.lowStockThreshold;
  }

  if (body.imageUrl !== undefined) {
    if (!validImageUrl(body.imageUrl)) {
      throw new ApiError(400, 'Invalid image URL.');
    }
    updates.imageUrl = body.imageUrl;
  }

  if (body.images !== undefined) {
    if (
      !Array.isArray(body.images) ||
      body.images.length > 10 ||
      !body.images.every(validImageUrl)
    ) {
      throw new ApiError(400, 'Invalid images list.');
    }
    updates.images = body.images;
  }

  if (body.variants !== undefined) {
    if (!Array.isArray(body.variants) || body.variants.length > 50) {
      throw new ApiError(400, 'Invalid variants list.');
    }
    updates.variants = body.variants;
  }
}

function applyProductExtraAndStatusFields(body, updates) {
  if (body.description !== undefined) {
    if (typeof body.description !== 'string' || body.description.length > 2000) {
      throw new ApiError(400, 'Invalid product description.');
    }
    updates.description = body.description;
  }

  if (body.brand !== undefined) {
    if (typeof body.brand !== 'string' || body.brand.trim().length > 80) {
      throw new ApiError(400, 'Invalid product brand.');
    }
    updates.brand = body.brand.trim();
  }

  if (body.tags !== undefined) {
    if (
      !Array.isArray(body.tags) ||
      body.tags.length > 20 ||
      !body.tags.every((v) => typeof v === 'string')
    ) {
      throw new ApiError(400, 'Invalid tags list.');
    }
    updates.tags = body.tags;
  }

  if (body.weight !== undefined) {
    if (
      typeof body.weight !== 'number' ||
      !Number.isFinite(body.weight) ||
      body.weight < 0
    ) {
      throw new ApiError(400, 'Invalid product weight.');
    }
    updates.weight = body.weight;
  }

  if (body.isActive !== undefined) {
    if (typeof body.isActive !== 'boolean') {
      throw new ApiError(400, 'isActive must be a boolean.');
    }
    updates.isActive = body.isActive;
  }
}

function validateProductUpdatePayload(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new ApiError(400, 'Invalid product update payload.');
  }

  const updates = {};
  applyProductIdentityAndPricingFields(body, updates);
  applyProductStockAndMediaFields(body, updates);
  applyProductExtraAndStatusFields(body, updates);

  if (Object.keys(updates).length === 0) {
    throw new ApiError(400, 'No valid product fields provided for update.');
  }

  return updates;
}

function addItemToCreatorGroup(groupedMap, rawItem, fallbackCreatorId) {
  if (
    !rawItem ||
    !validObjectId(rawItem.productId) ||
    !safeInteger(rawItem.quantity, 1) ||
    rawItem.quantity > 1000 ||
    (rawItem.variantId && !validObjectId(rawItem.variantId))
  ) {
    throw new ApiError(400, 'Invalid cart item.');
  }

  const itemCreatorId = rawItem.creatorId || fallbackCreatorId;
  if (!itemCreatorId || !validObjectId(itemCreatorId)) {
    throw new ApiError(400, 'Each cart item requires a valid creatorId.');
  }

  const key = String(itemCreatorId);
  if (!groupedMap.has(key)) {
    groupedMap.set(key, { creatorId: itemCreatorId, items: [] });
  }
  groupedMap.get(key).items.push({
    productId: rawItem.productId,
    variantId: rawItem.variantId || null,
    quantity: rawItem.quantity
  });
}

function validateAndGroupCheckoutItems(items, fallbackCreatorId) {
  if (!Array.isArray(items) || items.length === 0 || items.length > 50) {
    throw new ApiError(400, 'Invalid checkout items.');
  }

  const groupedMap = new Map();
  for (const rawItem of items) {
    addItemToCreatorGroup(groupedMap, rawItem, fallbackCreatorId);
  }

  if (groupedMap.size > 20) {
    throw new ApiError(400, 'Too many distinct sellers in a single checkout.');
  }

  return Array.from(groupedMap.values());
}

function calculateChildOrderFinancialsMinor(
  subtotalMinor,
  discountAmountMinor = 0,
  deliveryChargesMinor = DELIVERY_CHARGES_MINOR,
  commissionBps = COMMISSION_BPS,
  platformSubsidyMinor = 0
) {
  if (!Number.isSafeInteger(subtotalMinor) || subtotalMinor < 0) {
    throw new ApiError(400, 'Invalid order subtotal.');
  }
  if (
    !Number.isSafeInteger(discountAmountMinor) ||
    discountAmountMinor < 0 ||
    discountAmountMinor > subtotalMinor
  ) {
    throw new ApiError(400, 'Invalid order discount amount.');
  }
  if (!Number.isSafeInteger(platformSubsidyMinor) || platformSubsidyMinor < 0) {
    throw new ApiError(400, 'Invalid platform subsidy amount.');
  }

  const discountedSubtotal = subtotalMinor - discountAmountMinor;
  const totalAmount = discountedSubtotal + deliveryChargesMinor;
  const distributableAmount = totalAmount + platformSubsidyMinor;

  const rawCommission = Math.round((discountedSubtotal * commissionBps) / 10000);
  const platformCommission = Math.max(0, Math.min(rawCommission, distributableAmount));
  const creatorEarnings = Math.max(0, distributableAmount - platformCommission);

  if (
    !Number.isSafeInteger(platformCommission) ||
    !Number.isSafeInteger(creatorEarnings) ||
    !Number.isSafeInteger(totalAmount) ||
    platformCommission + creatorEarnings > distributableAmount
  ) {
    throw new ApiError(400, 'Order financial calculation invariant violated.');
  }

  return {
    subtotal: subtotalMinor,
    deliveryCharges: deliveryChargesMinor,
    discountAmount: discountAmountMinor,
    platformSubsidy: platformSubsidyMinor,
    platformCommission,
    creatorEarnings,
    totalAmount
  };
}

async function resolveCouponRecord(cleanCode, session = null) {
  if (Coupon) {
    const query = Coupon.findOne({ code: cleanCode });
    if (session) {
      query.session(session);
    } else {
      query.lean();
    }
    const dbCoupon = await query;
    if (dbCoupon) {
      return { source: 'DATABASE', coupon: dbCoupon };
    }
  }
  if (BUILTIN_PROMO_COUPONS[cleanCode]) {
    return { source: 'BUILTIN', coupon: BUILTIN_PROMO_COUPONS[cleanCode] };
  }
  return null;
}

function evaluateCouponDiscountMinor(coupon, subtotalMinor, creatorId = null) {
  if (!coupon || coupon.isActive === false) {
    throw new ApiError(400, 'Coupon is inactive or invalid.');
  }
  if (coupon.expiresAt && new Date(coupon.expiresAt) <= new Date()) {
    throw new ApiError(400, 'Coupon has expired.');
  }
  if (
    coupon.creatorId &&
    creatorId &&
    String(coupon.creatorId) !== String(creatorId)
  ) {
    throw new ApiError(400, 'Coupon is not valid for this store.');
  }
  if (coupon.creatorId && !creatorId) {
    throw new ApiError(400, 'Specify creatorId for store-specific coupon.');
  }
  const minSubtotal = Number(coupon.minSubtotal) || 0;
  if (subtotalMinor < minSubtotal) {
    throw new ApiError(
      400,
      `Minimum order subtotal of ${minSubtotal} minor units is required for this coupon.`
    );
  }

  const normalizedType = String(coupon.discountType || '').toLowerCase();
  let rawDiscount = 0;

  if (normalizedType === 'percentage' || normalizedType === 'bps') {
    const bps = Number(coupon.discountValue) || 0;
    if (bps <= 0 || bps > 10000) {
      throw new ApiError(400, 'Invalid percentage basis points coupon configuration.');
    }
    rawDiscount = Math.round((subtotalMinor * bps) / 10000);
  } else if (normalizedType === 'fixed') {
    rawDiscount = Number(coupon.discountValue) || 0;
  } else {
    throw new ApiError(400, 'Unsupported coupon discount type.');
  }

  if (
    Number.isSafeInteger(coupon.maxDiscountAmount) &&
    coupon.maxDiscountAmount > 0
  ) {
    rawDiscount = Math.min(rawDiscount, coupon.maxDiscountAmount);
  }

  const discountAmount = Math.max(
    0,
    Math.min(subtotalMinor, Math.round(rawDiscount))
  );
  const discountedSubtotal = subtotalMinor - discountAmount;

  return {
    subtotal: subtotalMinor,
    discountAmount,
    discountedSubtotal
  };
}

function resolveEffectiveSubscription(creatorDoc, now = new Date()) {
  const sub = creatorDoc?.subscription || {};
  const rawCode = VALID_PLAN_CODES.includes(sub.planCode) ? sub.planCode : 'FREE';
  const expiresAt = sub.expiresAt ? new Date(sub.expiresAt) : null;
  const isPaidPlan = rawCode !== 'FREE';
  const isExpired =
    isPaidPlan &&
    (!expiresAt || Number.isNaN(expiresAt.getTime()) || expiresAt <= now);

  const effectivePlanCode = isExpired ? 'FREE' : rawCode;
  const effectivePlan = SUBSCRIPTION_PLANS[effectivePlanCode];
  const effectiveStatus = isExpired ? 'EXPIRED' : sub.status || 'ACTIVE';

  return {
    configuredPlanCode: rawCode,
    effectivePlanCode,
    effectiveStatus,
    plan: effectivePlan,
    startedAt: sub.startedAt || null,
    expiresAt: isPaidPlan ? expiresAt : null,
    isExpired
  };
}

function hasSubscriptionPaymentReference(creatorDoc, paymentRef) {
  if (!paymentRef) return false;
  if (creatorDoc?.subscription?.lastPaymentIntentId === paymentRef) {
    return true;
  }
  const history = Array.isArray(creatorDoc?.subscription?.billingHistory)
    ? creatorDoc.subscription.billingHistory
    : [];
  return history.some((entry) => entry && entry.paymentReference === paymentRef);
}

function recordPendingSubscriptionReference(
  creatorDoc,
  { planCode, amount, paymentMethod, paymentReference, now = new Date() }
) {
  const plan = SUBSCRIPTION_PLANS[planCode];
  const existingSub =
    creatorDoc.subscription && typeof creatorDoc.subscription.toObject === 'function'
      ? creatorDoc.subscription.toObject()
      : { ...(creatorDoc.subscription || {}) };

  const history = Array.isArray(existingSub.billingHistory)
    ? [...existingSub.billingHistory]
    : [];

  if (paymentReference) {
    const existingIdx = history.findIndex(
      (entry) => entry && entry.paymentReference === paymentReference
    );
    const pendingEntry = {
      planCode: plan ? plan.code : planCode,
      amount: plan ? plan.price : amount || 0,
      paymentMethod: paymentMethod || 'UNKNOWN',
      paymentReference,
      status: 'PROCESSING',
      recordedAt: now
    };
    if (existingIdx >= 0) {
      history[existingIdx] = { ...history[existingIdx], ...pendingEntry };
    } else {
      history.push(pendingEntry);
    }
  }

  creatorDoc.subscription = {
    ...existingSub,
    pendingPlanCode: plan ? plan.code : planCode,
    pendingPaymentReference:
      paymentReference || existingSub.pendingPaymentReference || '',
    pendingPaymentMethod:
      paymentMethod || existingSub.pendingPaymentMethod || '',
    pendingUpdatedAt: now,
    billingHistory: history.slice(-50)
  };

  return creatorDoc.subscription;
}

function activateSubscriptionOnCreator(
  creatorDoc,
  planCode,
  paymentRef = '',
  paymentMethod = '',
  now = new Date()
) {
  const plan = SUBSCRIPTION_PLANS[planCode];
  if (!plan) {
    throw new ApiError(400, 'Invalid subscription plan.');
  }

  const currentExpires = creatorDoc.subscription?.expiresAt
    ? new Date(creatorDoc.subscription.expiresAt)
    : null;
  const baseDate =
    plan.durationDays > 0 &&
    currentExpires &&
    !Number.isNaN(currentExpires.getTime()) &&
    currentExpires > now
      ? currentExpires
      : now;

  const newExpiresAt =
    plan.durationDays > 0
      ? new Date(baseDate.getTime() + plan.durationDays * 24 * 60 * 60 * 1000)
      : null;

  const history = Array.isArray(creatorDoc.subscription?.billingHistory)
    ? [...creatorDoc.subscription.billingHistory]
    : [];

  if (paymentRef) {
    const existingIdx = history.findIndex(
      (entry) => entry && entry.paymentReference === paymentRef
    );
    const completedEntry = {
      planCode: plan.code,
      amount: plan.price,
      paymentMethod: paymentMethod || 'SYSTEM',
      paymentReference: paymentRef,
      status: 'PAID',
      activatedAt: now,
      expiresAt: newExpiresAt
    };
    if (existingIdx >= 0) {
      history[existingIdx] = { ...history[existingIdx], ...completedEntry };
    } else {
      history.push(completedEntry);
    }
  }

  creatorDoc.subscription = {
    planCode: plan.code,
    status: 'ACTIVE',
    startedAt: creatorDoc.subscription?.startedAt || now,
    renewedAt: now,
    expiresAt: newExpiresAt,
    lastPaymentIntentId:
      paymentRef || creatorDoc.subscription?.lastPaymentIntentId || '',
    lastPaymentMethod:
      paymentMethod || creatorDoc.subscription?.lastPaymentMethod || '',
    pendingPlanCode: '',
    pendingPaymentReference: '',
    pendingPaymentMethod: '',
    pendingUpdatedAt: null,
    billingHistory: history.slice(-50)
  };

  return creatorDoc.subscription;
}

async function assertProductQuotaAvailable(session, creatorDoc) {
  const resolved = resolveEffectiveSubscription(creatorDoc);
  const currentCount = await Product.countDocuments({
    tenantId: normalizeTenantId(creatorDoc.tenantId),
    creatorId: creatorDoc._id,
    isDeleted: false
  }).session(session);
  if (currentCount >= resolved.plan.maxProducts) {
    throw new ApiError(
      403,
      `Product limit reached (${currentCount}/${resolved.plan.maxProducts}) for ${resolved.effectivePlanCode} plan. Upgrade subscription to add more products.`
    );
  }
  return { resolved, currentCount };
}

function shouldCapProductsForCreatorSubscription(resolvedSub) {
  return (
    EXPIRED_PLAN_STOREFRONT_MODE === 'QUOTA_CAPPED' &&
    resolvedSub.effectivePlanCode === 'FREE'
  );
}

async function fetchVisibleProductsForCreator(
  creatorDoc,
  baseFilter,
  { page, limit, skip }
) {
  const resolvedSub = resolveEffectiveSubscription(creatorDoc);
  const capByQuota = shouldCapProductsForCreatorSubscription(resolvedSub);
  const scopedFilter = {
    ...baseFilter,
    tenantId: normalizeTenantId(creatorDoc.tenantId),
    creatorId: creatorDoc._id,
    isDeleted: false
  };

  if (!capByQuota) {
    const [products, totalProducts] = await Promise.all([
      Product.find(scopedFilter)
        .select('-__v')
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      Product.countDocuments(scopedFilter)
    ]);
    return {
      products,
      totalProducts,
      quotaCapApplied: false,
      visibleQuotaLimit: null
    };
  }

  const quotaLimit = Math.max(0, resolvedSub.plan.maxProducts);
  const allowedProducts = await Product.find(scopedFilter)
    .select('-__v')
    .sort({ createdAt: -1 })
    .limit(quotaLimit)
    .lean();

  const totalProducts = allowedProducts.length;
  const paginatedProducts = allowedProducts.slice(skip, skip + limit);

  return {
    products: paginatedProducts,
    totalProducts,
    quotaCapApplied: true,
    visibleQuotaLimit: quotaLimit
  };
}

function normalizeAuditTargetModel(targetModel, targetId, extraDetails) {
  if (AUDIT_ALLOWED_TARGET_MODELS.includes(targetModel)) {
    return { schemaTargetModel: targetModel, schemaTargetId: targetId || null };
  }
  if (targetModel && targetId) {
    extraDetails.originalTargetModel = String(targetModel);
    extraDetails.originalTargetId = String(targetId);
  }
  return { schemaTargetModel: 'System', schemaTargetId: null };
}

function resolveActorContext(actorId, req, metadata = {}) {
  let actorRole = metadata.actorRole;
  let actorModel = metadata.actorModel;

  if (!actorRole) {
    if (req?.creatorRole) {
      actorRole = req.creatorRole;
    } else if (req?.customerId) {
      actorRole = 'Customer';
    } else if (!actorId) {
      actorRole = 'System';
    } else {
      actorRole = 'Creator';
    }
  }

  if (actorRole === 'System' && !actorId) {
    return {
      tenantId: normalizeTenantId(metadata.tenantId || req?.creator?.tenantId || req?.customer?.tenantId),
      actorId: null,
      actorRole: 'System',
      actorModel: undefined,
      creatorId: metadata.creatorId || null,
      rawMeta: metadata
    };
  }

  if (!actorModel) {
    actorModel = actorRole === 'Customer' ? 'Customer' : 'Creator';
  }

  const creatorId =
    metadata.creatorId !== undefined
      ? metadata.creatorId
      : actorModel === 'Creator' && isCreatorRole(actorRole)
        ? actorId
        : null;

  return {
    tenantId: normalizeTenantId(metadata.tenantId || req?.creator?.tenantId || req?.customer?.tenantId),
    actorId: actorId || null,
    actorRole,
    actorModel,
    creatorId,
    rawMeta: metadata
  };
}

function extractRequestAuditContext(req, metadata = {}) {
  const reqIdHeader = req?.headers?.['x-request-id'];
  const platformHeader = req?.headers?.['x-client-platform'];
  const appVersionHeader = req?.headers?.['x-app-version'];
  const deviceIdHeader = req?.headers?.['x-device-id'];

  return {
    requestId:
      metadata.context?.requestId ||
      (typeof reqIdHeader === 'string' ? reqIdHeader.slice(0, 100) : ''),
    route: metadata.context?.route || req?.originalUrl || req?.path || '',
    method: metadata.context?.method || req?.method || '',
    client: {
      platform:
        metadata.context?.client?.platform ||
        (typeof platformHeader === 'string' ? platformHeader.slice(0, 50) : ''),
      appVersion:
        metadata.context?.client?.appVersion ||
        (typeof appVersionHeader === 'string' ? appVersionHeader.slice(0, 50) : ''),
      deviceId:
        metadata.context?.client?.deviceId ||
        (typeof deviceIdHeader === 'string' ? deviceIdHeader.slice(0, 100) : '')
    }
  };
}

function buildAuditMetadata(req, metadata = {}) {
  const details = { ...(metadata.extra?.details || {}) };
  const reservedKeys = new Set([
    'tenantId',
    'actorRole',
    'actorModel',
    'creatorId',
    'reason',
    'changes',
    'context',
    'extra',
    'retention'
  ]);

  for (const [k, v] of Object.entries(metadata)) {
    if (!reservedKeys.has(k)) {
      details[k] = v;
    }
  }

  const sanitizedDetails = sanitizeSensitiveData(details);
  const sanitizedChanges = sanitizeSensitiveData(
    metadata.changes || { before: null, after: null, fields: [] }
  );

  const reason =
    typeof metadata.reason === 'string'
      ? metadata.reason.slice(0, 300)
      : typeof sanitizedDetails.cancellationReason === 'string'
        ? sanitizedDetails.cancellationReason.slice(0, 300)
        : '';

  return {
    reason,
    changes: sanitizedChanges,
    context: extractRequestAuditContext(req, metadata),
    extra: {
      tags: Array.isArray(metadata.extra?.tags)
        ? metadata.extra.tags.slice(0, 20)
        : [],
      details: sanitizedDetails
    },
    retention: metadata.retention || { category: 'standard', archiveAfterDays: 365 }
  };
}

function buildAuditPayload(actorId, action, targetModel, targetId, req, metadata = {}) {
  const ctx = resolveActorContext(actorId, req, metadata);
  const builtMeta = buildAuditMetadata(req, ctx.rawMeta);
  const { schemaTargetModel, schemaTargetId } = normalizeAuditTargetModel(
    targetModel,
    targetId,
    builtMeta.extra.details
  );
  const uaHeader = req?.headers?.['user-agent'];

  const payload = {
    tenantId: ctx.tenantId,
    creatorId: ctx.creatorId || null,
    actorId: ctx.actorId,
    actorRole: ctx.actorRole,
    action,
    targetModel: schemaTargetModel,
    targetId: schemaTargetId,
    ipAddress: req?.ip || '',
    userAgent: typeof uaHeader === 'string' ? uaHeader.slice(0, 300) : '',
    metadata: builtMeta
  };

  if (ctx.actorModel) {
    payload.actorModel = ctx.actorModel;
  }

  return payload;
}

async function writeAudit(session, actorId, action, targetModel, targetId, req, metadata = {}) {
  const entry = buildAuditPayload(actorId, action, targetModel, targetId, req, metadata);
  if (session) {
    await AuditLog.create([entry], { session });
  } else {
    await AuditLog.create(entry);
  }
}

function applyAuditIdentityFilters(query, filter) {
  if (query.tenantId !== undefined && query.tenantId !== '') {
    filter.tenantId = normalizeTenantId(query.tenantId);
  }

  if (query.creatorId !== undefined && query.creatorId !== '') {
    if (!validObjectId(query.creatorId)) {
      throw new ApiError(400, 'Invalid creatorId filter.');
    }
    filter.creatorId = new mongoose.Types.ObjectId(query.creatorId);
  }

  if (query.actorId !== undefined && query.actorId !== '') {
    if (!validObjectId(query.actorId)) {
      throw new ApiError(400, 'Invalid actorId filter.');
    }
    filter.actorId = new mongoose.Types.ObjectId(query.actorId);
  }

  if (query.targetId !== undefined && query.targetId !== '') {
    if (!validObjectId(query.targetId)) {
      throw new ApiError(400, 'Invalid targetId filter.');
    }
    filter.targetId = new mongoose.Types.ObjectId(query.targetId);
  }
}

function applyAuditActionAndTagFilters(query, filter) {
  if (query.actorRole !== undefined && query.actorRole !== '') {
    if (
      typeof query.actorRole !== 'string' ||
      !AUDIT_ALLOWED_ACTOR_ROLES.includes(query.actorRole)
    ) {
      throw new ApiError(400, 'Invalid actorRole filter.');
    }
    filter.actorRole = query.actorRole;
  }

  if (query.targetModel !== undefined && query.targetModel !== '') {
    if (
      typeof query.targetModel !== 'string' ||
      !AUDIT_ALLOWED_TARGET_MODELS.includes(query.targetModel)
    ) {
      throw new ApiError(400, 'Invalid targetModel filter.');
    }
    filter.targetModel = query.targetModel;
  }

  if (typeof query.action === 'string' && query.action.trim()) {
    const cleanAction = query.action.trim().toUpperCase().slice(0, 100);
    if (!/^[A-Z0-9_.-]+$/.test(cleanAction)) {
      throw new ApiError(400, 'Invalid action filter format.');
    }
    filter.action = new RegExp(`^${escapeRegex(cleanAction)}`);
  }

  if (typeof query.tag === 'string' && query.tag.trim()) {
    const cleanTag = query.tag.trim().toLowerCase().slice(0, 50);
    if (!/^[a-z0-9_.:-]+$/.test(cleanTag)) {
      throw new ApiError(400, 'Invalid tag filter format.');
    }
    filter['metadata.extra.tags'] = cleanTag;
  }
}

function applyAuditDateRangeFilter(query, filter) {
  const { startDate, endDate } = query;
  if (!startDate && !endDate) return;

  if (
    (startDate && !validDateString(startDate)) ||
    (endDate && !validDateString(endDate))
  ) {
    throw new ApiError(400, 'Dates must be valid YYYY-MM-DD dates.');
  }

  const start = startDate ? new Date(`${startDate}T00:00:00.000Z`) : new Date(0);
  const end = endDate ? new Date(`${endDate}T23:59:59.999Z`) : new Date();
  if (start > end) {
    throw new ApiError(400, 'Invalid date range.');
  }

  filter.createdAt = { $gte: start, $lte: end };
}

function buildAuditLogQueryFilter(query = {}) {
  const filter = {};
  applyAuditIdentityFilters(query, filter);
  applyAuditActionAndTagFilters(query, filter);
  applyAuditDateRangeFilter(query, filter);
  return filter;
}

async function claimWebhookEventIdempotency(provider, eventId, payloadSnapshot = null) {
  if (!eventId || typeof eventId !== 'string' || !eventId.trim()) {
    return { alreadyProcessed: false, key: '' };
  }
  const cleanId = eventId.trim().slice(0, 160);
  const key = `${provider}:${cleanId}`;

  if (processedWebhookEventsMemory.has(key)) {
    return { alreadyProcessed: true, key };
  }
  processedWebhookEventsMemory.set(key, {
    status: 'PROCESSING',
    timestamp: Date.now(),
    payload: sanitizeSensitiveData(payloadSnapshot)
  });
  if (processedWebhookEventsMemory.size > 10000) {
    const oldestKey = processedWebhookEventsMemory.keys().next().value;
    processedWebhookEventsMemory.delete(oldestKey);
  }
  return { alreadyProcessed: false, key };
}

async function markWebhookEventCompleted(provider, eventId) {
  if (!eventId) return;
  const cleanId = eventId.trim().slice(0, 160);
  const key = `${provider}:${cleanId}`;
  const current = processedWebhookEventsMemory.get(key);
  if (current) {
    processedWebhookEventsMemory.set(key, {
      ...current,
      status: 'PROCESSED',
      timestamp: Date.now()
    });
  }
}

async function releaseWebhookEventIdempotency(provider, eventId) {
  if (!eventId || typeof eventId !== 'string' || !eventId.trim()) {
    return;
  }
  const cleanId = eventId.trim().slice(0, 160);
  const key = `${provider}:${cleanId}`;
  processedWebhookEventsMemory.delete(key);
}

function verifyStripeWebhookSignature(rawBodyBuffer, sigHeader, secret) {
  const parts = sigHeader.split(',').reduce((acc, item) => {
    const [k, v] = item.trim().split('=');
    if (k && v) {
      acc[k] = acc[k] ? [...acc[k], v] : [v];
    }
    return acc;
  }, {});

  const timestamp = parts.t?.[0];
  const signatures = parts.v1 || [];
  if (!timestamp || !/^\d+$/.test(timestamp) || signatures.length === 0) {
    throw new ApiError(400, 'Malformed Stripe signature.');
  }

  const ageSeconds = Math.floor(Date.now() / 1000) - Number(timestamp);
  if (Math.abs(ageSeconds) > STRIPE_WEBHOOK_TOLERANCE_SEC) {
    throw new ApiError(400, 'Stripe webhook timestamp outside tolerance window.');
  }

  const signedPayload = `${timestamp}.${rawBodyBuffer.toString('utf8')}`;
  const expectedHex = crypto
    .createHmac('sha256', secret)
    .update(signedPayload, 'utf8')
    .digest('hex');

  const matched = signatures.some(
    (sig) =>
      /^[0-9a-fA-F]+$/.test(sig) &&
      timingSafeEqualStrings(sig.toLowerCase(), expectedHex.toLowerCase())
  );

  if (!matched) {
    throw new ApiError(401, 'Invalid Stripe webhook signature.');
  }
}

async function createStripePaymentIntent({
  amountMinor,
  currency,
  metadata = {},
  idempotencyKey
}) {
  if (!STRIPE_SECRET_KEY) {
    throw new ApiError(503, 'Stripe payment gateway is not configured.');
  }

  const gatewayAmount = computeGatewayMinorAmount(
    amountMinor,
    STRIPE_AMOUNT_MULTIPLIER
  );

  const formBody = new URLSearchParams();
  formBody.append('amount', String(gatewayAmount));
  formBody.append('currency', currency);
  for (const [key, val] of Object.entries(metadata)) {
    if (val !== undefined && val !== null) {
      formBody.append(`metadata[${key}]`, String(val));
    }
  }
  formBody.append('automatic_payment_methods[enabled]', 'true');

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 15000);

  try {
    const response = await fetch(STRIPE_PAYMENT_INTENTS_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${STRIPE_SECRET_KEY}`,
        'Content-Type': 'application/x-www-form-urlencoded',
        'Idempotency-Key': idempotencyKey
      },
      body: formBody.toString(),
      signal: controller.signal
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new ApiError(
        502,
        data.error?.message || 'Stripe PaymentIntent creation failed.'
      );
    }
    return data;
  } catch (err) {
    if (err instanceof ApiError) throw err;
    throw new ApiError(
      502,
      err.name === 'AbortError'
        ? 'Stripe gateway timed out.'
        : 'Stripe gateway unreachable.'
    );
  } finally {
    clearTimeout(timeoutId);
  }
}

async function createStripeRefund({
  paymentIntentId,
  amountMinor,
  reason,
  metadata = {},
  idempotencyKey
}) {
  if (!STRIPE_SECRET_KEY) {
    throw new ApiError(503, 'Stripe payment gateway is not configured.');
  }

  const formBody = new URLSearchParams();
  formBody.append('payment_intent', paymentIntentId);
  if (Number.isSafeInteger(amountMinor) && amountMinor > 0) {
    const gatewayRefundAmount = computeGatewayMinorAmount(
      amountMinor,
      STRIPE_AMOUNT_MULTIPLIER
    );
    formBody.append('amount', String(gatewayRefundAmount));
  }
  formBody.append('reason', 'requested_by_customer');
  if (reason) {
    formBody.append('metadata[refundReason]', reason.slice(0, 200));
  }
  for (const [key, val] of Object.entries(metadata)) {
    if (val !== undefined && val !== null) {
      formBody.append(`metadata[${key}]`, String(val));
    }
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 15000);

  try {
    const response = await fetch(STRIPE_REFUNDS_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${STRIPE_SECRET_KEY}`,
        'Content-Type': 'application/x-www-form-urlencoded',
        'Idempotency-Key': idempotencyKey
      },
      body: formBody.toString(),
      signal: controller.signal
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new ApiError(502, data.error?.message || 'Stripe refund failed.');
    }
    return data;
  } catch (err) {
    if (err instanceof ApiError) throw err;
    throw new ApiError(
      502,
      err.name === 'AbortError'
        ? 'Stripe refund timed out.'
        : 'Stripe refund gateway unreachable.'
    );
  } finally {
    clearTimeout(timeoutId);
  }
}

function formatGatewayTimestamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

function signJazzCashPayload(paramsObject, integritySalt) {
  if (!integritySalt || typeof integritySalt !== 'string') {
    throw new ApiError(503, 'JazzCash integrity salt is not configured.');
  }
  const sortedKeys = Object.keys(paramsObject)
    .filter(
      (k) =>
        k.startsWith('pp_') &&
        k !== 'pp_SecureHash' &&
        paramsObject[k] !== '' &&
        paramsObject[k] !== undefined &&
        paramsObject[k] !== null
    )
    .sort();
  const payloadString = [
    integritySalt,
    ...sortedKeys.map((k) => String(paramsObject[k]))
  ].join('&');
  return crypto
    .createHmac('sha256', integritySalt)
    .update(payloadString, 'utf8')
    .digest('hex')
    .toUpperCase();
}

function validateJazzCashResponseIntegrity(responseData, expectedAmountUnit) {
  if (!responseData || typeof responseData !== 'object') {
    throw new ApiError(502, 'Malformed JazzCash gateway response.');
  }

  if (JAZZCASH_VERIFY_RESPONSE_HASH) {
    if (!responseData.pp_SecureHash) {
      throw new ApiError(502, 'JazzCash response missing pp_SecureHash.');
    }
    const computedHash = signJazzCashPayload(
      responseData,
      JAZZCASH_INTEGRITY_SALT
    );
    const receivedHash = String(responseData.pp_SecureHash).toUpperCase();
    if (!timingSafeEqualStrings(receivedHash, computedHash)) {
      throw new ApiError(502, 'JazzCash response signature mismatch.');
    }
  }

  if (
    JAZZCASH_VERIFY_RESPONSE_AMOUNT &&
    responseData.pp_Amount !== undefined &&
    responseData.pp_Amount !== ''
  ) {
    const normalizedReturnedAmount = String(responseData.pp_Amount).trim();
    if (normalizedReturnedAmount !== String(expectedAmountUnit)) {
      throw new ApiError(
        502,
        `JazzCash response amount (${normalizedReturnedAmount}) does not match charged amount (${expectedAmountUnit}).`
      );
    }
  }
}

async function chargeJazzCashMWallet({
  amountUnit,
  txnRefNo,
  billRefNo,
  description,
  mobileNumber,
  cnicLast6
}) {
  if (
    !JAZZCASH_MERCHANT_ID ||
    !JAZZCASH_PASSWORD ||
    !JAZZCASH_INTEGRITY_SALT ||
    !JAZZCASH_RETURN_URL
  ) {
    throw new ApiError(503, 'JazzCash gateway credentials are not configured.');
  }

  if (!Number.isSafeInteger(amountUnit) || amountUnit <= 0) {
    throw new ApiError(400, 'Invalid JazzCash transaction amount.');
  }

  const now = new Date();
  const expiryDate = new Date(now.getTime() + 24 * 60 * 60 * 1000);

  const payload = {
    pp_Version: '2.0',
    pp_TxnType: 'MWALLET',
    pp_Language: 'EN',
    pp_MerchantID: JAZZCASH_MERCHANT_ID,
    pp_Password: JAZZCASH_PASSWORD,
    pp_TxnRefNo: txnRefNo,
    pp_Amount: String(amountUnit),
    pp_TxnCurrency: 'PKR',
    pp_TxnDateTime: formatGatewayTimestamp(now),
    pp_BillReference: billRefNo,
    pp_Description: description.slice(0, 100),
    pp_TxnExpiryDateTime: formatGatewayTimestamp(expiryDate),
    pp_ReturnURL: JAZZCASH_RETURN_URL,
    pp_MobileNumber: mobileNumber,
    pp_CNIC: cnicLast6
  };

  payload.pp_SecureHash = signJazzCashPayload(payload, JAZZCASH_INTEGRITY_SALT);

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 15000);

  try {
    const response = await fetch(JAZZCASH_MWALLET_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: controller.signal
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new ApiError(
        502,
        data.pp_ResponseMessage || 'JazzCash gateway request failed.'
      );
    }
    validateJazzCashResponseIntegrity(data, amountUnit);
    return data;
  } catch (err) {
    if (err instanceof ApiError) throw err;
    throw new ApiError(
      502,
      err.name === 'AbortError'
        ? 'JazzCash gateway timed out.'
        : 'JazzCash gateway unreachable.'
    );
  } finally {
    clearTimeout(timeoutId);
  }
}

async function refundJazzCashTransaction({
  originalTxnRefNo,
  refundAmountMinor,
  refundTxnRefNo,
  reason
}) {
  const amountUnit = computeGatewayMinorAmount(
    refundAmountMinor,
    JAZZCASH_AMOUNT_MULTIPLIER
  );

  if (!JAZZCASH_REFUND_URL) {
    return {
      gatewayExecuted: false,
      requiresManualSettlement: true,
      refundReference: refundTxnRefNo
    };
  }

  if (
    !JAZZCASH_MERCHANT_ID ||
    !JAZZCASH_PASSWORD ||
    !JAZZCASH_INTEGRITY_SALT
  ) {
    throw new ApiError(503, 'JazzCash refund gateway credentials are missing.');
  }

  const payload = {
    pp_Version: '2.0',
    pp_TxnType: 'REFUND',
    pp_Language: 'EN',
    pp_MerchantID: JAZZCASH_MERCHANT_ID,
    pp_Password: JAZZCASH_PASSWORD,
    pp_TxnRefNo: refundTxnRefNo,
    pp_OriginalTxnRefNo: originalTxnRefNo,
    pp_Amount: String(amountUnit),
    pp_TxnCurrency: 'PKR',
    pp_TxnDateTime: formatGatewayTimestamp(new Date()),
    pp_Description: (reason || 'Order refund').slice(0, 100)
  };
  payload.pp_SecureHash = signJazzCashPayload(payload, JAZZCASH_INTEGRITY_SALT);

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 15000);

  try {
    const response = await fetch(JAZZCASH_REFUND_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: controller.signal
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new ApiError(
        502,
        data.pp_ResponseMessage || 'JazzCash refund gateway request failed.'
      );
    }
    validateJazzCashResponseIntegrity(data, amountUnit);
    if (data.pp_ResponseCode !== '000') {
      throw new ApiError(
        502,
        `JazzCash refund declined: ${data.pp_ResponseMessage || data.pp_ResponseCode || 'Failed'}`
      );
    }
    return {
      gatewayExecuted: true,
      requiresManualSettlement: false,
      refundReference:
        data.pp_RetrievalReferenceNo || data.pp_TxnRefNo || refundTxnRefNo
    };
  } catch (err) {
    if (err instanceof ApiError) throw err;
    throw new ApiError(
      502,
      err.name === 'AbortError'
        ? 'JazzCash refund gateway timed out.'
        : 'JazzCash refund gateway unreachable.'
    );
  } finally {
    clearTimeout(timeoutId);
  }
}

function signEasyPaisaPayload(paramsObject, hashKey) {
  if (!hashKey || typeof hashKey !== 'string') {
    throw new ApiError(503, 'EasyPaisa hash key is not configured.');
  }
  const sortedKeys = Object.keys(paramsObject)
    .filter(
      (k) =>
        k !== 'merchantHashedReq' &&
        paramsObject[k] !== '' &&
        paramsObject[k] !== undefined &&
        paramsObject[k] !== null
    )
    .sort();
  const canonical = sortedKeys
    .map((k) => `${k}=${String(paramsObject[k])}`)
    .join('&');
  return crypto
    .createHmac('sha256', hashKey)
    .update(canonical, 'utf8')
    .digest('hex')
    .toUpperCase();
}

function validateEasyPaisaResponseIntegrity(responseData, expectedAmountUnit) {
  if (!responseData || typeof responseData !== 'object') {
    throw new ApiError(502, 'Malformed EasyPaisa gateway response.');
  }

  if (EASYPAISA_VERIFY_RESPONSE_HASH) {
    if (!responseData.responseHash) {
      throw new ApiError(502, 'EasyPaisa response missing responseHash.');
    }
    const unsignedCopy = { ...responseData };
    delete unsignedCopy.responseHash;
    const computedHash = signEasyPaisaPayload(unsignedCopy, EASYPAISA_HASH_KEY);
    const receivedHash = String(responseData.responseHash).toUpperCase();
    if (!timingSafeEqualStrings(receivedHash, computedHash)) {
      throw new ApiError(502, 'EasyPaisa response signature mismatch.');
    }
  }

  if (
    EASYPAISA_VERIFY_RESPONSE_AMOUNT &&
    responseData.amount !== undefined &&
    responseData.amount !== ''
  ) {
    const rawAmountStr = String(responseData.amount).trim();
    const returnedNum = Number(rawAmountStr);
    if (!Number.isFinite(returnedNum)) {
      throw new ApiError(
        502,
        `EasyPaisa response amount (${rawAmountStr}) is non-numeric.`
      );
    }
    if (Math.round(returnedNum) !== Number(expectedAmountUnit)) {
      throw new ApiError(
        502,
        `EasyPaisa response amount (${returnedNum}) does not match charged amount (${expectedAmountUnit}).`
      );
    }
  }
}

async function chargeEasyPaisaMobileAccount({
  amountMinor,
  orderRefNum,
  mobileNumber,
  email = '',
  description = 'Storefront payment'
}) {
  if (
    !EASYPAISA_STORE_ID ||
    !EASYPAISA_USERNAME ||
    !EASYPAISA_PASSWORD ||
    !EASYPAISA_HASH_KEY
  ) {
    throw new ApiError(503, 'EasyPaisa gateway credentials are not configured.');
  }

  const amountUnit = computeGatewayMinorAmount(
    amountMinor,
    EASYPAISA_AMOUNT_MULTIPLIER
  );
  const now = new Date();
  const expiry = new Date(now.getTime() + 15 * 60 * 1000);

  const payload = {
    storeId: EASYPAISA_STORE_ID,
    username: EASYPAISA_USERNAME,
    password: EASYPAISA_PASSWORD,
    orderId: orderRefNum,
    transactionAmount: String(amountUnit),
    transactionType: 'MA',
    mobileAccountNo: mobileNumber,
    emailAddress: email,
    expiryDate: formatGatewayTimestamp(expiry),
    description: description.slice(0, 120),
    currency: 'PKR'
  };

  payload.merchantHashedReq = signEasyPaisaPayload(payload, EASYPAISA_HASH_KEY);

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 15000);

  try {
    const response = await fetch(EASYPAISA_MA_PAYMENT_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: controller.signal
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new ApiError(
        502,
        data.responseDesc || data.message || 'EasyPaisa gateway request failed.'
      );
    }
    validateEasyPaisaResponseIntegrity(data, amountUnit);
    return data;
  } catch (err) {
    if (err instanceof ApiError) throw err;
    throw new ApiError(
      502,
      err.name === 'AbortError'
        ? 'EasyPaisa gateway timed out.'
        : 'EasyPaisa gateway unreachable.'
    );
  } finally {
    clearTimeout(timeoutId);
  }
}

async function refundEasyPaisaTransaction({
  originalOrderRefNum,
  refundAmountMinor,
  refundRefNum,
  reason
}) {
  const amountUnit = computeGatewayMinorAmount(
    refundAmountMinor,
    EASYPAISA_AMOUNT_MULTIPLIER
  );

  if (!EASYPAISA_REFUND_URL) {
    return {
      gatewayExecuted: false,
      requiresManualSettlement: true,
      refundReference: refundRefNum
    };
  }

  if (
    !EASYPAISA_STORE_ID ||
    !EASYPAISA_USERNAME ||
    !EASYPAISA_PASSWORD ||
    !EASYPAISA_HASH_KEY
  ) {
    throw new ApiError(503, 'EasyPaisa refund gateway credentials are missing.');
  }

  const payload = {
    storeId: EASYPAISA_STORE_ID,
    username: EASYPAISA_USERNAME,
    password: EASYPAISA_PASSWORD,
    orderId: originalOrderRefNum,
    refundOrderId: refundRefNum,
    refundAmount: String(amountUnit),
    currency: 'PKR',
    reason: (reason || 'Order refund').slice(0, 120)
  };
  payload.merchantHashedReq = signEasyPaisaPayload(payload, EASYPAISA_HASH_KEY);

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 15000);

  try {
    const response = await fetch(EASYPAISA_REFUND_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: controller.signal
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new ApiError(
        502,
        data.responseDesc || data.message || 'EasyPaisa refund failed.'
      );
    }
    validateEasyPaisaResponseIntegrity(data, amountUnit);
    const code = String(data.responseCode || '');
    if (code !== '0000' && code !== '000') {
      throw new ApiError(
        502,
        `EasyPaisa refund declined: ${data.responseDesc || code || 'Failed'}`
      );
    }
    return {
      gatewayExecuted: true,
      requiresManualSettlement: false,
      refundReference: data.transactionId || data.refundId || refundRefNum
    };
  } catch (err) {
    if (err instanceof ApiError) throw err;
    throw new ApiError(
      502,
      err.name === 'AbortError'
        ? 'EasyPaisa refund gateway timed out.'
        : 'EasyPaisa refund gateway unreachable.'
    );
  } finally {
    clearTimeout(timeoutId);
  }
}

async function executePayoutDisbursement({
  payoutId,
  creatorId,
  amountMinor,
  methodSnapshot
}) {
  if (!Number.isSafeInteger(amountMinor) || amountMinor < MIN_PAYOUT_AMOUNT_MINOR) {
    throw new ApiError(400, 'Invalid payout disbursement amount.');
  }

  if (!PAYOUT_DISBURSEMENT_URL) {
    return {
      mode: 'MANUAL_ADMIN_SETTLEMENT',
      disbursedImmediately: false
    };
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 15000);

  try {
    const response = await fetch(PAYOUT_DISBURSEMENT_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(PAYOUT_DISBURSEMENT_API_KEY
          ? { Authorization: `Bearer ${PAYOUT_DISBURSEMENT_API_KEY}` }
          : {}),
        'Idempotency-Key': `payout-disburse-${String(payoutId)}`
      },
      body: JSON.stringify({
        payoutId: String(payoutId),
        creatorId: String(creatorId),
        amount: amountMinor,
        currency: 'PKR',
        methodType: methodSnapshot.methodType,
        accountTitle: methodSnapshot.accountTitle,
        accountNumber: methodSnapshot.accountNumber,
        bankName: methodSnapshot.bankName || ''
      }),
      signal: controller.signal
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || data?.success === false) {
      throw new ApiError(
        502,
        data?.message || data?.error || 'Payout disbursement gateway failed.'
      );
    }
    return {
      mode: 'GATEWAY_API',
      disbursedImmediately: Boolean(data?.settled || data?.referenceId),
      referenceId:
        data?.referenceId ||
        data?.transactionId ||
        `DISB-${String(payoutId).slice(-8).toUpperCase()}`
    };
  } catch (err) {
    if (err instanceof ApiError) throw err;
    throw new ApiError(
      502,
      err.name === 'AbortError'
        ? 'Payout disbursement gateway timed out.'
        : 'Payout disbursement gateway unreachable.'
    );
  } finally {
    clearTimeout(timeoutId);
  }
}

// ==================================================
// PART 3: COMMERCE ENGINE & ROLE GUARD MIDDLEWARES
// ==================================================

let standaloneTransactionUnsupported = false;

function isStandaloneTransactionError(err) {
  const msg = String(err?.message || '');
  return (
    msg.includes('Transaction numbers are only allowed on a replica set member or mongos') ||
    msg.includes('Transactions are not supported')
  );
}

async function withTransaction(callback) {
  if (standaloneTransactionUnsupported) {
    return callback(null);
  }

  const session = await mongoose.startSession();
  try {
    let result;
    await session.withTransaction(async () => {
      result = await callback(session);
    });
    return result;
  } catch (err) {
    if (isStandaloneTransactionError(err)) {
      standaloneTransactionUnsupported = true;
      return callback(null);
    }
    throw err;
  } finally {
    await session.endSession();
  }
}

async function reserveOrderItemsAndComputeSubtotalMinor(session, tenantId, creatorId, items) {
  const orderItems = [];
  let subtotalMinor = 0;

  for (const item of items) {
    const product = await Product.findOne({
      _id: item.productId,
      tenantId: normalizeTenantId(tenantId),
      creatorId,
      isActive: true,
      isDeleted: false
    }).session(session);
    if (!product) {
      throw new ApiError(404, 'A product is unavailable.');
    }

    let unitPriceMinor = resolveProductUnitPriceMinor(product, null);
    let variantInfo = '';
    let variant = null;

    if (product.variants.length > 0) {
      if (!item.variantId) {
        throw new ApiError(400, 'Select a product variant.');
      }
      variant = product.variants.id(item.variantId);
      if (!variant) {
        throw new ApiError(404, 'Product variant not found.');
      }
      if (variant.stock < item.quantity) {
        throw new ApiError(400, 'Insufficient variant stock.');
      }
      unitPriceMinor = resolveProductUnitPriceMinor(product, variant);
      variantInfo = [variant.size, variant.color].filter(Boolean).join(' / ');
      variant.stock -= item.quantity;
    } else {
      if (item.variantId) {
        throw new ApiError(400, 'This product has no variants.');
      }
      if (product.stock < item.quantity) {
        throw new ApiError(400, 'Insufficient product stock.');
      }
      product.stock -= item.quantity;
    }
    await product.save(session ? { session } : undefined);

    const itemSubtotalMinor = unitPriceMinor * item.quantity;
    if (!Number.isSafeInteger(itemSubtotalMinor)) {
      throw new ApiError(400, 'Order amount is too large.');
    }
    const nextSubtotalMinor = subtotalMinor + itemSubtotalMinor;
    if (!Number.isSafeInteger(nextSubtotalMinor)) {
      throw new ApiError(400, 'Order subtotal is too large.');
    }
    subtotalMinor = nextSubtotalMinor;

    orderItems.push({
      productId: product._id,
      variantId: variant ? variant._id : null,
      name: product.name,
      variantInfo,
      priceAtPurchase: unitPriceMinor,
      quantity: item.quantity,
      itemSubtotal: itemSubtotalMinor
    });
  }

  return { orderItems, subtotalMinor };
}

async function computeGroupDiscountsMinor(creatorGroups, rawCouponCode, session = null) {
  const discountsByCreator = new Map();
  if (
    !rawCouponCode ||
    typeof rawCouponCode !== 'string' ||
    !rawCouponCode.trim()
  ) {
    return { discountsByCreator, couponRecord: null, appliedCoupon: null };
  }

  const cleanCode = rawCouponCode.trim().toUpperCase().slice(0, 40);
  const resolved = await resolveCouponRecord(cleanCode, session);
  if (!resolved) {
    throw new ApiError(404, 'Coupon not found.');
  }

  const groupSubtotals = [];
  let combinedSubtotalMinor = 0;

  for (const group of creatorGroups) {
    let subMinor = 0;
    for (const item of group.items) {
      const productQuery = Product.findOne({
        _id: item.productId,
        creatorId: group.creatorId,
        isActive: true,
        isDeleted: false
      });
      if (session) {
        productQuery.session(session);
      } else {
        productQuery.lean();
      }
      const product = await productQuery;
      if (!product) {
        throw new ApiError(404, 'A product is unavailable.');
      }
      let unitPriceMinor = resolveProductUnitPriceMinor(product, null);
      if (product.variants?.length > 0) {
        if (!item.variantId) {
          throw new ApiError(400, 'Select a product variant.');
        }
        const variant = product.variants.find(
          (v) => String(v._id) === String(item.variantId)
        );
        if (!variant) {
          throw new ApiError(404, 'Product variant not found.');
        }
        unitPriceMinor = resolveProductUnitPriceMinor(product, variant);
      }
      subMinor += unitPriceMinor * item.quantity;
    }
    groupSubtotals.push({ creatorId: String(group.creatorId), subtotal: subMinor });
    combinedSubtotalMinor += subMinor;
  }

  if (resolved.coupon.creatorId) {
    const targetCreatorStr = String(resolved.coupon.creatorId);
    const targetGroup = groupSubtotals.find(
      (g) => g.creatorId === targetCreatorStr
    );
    if (!targetGroup) {
      throw new ApiError(400, 'Coupon is not valid for the selected store(s).');
    }
    const evalRes = evaluateCouponDiscountMinor(
      resolved.coupon,
      targetGroup.subtotal,
      targetCreatorStr
    );
    discountsByCreator.set(targetCreatorStr, evalRes.discountAmount);
    return {
      discountsByCreator,
      couponRecord: resolved.coupon,
      appliedCoupon: {
        code: resolved.coupon.code,
        discountType: resolved.coupon.discountType,
        discountValue: resolved.coupon.discountValue,
        discountAmount: evalRes.discountAmount
      }
    };
  }

  const evalRes = evaluateCouponDiscountMinor(
    resolved.coupon,
    combinedSubtotalMinor,
    null
  );
  let remainingDiscount = evalRes.discountAmount;
  let actualAllocatedTotal = 0;

  for (let i = 0; i < groupSubtotals.length; i++) {
    const g = groupSubtotals[i];
    if (remainingDiscount <= 0 || combinedSubtotalMinor <= 0) {
      discountsByCreator.set(g.creatorId, 0);
      continue;
    }
    const share =
      i === groupSubtotals.length - 1
        ? Math.min(remainingDiscount, g.subtotal)
        : Math.min(
            g.subtotal,
            Math.round((evalRes.discountAmount * g.subtotal) / combinedSubtotalMinor)
          );
    discountsByCreator.set(g.creatorId, share);
    remainingDiscount -= share;
    actualAllocatedTotal += share;
  }

  return {
    discountsByCreator,
    couponRecord: resolved.coupon,
    appliedCoupon: {
      code: resolved.coupon.code,
      discountType: resolved.coupon.discountType,
      discountValue: resolved.coupon.discountValue,
      discountAmount: actualAllocatedTotal
    }
  };
}

async function createSingleChildOrderViaSaaSModel(
  session,
  {
    checkoutGroupId,
    primaryOrderId,
    isPrimaryChildOrder,
    index,
    customerId,
    customerName,
    address,
    group,
    discountAmountMinor = 0,
    couponRecord = null,
    paymentMethod
  }
) {
  const creator = await Creator.findOne({
    _id: group.creatorId,
    isDeleted: false,
    isVerified: true,
    accountStatus: 'Active'
  }).session(session);
  if (!creator) {
    throw new ApiError(404, 'One of the stores is unavailable.');
  }

  const creatorTenantId = normalizeTenantId(creator.tenantId);

  const { orderItems, subtotalMinor } =
    await reserveOrderItemsAndComputeSubtotalMinor(
      session,
      creatorTenantId,
      creator._id,
      group.items
    );

  const itemsSum = orderItems.reduce((acc, it) => acc + it.itemSubtotal, 0);
  if (itemsSum !== subtotalMinor) {
    throw new ApiError(400, 'Cart items subtotal mismatch.');
  }

  const financials = calculateChildOrderFinancialsMinor(
    subtotalMinor,
    discountAmountMinor,
    DELIVERY_CHARGES_MINOR,
    COMMISSION_BPS,
    0
  );

  const orderNumber = `ORD-${crypto.randomBytes(6).toString('hex').toUpperCase()}-${index + 1}`;

  const orderPayload = {
    tenantId: creatorTenantId,
    orderNumber,
    checkoutGroupId,
    parentOrderId: primaryOrderId,
    isPrimaryChildOrder,
    creatorId: creator._id,
    customerId,
    cartItems: orderItems,
    shippingAddress: {
      fullName: customerName || address.fullName || 'Customer',
      title: address.title,
      street: address.street,
      city: address.city,
      country: 'PK',
      phone: address.phone
    },
    currency: 'PKR',
    subtotal: financials.subtotal,
    deliveryCharges: financials.deliveryCharges,
    discountAmount: financials.discountAmount,
    platformSubsidy: financials.platformSubsidy,
    platformCommission: financials.platformCommission,
    creatorEarnings: financials.creatorEarnings,
    totalAmount: financials.totalAmount,
    paymentMethod,
    paymentStatus: 'Pending',
    orderStatus: 'Pending',
    couponCode: couponRecord ? couponRecord.code : undefined,
    couponId: couponRecord?._id || undefined
  };

  if (typeof Order.createOrderWithCouponCheckout !== 'function') {
    throw new ApiError(
      500,
      'Order.createOrderWithCouponCheckout is not defined on Order model.'
    );
  }

  const res = await Order.createOrderWithCouponCheckout({
    tenantId: orderPayload.tenantId,
    orderData: {
      ...orderPayload,
      appliedCoupon: couponRecord?._id
        ? {
            couponId: couponRecord._id,
            code: couponRecord.code,
            scope: couponRecord.scope || 'Platform',
            discountType: couponRecord.discountType,
            discountValue: couponRecord.discountValue,
            fundedBy: couponRecord.fundedBy || 'Platform',
            platformFundedAmount:
              couponRecord.fundedBy === 'Creator' ? 0 : financials.discountAmount,
            creatorFundedAmount:
              couponRecord.fundedBy === 'Creator' ? financials.discountAmount : 0
          }
        : {}
    },
    actorId: customerId,
    actorRole: 'Customer',
    session
  });

  const childOrderDoc =
    res?.order || (Array.isArray(res) ? res[0] : res);

  if (!childOrderDoc || !childOrderDoc._id) {
    throw new ApiError(500, 'Failed to create order via SaaS checkout.');
  }

  const persistedOrder = await Order.findById(childOrderDoc._id).session(session);
  if (
    persistedOrder &&
    isPrimaryChildOrder &&
    String(persistedOrder.parentOrderId) !== String(persistedOrder._id)
  ) {
    persistedOrder.parentOrderId = persistedOrder._id;
    await persistedOrder.save(session ? { session } : undefined);
  }

  if (paymentMethod === 'COD') {
    const balanceUpdate = await Creator.updateOne(
      { _id: creator._id },
      { $inc: { pendingBalance: financials.creatorEarnings } },
      session ? { session } : undefined
    );
    if (balanceUpdate.modifiedCount !== 1) {
      throw new ApiError(409, 'Could not update creator pendingBalance.');
    }
  }

  return persistedOrder || childOrderDoc;
}

async function createMultiVendorChildOrders(
  session,
  {
    customerId,
    customerName,
    address,
    creatorGroups,
    paymentMethod,
    couponCode
  }
) {
  const { discountsByCreator, couponRecord, appliedCoupon } =
    await computeGroupDiscountsMinor(creatorGroups, couponCode, session);

  const checkoutGroupId =
    'GRP-' + crypto.randomBytes(10).toString('hex').toUpperCase();
  const createdOrders = [];
  let grandTotalAmountMinor = 0;

  for (let i = 0; i < creatorGroups.length; i++) {
    const isPrimary = i === 0;
    const primaryOrderId = isPrimary ? null : createdOrders[0]._id;
    const groupDiscountMinor =
      discountsByCreator.get(String(creatorGroups[i].creatorId)) || 0;

    const childOrder = await createSingleChildOrderViaSaaSModel(session, {
      checkoutGroupId,
      primaryOrderId,
      isPrimaryChildOrder: isPrimary,
      index: i,
      customerId,
      customerName,
      address,
      group: creatorGroups[i],
      discountAmountMinor: groupDiscountMinor,
      couponRecord,
      paymentMethod
    });

    const nextTotal = grandTotalAmountMinor + Number(childOrder.totalAmount || 0);
    if (!Number.isSafeInteger(nextTotal)) {
      throw new ApiError(400, 'Total checkout amount is too large.');
    }
    grandTotalAmountMinor = nextTotal;
    createdOrders.push(childOrder);
  }

  return {
    checkoutGroupId,
    primaryOrder: createdOrders[0],
    childOrders: createdOrders,
    grandTotalAmountMinor,
    appliedCoupon
  };
}

async function reconcileOrderPaymentViaModel(
  session,
  order,
  {
    outcome,
    paymentReference,
    expectedAmountMinor = null,
    failureReason,
    actorId,
    req
  }
) {
  if (
    order.paymentStatus === 'Paid' ||
    order.paymentStatus === 'Refunded' ||
    order.paymentStatus === 'PartiallyRefunded' ||
    order.orderStatus === 'Cancelled'
  ) {
    return order;
  }

  const nextPaymentStatus =
    outcome === 'PAID'
      ? 'Paid'
      : outcome === 'PROCESSING'
        ? 'Processing'
        : 'Failed';

  const resolvedPaymentRef = paymentReference || order.paymentReference || '';
  const amountToVerify =
    Number.isSafeInteger(expectedAmountMinor) && expectedAmountMinor > 0
      ? expectedAmountMinor
      : Number(order.totalAmount) || 0;

  let updatedOrder = order;
  if (typeof Order.reconcilePaymentCallback === 'function') {
    const res = await Order.reconcilePaymentCallback({
      tenantId: normalizeTenantId(order.tenantId),
      provider: order.paymentMethod,
      gatewayEventId:
        resolvedPaymentRef ||
        `${order.paymentMethod}-${order._id.toString()}-${nextPaymentStatus}`,
      orderId: order._id,
      paymentStatus: nextPaymentStatus,
      paymentReference: resolvedPaymentRef,
      amountMinor: amountToVerify,
      expectedAmountMinor: amountToVerify,
      autoConfirmOnPaid: outcome === 'PAID',
      actorId: actorId || null,
      actorRole: actorId ? 'Customer' : 'System',
      note: failureReason || '',
      session
    });
    updatedOrder = res?.order || res || order;
  } else if (typeof Order.updatePaymentStatusAndReconcile === 'function') {
    const res = await Order.updatePaymentStatusAndReconcile(
      {
        tenantId: normalizeTenantId(order.tenantId),
        provider: order.paymentMethod,
        gatewayEventId:
          resolvedPaymentRef ||
          `${order.paymentMethod}-${order._id.toString()}-${nextPaymentStatus}`,
        orderId: order._id,
        paymentStatus: nextPaymentStatus,
        paymentReference: resolvedPaymentRef,
        amountMinor: amountToVerify,
        expectedAmountMinor: amountToVerify,
        autoConfirmOnPaid: outcome === 'PAID',
        actorId: actorId || null,
        actorRole: actorId ? 'Customer' : 'System',
        note: failureReason || '',
        session
      },
      session ? { session } : undefined
    );
    updatedOrder = res?.order || res || order;
  } else {
    if (paymentReference) order.paymentReference = paymentReference;
    order.paymentStatus = nextPaymentStatus;
    if (outcome === 'PAID' && order.orderStatus === 'Pending') {
      order.orderStatus = 'Confirmed';
    }
    await order.save(session ? { session } : undefined);
    updatedOrder = order;
  }

  if (outcome === 'PAID') {
    const balanceUpdate = await Creator.updateOne(
      { _id: order.creatorId },
      { $inc: { pendingBalance: Number(order.creatorEarnings) || 0 } },
      session ? { session } : undefined
    );
    if (balanceUpdate.modifiedCount !== 1) {
      throw new ApiError(409, 'Failed to credit creator pendingBalance.');
    }

    await writeAudit(
      session,
      actorId || order.customerId,
      `${order.paymentMethod}_PAYMENT_PAID`,
      'Order',
      order._id,
      req,
      {
        tenantId: normalizeTenantId(order.tenantId),
        actorRole: actorId ? 'Customer' : 'System',
        actorModel: actorId ? 'Customer' : 'System',
        creatorId: order.creatorId,
        checkoutGroupId: order.checkoutGroupId,
        paymentReference: paymentReference || '',
        amountMinor: amountToVerify
      }
    );
  } else if (outcome === 'PROCESSING') {
    await writeAudit(
      session,
      actorId || order.customerId,
      `${order.paymentMethod}_PAYMENT_PROCESSING`,
      'Order',
      order._id,
      req,
      {
        tenantId: normalizeTenantId(order.tenantId),
        actorRole: actorId ? 'Customer' : 'System',
        actorModel: actorId ? 'Customer' : 'System',
        creatorId: order.creatorId,
        checkoutGroupId: order.checkoutGroupId,
        paymentReference: paymentReference || '',
        reason: failureReason || ''
      }
    );
  } else {
    if (order.paymentMethod === 'COD') {
      await restoreStockAndReleasePending(session, order);
    } else {
      await restoreStockOnly(session, order);
    }
    if (updatedOrder.orderStatus !== 'Cancelled') {
      updatedOrder.orderStatus = 'Cancelled';
      updatedOrder.cancellationReason =
        failureReason || `${order.paymentMethod} payment failed.`;
      await updatedOrder.save(session ? { session } : undefined);
    }

    await writeAudit(
      session,
      actorId || order.customerId,
      `${order.paymentMethod}_PAYMENT_FAILED`,
      'Order',
      order._id,
      req,
      {
        tenantId: normalizeTenantId(order.tenantId),
        actorRole: actorId ? 'Customer' : 'System',
        actorModel: actorId ? 'Customer' : 'System',
        creatorId: order.creatorId,
        checkoutGroupId: order.checkoutGroupId,
        reason:
          updatedOrder.cancellationReason ||
          failureReason ||
          `${order.paymentMethod} payment failed.`
      }
    );
  }

  return updatedOrder;
}

async function settleCheckoutGroupPayment(
  session,
  {
    checkoutGroupId,
    fallbackOrderId,
    outcome,
    approved,
    paymentReference,
    expectedAmountMinor = null,
    failureReason,
    actorId,
    req
  }
) {
  const resolvedOutcome =
    outcome || (approved === true ? 'PAID' : approved === false ? 'FAILED' : 'FAILED');
  const query = checkoutGroupId ? { checkoutGroupId } : { _id: fallbackOrderId };
  const orders = await Order.find(query).session(session);
  if (!orders || orders.length === 0) {
    throw new ApiError(404, 'Orders not found during payment settlement.');
  }

  const groupTotalMinor = orders.reduce(
    (sum, o) => sum + (Number(o.totalAmount) || 0),
    0
  );

  const results = [];
  for (const order of orders) {
    const settled = await reconcileOrderPaymentViaModel(session, order, {
      outcome: resolvedOutcome,
      paymentReference,
      expectedAmountMinor:
        Number.isSafeInteger(expectedAmountMinor) && expectedAmountMinor > 0
          ? expectedAmountMinor
          : orders.length === 1
            ? Number(order.totalAmount) || 0
            : groupTotalMinor,
      failureReason,
      actorId,
      req
    });
    results.push(settled);
  }

  return results;
}

async function cancelOrderViaSaaSModel(
  session,
  order,
  { reason, actorId, actorRole, req }
) {
  if (!['Pending', 'Confirmed'].includes(order.orderStatus)) {
    throw new ApiError(400, 'Order can no longer be cancelled.');
  }
  if (order.paymentStatus === 'Paid') {
    throw new ApiError(
      400,
      'Paid order must use refund endpoint before cancellation.'
    );
  }

  const cleanReason =
    typeof reason === 'string' && reason.trim()
      ? reason.trim().slice(0, 300)
      : `Cancelled by ${actorRole}`;

  if (order.paymentMethod === 'COD') {
    await restoreStockAndReleasePending(session, order);
  } else {
    await restoreStockOnly(session, order);
  }

  if (typeof Order.cancelAndReverseCoupon === 'function') {
    await Order.cancelAndReverseCoupon({
      tenantId: normalizeTenantId(order.tenantId),
      orderId: order._id,
      reason: cleanReason,
      actorId,
      actorRole,
      session
    });
  } else if (typeof order.cancelAndReverseCoupon === 'function') {
    await order.cancelAndReverseCoupon({
      reason: cleanReason,
      actorId,
      actorRole,
      session
    });
  } else {
    order.orderStatus = 'Cancelled';
    order.cancellationReason = cleanReason;
    await order.save(session ? { session } : undefined);
  }

  const refreshed = await Order.findById(order._id).session(session);

  await writeAudit(
    session,
    actorId,
    `${String(actorRole || 'System').toUpperCase()}_CANCEL_ORDER`,
    'Order',
    order._id,
    req,
    {
      tenantId: normalizeTenantId(order.tenantId),
      actorRole,
      actorModel: actorRole === 'Customer' ? 'Customer' : 'Creator',
      creatorId: order.creatorId,
      checkoutGroupId: order.checkoutGroupId || '',
      cancellationReason: cleanReason
    }
  );

  return refreshed || order;
}

function getOrderRefundedMinor(order) {
  return Number(order?.refundAmount) || 0;
}

function computeRefundDeltaMinor(
  order,
  {
    retainDelivery = RETAIN_DELIVERY_ON_PRE_DELIVERY_REFUND,
    requestedRefundAmountMinor = null
  } = {}
) {
  const existingRefunded = getOrderRefundedMinor(order);
  const orderTotal = Number(order.totalAmount) || 0;
  const orderDelivery = Number(order.deliveryCharges) || 0;
  const maxRefundableBase = Math.max(
    0,
    orderTotal - (retainDelivery ? orderDelivery : 0)
  );
  const remainingRefundable = Math.max(0, maxRefundableBase - existingRefunded);

  let refundDeltaMinor = remainingRefundable;
  if (
    requestedRefundAmountMinor !== null &&
    requestedRefundAmountMinor !== undefined
  ) {
    if (
      !Number.isSafeInteger(requestedRefundAmountMinor) ||
      requestedRefundAmountMinor <= 0
    ) {
      throw new ApiError(400, 'Refund amount must be a positive minor-unit integer.');
    }
    if (requestedRefundAmountMinor > remainingRefundable) {
      throw new ApiError(
        400,
        `Requested refund (${requestedRefundAmountMinor}) exceeds remaining refundable amount (${remainingRefundable}).`
      );
    }
    refundDeltaMinor = requestedRefundAmountMinor;
  }

  const cumulativeRefundedAmount = existingRefunded + refundDeltaMinor;
  const isFullRefund = cumulativeRefundedAmount >= maxRefundableBase;

  const discountedSubtotal = Math.max(
    0,
    (Number(order.subtotal) || 0) - (Number(order.discountAmount) || 0)
  );
  const ratio =
    discountedSubtotal > 0
      ? Math.min(1, refundDeltaMinor / discountedSubtotal)
      : 1;

  const clawbackDeltaMinor = isFullRefund
    ? Math.max(0, (Number(order.creatorEarnings) || 0) - (Number(order.clawbackAmount) || 0))
    : Math.min(
        Number(order.creatorEarnings) || 0,
        Math.round((Number(order.creatorEarnings) || 0) * ratio)
      );

  const commissionReversalDeltaMinor = isFullRefund
    ? Math.max(
        0,
        (Number(order.platformCommission) || 0) -
          (Number(order.reversedCommission) || 0)
      )
    : Math.min(
        Number(order.platformCommission) || 0,
        Math.round((Number(order.platformCommission) || 0) * ratio)
      );

  return {
    refundDeltaMinor,
    cumulativeRefundedAmount,
    isFullRefund,
    clawbackDeltaMinor,
    commissionReversalDeltaMinor
  };
}

async function applyRefundAndClawbackViaSaaSModel(
  session,
  order,
  {
    refundDelta,
    gatewayRefundRef,
    reason,
    actorId,
    actorRole,
    req,
    allowBalanceDeficitHold = true
  }
) {
  await clawbackCreatorEarningsForRefund(session, order, {
    clawbackAmountMinor: refundDelta.clawbackDeltaMinor,
    allowBalanceDeficitHold
  });

  if (typeof Order.recordRefundAndClawback === 'function') {
    await Order.recordRefundAndClawback({
      tenantId: normalizeTenantId(order.tenantId),
      orderId: order._id,
      additionalRefundAmount: refundDelta.refundDeltaMinor,
      refundReference: gatewayRefundRef || '',
      actorId: actorId || null,
      actorRole: actorRole || 'SuperAdmin',
      note: reason,
      session
    });
  } else if (typeof order.recordRefundAndClawback === 'function') {
    await order.recordRefundAndClawback({
      tenantId: normalizeTenantId(order.tenantId),
      orderId: order._id,
      additionalRefundAmount: refundDelta.refundDeltaMinor,
      refundReference: gatewayRefundRef || '',
      actorId: actorId || null,
      actorRole: actorRole || 'SuperAdmin',
      note: reason,
      session
    });
  } else {
    order.refundAmount = refundDelta.cumulativeRefundedAmount;
    order.clawbackAmount =
      (Number(order.clawbackAmount) || 0) + refundDelta.clawbackDeltaMinor;
    order.reversedCommission =
      (Number(order.reversedCommission) || 0) +
      refundDelta.commissionReversalDeltaMinor;
    order.netCreatorEarnings = Math.max(
      0,
      (Number(order.creatorEarnings) || 0) - (Number(order.clawbackAmount) || 0)
    );
    order.netPlatformCommission = Math.max(
      0,
      (Number(order.platformCommission) || 0) -
        (Number(order.reversedCommission) || 0)
    );
    if (refundDelta.isFullRefund) {
      order.paymentStatus = 'Refunded';
      order.orderStatus = 'Cancelled';
      order.cancellationReason = `Refunded: ${reason}`;
    } else {
      order.paymentStatus = 'PartiallyRefunded';
    }
    if (gatewayRefundRef) order.refundReference = gatewayRefundRef;
    await order.save(session ? { session } : undefined);
  }

  if (refundDelta.isFullRefund) {
    await restoreStockOnly(session, order);
  }

  const updatedOrder = await Order.findById(order._id).session(session);

  await writeAudit(
    session,
    actorId || null,
    refundDelta.isFullRefund ? 'REFUND_ORDER' : 'PARTIAL_REFUND_ORDER',
    'Order',
    order._id,
    req,
    {
      tenantId: normalizeTenantId(order.tenantId),
      actorRole: actorRole || 'SuperAdmin',
      actorModel: actorId ? 'Creator' : 'System',
      creatorId: order.creatorId,
      checkoutGroupId: order.checkoutGroupId || '',
      paymentMethod: order.paymentMethod,
      refundReference: gatewayRefundRef || '',
      refundDelta,
      reason
    }
  );

  return updatedOrder || order;
}

async function restoreStockOnly(session, order) {
  for (const item of order.cartItems) {
    const product = await Product.findOne({
      _id: item.productId,
      tenantId: normalizeTenantId(order.tenantId),
      creatorId: order.creatorId
    })
      .setOptions({ includeDeleted: true })
      .session(session);
    if (!product) {
      throw new ApiError(409, 'Product missing; manual review required.');
    }
    if (item.variantId) {
      const variant = product.variants.id(item.variantId);
      if (!variant) {
        throw new ApiError(409, 'Variant missing; manual review required.');
      }
      variant.stock += item.quantity;
    } else {
      product.stock += item.quantity;
    }
    await product.save(session ? { session } : undefined);
  }
}

async function restoreStockAndReleasePending(session, order) {
  await restoreStockOnly(session, order);
  const pendingToRelease = Number(order.creatorEarnings) || 0;

  const balanceUpdate = await Creator.updateOne(
    { _id: order.creatorId, pendingBalance: { $gte: pendingToRelease } },
    { $inc: { pendingBalance: -pendingToRelease } },
    session ? { session } : undefined
  );
  if (balanceUpdate.modifiedCount !== 1) {
    throw new ApiError(409, 'Creator balance reconciliation failed.');
  }
}

async function clawbackCreatorEarningsForRefund(
  session,
  order,
  { clawbackAmountMinor = null, allowBalanceDeficitHold = false } = {}
) {
  const amount =
    clawbackAmountMinor !== null && clawbackAmountMinor !== undefined
      ? clawbackAmountMinor
      : Number(order.creatorEarnings) || 0;
  if (!Number.isSafeInteger(amount) || amount < 0) {
    throw new ApiError(400, 'Invalid creator earnings amount.');
  }
  if (amount === 0) {
    return;
  }

  const creator = await Creator.findById(order.creatorId).session(session);
  if (!creator) {
    throw new ApiError(404, 'Creator not found during refund balance clawback.');
  }

  const pendingBal = Number(creator.pendingBalance) || 0;
  const earningsBal = Number(creator.earningsBalance) || 0;

  const fromPending = Math.min(pendingBal, amount);
  const desiredFromEarnings = amount - fromPending;
  const availableFromEarnings = Math.min(earningsBal, desiredFromEarnings);
  const uncoveredDeficit = Math.max(0, desiredFromEarnings - availableFromEarnings);

  if (uncoveredDeficit > 0 && !allowBalanceDeficitHold) {
    throw new ApiError(
      409,
      'Insufficient available creator balance to cover refund clawback.'
    );
  }

  const filter = {
    _id: creator._id,
    pendingBalance: { $gte: fromPending },
    earningsBalance: { $gte: availableFromEarnings }
  };
  const inc = {};
  if (fromPending > 0) inc.pendingBalance = -fromPending;
  if (availableFromEarnings > 0) inc.earningsBalance = -availableFromEarnings;
  if (uncoveredDeficit > 0) {
    inc.refundHoldBalance = uncoveredDeficit;
  }

  const updated = await Creator.updateOne(
    filter,
    { $inc: inc },
    session ? { session } : undefined
  );
  if (updated.modifiedCount !== 1) {
    throw new ApiError(
      409,
      'Concurrent balance change prevented safe refund clawback.'
    );
  }
}

async function applyOrderStatusTransition(
  session,
  order,
  nextStatus,
  options,
  actorId,
  actorRole,
  req
) {
  const { codCollected, trackingNumber, cancellationReason } = options || {};
  const transitions = {
    Pending: ['Confirmed', 'Cancelled'],
    Confirmed: ['Dispatched', 'Cancelled'],
    Dispatched: ['Shipped'],
    Shipped: ['Delivered'],
    Delivered: [],
    Cancelled: []
  };

  const allowed = transitions[order.orderStatus] || [];
  if (!allowed.includes(nextStatus)) {
    throw new ApiError(
      400,
      `Cannot transition order from ${order.orderStatus} to ${nextStatus}.`
    );
  }

  if (trackingNumber !== undefined) {
    if (typeof trackingNumber !== 'string' || trackingNumber.trim().length > 100) {
      throw new ApiError(400, 'Invalid tracking number.');
    }
    order.trackingNumber = trackingNumber.trim();
  }

  if (nextStatus === 'Cancelled') {
    return cancelOrderViaSaaSModel(session, order, {
      reason: cancellationReason,
      actorId,
      actorRole,
      req
    });
  }

  if (
    codCollected === true &&
    (nextStatus !== 'Delivered' || order.paymentMethod !== 'COD')
  ) {
    throw new ApiError(
      400,
      'COD collection can only be confirmed on delivery for COD orders.'
    );
  }

  const earningsToSettle = Number(order.creatorEarnings) || 0;

  if (nextStatus === 'Delivered') {
    if (order.paymentMethod === 'COD') {
      if (codCollected !== true) {
        throw new ApiError(
          400,
          'Confirm COD collection before delivery completion.'
        );
      }
      if (order.paymentStatus !== 'Pending') {
        throw new ApiError(409, 'COD order payment is already processed.');
      }
      order.paymentStatus = 'Paid';
    } else if (order.paymentStatus !== 'Paid') {
      throw new ApiError(400, 'Online payment is not yet settled.');
    }

    const balanceResult = await Creator.updateOne(
      { _id: order.creatorId, pendingBalance: { $gte: earningsToSettle } },
      {
        $inc: {
          pendingBalance: -earningsToSettle,
          earningsBalance: earningsToSettle
        }
      },
      session ? { session } : undefined
    );
    if (balanceResult.modifiedCount !== 1) {
      throw new ApiError(409, 'Creator balance reconciliation failed.');
    }
  }

  const previousStatus = order.orderStatus;
  order.orderStatus = nextStatus;
  await order.save(session ? { session } : undefined);

  await writeAudit(
    session,
    actorId,
    'UPDATE_ORDER_STATUS',
    'Order',
    order._id,
    req,
    {
      tenantId: normalizeTenantId(order.tenantId),
      actorRole,
      actorModel: 'Creator',
      creatorId: order.creatorId,
      previousStatus,
      orderStatus: nextStatus,
      codCollected: codCollected === true
    }
  );

  return order;
}

/**
 * SuperAdmin کے اختیار - صرف SuperAdmin کے پاس ہوں گے
 *
 * 1. Admin بنانا، Admin کو ہٹانا اور کسی کا رول بدلنا صرف SuperAdmin کرے گا۔
 * 2. Payout کو Approve کرنا صرف SuperAdmin کرے گا۔ Admin صرف Payout کو دیکھ سکتا ہے۔
 * 3. Refund دینا صرف SuperAdmin کرے گا۔
 * 4. Delivered آرڈر کو Cancel یا Delete کرنا صرف SuperAdmin کرے گا۔
 * 5. Ledger میں ہاتھ سے انٹری کرنا یا Ledger کو ٹھیک کرنا صرف SuperAdmin کرے گا۔
 * 6. ڈیلیوری چارجز، کمیشن اور سروس کی سیٹنگز بدلنا صرف SuperAdmin کرے گا۔
 * 7. کسی بھی یوزر، کسٹمر، رائیڈر یا Admin کو Block / Unblock کرنا صرف SuperAdmin کرے گا۔
 * 8. Audit Log دیکھنا، کس نے کب کیا بدلہ، صرف SuperAdmin دیکھے گا۔
 * 9. پھنسا ہوا Transaction یا اٹکا ہوا آرڈر ٹھیک کرنا صرف SuperAdmin کرے گا۔
 *
 * Admin کے پاس یہ اختیار نہیں ہوں گے۔
 * Admin صرف آرڈر دیکھے گا، آرڈر کا اسٹیٹس بدلے گا، پروڈکٹ ایڈ کرے گا اور کسٹمر کو جواب دے گا۔
 */
function AdminRoleGuard(allowedRoles = ['SuperAdmin']) {
  const normalizedAllowed = new Set(
    (Array.isArray(allowedRoles) ? allowedRoles : [allowedRoles]).map((r) =>
      String(r || '').trim().toLowerCase()
    )
  );

  return (req, res, next) => {
    try {
      const role = String(req.creatorRole || '').trim().toLowerCase();
      if (!role) {
        return next(new ApiError(401, 'Authentication required.'));
      }
      if (role === 'superadmin' || role === 'super_admin') {
        return next();
      }
      if (!normalizedAllowed.has(role)) {
        return next(
          new ApiError(
            403,
            'Access denied: this action is restricted to SuperAdmin only.'
          )
        );
      }
      return next();
    } catch (error) {
      next(error);
    }
  };
}

const SuperAdminOnlyGuard = AdminRoleGuard(['SuperAdmin']);

function authenticateCreator(allowedRoles = ['Creator', 'Admin', 'SuperAdmin']) {
  return async (req, res, next) => {
    try {
      const header = req.headers.authorization;
      if (!header || !header.startsWith('Bearer ')) {
        throw new ApiError(401, 'Authentication token required.');
      }
      let decoded;
      try {
        decoded = jwt.verify(header.substring(7).trim(), JWT_SECRET);
      } catch {
        throw new ApiError(401, 'Invalid or expired token.');
      }
      if (!decoded.creatorId) {
        throw new ApiError(401, 'Invalid creator token.');
      }
      const creator = await Creator.findById(decoded.creatorId);
      if (!creator || creator.isDeleted) {
        throw new ApiError(401, 'Account not found.');
      }
      if (creator.accountStatus !== 'Active') {
        throw new ApiError(403, 'Account is suspended.');
      }
      if (!allowedRoles.includes(creator.role)) {
        throw new ApiError(403, 'Insufficient permissions.');
      }
      if (!creator.isVerified) {
        throw new ApiError(403, 'Account is awaiting verification.');
      }
      if (
        !Number.isSafeInteger(decoded.tokenVersion) ||
        decoded.tokenVersion !== creator.tokenVersion
      ) {
        throw new ApiError(401, 'Session revoked. Login again.');
      }
      req.creator = creator;
      req.creatorId = creator._id;
      req.creatorRole = creator.role;
      next();
    } catch (error) {
      next(error);
    }
  };
}

async function authenticateCustomer(req, res, next) {
  try {
    const header = req.headers.authorization;
    if (!header || !header.startsWith('Bearer ')) {
      throw new ApiError(401, 'Authentication token required.');
    }
    let decoded;
    try {
      decoded = jwt.verify(header.substring(7).trim(), JWT_SECRET);
    } catch {
      throw new ApiError(401, 'Invalid or expired token.');
    }
    if (!decoded.customerId) {
      throw new ApiError(401, 'Invalid customer token.');
    }
    const customer = await Customer.findById(decoded.customerId);
    if (!customer || customer.isDeleted) {
      throw new ApiError(401, 'Customer account not found.');
    }
    if (customer.accountStatus !== 'Active') {
      throw new ApiError(403, 'Customer account is suspended.');
    }
    if (
      !Number.isSafeInteger(decoded.tokenVersion) ||
      decoded.tokenVersion !== customer.tokenVersion
    ) {
      throw new ApiError(401, 'Session revoked. Login again.');
    }
    req.customer = customer;
    req.customerId = customer._id;
    next();
  } catch (error) {
    next(error);
  }
}

// ==================================================
// PART 4: EXPRESS APP, ROUTES & SERVER LIFECYCLE
// ==================================================

const app = express();
app.use(express.static('public'));

app.disable('x-powered-by');
if (NODE_ENV === 'production') {
  app.set('trust proxy', TRUST_PROXY_HOPS);
}

app.use(helmet());
app.use(
  cors({
    origin(origin, callback) {
      if (!origin) return callback(null, true);
      if (ALLOWED_ORIGINS.includes(origin)) {
        return callback(null, true);
      }
      return callback(new ApiError(403, 'Origin not allowed.'));
    },
    credentials: true
  })
);

if (NODE_ENV === 'production' && ENFORCE_HTTPS_IN_PROD) {
  app.use((req, res, next) => {
    const proto = req.headers['x-forwarded-proto'];
    if (typeof proto === 'string' && proto.split(',')[0].trim() !== 'https') {
      return next(new ApiError(426, 'HTTPS is required in production.'));
    }
    next();
  });
}

const globalLimiter = rateLimit({
  windowMs: GLOBAL_RATE_LIMIT_WINDOW_MS,
  limit: GLOBAL_RATE_LIMIT_MAX,
  standardHeaders: true,
  legacyHeaders: false
});
const authLimiter = rateLimit({
  windowMs: GLOBAL_RATE_LIMIT_WINDOW_MS,
  limit: AUTH_RATE_LIMIT_MAX,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many authentication attempts. Try later.' }
});
const checkoutLimiter = rateLimit({
  windowMs: GLOBAL_RATE_LIMIT_WINDOW_MS,
  limit: CHECKOUT_RATE_LIMIT_MAX,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many checkout requests. Try later.' }
});
const webhookLimiter = rateLimit({
  windowMs: GLOBAL_RATE_LIMIT_WINDOW_MS,
  limit: WEBHOOK_RATE_LIMIT_MAX,
  standardHeaders: true,
  legacyHeaders: false
});

// --- Sub-Part 4.1: Stripe Webhook ---

app.post(
  '/api/webhooks/stripe',
  webhookLimiter,
  express.raw({ type: 'application/json', limit: '256kb' }),
  async (req, res, next) => {
    let claimedEventId = '';
    try {
      if (!STRIPE_WEBHOOK_SECRET) {
        throw new ApiError(503, 'Stripe webhook is not configured.');
      }
      const sigHeader = req.headers['stripe-signature'];
      if (typeof sigHeader !== 'string' || !sigHeader.trim()) {
        throw new ApiError(400, 'Missing Stripe signature header.');
      }
      if (!Buffer.isBuffer(req.body)) {
        throw new ApiError(400, 'Invalid raw webhook payload.');
      }

      verifyStripeWebhookSignature(req.body, sigHeader, STRIPE_WEBHOOK_SECRET);

      let event;
      try {
        event = JSON.parse(req.body.toString('utf8'));
      } catch {
        throw new ApiError(400, 'Invalid webhook JSON.');
      }

      if (
        !event ||
        typeof event.type !== 'string' ||
        !event.data ||
        !event.data.object
      ) {
        throw new ApiError(400, 'Malformed Stripe event.');
      }

      const effectiveEventId =
        typeof event.id === 'string' && event.id.trim()
          ? event.id.trim()
          : crypto
              .createHash('sha256')
              .update(req.body)
              .digest('hex');

      const idemp = await claimWebhookEventIdempotency(
        'STRIPE',
        effectiveEventId,
        { type: event.type, id: effectiveEventId }
      );
      if (idemp.alreadyProcessed) {
        return res.json({ received: true, duplicate: true });
      }
      claimedEventId = effectiveEventId;

      const obj = event.data.object;

      if (event.type === 'refund.created' || event.type === 'refund.updated') {
        const paymentIntentId = obj.payment_intent;
        const orderId = obj.metadata?.orderId;
        const order = paymentIntentId
          ? await Order.findOne({ paymentReference: paymentIntentId })
          : orderId && validObjectId(orderId)
            ? await Order.findById(orderId)
            : null;

        if (order && obj.status === 'succeeded') {
          const rawMinor = Number(obj.amount);
          const refundedMinor = Number.isSafeInteger(rawMinor)
            ? Math.round(rawMinor / STRIPE_AMOUNT_MULTIPLIER)
            : 0;
          const existingRefunded = getOrderRefundedMinor(order);
          if (refundedMinor > 0 && refundedMinor > existingRefunded) {
            const requestedDelta = refundedMinor - existingRefunded;
            const refundDelta = computeRefundDeltaMinor(order, {
              requestedRefundAmountMinor: requestedDelta
            });
            await withTransaction(async (session) => {
              const freshOrder = await Order.findById(order._id).session(session);
              if (!freshOrder || freshOrder.paymentStatus === 'Refunded') return;
              await applyRefundAndClawbackViaSaaSModel(session, freshOrder, {
                refundDelta,
                gatewayRefundRef: obj.id || freshOrder.refundReference,
                reason: obj.metadata?.refundReason || 'Stripe webhook refund settled',
                actorId: null,
                actorRole: 'System',
                req,
                allowBalanceDeficitHold: true
              });
            });
          }
        }
        await markWebhookEventCompleted('STRIPE', claimedEventId);
        return res.json({ received: true });
      }

      const purpose = obj.metadata?.purpose || 'ORDER';

      if (purpose === 'SUBSCRIPTION') {
        const creatorId = obj.metadata?.creatorId;
        const planCode = obj.metadata?.planCode;
        if (
          !creatorId ||
          !validObjectId(creatorId) ||
          !planCode ||
          !SUBSCRIPTION_PLANS[planCode]
        ) {
          await markWebhookEventCompleted('STRIPE', claimedEventId);
          return res.json({
            received: true,
            ignored: 'invalid_subscription_metadata'
          });
        }
        if (event.type === 'payment_intent.succeeded') {
          await withTransaction(async (session) => {
            const creator = await Creator.findById(creatorId).session(session);
            if (!creator) {
              return;
            }
            if (hasSubscriptionPaymentReference(creator, obj.id)) {
              return;
            }
            const updatedSub = activateSubscriptionOnCreator(
              creator,
              planCode,
              obj.id,
              'CARD'
            );
            await creator.save(session ? { session } : undefined);

            await writeAudit(
              session,
              creator._id,
              'SUBSCRIPTION_ACTIVATED_STRIPE',
              'Creator',
              creator._id,
              req,
              {
                tenantId: normalizeTenantId(creator.tenantId),
                actorRole: 'System',
                actorModel: 'System',
                creatorId: creator._id,
                planCode,
                paymentIntentId: obj.id,
                expiresAt: updatedSub.expiresAt
              }
            );
          });
        }
        await markWebhookEventCompleted('STRIPE', claimedEventId);
        return res.json({ received: true });
      }

      const orderId = obj.metadata?.orderId;
      const checkoutGroupId = obj.metadata?.checkoutGroupId || '';
      if ((!orderId || !validObjectId(orderId)) && !checkoutGroupId) {
        await markWebhookEventCompleted('STRIPE', claimedEventId);
        return res.json({ received: true, ignored: 'missing_order_metadata' });
      }

      const stripePaidMinor = Number.isSafeInteger(Number(obj.amount_received || obj.amount))
        ? Math.round(Number(obj.amount_received || obj.amount) / STRIPE_AMOUNT_MULTIPLIER)
        : null;

      if (event.type === 'payment_intent.succeeded') {
        await withTransaction(async (session) => {
          await settleCheckoutGroupPayment(session, {
            checkoutGroupId,
            fallbackOrderId: orderId,
            outcome: 'PAID',
            paymentReference: obj.id,
            expectedAmountMinor: stripePaidMinor,
            actorId: null,
            req
          });
        });
      } else if (
        event.type === 'payment_intent.payment_failed' ||
        event.type === 'payment_intent.canceled'
      ) {
        const reason = obj.last_payment_error?.message
          ? `Card payment failed: ${String(obj.last_payment_error.message).slice(0, 240)}`
          : event.type === 'payment_intent.canceled'
            ? 'Card payment intent cancelled.'
            : 'Card payment failed.';
        await withTransaction(async (session) => {
          await settleCheckoutGroupPayment(session, {
            checkoutGroupId,
            fallbackOrderId: orderId,
            outcome: 'FAILED',
            paymentReference: obj.id,
            failureReason: reason,
            actorId: null,
            req
          });
        });
      }

      await markWebhookEventCompleted('STRIPE', claimedEventId);
      return res.json({ received: true });
    } catch (error) {
      if (
        claimedEventId &&
        (!(error instanceof ApiError) || error.statusCode >= 500)
      ) {
        await releaseWebhookEventIdempotency('STRIPE', claimedEventId);
      }
      next(error);
    }
  }
);

app.use(globalLimiter);
app.use(express.json({ limit: '10kb' }));

// --- Sub-Part 4.2: Health, Auth, Password Reset & Logout Routes ---

app.get('/health', (req, res) => {
  res.json({
    status: 'UP',
    database:
      mongoose.connection.readyState === 1 ? 'connected' : 'disconnected',
    timestamp: new Date().toISOString()
  });
});

app.post('/api/creator/signup', authLimiter, async (req, res, next) => {
  try {
    const input = validateCreatorSignupInput(req.body);
    const now = new Date();
    const creator = await Creator.create({
      tenantId: input.tenantId,
      storeName: input.storeName,
      storeSlug: input.storeSlug,
      ownerName: input.ownerName,
      email: input.email,
      phone: input.phone,
      passwordHash: await bcrypt.hash(input.password, 12),
      role: 'Creator',
      accountStatus: 'Pending',
      isVerified: false,
      subscription: {
        planCode: 'FREE',
        status: 'ACTIVE',
        startedAt: now,
        expiresAt: null
      }
    });
    res.status(201).json({
      message: 'Registration successful. Awaiting verification.',
      creatorId: creator._id
    });
  } catch (error) {
    if (error.code === 11000) {
      return next(new ApiError(409, 'Email or store slug already exists.'));
    }
    next(error);
  }
});

app.post('/api/creator/login', authLimiter, async (req, res, next) => {
  try {
    const { email, password } = req.body || {};
    if (!validEmail(email) || typeof password !== 'string') {
      throw new ApiError(400, 'Valid email and password are required.');
    }
    const creator = await Creator.findOne({
      email: email.trim().toLowerCase(),
      isDeleted: false
    }).select('+passwordHash');
    if (
      !creator ||
      !creator.passwordHash ||
      !(await bcrypt.compare(password, creator.passwordHash))
    ) {
      throw new ApiError(401, 'Invalid email or password.');
    }
    if (creator.accountStatus !== 'Active') {
      throw new ApiError(403, 'Account suspended.');
    }
    if (!creator.isVerified) {
      throw new ApiError(403, 'Account awaiting verification.');
    }
    const token = createToken(
      { creatorId: creator._id.toString(), tokenVersion: creator.tokenVersion },
      '1d'
    );
    res.json({ message: 'Login successful.', token, role: creator.role });
  } catch (error) {
    next(error);
  }
});

app.post('/api/customer/signup', authLimiter, async (req, res, next) => {
  try {
    const { name, fullName, email, password, phone, tenantId } = req.body || {};
    const displayName =
      typeof fullName === 'string' && fullName.trim()
        ? fullName.trim()
        : typeof name === 'string'
          ? name.trim()
          : '';
    if (
      displayName.length < 2 ||
      displayName.length > 100 ||
      !validEmail(email) ||
      !validPassword(password)
    ) {
      throw new ApiError(400, 'Invalid customer signup information.');
    }
    const cleanPhone =
      typeof phone === 'string' && phone.trim() ? phone.trim() : '03000000000';
    if (!validPkMobile(cleanPhone) && !/^\+?[0-9]{10,15}$/.test(cleanPhone)) {
      throw new ApiError(400, 'Valid phone number is required.');
    }
    const customer = await Customer.create({
      tenantId: normalizeTenantId(tenantId),
      fullName: displayName,
      email: email.trim().toLowerCase(),
      phone: cleanPhone,
      passwordHash: await bcrypt.hash(password, 12)
    });
    res
      .status(201)
      .json({ message: 'Customer registered.', customerId: customer._id });
  } catch (error) {
    if (error.code === 11000) {
      return next(new ApiError(409, 'Email already registered.'));
    }
    next(error);
  }
});

app.post('/api/customer/login', authLimiter, async (req, res, next) => {
  try {
    const { email, password } = req.body || {};
    if (!validEmail(email) || typeof password !== 'string') {
      throw new ApiError(400, 'Valid email and password are required.');
    }
    const customer = await Customer.findOne({
      email: email.trim().toLowerCase(),
      isDeleted: false
    }).select('+passwordHash');
    if (
      !customer ||
      !customer.passwordHash ||
      !(await bcrypt.compare(password, customer.passwordHash))
    ) {
      throw new ApiError(401, 'Invalid email or password.');
    }
    if (customer.accountStatus !== 'Active') {
      throw new ApiError(403, 'Customer account suspended.');
    }
    const token = createToken(
      {
        customerId: customer._id.toString(),
        tokenVersion: customer.tokenVersion
      },
      '7d'
    );
    res.json({ message: 'Customer login successful.', token });
  } catch (error) {
    next(error);
  }
});

app.post('/api/customer/logout', authenticateCustomer, async (req, res, next) => {
  try {
    await Customer.updateOne(
      { _id: req.customerId },
      { $inc: { tokenVersion: 1 } }
    );
    await writeAudit(
      null,
      req.customerId,
      'CUSTOMER_LOGOUT',
      'Customer',
      req.customerId,
      req,
      {
        tenantId: normalizeTenantId(req.customer.tenantId),
        actorRole: 'Customer',
        actorModel: 'Customer'
      }
    );
    res.json({ message: 'Customer logged out successfully.' });
  } catch (error) {
    next(error);
  }
});

app.post('/api/auth/forgot-password', authLimiter, async (req, res, next) => {
  try {
    const { email, userType } = req.body || {};
    if (!validEmail(email)) {
      throw new ApiError(400, 'Valid email is required.');
    }

    const normalizedType =
      typeof userType === 'string' ? userType.trim().toUpperCase() : 'CUSTOMER';
    if (!['CUSTOMER', 'CREATOR'].includes(normalizedType)) {
      throw new ApiError(400, 'userType must be CUSTOMER or CREATOR.');
    }

    const normalizedEmail = email.trim().toLowerCase();
    const Model = normalizedType === 'CREATOR' ? Creator : Customer;
    const userDoc = await Model.findOne({
      email: normalizedEmail,
      isDeleted: false
    });

    const genericResponse = {
      message:
        'If an active account matches that email, password reset instructions have been issued.'
    };

    if (!userDoc || userDoc.accountStatus !== 'Active') {
      return res.json(genericResponse);
    }

    const now = new Date();
    if (
      userDoc.otpCooldownUntil &&
      new Date(userDoc.otpCooldownUntil) > now
    ) {
      return res.json(genericResponse);
    }

    const rawResetToken = crypto.randomBytes(24).toString('hex');
    userDoc.resetPasswordTokenHash = hashResetToken(rawResetToken);
    userDoc.resetPasswordExpiresAt = new Date(
      now.getTime() + RESET_TOKEN_TTL_MS
    );
    userDoc.otpCooldownUntil = new Date(now.getTime() + OTP_COOLDOWN_MS);
    await userDoc.save();

    await writeAudit(
      null,
      userDoc._id,
      'FORGOT_PASSWORD_REQUESTED',
      normalizedType === 'CREATOR' ? 'Creator' : 'Customer',
      userDoc._id,
      req,
      {
        tenantId: normalizeTenantId(userDoc.tenantId),
        actorRole: normalizedType === 'CREATOR' ? 'Creator' : 'Customer',
        actorModel: normalizedType === 'CREATOR' ? 'Creator' : 'Customer',
        creatorId: normalizedType === 'CREATOR' ? userDoc._id : null,
        expiresAt: userDoc.resetPasswordExpiresAt
      }
    );

    if (NODE_ENV !== 'production') {
      genericResponse.devResetToken = rawResetToken;
      genericResponse.expiresAt = userDoc.resetPasswordExpiresAt;
    }

    return res.json(genericResponse);
  } catch (error) {
    next(error);
  }
});

app.post('/api/auth/reset-password', authLimiter, async (req, res, next) => {
  try {
    const { email, token, newPassword, userType } = req.body || {};
    if (
      !validEmail(email) ||
      typeof token !== 'string' ||
      token.trim().length < 10 ||
      !validPassword(newPassword)
    ) {
      throw new ApiError(
        400,
        'Valid email, reset token, and password (8-72 bytes) are required.'
      );
    }

    const normalizedType =
      typeof userType === 'string' ? userType.trim().toUpperCase() : 'CUSTOMER';
    if (!['CUSTOMER', 'CREATOR'].includes(normalizedType)) {
      throw new ApiError(400, 'userType must be CUSTOMER or CREATOR.');
    }

    const normalizedEmail = email.trim().toLowerCase();
    const tokenHash = hashResetToken(token.trim());
    const Model = normalizedType === 'CREATOR' ? Creator : Customer;

    const updated = await withTransaction(async (session) => {
      const userDoc = await Model.findOne({
        email: normalizedEmail,
        isDeleted: false
      })
        .select('+passwordHash')
        .session(session);
      if (!userDoc || userDoc.accountStatus !== 'Active') {
        throw new ApiError(400, 'Invalid or expired reset token.');
      }
      if (
        !userDoc.resetPasswordTokenHash ||
        !userDoc.resetPasswordExpiresAt ||
        new Date(userDoc.resetPasswordExpiresAt) <= new Date()
      ) {
        throw new ApiError(400, 'Reset token has expired or is invalid.');
      }

      if (!timingSafeEqualStrings(userDoc.resetPasswordTokenHash, tokenHash)) {
        throw new ApiError(400, 'Invalid or expired reset token.');
      }

      userDoc.passwordHash = await bcrypt.hash(newPassword, 12);
      userDoc.resetPasswordTokenHash = undefined;
      userDoc.resetPasswordExpiresAt = undefined;
      userDoc.tokenVersion = (userDoc.tokenVersion || 0) + 1;
      await userDoc.save(session ? { session } : undefined);

      await writeAudit(
        session,
        userDoc._id,
        'PASSWORD_RESET_COMPLETED',
        normalizedType === 'CREATOR' ? 'Creator' : 'Customer',
        userDoc._id,
        req,
        {
          tenantId: normalizeTenantId(userDoc.tenantId),
          actorRole: normalizedType === 'CREATOR' ? 'Creator' : 'Customer',
          actorModel: normalizedType === 'CREATOR' ? 'Creator' : 'Customer',
          creatorId: normalizedType === 'CREATOR' ? userDoc._id : null
        }
      );

      return userDoc;
    });

    return res.json({
      message: 'Password reset successful. Please login with your new password.',
      userId: updated._id
    });
  } catch (error) {
    next(error);
  }
});

app.post('/api/admin/login', authLimiter, async (req, res, next) => {
  try {
    const { email, password } = req.body || {};
    if (!validEmail(email) || typeof password !== 'string') {
      throw new ApiError(400, 'Valid email and password are required.');
    }
    const admin = await Creator.findOne({
      email: email.trim().toLowerCase(),
      isDeleted: false,
      role: { $in: ['Admin', 'SuperAdmin'] }
    }).select('+passwordHash');
    if (
      !admin ||
      !admin.passwordHash ||
      !(await bcrypt.compare(password, admin.passwordHash))
    ) {
      throw new ApiError(401, 'Invalid admin credentials.');
    }
    if (admin.accountStatus !== 'Active' || !admin.isVerified) {
      throw new ApiError(403, 'Admin account is inactive.');
    }
    const token = createToken(
      { creatorId: admin._id.toString(), tokenVersion: admin.tokenVersion },
      '1d'
    );
    res.json({ message: 'Admin login successful.', token, role: admin.role });
  } catch (error) {
    next(error);
  }
});

app.post('/api/auth/logout', authenticateCreator(), async (req, res, next) => {
  try {
    await Creator.updateOne(
      { _id: req.creatorId },
      { $inc: { tokenVersion: 1 } }
    );
    res.json({ message: 'Logged out successfully.' });
  } catch (error) {
    next(error);
  }
});

// --- SuperAdmin-Only: Admin Management, Block/Unblock, Ledger, Settings & Stuck Recovery ---

app.post(
  '/api/superadmin/admins',
  authenticateCreator(['SuperAdmin']),
  SuperAdminOnlyGuard,
  async (req, res, next) => {
    try {
      const { storeName, storeSlug, ownerName, email, password, phone, tenantId } =
        req.body || {};
      if (
        typeof ownerName !== 'string' ||
        ownerName.trim().length < 2 ||
        !validEmail(email) ||
        !validPassword(password)
      ) {
        throw new ApiError(400, 'Valid ownerName, email, and password are required.');
      }
      const cleanPhone =
        typeof phone === 'string' && phone.trim() ? phone.trim() : '03000000000';
      const slugSource =
        typeof storeSlug === 'string' && storeSlug.trim()
          ? storeSlug
          : `admin-${crypto.randomBytes(3).toString('hex')}`;
      const cleanSlug = validateStoreSlug(slugSource);
      const cleanTenant = normalizeTenantId(tenantId);

      const adminDoc = await Creator.create({
        tenantId: cleanTenant,
        storeName:
          typeof storeName === 'string' && storeName.trim()
            ? storeName.trim().slice(0, 100)
            : 'Operations Admin',
        storeSlug: cleanSlug,
        ownerName: ownerName.trim().slice(0, 100),
        email: email.trim().toLowerCase(),
        phone: cleanPhone,
        passwordHash: await bcrypt.hash(password, 12),
        role: 'Admin',
        isVerified: true,
        accountStatus: 'Active'
      });

      await writeAudit(
        null,
        req.creatorId,
        'CREATE_ADMIN',
        'Creator',
        adminDoc._id,
        req,
        {
          tenantId: cleanTenant,
          actorRole: 'SuperAdmin',
          actorModel: 'Creator',
          targetUserId: adminDoc._id,
          newRole: 'Admin'
        }
      );

      res.status(201).json({
        message: 'Admin created successfully.',
        admin: {
          id: adminDoc._id,
          email: adminDoc.email,
          ownerName: adminDoc.ownerName,
          role: adminDoc.role,
          tenantId: adminDoc.tenantId
        }
      });
    } catch (error) {
      if (error.code === 11000) {
        return next(new ApiError(409, 'Email or slug already exists.'));
      }
      next(error);
    }
  }
);

app.patch(
  '/api/superadmin/users/:id/role',
  authenticateCreator(['SuperAdmin']),
  SuperAdminOnlyGuard,
  async (req, res, next) => {
    try {
      if (!validObjectId(req.params.id)) {
        throw new ApiError(400, 'Invalid user ID.');
      }
      const { role } = req.body || {};
      if (!['Creator', 'Admin', 'SuperAdmin'].includes(role)) {
        throw new ApiError(400, 'Role must be Creator, Admin, or SuperAdmin.');
      }
      if (String(req.params.id) === String(req.creatorId) && role !== 'SuperAdmin') {
        throw new ApiError(400, 'SuperAdmin cannot demote self.');
      }

      const target = await Creator.findOneAndUpdate(
        { _id: req.params.id, isDeleted: false },
        {
          $set: { role, isVerified: true, accountStatus: 'Active' },
          $inc: { tokenVersion: 1 }
        },
        { new: true, runValidators: true, allowSensitiveUpdate: true }
      ).select('-passwordHash -tokenVersion -refreshTokenJti');

      if (!target) {
        throw new ApiError(404, 'User not found.');
      }

      await writeAudit(
        null,
        req.creatorId,
        'CHANGE_USER_ROLE',
        'Creator',
        target._id,
        req,
        {
          tenantId: normalizeTenantId(target.tenantId),
          actorRole: 'SuperAdmin',
          actorModel: 'Creator',
          targetUserId: target._id,
          newRole: role
        }
      );

      res.json({ message: 'User role updated.', user: target });
    } catch (error) {
      next(error);
    }
  }
);

app.delete(
  '/api/superadmin/admins/:id',
  authenticateCreator(['SuperAdmin']),
  SuperAdminOnlyGuard,
  async (req, res, next) => {
    try {
      if (!validObjectId(req.params.id)) {
        throw new ApiError(400, 'Invalid admin ID.');
      }
      if (String(req.params.id) === String(req.creatorId)) {
        throw new ApiError(400, 'SuperAdmin cannot remove self.');
      }

      const removed = await Creator.findOneAndUpdate(
        { _id: req.params.id, role: 'Admin', isDeleted: false },
        {
          $set: { isDeleted: true, accountStatus: 'Suspended' },
          $inc: { tokenVersion: 1 }
        },
        { new: true, allowSensitiveUpdate: true }
      ).select('-passwordHash -tokenVersion -refreshTokenJti');

      if (!removed) {
        throw new ApiError(404, 'Admin not found.');
      }

      await writeAudit(
        null,
        req.creatorId,
        'REMOVE_ADMIN',
        'Creator',
        removed._id,
        req,
        {
          tenantId: normalizeTenantId(removed.tenantId),
          actorRole: 'SuperAdmin',
          actorModel: 'Creator',
          targetUserId: removed._id
        }
      );

      res.json({ message: 'Admin removed successfully.', adminId: removed._id });
    } catch (error) {
      next(error);
    }
  }
);

app.patch(
  '/api/superadmin/users/:id/block-status',
  authenticateCreator(['SuperAdmin']),
  SuperAdminOnlyGuard,
  async (req, res, next) => {
    try {
      if (!validObjectId(req.params.id)) {
        throw new ApiError(400, 'Invalid user ID.');
      }
      const { blocked, userType, reason } = req.body || {};
      if (typeof blocked !== 'boolean') {
        throw new ApiError(400, 'blocked must be a boolean.');
      }
      if (String(req.params.id) === String(req.creatorId) && blocked) {
        throw new ApiError(400, 'SuperAdmin cannot block self.');
      }

      const normalizedType =
        typeof userType === 'string' ? userType.trim().toUpperCase() : 'CREATOR';
      const Model = normalizedType === 'CUSTOMER' ? Customer : Creator;
      const targetModelName = normalizedType === 'CUSTOMER' ? 'Customer' : 'Creator';

      const nextStatus = blocked ? 'Suspended' : 'Active';
      const updated = await Model.findOneAndUpdate(
        { _id: req.params.id, isDeleted: false },
        {
          $set: { accountStatus: nextStatus },
          $inc: { tokenVersion: 1 }
        },
        { new: true, runValidators: true, allowSensitiveUpdate: true }
      ).select('-passwordHash -tokenVersion -refreshTokenJti');

      if (!updated) {
        throw new ApiError(404, 'User not found.');
      }

      await writeAudit(
        null,
        req.creatorId,
        blocked ? 'BLOCK_USER' : 'UNBLOCK_USER',
        targetModelName,
        updated._id,
        req,
        {
          tenantId: normalizeTenantId(updated.tenantId),
          actorRole: 'SuperAdmin',
          actorModel: 'Creator',
          targetUserId: updated._id,
          blocked,
          reason: typeof reason === 'string' ? reason.trim().slice(0, 300) : ''
        }
      );

      res.json({
        message: blocked ? 'User blocked.' : 'User unblocked.',
        user: updated
      });
    } catch (error) {
      next(error);
    }
  }
);

app.patch(
  '/api/admin/creators/:id/verify',
  authenticateCreator(['SuperAdmin']),
  SuperAdminOnlyGuard,
  async (req, res, next) => {
    try {
      if (!validObjectId(req.params.id)) {
        throw new ApiError(400, 'Invalid creator ID.');
      }
      const creator = await Creator.findOneAndUpdate(
        { _id: req.params.id, role: 'Creator', isDeleted: false },
        { $set: { isVerified: true, accountStatus: 'Active' } },
        { new: true, runValidators: true, allowSensitiveUpdate: true }
      ).select('-passwordHash -tokenVersion -refreshTokenJti');
      if (!creator) {
        throw new ApiError(404, 'Creator not found.');
      }
      await writeAudit(
        null,
        req.creatorId,
        'VERIFY_CREATOR',
        'Creator',
        creator._id,
        req,
        {
          tenantId: normalizeTenantId(creator.tenantId),
          actorRole: req.creatorRole,
          actorModel: 'Creator',
          creatorId: creator._id
        }
      );
      res.json({ message: 'Creator verified successfully.', creator });
    } catch (error) {
      next(error);
    }
  }
);

app.post(
  '/api/superadmin/ledger/adjust',
  authenticateCreator(['SuperAdmin']),
  SuperAdminOnlyGuard,
  async (req, res, next) => {
    try {
      const { creatorId, pendingDelta, earningsDelta, holdDelta, reason } =
        req.body || {};
      if (!validObjectId(creatorId)) {
        throw new ApiError(400, 'Valid creatorId is required.');
      }
      const pDelta = pendingDelta !== undefined ? Number(pendingDelta) : 0;
      const eDelta = earningsDelta !== undefined ? Number(earningsDelta) : 0;
      const hDelta = holdDelta !== undefined ? Number(holdDelta) : 0;
      if (
        !Number.isSafeInteger(pDelta) ||
        !Number.isSafeInteger(eDelta) ||
        !Number.isSafeInteger(hDelta)
      ) {
        throw new ApiError(400, 'Ledger deltas must be safe integers.');
      }
      if (
        typeof reason !== 'string' ||
        reason.trim().length < 3 ||
        reason.trim().length > 300
      ) {
        throw new ApiError(400, 'Ledger adjustment reason is required.');
      }

      const updatedCreator = await withTransaction(async (session) => {
        const doc = await Creator.findOne({
          _id: creatorId,
          isDeleted: false
        }).session(session);
        if (!doc) {
          throw new ApiError(404, 'Creator not found.');
        }

        const nextPending = (Number(doc.pendingBalance) || 0) + pDelta;
        const nextEarnings = (Number(doc.earningsBalance) || 0) + eDelta;
        const nextHold = (Number(doc.refundHoldBalance) || 0) + hDelta;
        if (nextPending < 0 || nextEarnings < 0 || nextHold < 0) {
          throw new ApiError(400, 'Ledger adjustment cannot result in negative balance.');
        }

        const before = {
          pendingBalance: Number(doc.pendingBalance) || 0,
          earningsBalance: Number(doc.earningsBalance) || 0,
          refundHoldBalance: Number(doc.refundHoldBalance) || 0
        };

        doc.pendingBalance = nextPending;
        doc.earningsBalance = nextEarnings;
        doc.refundHoldBalance = nextHold;
        await doc.save(session ? { session } : undefined);

        await writeAudit(
          session,
          req.creatorId,
          'SUPERADMIN_LEDGER_ADJUST',
          'Creator',
          doc._id,
          req,
          {
            tenantId: normalizeTenantId(doc.tenantId),
            actorRole: 'SuperAdmin',
            actorModel: 'Creator',
            creatorId: doc._id,
            reason: reason.trim(),
            changes: {
              before,
              after: {
                pendingBalance: nextPending,
                earningsBalance: nextEarnings,
                refundHoldBalance: nextHold
              }
            }
          }
        );

        return doc;
      });

      res.json({
        message: 'Ledger adjusted by SuperAdmin.',
        creatorId: updatedCreator._id,
        balances: {
          pendingBalance: updatedCreator.pendingBalance,
          earningsBalance: updatedCreator.earningsBalance,
          refundHoldBalance: updatedCreator.refundHoldBalance
        }
      });
    } catch (error) {
      next(error);
    }
  }
);

app.post(
  '/api/superadmin/orders/:id/recover',
  authenticateCreator(['SuperAdmin']),
  SuperAdminOnlyGuard,
  async (req, res, next) => {
    try {
      if (!validObjectId(req.params.id)) {
        throw new ApiError(400, 'Invalid order ID.');
      }
      const { action, reason, paymentReference } = req.body || {};
      if (!['MARK_PAID', 'CANCEL_AND_RESTORE', 'DELETE_DELIVERED'].includes(action)) {
        throw new ApiError(
          400,
          'action must be MARK_PAID, CANCEL_AND_RESTORE, or DELETE_DELIVERED.'
        );
      }

      const cleanReason =
        typeof reason === 'string' && reason.trim()
          ? reason.trim().slice(0, 300)
          : 'Recovered by SuperAdmin';

      const outcome = await withTransaction(async (session) => {
        const order = await Order.findById(req.params.id).session(session);
        if (!order) {
          throw new ApiError(404, 'Order not found.');
        }

        if (action === 'MARK_PAID') {
          if (order.paymentStatus === 'Paid') {
            return { order, action };
          }
          const settled = await reconcileOrderPaymentViaModel(session, order, {
            outcome: 'PAID',
            paymentReference:
              typeof paymentReference === 'string' && paymentReference.trim()
                ? paymentReference.trim()
                : order.paymentReference || `RECOV-${Date.now()}`,
            expectedAmountMinor: Number(order.totalAmount) || 0,
            actorId: req.creatorId,
            req
          });
          return { order: settled, action };
        }

        if (action === 'CANCEL_AND_RESTORE') {
          if (order.paymentStatus === 'Paid') {
            throw new ApiError(400, 'Paid order requires refund before cancellation.');
          }
          if (order.orderStatus !== 'Cancelled') {
            if (order.paymentMethod === 'COD') {
              await restoreStockAndReleasePending(session, order);
            } else {
              await restoreStockOnly(session, order);
            }
            order.orderStatus = 'Cancelled';
            order.cancellationReason = cleanReason;
            await order.save(session ? { session } : undefined);
          }
          await writeAudit(
            session,
            req.creatorId,
            'SUPERADMIN_RECOVER_CANCEL_ORDER',
            'Order',
            order._id,
            req,
            {
              tenantId: normalizeTenantId(order.tenantId),
              actorRole: 'SuperAdmin',
              actorModel: 'Creator',
              creatorId: order.creatorId,
              reason: cleanReason
            }
          );
          return { order, action };
        }

        if (action === 'DELETE_DELIVERED') {
          if (order.orderStatus !== 'Delivered') {
            throw new ApiError(400, 'DELETE_DELIVERED applies to Delivered orders.');
          }
          const deletedId = order._id;
          await order.deleteOne(session ? { session } : undefined);
          await writeAudit(
            session,
            req.creatorId,
            'SUPERADMIN_DELETE_DELIVERED_ORDER',
            'Order',
            deletedId,
            req,
            {
              tenantId: normalizeTenantId(order.tenantId),
              actorRole: 'SuperAdmin',
              actorModel: 'Creator',
              creatorId: order.creatorId,
              orderNumber: order.orderNumber,
              reason: cleanReason
            }
          );
          return { deletedOrderId: deletedId, action };
        }
      });

      res.json({ message: 'Order recovery action completed.', ...outcome });
    } catch (error) {
      next(error);
    }
  }
);

// --- Sub-Part 4.3: Public Storefront Route ---

app.get('/api/store/:slug', async (req, res, next) => {
  try {
    const cleanSlug = validateStoreSlug(req.params.slug);
    const { page, limit, skip } = parsePagination(req.query);

    const creator = await Creator.findOne({
      storeSlug: cleanSlug,
      role: 'Creator',
      isDeleted: false,
      isVerified: true,
      accountStatus: 'Active'
    }).lean();

    if (!creator) {
      throw new ApiError(404, 'Store not found.');
    }

    const productFilter = {
      tenantId: normalizeTenantId(creator.tenantId),
      creatorId: creator._id,
      isActive: true,
      isDeleted: false
    };
    if (typeof req.query.category === 'string' && req.query.category.trim()) {
      productFilter.category = req.query.category.trim();
    }

    const visibleResult = await fetchVisibleProductsForCreator(
      creator,
      productFilter,
      { page, limit, skip }
    );

    res.json({
      store: buildPublicStoreProfile(creator),
      products: visibleResult.products,
      visibility: {
        policy: EXPIRED_PLAN_STOREFRONT_MODE,
        quotaCapApplied: visibleResult.quotaCapApplied,
        visibleQuotaLimit: visibleResult.visibleQuotaLimit
      },
      pagination: buildPaginationMeta(page, limit, visibleResult.totalProducts)
    });
  } catch (error) {
    next(error);
  }
});

// --- Sub-Part 4.4: Tiered Subscription Plans & Billing Routes ---

app.get('/api/subscription/plans', (req, res) => {
  res.json({ plans: Object.values(SUBSCRIPTION_PLANS) });
});

app.get(
  '/api/creator/subscription',
  authenticateCreator(['Creator']),
  async (req, res, next) => {
    try {
      const resolved = resolveEffectiveSubscription(req.creator);
      const usedProducts = await Product.countDocuments({
        tenantId: normalizeTenantId(req.creator.tenantId),
        creatorId: req.creatorId,
        isDeleted: false
      });
      const remainingProducts = Math.max(
        0,
        resolved.plan.maxProducts - usedProducts
      );

      res.json({
        subscription: {
          configuredPlanCode: resolved.configuredPlanCode,
          effectivePlanCode: resolved.effectivePlanCode,
          effectiveStatus: resolved.effectiveStatus,
          isExpired: resolved.isExpired,
          startedAt: resolved.startedAt,
          expiresAt: resolved.expiresAt,
          plan: resolved.plan,
          pendingPaymentReference:
            req.creator.subscription?.pendingPaymentReference || '',
          pendingPlanCode: req.creator.subscription?.pendingPlanCode || '',
          billingHistory: req.creator.subscription?.billingHistory || []
        },
        quota: {
          usedProducts,
          maxProducts: resolved.plan.maxProducts,
          remainingProducts
        },
        storefrontVisibilityPolicy: EXPIRED_PLAN_STOREFRONT_MODE
      });
    } catch (error) {
      next(error);
    }
  }
);

app.post(
  '/api/creator/subscription/subscribe',
  authenticateCreator(['Creator']),
  async (req, res, next) => {
    try {
      const { planCode, paymentMethod, paymentDetails } = req.body || {};
      if (typeof planCode !== 'string' || !SUBSCRIPTION_PLANS[planCode]) {
        throw new ApiError(
          400,
          'Invalid planCode. Supported: FREE, STARTER, PRO.'
        );
      }

      const targetPlan = SUBSCRIPTION_PLANS[planCode];

      if (targetPlan.price === 0) {
        const updated = await withTransaction(async (session) => {
          const creator = await Creator.findById(req.creatorId).session(session);
          if (!creator) {
            throw new ApiError(404, 'Creator not found.');
          }
          activateSubscriptionOnCreator(
            creator,
            targetPlan.code,
            'FREE_PLAN',
            'FREE'
          );
          await creator.save(session ? { session } : undefined);
          await writeAudit(
            session,
            req.creatorId,
            'SUBSCRIBE_FREE_PLAN',
            'Creator',
            creator._id,
            req,
            {
              tenantId: normalizeTenantId(creator.tenantId),
              actorRole: 'Creator',
              actorModel: 'Creator',
              creatorId: creator._id,
              planCode: targetPlan.code
            }
          );
          return creator;
        });
        return res.json({
          message: 'Subscription switched to FREE plan.',
          subscription: resolveEffectiveSubscription(updated)
        });
      }

      const validatedDetails = validatePaymentMethodAndDetails(
        paymentMethod,
        paymentDetails,
        VALID_SUBSCRIPTION_PAYMENT_METHODS
      );

      const planMinorAmount = normalizeStoredAmountToMinor(targetPlan.price);

      if (paymentMethod === 'JAZZCASH') {
        const txnRefNo = `SJC${crypto.randomBytes(7).toString('hex').toUpperCase()}`;
        const jcAmount = computeGatewayMinorAmount(
          planMinorAmount,
          JAZZCASH_AMOUNT_MULTIPLIER
        );
        const jcResponse = await chargeJazzCashMWallet({
          amountUnit: jcAmount,
          txnRefNo,
          billRefNo: `SUB-${targetPlan.code}`.slice(-20),
          description: `Subscription ${targetPlan.code}`,
          mobileNumber: validatedDetails.mobileNumber,
          cnicLast6: validatedDetails.cnicLast6
        });

        const respCode = String(jcResponse?.pp_ResponseCode || '');
        const refId =
          jcResponse?.pp_TxnRefNo ||
          jcResponse?.pp_RetrievalReferenceNo ||
          txnRefNo;

        if (respCode === '124' || respCode === '157') {
          await withTransaction(async (session) => {
            const creator = await Creator.findById(req.creatorId).session(session);
            if (!creator) {
              throw new ApiError(404, 'Creator not found.');
            }
            recordPendingSubscriptionReference(creator, {
              planCode: targetPlan.code,
              amount: targetPlan.price,
              paymentMethod: 'JAZZCASH',
              paymentReference: refId
            });
            await creator.save(session ? { session } : undefined);
            await writeAudit(
              session,
              req.creatorId,
              'SUBSCRIPTION_PROCESSING_JAZZCASH',
              'Creator',
              creator._id,
              req,
              {
                tenantId: normalizeTenantId(creator.tenantId),
                actorRole: 'Creator',
                actorModel: 'Creator',
                creatorId: creator._id,
                planCode: targetPlan.code,
                paymentReference: refId,
                maskedMobile: validatedDetails.maskedMobile
              }
            );
          });

          return res.status(202).json({
            message:
              'JazzCash subscription payment is pending MPIN confirmation on mobile.',
            status: 'Processing',
            txnRefNo,
            paymentReference: refId
          });
        }

        if (respCode !== '000') {
          throw new ApiError(
            402,
            `JazzCash subscription payment failed: ${jcResponse?.pp_ResponseMessage || 'Declined'}`
          );
        }

        const updated = await withTransaction(async (session) => {
          const creator = await Creator.findById(req.creatorId).session(session);
          if (!creator) {
            throw new ApiError(404, 'Creator not found.');
          }
          activateSubscriptionOnCreator(
            creator,
            targetPlan.code,
            refId,
            'JAZZCASH'
          );
          await creator.save(session ? { session } : undefined);
          await writeAudit(
            session,
            req.creatorId,
            'SUBSCRIPTION_PAID_JAZZCASH',
            'Creator',
            creator._id,
            req,
            {
              tenantId: normalizeTenantId(creator.tenantId),
              actorRole: 'Creator',
              actorModel: 'Creator',
              creatorId: creator._id,
              planCode: targetPlan.code,
              paymentReference: refId,
              maskedMobile: validatedDetails.maskedMobile
            }
          );
          return creator;
        });

        return res.json({
          message: `Subscription ${targetPlan.code} activated via JazzCash.`,
          subscription: resolveEffectiveSubscription(updated)
        });
      }

      if (paymentMethod === 'EASYPAISA') {
        const orderRefNum = `SEP${crypto.randomBytes(7).toString('hex').toUpperCase()}`;
        const epResponse = await chargeEasyPaisaMobileAccount({
          amountMinor: planMinorAmount,
          orderRefNum,
          mobileNumber: validatedDetails.mobileNumber,
          email: validatedDetails.email || req.creator.email,
          description: `Subscription ${targetPlan.code}`
        });

        const respCode = String(epResponse?.responseCode || '');
        const refId =
          epResponse?.transactionId || epResponse?.orderId || orderRefNum;

        if (respCode === '0001' || respCode === 'PENDING') {
          await withTransaction(async (session) => {
            const creator = await Creator.findById(req.creatorId).session(session);
            if (!creator) {
              throw new ApiError(404, 'Creator not found.');
            }
            recordPendingSubscriptionReference(creator, {
              planCode: targetPlan.code,
              amount: targetPlan.price,
              paymentMethod: 'EASYPAISA',
              paymentReference: refId
            });
            await creator.save(session ? { session } : undefined);
            await writeAudit(
              session,
              req.creatorId,
              'SUBSCRIPTION_PROCESSING_EASYPAISA',
              'Creator',
              creator._id,
              req,
              {
                tenantId: normalizeTenantId(creator.tenantId),
                actorRole: 'Creator',
                actorModel: 'Creator',
                creatorId: creator._id,
                planCode: targetPlan.code,
                paymentReference: refId,
                maskedMobile: validatedDetails.maskedMobile
              }
            );
          });

          return res.status(202).json({
            message:
              'EasyPaisa subscription payment is pending mobile wallet approval.',
            status: 'Processing',
            orderRefNum,
            paymentReference: refId
          });
        }

        if (respCode !== '0000' && respCode !== '000') {
          throw new ApiError(
            402,
            `EasyPaisa subscription payment failed: ${epResponse?.responseDesc || 'Declined'}`
          );
        }

        const updated = await withTransaction(async (session) => {
          const creator = await Creator.findById(req.creatorId).session(session);
          if (!creator) {
            throw new ApiError(404, 'Creator not found.');
          }
          activateSubscriptionOnCreator(
            creator,
            targetPlan.code,
            refId,
            'EASYPAISA'
          );
          await creator.save(session ? { session } : undefined);
          await writeAudit(
            session,
            req.creatorId,
            'SUBSCRIPTION_PAID_EASYPAISA',
            'Creator',
            creator._id,
            req,
            {
              tenantId: normalizeTenantId(creator.tenantId),
              actorRole: 'Creator',
              actorModel: 'Creator',
              creatorId: creator._id,
              planCode: targetPlan.code,
              paymentReference: refId,
              maskedMobile: validatedDetails.maskedMobile
            }
          );
          return creator;
        });

        return res.json({
          message: `Subscription ${targetPlan.code} activated via EasyPaisa.`,
          subscription: resolveEffectiveSubscription(updated)
        });
      }

      if (paymentMethod === 'CARD') {
        const idempotencySeed = crypto.randomBytes(6).toString('hex');
        const intent = await createStripePaymentIntent({
          amountMinor: planMinorAmount,
          currency: STRIPE_CURRENCY,
          metadata: {
            purpose: 'SUBSCRIPTION',
            creatorId: req.creatorId.toString(),
            planCode: targetPlan.code
          },
          idempotencyKey: `sub-${req.creatorId.toString()}-${targetPlan.code}-${idempotencySeed}`
        });

        await withTransaction(async (session) => {
          const creator = await Creator.findById(req.creatorId).session(session);
          if (creator) {
            recordPendingSubscriptionReference(creator, {
              planCode: targetPlan.code,
              amount: targetPlan.price,
              paymentMethod: 'CARD',
              paymentReference: intent.id
            });
            await creator.save(session ? { session } : undefined);
          }
        });

        return res.status(201).json({
          message:
            'Subscription card payment intent created. Complete payment on client; webhook activates plan.',
          payment: {
            provider: 'STRIPE',
            planCode: targetPlan.code,
            amountMinor: planMinorAmount,
            paymentIntentId: intent.id,
            clientSecret: intent.client_secret,
            status: intent.status
          }
        });
      }
    } catch (error) {
      next(error);
    }
  }
);

app.patch(
  '/api/admin/creators/:id/subscription',
  authenticateCreator(['SuperAdmin']),
  SuperAdminOnlyGuard,
  async (req, res, next) => {
    try {
      if (!validObjectId(req.params.id)) {
        throw new ApiError(400, 'Invalid creator ID.');
      }
      const { planCode, durationDays } = req.body || {};

      if (typeof planCode !== 'string' || !SUBSCRIPTION_PLANS[planCode]) {
        throw new ApiError(400, 'Invalid planCode.');
      }
      const days =
        durationDays === undefined
          ? SUBSCRIPTION_PLANS[planCode].durationDays
          : Number(durationDays);
      if (!Number.isSafeInteger(days) || days < 0 || days > 3650) {
        throw new ApiError(400, 'Invalid durationDays.');
      }

      const updated = await withTransaction(async (session) => {
        const creator = await Creator.findOne({
          _id: req.params.id,
          role: 'Creator',
          isDeleted: false
        }).session(session);
        if (!creator) {
          throw new ApiError(404, 'Creator not found.');
        }

        const now = new Date();
        const expiresAt =
          days > 0 ? new Date(now.getTime() + days * 24 * 60 * 60 * 1000) : null;

        creator.subscription = {
          planCode,
          status: 'ACTIVE',
          startedAt: creator.subscription?.startedAt || now,
          renewedAt: now,
          expiresAt,
          lastPaymentIntentId: `ADMIN_GRANT_${req.creatorId.toString()}`,
          lastPaymentMethod: 'ADMIN_GRANT'
        };

        await creator.save(session ? { session } : undefined);
        await writeAudit(
          session,
          req.creatorId,
          'ADMIN_UPDATE_SUBSCRIPTION',
          'Creator',
          creator._id,
          req,
          {
            tenantId: normalizeTenantId(creator.tenantId),
            actorRole: req.creatorRole,
            actorModel: 'Creator',
            creatorId: creator._id,
            planCode,
            durationDays: days
          }
        );
        return creator;
      });

      res.json({
        message: 'Creator subscription updated.',
        subscription: resolveEffectiveSubscription(updated)
      });
    } catch (error) {
      next(error);
    }
  }
);

// --- Sub-Part 4.5: Payout Method, Wallet, Withdrawal & Disbursement Routes ---

app.put(
  '/api/creator/payout-method',
  authenticateCreator(['Creator']),
  async (req, res, next) => {
    try {
      const { methodType, accountTitle, accountNumber, bankName } = req.body || {};
      if (
        typeof methodType !== 'string' ||
        !VALID_PAYOUT_METHODS.includes(methodType)
      ) {
        throw new ApiError(
          400,
          'Invalid payout method. Supported: BANK_TRANSFER, JAZZCASH, EASYPAISA.'
        );
      }
      if (
        typeof accountTitle !== 'string' ||
        accountTitle.trim().length < 2 ||
        accountTitle.trim().length > 100
      ) {
        throw new ApiError(400, 'Valid accountTitle is required.');
      }
      if (typeof accountNumber !== 'string') {
        throw new ApiError(400, 'Valid accountNumber is required.');
      }
      const cleanAccount = accountNumber.trim();
      if (methodType === 'JAZZCASH' || methodType === 'EASYPAISA') {
        if (!validPkMobile(cleanAccount)) {
          throw new ApiError(
            400,
            'Wallet accountNumber must be a valid 03XXXXXXXXX number.'
          );
        }
      } else if (!/^[A-Z0-9]{8,34}$/i.test(cleanAccount)) {
        throw new ApiError(400, 'Invalid bank account or IBAN format.');
      }

      const cleanBankName =
        typeof bankName === 'string' ? bankName.trim().slice(0, 80) : '';
      if (methodType === 'BANK_TRANSFER' && !cleanBankName) {
        throw new ApiError(400, 'bankName is required for BANK_TRANSFER.');
      }

      const updated = await Creator.findByIdAndUpdate(
        req.creatorId,
        {
          $set: {
            payoutMethod: {
              methodType,
              accountTitle: accountTitle.trim(),
              mobileAccount:
                methodType === 'JAZZCASH' || methodType === 'EASYPAISA'
                  ? cleanAccount
                  : '',
              bankName: cleanBankName,
              ibanOrAccount:
                methodType === 'BANK_TRANSFER' ? cleanAccount.toUpperCase() : '',
              isConfigured: true
            }
          }
        },
        { new: true, runValidators: true }
      ).select(
        'payoutMethod earningsBalance pendingBalance payoutLockedBalance refundHoldBalance'
      );

      await writeAudit(
        null,
        req.creatorId,
        'UPDATE_PAYOUT_METHOD',
        'Creator',
        req.creatorId,
        req,
        {
          tenantId: normalizeTenantId(req.creator.tenantId),
          actorRole: 'Creator',
          actorModel: 'Creator',
          creatorId: req.creatorId,
          methodType
        }
      );

      res.json({ message: 'Payout method updated.', wallet: updated });
    } catch (error) {
      next(error);
    }
  }
);

app.post(
  '/api/creator/payouts',
  authenticateCreator(['Creator']),
  async (req, res, next) => {
    try {
      const { amount } = req.body || {};
      const amountMinor = safeInteger(amount, MIN_PAYOUT_AMOUNT_MINOR)
        ? amount
        : typeof amount === 'number' && amount >= MIN_PAYOUT_AMOUNT_MINOR / MINOR_UNIT_FACTOR
          ? toMinorUnits(amount)
          : null;

      if (!safeInteger(amountMinor, MIN_PAYOUT_AMOUNT_MINOR)) {
        throw new ApiError(
          400,
          `Payout amount must be a safe integer of at least ${MIN_PAYOUT_AMOUNT_MINOR} minor units.`
        );
      }

      const payout = await withTransaction(async (session) => {
        const creator = await Creator.findById(req.creatorId).session(session);
        if (!creator) {
          throw new ApiError(404, 'Creator not found.');
        }
        if ((creator.refundHoldBalance || 0) > 0) {
          throw new ApiError(
            409,
            'Payouts are on hold due to an active refund balance deficit.'
          );
        }
        const resolvedAccount =
          creator.payoutMethod?.methodType === 'BANK_TRANSFER'
            ? creator.payoutMethod?.ibanOrAccount
            : creator.payoutMethod?.mobileAccount;
        if (!creator.payoutMethod?.methodType || !resolvedAccount) {
          throw new ApiError(
            400,
            'Configure a valid payout method before requesting withdrawal.'
          );
        }

        const existingPending = await Payout.countDocuments({
          creatorId: creator._id,
          status: { $in: ['Pending', 'Processing'] }
        }).session(session);
        if (existingPending > 0) {
          throw new ApiError(
            409,
            'You already have an active payout request in progress.'
          );
        }

        const debit = await Creator.updateOne(
          { _id: creator._id, earningsBalance: { $gte: amountMinor } },
          { $inc: { earningsBalance: -amountMinor, payoutLockedBalance: amountMinor } },
          session ? { session } : undefined
        );
        if (debit.modifiedCount !== 1) {
          throw new ApiError(
            400,
            'Insufficient available earningsBalance for this payout.'
          );
        }

        const created = session
          ? await Payout.create(
              [
                {
                  creatorId: creator._id,
                  amount: amountMinor,
                  methodSnapshot: {
                    methodType: creator.payoutMethod.methodType,
                    accountTitle: creator.payoutMethod.accountTitle,
                    accountNumber: resolvedAccount,
                    bankName: creator.payoutMethod.bankName || ''
                  },
                  status: 'Pending'
                }
              ],
              { session }
            )
          : [
              await Payout.create({
                creatorId: creator._id,
                amount: amountMinor,
                methodSnapshot: {
                  methodType: creator.payoutMethod.methodType,
                  accountTitle: creator.payoutMethod.accountTitle,
                  accountNumber: resolvedAccount,
                  bankName: creator.payoutMethod.bankName || ''
                },
                status: 'Pending'
              })
            ];

        await writeAudit(
          session,
          req.creatorId,
          'REQUEST_PAYOUT',
          'Payout',
          created[0]._id,
          req,
          {
            tenantId: normalizeTenantId(creator.tenantId),
            actorRole: 'Creator',
            actorModel: 'Creator',
            creatorId: creator._id,
            amount: amountMinor,
            methodType: creator.payoutMethod.methodType
          }
        );

        return created[0];
      });

      res.status(201).json({ message: 'Payout request submitted.', payout });
    } catch (error) {
      next(error);
    }
  }
);

app.get(
  '/api/creator/payouts',
  authenticateCreator(['Creator']),
  async (req, res, next) => {
    try {
      const { page, limit, skip } = parsePagination(req.query);

      const filter = { creatorId: req.creatorId };
      if (req.query.status !== undefined && req.query.status !== '') {
        if (
          typeof req.query.status !== 'string' ||
          !VALID_PAYOUT_STATUSES.includes(req.query.status)
        ) {
          throw new ApiError(400, 'Invalid payout status filter.');
        }
        filter.status = req.query.status;
      }

      const [creatorDoc, payouts, total] = await Promise.all([
        Creator.findById(req.creatorId)
          .select(
            'earningsBalance pendingBalance payoutLockedBalance refundHoldBalance payoutMethod'
          )
          .lean(),
        Payout.find(filter)
          .sort({ createdAt: -1 })
          .skip(skip)
          .limit(limit)
          .lean(),
        Payout.countDocuments(filter)
      ]);

      res.json({
        wallet: creatorDoc,
        payouts,
        pagination: buildPaginationMeta(page, limit, total)
      });
    } catch (error) {
      next(error);
    }
  }
);

// Admin صرف Payout دیکھ سکتا ہے
app.get(
  '/api/admin/payouts',
  authenticateCreator(['Admin', 'SuperAdmin']),
  AdminRoleGuard(['Admin', 'SuperAdmin']),
  async (req, res, next) => {
    try {
      const { page, limit, skip } = parsePagination(req.query);
      const filter = {};
      if (req.query.status !== undefined && req.query.status !== '') {
        if (
          typeof req.query.status !== 'string' ||
          !VALID_PAYOUT_STATUSES.includes(req.query.status)
        ) {
          throw new ApiError(400, 'Invalid payout status filter.');
        }
        filter.status = req.query.status;
      }
      if (req.query.creatorId) {
        if (!validObjectId(req.query.creatorId)) {
          throw new ApiError(400, 'Invalid creatorId filter.');
        }
        filter.creatorId = req.query.creatorId;
      }

      const [payouts, total] = await Promise.all([
        Payout.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
        Payout.countDocuments(filter)
      ]);

      res.json({
        payouts,
        pagination: buildPaginationMeta(page, limit, total)
      });
    } catch (error) {
      next(error);
    }
  }
);

// Payout کو Approve کرنا صرف SuperAdmin کرے گا
app.patch(
  '/api/admin/payouts/:id',
  authenticateCreator(['SuperAdmin']),
  SuperAdminOnlyGuard,
  async (req, res, next) => {
    try {
      if (!validObjectId(req.params.id)) {
        throw new ApiError(400, 'Invalid payout ID.');
      }
      const { status, payoutReference, rejectionReason } = req.body || {};

      if (!['Paid', 'Rejected'].includes(status)) {
        throw new ApiError(
          400,
          'Payout decision status must be Paid or Rejected.'
        );
      }

      const payoutSnapshot = await Payout.findById(req.params.id).lean();
      if (!payoutSnapshot) {
        throw new ApiError(404, 'Payout request not found.');
      }
      if (!['Pending', 'Processing'].includes(payoutSnapshot.status)) {
        throw new ApiError(
          409,
          `Payout is already ${payoutSnapshot.status}.`
        );
      }

      let gatewayDisbursementRef =
        typeof payoutReference === 'string' && payoutReference.trim()
          ? payoutReference.trim().slice(0, 120)
          : '';

      if (status === 'Paid') {
        if (
          !gatewayDisbursementRef &&
          !PAYOUT_DISBURSEMENT_URL &&
          !PAYOUT_ALLOW_MANUAL_DISBURSEMENT
        ) {
          throw new ApiError(
            400,
            'Valid payoutReference is required when marking Paid.'
          );
        }

        const tentativeRef =
          gatewayDisbursementRef ||
          `PROC-${String(payoutSnapshot._id).slice(-8).toUpperCase()}`;

        await withTransaction(async (session) => {
          const p = await Payout.findOneAndUpdate(
            { _id: req.params.id, status: { $in: ['Pending', 'Processing'] } },
            {
              $set: {
                status: 'Processing',
                payoutReference: tentativeRef,
                processedBy: req.creatorId
              }
            },
            session ? { new: true, session } : { new: true }
          );
          if (!p) {
            throw new ApiError(409, 'Payout could not be locked for processing.');
          }
        });

        let disbursement;
        try {
          disbursement = await executePayoutDisbursement({
            payoutId: payoutSnapshot._id,
            creatorId: payoutSnapshot.creatorId,
            amountMinor: payoutSnapshot.amount,
            methodSnapshot: payoutSnapshot.methodSnapshot
          });
        } catch (disbErr) {
          await Payout.updateOne(
            { _id: req.params.id, status: 'Processing' },
            {
              $set: {
                status: 'Pending',
                rejectionReason: `Disbursement attempt failed: ${String(disbErr?.message || 'Gateway error').slice(0, 240)}`
              }
            }
          ).catch(() => {});
          throw disbErr;
        }

        if (disbursement.disbursedImmediately && disbursement.referenceId) {
          gatewayDisbursementRef = disbursement.referenceId;
        } else if (!gatewayDisbursementRef) {
          gatewayDisbursementRef = `MANUAL-SET-${String(payoutSnapshot._id).slice(-8).toUpperCase()}`;
        }
      }

      const updatedPayout = await withTransaction(async (session) => {
        const payout = await Payout.findById(req.params.id).session(session);
        if (!payout) {
          throw new ApiError(404, 'Payout request not found.');
        }
        if (!['Pending', 'Processing'].includes(payout.status)) {
          throw new ApiError(409, `Payout is already ${payout.status}.`);
        }

        if (status === 'Paid') {
          const releaseLock = await Creator.updateOne(
            {
              _id: payout.creatorId,
              payoutLockedBalance: { $gte: payout.amount }
            },
            { $inc: { payoutLockedBalance: -payout.amount } },
            session ? { session } : undefined
          );
          if (releaseLock.modifiedCount !== 1) {
            throw new ApiError(409, 'Creator locked balance mismatch.');
          }

          payout.status = 'Paid';
          payout.payoutReference = gatewayDisbursementRef;
          payout.processedBy = req.creatorId;
          payout.processedAt = new Date();
        } else {
          const reason =
            typeof rejectionReason === 'string' && rejectionReason.trim()
              ? rejectionReason.trim().slice(0, 300)
              : 'Rejected by SuperAdmin';

          const refundLock = await Creator.updateOne(
            {
              _id: payout.creatorId,
              payoutLockedBalance: { $gte: payout.amount }
            },
            {
              $inc: {
                payoutLockedBalance: -payout.amount,
                earningsBalance: payout.amount
              }
            },
            session ? { session } : undefined
          );
          if (refundLock.modifiedCount !== 1) {
            throw new ApiError(
              409,
              'Failed to unlock creator balance on rejection.'
            );
          }

          payout.status = 'Rejected';
          payout.rejectionReason = reason;
          payout.processedBy = req.creatorId;
          payout.processedAt = new Date();
        }

        await payout.save(session ? { session } : undefined);
        await writeAudit(
          session,
          req.creatorId,
          `PAYOUT_${status.toUpperCase()}`,
          'Payout',
          payout._id,
          req,
          {
            actorRole: req.creatorRole,
            actorModel: 'Creator',
            creatorId: payout.creatorId,
            amount: payout.amount,
            payoutReference: payout.payoutReference || '',
            rejectionReason: payout.rejectionReason || ''
          }
        );

        return payout;
      });

      res.json({
        message: `Payout ${status.toLowerCase()} successfully.`,
        payout: updatedPayout
      });
    } catch (error) {
      next(error);
    }
  }
);

// --- Sub-Part 4.6: Customer Profile & Addresses ---

app.patch(
  '/api/customer/profile',
  authenticateCustomer,
  async (req, res, next) => {
    try {
      const { name, fullName, phone } = req.body || {};
      const nextName =
        typeof fullName === 'string' && fullName.trim()
          ? fullName.trim()
          : typeof name === 'string'
            ? name.trim()
            : undefined;
      const updates = {};

      if (nextName !== undefined) {
        if (nextName.length < 2 || nextName.length > 100) {
          throw new ApiError(400, 'Name must be between 2 and 100 characters.');
        }
        updates.fullName = nextName;
      }

      if (phone !== undefined) {
        if (typeof phone !== 'string' || !phone.trim() || phone.trim().length > 20) {
          throw new ApiError(400, 'Invalid phone number.');
        }
        updates.phone = phone.trim();
      }

      if (Object.keys(updates).length === 0) {
        throw new ApiError(400, 'No valid profile fields provided.');
      }

      const updatedCustomer = await withTransaction(async (session) => {
        const customer = await Customer.findById(req.customerId).session(session);
        if (!customer) {
          throw new ApiError(404, 'Customer account not found.');
        }
        const before = {
          fullName: getCustomerDisplayName(customer),
          phone: customer.phone || ''
        };
        Object.assign(customer, updates);
        await customer.save(session ? { session } : undefined);

        await writeAudit(
          session,
          req.customerId,
          'UPDATE_CUSTOMER_PROFILE',
          'Customer',
          customer._id,
          req,
          {
            tenantId: normalizeTenantId(customer.tenantId),
            actorRole: 'Customer',
            actorModel: 'Customer',
            changes: {
              before,
              after: {
                fullName: getCustomerDisplayName(customer),
                phone: customer.phone || ''
              }
            }
          }
        );

        return customer;
      });

      const resolvedName = getCustomerDisplayName(updatedCustomer);
      res.json({
        message: 'Customer profile updated.',
        profile: {
          id: updatedCustomer._id,
          name: resolvedName,
          fullName: resolvedName,
          email: updatedCustomer.email,
          phone: updatedCustomer.phone || ''
        }
      });
    } catch (error) {
      next(error);
    }
  }
);

app.post(
  '/api/customer/addresses',
  authenticateCustomer,
  async (req, res, next) => {
    try {
      const validated = validateAddressPayload(req.body, { requireAll: true });
      const savedAddress = await withTransaction(async (session) => {
        const customer = await Customer.findById(req.customerId).session(session);
        if (validated.isDefault === true) {
          customer.addresses.forEach((address) => {
            address.isDefault = false;
          });
        }
        customer.addresses.push({
          label: validated.title,
          recipientName: getCustomerDisplayName(customer) || 'Customer',
          line1: validated.street,
          city: validated.city,
          phone: validated.phone,
          isDefault: validated.isDefault === true || customer.addresses.length === 0
        });
        await customer.save(session ? { session } : undefined);
        return customer.addresses[customer.addresses.length - 1];
      });

      res
        .status(201)
        .json({ message: 'Address saved.', address: savedAddress });
    } catch (error) {
      next(error);
    }
  }
);

app.get(
  '/api/customer/addresses',
  authenticateCustomer,
  async (req, res, next) => {
    try {
      res.json({ addresses: req.customer.addresses });
    } catch (error) {
      next(error);
    }
  }
);

app.patch(
  '/api/customer/addresses/:addressId',
  authenticateCustomer,
  async (req, res, next) => {
    try {
      if (!validObjectId(req.params.addressId)) {
        throw new ApiError(400, 'Invalid address ID.');
      }
      const updates = validateAddressPayload(req.body, { requireAll: false });

      const updatedAddress = await withTransaction(async (session) => {
        const customer = await Customer.findById(req.customerId).session(session);
        if (!customer) {
          throw new ApiError(404, 'Customer account not found.');
        }
        const target = customer.addresses.id(req.params.addressId);
        if (!target) {
          throw new ApiError(404, 'Address not found.');
        }

        if (updates.isDefault === true) {
          customer.addresses.forEach((addr) => {
            addr.isDefault = String(addr._id) === String(target._id);
          });
        }

        if (updates.title !== undefined) target.label = updates.title;
        if (updates.street !== undefined) target.line1 = updates.street;
        if (updates.city !== undefined) target.city = updates.city;
        if (updates.phone !== undefined) target.phone = updates.phone;
        if (updates.isDefault !== undefined) target.isDefault = updates.isDefault;

        await customer.save(session ? { session } : undefined);
        await writeAudit(
          session,
          req.customerId,
          'UPDATE_CUSTOMER_ADDRESS',
          'Customer',
          customer._id,
          req,
          {
            tenantId: normalizeTenantId(customer.tenantId),
            actorRole: 'Customer',
            actorModel: 'Customer',
            addressId: target._id
          }
        );

        return target;
      });

      res.json({ message: 'Address updated.', address: updatedAddress });
    } catch (error) {
      next(error);
    }
  }
);

app.delete(
  '/api/customer/addresses/:addressId',
  authenticateCustomer,
  async (req, res, next) => {
    try {
      if (!validObjectId(req.params.addressId)) {
        throw new ApiError(400, 'Invalid address ID.');
      }

      const result = await withTransaction(async (session) => {
        const customer = await Customer.findById(req.customerId).session(session);
        if (!customer) {
          throw new ApiError(404, 'Customer account not found.');
        }
        const target = customer.addresses.id(req.params.addressId);
        if (!target) {
          throw new ApiError(404, 'Address not found.');
        }

        const wasDefault = Boolean(target.isDefault);
        const removedId = target._id;
        target.deleteOne();

        if (wasDefault && customer.addresses.length > 0) {
          customer.addresses[0].isDefault = true;
        }

        await customer.save(session ? { session } : undefined);
        await writeAudit(
          session,
          req.customerId,
          'DELETE_CUSTOMER_ADDRESS',
          'Customer',
          customer._id,
          req,
          {
            tenantId: normalizeTenantId(customer.tenantId),
            actorRole: 'Customer',
            actorModel: 'Customer',
            addressId: removedId,
            remainingAddresses: customer.addresses.length
          }
        );

        return {
          deletedAddressId: removedId,
          addresses: customer.addresses
        };
      });

      res.json({
        message: 'Address deleted.',
        deletedAddressId: result.deletedAddressId,
        addresses: result.addresses
      });
    } catch (error) {
      next(error);
    }
  }
);

// --- Sub-Part 4.7: Product Routes, Reviews & Quota ---

app.post('/api/products', authenticateCreator(), async (req, res, next) => {
  try {
    const { targetCreatorId, doc } = validateProductPayload(req.body, req);

    const product = await withTransaction(async (session) => {
      const targetCreator = await Creator.findOne({
        _id: targetCreatorId,
        isDeleted: false,
        isVerified: true,
        accountStatus: 'Active'
      }).session(session);
      if (!targetCreator) {
        throw new ApiError(404, 'Target creator is unavailable.');
      }

      await assertProductQuotaAvailable(session, targetCreator);
      const creatorTenantId = normalizeTenantId(targetCreator.tenantId);

      const created = session
        ? await Product.create(
            [
              {
                tenantId: creatorTenantId,
                creatorId: targetCreator._id,
                ...doc
              }
            ],
            { session }
          )
        : [
            await Product.create({
              tenantId: creatorTenantId,
              creatorId: targetCreator._id,
              ...doc
            })
          ];

      await writeAudit(
        session,
        req.creatorId,
        'CREATE_PRODUCT',
        'Product',
        created[0]._id,
        req,
        {
          tenantId: creatorTenantId,
          actorRole: req.creatorRole,
          actorModel: 'Creator',
          creatorId: targetCreator._id,
          sku: doc.sku
        }
      );
      return created[0];
    });

    res
      .status(201)
      .json({ message: 'Product created successfully.', product });
  } catch (error) {
    if (error.code === 11000) {
      return next(new ApiError(409, 'Product SKU already exists.'));
    }
    next(error);
  }
});

app.get('/api/products', async (req, res, next) => {
  try {
    const { page, limit, skip } = parsePagination(req.query);
    const filter = { isActive: true, isDeleted: false };
    if (req.query.creatorId) {
      if (!validObjectId(req.query.creatorId)) {
        throw new ApiError(400, 'Invalid creator ID.');
      }
      filter.creatorId = req.query.creatorId;
    }
    if (typeof req.query.category === 'string' && req.query.category.trim()) {
      filter.category = req.query.category.trim();
    }

    if (filter.creatorId) {
      const creator = await Creator.findOne({
        _id: filter.creatorId,
        isDeleted: false,
        isVerified: true,
        accountStatus: 'Active'
      }).lean();

      if (creator) {
        const visibleResult = await fetchVisibleProductsForCreator(
          creator,
          filter,
          { page, limit, skip }
        );
        return res.json({
          products: visibleResult.products,
          visibility: {
            policy: EXPIRED_PLAN_STOREFRONT_MODE,
            quotaCapApplied: visibleResult.quotaCapApplied,
            visibleQuotaLimit: visibleResult.visibleQuotaLimit
          },
          pagination: buildPaginationMeta(
            page,
            limit,
            visibleResult.totalProducts
          )
        });
      }
    }

    const [products, total] = await Promise.all([
      Product.find(filter)
        .select('-__v')
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      Product.countDocuments(filter)
    ]);
    res.json({
      products,
      pagination: buildPaginationMeta(page, limit, total)
    });
  } catch (error) {
    next(error);
  }
});

app.get('/api/products/:id/reviews', async (req, res, next) => {
  try {
    if (!validObjectId(req.params.id)) {
      throw new ApiError(400, 'Invalid product ID.');
    }
    const { page, limit, skip } = parsePagination(req.query, 10, 50);

    const product = await Product.findOne({
      _id: req.params.id,
      isDeleted: false
    })
      .select('name reviews ratingsAverage ratingsQuantity')
      .lean();

    if (!product) {
      throw new ApiError(404, 'Product not found.');
    }

    const allReviews = Array.isArray(product.reviews)
      ? [...product.reviews].reverse()
      : [];
    const paginatedReviews = allReviews.slice(skip, skip + limit);

    res.json({
      productId: product._id,
      productName: product.name,
      averageRating: product.ratingsAverage ?? 0,
      reviewCount: product.ratingsQuantity ?? allReviews.length,
      reviews: paginatedReviews,
      pagination: buildPaginationMeta(page, limit, allReviews.length)
    });
  } catch (error) {
    next(error);
  }
});

app.post(
  '/api/products/:id/reviews',
  authenticateCustomer,
  async (req, res, next) => {
    try {
      if (!validObjectId(req.params.id)) {
        throw new ApiError(400, 'Invalid product ID.');
      }
      const { rating, comment } = req.body || {};

      if (!Number.isSafeInteger(rating) || rating < 1 || rating > 5) {
        throw new ApiError(400, 'Rating must be an integer between 1 and 5.');
      }
      if (comment !== undefined && typeof comment !== 'string') {
        throw new ApiError(400, 'Comment must be a string.');
      }
      const cleanComment =
        typeof comment === 'string' ? comment.trim().slice(0, 1000) : '';

      const reviewOutcome = await withTransaction(async (session) => {
        const product = await Product.findOne({
          _id: req.params.id,
          isDeleted: false
        }).session(session);
        if (!product) {
          throw new ApiError(404, 'Product not found.');
        }

        const deliveredPurchase = await Order.exists({
          customerId: req.customerId,
          orderStatus: 'Delivered',
          'cartItems.productId': product._id
        }).session(session);

        if (!deliveredPurchase) {
          throw new ApiError(
            403,
            'Only customers with a delivered order for this product can submit a review.'
          );
        }

        if (!Array.isArray(product.reviews)) {
          product.reviews = [];
        }

        const existingIndex = product.reviews.findIndex(
          (r) => String(r.customerId) === String(req.customerId)
        );

        const reviewEntry = {
          customerId: req.customerId,
          customerName: getCustomerDisplayName(req.customer),
          rating,
          comment: cleanComment,
          updatedAt: new Date()
        };

        if (existingIndex >= 0) {
          product.reviews[existingIndex] = {
            ...product.reviews[existingIndex].toObject?.(),
            ...reviewEntry
          };
        } else {
          product.reviews.push(reviewEntry);
        }

        const count = product.reviews.length;
        const sum = product.reviews.reduce(
          (acc, item) => acc + (Number(item.rating) || 0),
          0
        );
        product.ratingsQuantity = count;
        product.ratingsAverage =
          count > 0 ? Number((sum / count).toFixed(2)) : 0;

        await product.save(session ? { session } : undefined);

        await writeAudit(
          session,
          req.customerId,
          existingIndex >= 0
            ? 'UPDATE_PRODUCT_REVIEW'
            : 'CREATE_PRODUCT_REVIEW',
          'Product',
          product._id,
          req,
          {
            tenantId: normalizeTenantId(product.tenantId),
            actorRole: 'Customer',
            actorModel: 'Customer',
            creatorId: product.creatorId,
            rating
          }
        );

        return {
          productId: product._id,
          averageRating: product.ratingsAverage,
          reviewCount: product.ratingsQuantity,
          review: reviewEntry,
          updatedExisting: existingIndex >= 0
        };
      });

      res.status(reviewOutcome.updatedExisting ? 200 : 201).json({
        message: reviewOutcome.updatedExisting
          ? 'Review updated successfully.'
          : 'Review submitted successfully.',
        ...reviewOutcome
      });
    } catch (error) {
      next(error);
    }
  }
);

app.patch('/api/products/:id', authenticateCreator(), async (req, res, next) => {
  try {
    if (!validObjectId(req.params.id)) {
      throw new ApiError(400, 'Invalid product ID.');
    }
    const updates = validateProductUpdatePayload(req.body);

    const updated = await withTransaction(async (session) => {
      const filter = { _id: req.params.id, isDeleted: false };
      if (!isAdminRole(req.creatorRole)) {
        filter.creatorId = req.creatorId;
      }

      const product = await Product.findOne(filter).session(session);
      if (!product) {
        throw new ApiError(404, 'Product not found.');
      }

      const beforeSnapshot = {
        name: product.name,
        sku: product.sku,
        price: product.price,
        stock: product.stock,
        isActive: product.isActive
      };

      Object.assign(product, updates);
      await product.save(session ? { session } : undefined);

      await writeAudit(
        session,
        req.creatorId,
        'UPDATE_PRODUCT',
        'Product',
        product._id,
        req,
        {
          tenantId: normalizeTenantId(product.tenantId),
          actorRole: req.creatorRole,
          actorModel: 'Creator',
          creatorId: product.creatorId,
          changes: {
            before: beforeSnapshot,
            after: {
              name: product.name,
              sku: product.sku,
              price: product.price,
              stock: product.stock,
              isActive: product.isActive
            }
          }
        }
      );

      return product;
    });

    res.json({ message: 'Product updated successfully.', product: updated });
  } catch (error) {
    if (error.code === 11000) {
      return next(new ApiError(409, 'Product SKU already exists.'));
    }
    next(error);
  }
});

app.delete('/api/products/:id', authenticateCreator(), async (req, res, next) => {
  try {
    if (!validObjectId(req.params.id)) {
      throw new ApiError(400, 'Invalid product ID.');
    }

    const deletedProduct = await withTransaction(async (session) => {
      const filter = { _id: req.params.id, isDeleted: false };
      if (!isAdminRole(req.creatorRole)) {
        filter.creatorId = req.creatorId;
      }

      const product = await Product.findOne(filter).session(session);
      if (!product) {
        throw new ApiError(404, 'Product not found.');
      }

      product.isDeleted = true;
      product.isActive = false;
      await product.save(session ? { session } : undefined);

      await writeAudit(
        session,
        req.creatorId,
        'DELETE_PRODUCT',
        'Product',
        product._id,
        req,
        {
          tenantId: normalizeTenantId(product.tenantId),
          actorRole: req.creatorRole,
          actorModel: 'Creator',
          creatorId: product.creatorId,
          sku: product.sku
        }
      );

      return product;
    });

    res.json({
      message: 'Product deleted successfully.',
      productId: deletedProduct._id
    });
  } catch (error) {
    next(error);
  }
});

// --- Sub-Part 4.8: Coupons, Multi-Vendor Checkout, Tracking, Refund & Cancellation ---

app.post(
  '/api/coupons/verify',
  authenticateCustomer,
  async (req, res, next) => {
    try {
      const { code, items, creatorId } = req.body || {};
      if (typeof code !== 'string' || !code.trim()) {
        throw new ApiError(400, 'Coupon code is required.');
      }
      if (
        creatorId !== undefined &&
        creatorId !== null &&
        creatorId !== '' &&
        !validObjectId(creatorId)
      ) {
        throw new ApiError(400, 'Invalid creatorId.');
      }

      const creatorGroups = validateAndGroupCheckoutItems(items, creatorId);
      const cleanCode = code.trim().toUpperCase().slice(0, 40);

      let calculatedSubtotalMinor = 0;
      for (const group of creatorGroups) {
        for (const item of group.items) {
          const product = await Product.findOne({
            _id: item.productId,
            creatorId: group.creatorId,
            isActive: true,
            isDeleted: false
          }).lean();
          if (!product) {
            throw new ApiError(404, 'One of the cart products is unavailable.');
          }
          let unitPriceMinor = resolveProductUnitPriceMinor(product, null);
          if (product.variants?.length > 0) {
            if (!item.variantId) {
              throw new ApiError(400, 'Select a product variant.');
            }
            const variant = product.variants.find(
              (v) => String(v._id) === String(item.variantId)
            );
            if (!variant) {
              throw new ApiError(404, 'Product variant not found.');
            }
            unitPriceMinor = resolveProductUnitPriceMinor(product, variant);
          }
          calculatedSubtotalMinor += unitPriceMinor * item.quantity;
        }
      }

      const resolvedCoupon = await resolveCouponRecord(cleanCode);
      if (!resolvedCoupon) {
        throw new ApiError(404, 'Coupon not found.');
      }

      const scopeCreatorId =
        creatorId ||
        (creatorGroups.length === 1 ? creatorGroups[0].creatorId : null);

      const pricing = evaluateCouponDiscountMinor(
        resolvedCoupon.coupon,
        calculatedSubtotalMinor,
        scopeCreatorId
      );

      res.json({
        valid: true,
        unit: 'minor',
        coupon: {
          code: resolvedCoupon.coupon.code,
          discountType: resolvedCoupon.coupon.discountType,
          discountValue: resolvedCoupon.coupon.discountValue,
          source: resolvedCoupon.source
        },
        pricing
      });
    } catch (error) {
      next(error);
    }
  }
);

app.post(
  '/api/orders',
  checkoutLimiter,
  authenticateCustomer,
  async (req, res, next) => {
    let batch = null;
    let activeGatewayRef = '';
    let gatewayAttemptStarted = false;

    try {
      const {
        creatorId,
        addressId,
        items,
        paymentMethod,
        paymentDetails,
        couponCode
      } = req.body || {};
      const method = paymentMethod === undefined ? 'COD' : paymentMethod;

      if (!validObjectId(addressId)) {
        throw new ApiError(400, 'Invalid addressId.');
      }
      if (
        creatorId !== undefined &&
        creatorId !== null &&
        creatorId !== '' &&
        !validObjectId(creatorId)
      ) {
        throw new ApiError(400, 'Invalid creatorId.');
      }

      const validatedDetails = validatePaymentMethodAndDetails(
        method,
        paymentDetails,
        VALID_PAYMENT_METHODS
      );

      const creatorGroups = validateAndGroupCheckoutItems(items, creatorId);

      const address = req.customer.addresses.id(addressId);
      if (!address) {
        throw new ApiError(400, 'Shipping address not found.');
      }

      const normalizedAddress = {
        fullName: address.recipientName || getCustomerDisplayName(req.customer),
        title: address.label || 'Home',
        street: address.line1,
        city: address.city,
        phone: address.phone
      };

      batch = await withTransaction(async (session) => {
        return createMultiVendorChildOrders(session, {
          customerId: req.customerId,
          customerName: getCustomerDisplayName(req.customer),
          address: normalizedAddress,
          creatorGroups,
          paymentMethod: method,
          couponCode
        });
      });

      if (method === 'COD') {
        return res.status(201).json({
          message: 'COD orders placed successfully.',
          checkoutGroupId: batch.checkoutGroupId,
          appliedCoupon: batch.appliedCoupon,
          order: batch.primaryOrder,
          orders: batch.childOrders
        });
      }

      if (method === 'JAZZCASH') {
        const jcAmount = computeGatewayMinorAmount(
          batch.grandTotalAmountMinor,
          JAZZCASH_AMOUNT_MULTIPLIER
        );
        const attemptNonce = crypto.randomBytes(2).toString('hex').toUpperCase();
        const txnRefNo = `T${batch.checkoutGroupId.replace(/[^A-Z0-9]/gi, '').slice(-14)}${attemptNonce}`;
        activeGatewayRef = txnRefNo;

        await Order.updateMany(
          { checkoutGroupId: batch.checkoutGroupId },
          { $set: { paymentReference: txnRefNo } }
        );
        gatewayAttemptStarted = true;

        const jcResponse = await chargeJazzCashMWallet({
          amountUnit: jcAmount,
          txnRefNo,
          billRefNo: batch.checkoutGroupId.slice(-20),
          description: `Group ${batch.checkoutGroupId}`,
          mobileNumber: validatedDetails.mobileNumber,
          cnicLast6: validatedDetails.cnicLast6
        });

        const respCode = String(jcResponse?.pp_ResponseCode || '');
        const refId =
          jcResponse?.pp_TxnRefNo ||
          jcResponse?.pp_RetrievalReferenceNo ||
          txnRefNo;
        activeGatewayRef = refId;

        if (respCode === '124' || respCode === '157') {
          const processingOrders = await withTransaction(async (session) => {
            return settleCheckoutGroupPayment(session, {
              checkoutGroupId: batch.checkoutGroupId,
              fallbackOrderId: batch.primaryOrder._id,
              outcome: 'PROCESSING',
              paymentReference: refId,
              expectedAmountMinor: batch.grandTotalAmountMinor,
              actorId: req.customerId,
              req
            });
          });

          return res.status(202).json({
            message:
              'JazzCash payment is processing. Await mobile MPIN confirmation.',
            checkoutGroupId: batch.checkoutGroupId,
            appliedCoupon: batch.appliedCoupon,
            order: processingOrders[0],
            orders: processingOrders
          });
        }

        const approved = respCode === '000';
        const failMsg = `JazzCash declined: ${String(jcResponse?.pp_ResponseMessage || 'Payment failed').slice(0, 220)}`;

        const settledOrders = await withTransaction(async (session) => {
          return settleCheckoutGroupPayment(session, {
            checkoutGroupId: batch.checkoutGroupId,
            fallbackOrderId: batch.primaryOrder._id,
            outcome: approved ? 'PAID' : 'FAILED',
            paymentReference: refId,
            expectedAmountMinor: batch.grandTotalAmountMinor,
            failureReason: failMsg,
            actorId: req.customerId,
            req
          });
        });

        if (!approved) {
          return res.status(402).json({
            error: failMsg,
            checkoutGroupId: batch.checkoutGroupId,
            order: settledOrders[0],
            orders: settledOrders
          });
        }

        return res.status(201).json({
          message: 'JazzCash payment confirmed and orders placed.',
          checkoutGroupId: batch.checkoutGroupId,
          appliedCoupon: batch.appliedCoupon,
          order: settledOrders[0],
          orders: settledOrders
        });
      }

      if (method === 'EASYPAISA') {
        const orderRefNum = `EP-${batch.checkoutGroupId.replace(/[^A-Z0-9]/gi, '').slice(-12)}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
        activeGatewayRef = orderRefNum;

        await Order.updateMany(
          { checkoutGroupId: batch.checkoutGroupId },
          { $set: { paymentReference: orderRefNum } }
        );
        gatewayAttemptStarted = true;

        const epResponse = await chargeEasyPaisaMobileAccount({
          amountMinor: batch.grandTotalAmountMinor,
          orderRefNum,
          mobileNumber: validatedDetails.mobileNumber,
          email: validatedDetails.email || req.customer.email,
          description: `Group ${batch.checkoutGroupId}`
        });

        const respCode = String(epResponse?.responseCode || '');
        const refId =
          epResponse?.transactionId || epResponse?.orderId || orderRefNum;
        activeGatewayRef = refId;

        if (respCode === '0001' || respCode === 'PENDING') {
          const processingOrders = await withTransaction(async (session) => {
            return settleCheckoutGroupPayment(session, {
              checkoutGroupId: batch.checkoutGroupId,
              fallbackOrderId: batch.primaryOrder._id,
              outcome: 'PROCESSING',
              paymentReference: refId,
              expectedAmountMinor: batch.grandTotalAmountMinor,
              actorId: req.customerId,
              req
            });
          });

          return res.status(202).json({
            message:
              'EasyPaisa payment is processing. Await customer mobile wallet approval.',
            checkoutGroupId: batch.checkoutGroupId,
            appliedCoupon: batch.appliedCoupon,
            order: processingOrders[0],
            orders: processingOrders
          });
        }

        const approved = respCode === '0000' || respCode === '000';
        const failMsg = `EasyPaisa declined: ${String(epResponse?.responseDesc || epResponse?.message || 'Payment failed').slice(0, 220)}`;

        const settledOrders = await withTransaction(async (session) => {
          return settleCheckoutGroupPayment(session, {
            checkoutGroupId: batch.checkoutGroupId,
            fallbackOrderId: batch.primaryOrder._id,
            outcome: approved ? 'PAID' : 'FAILED',
            paymentReference: refId,
            expectedAmountMinor: batch.grandTotalAmountMinor,
            failureReason: failMsg,
            actorId: req.customerId,
            req
          });
        });

        if (!approved) {
          return res.status(402).json({
            error: failMsg,
            checkoutGroupId: batch.checkoutGroupId,
            order: settledOrders[0],
            orders: settledOrders
          });
        }

        return res.status(201).json({
          message: 'EasyPaisa payment confirmed and orders placed.',
          checkoutGroupId: batch.checkoutGroupId,
          appliedCoupon: batch.appliedCoupon,
          order: settledOrders[0],
          orders: settledOrders
        });
      }

      if (method === 'CARD') {
        gatewayAttemptStarted = true;
        const intent = await createStripePaymentIntent({
          amountMinor: batch.grandTotalAmountMinor,
          currency: STRIPE_CURRENCY,
          metadata: {
            purpose: 'ORDER',
            checkoutGroupId: batch.checkoutGroupId,
            orderId: batch.primaryOrder._id.toString(),
            orderNumber: batch.primaryOrder.orderNumber
          },
          idempotencyKey: `group-create-${batch.checkoutGroupId}`
        });
        activeGatewayRef = intent.id;

        const updatedOrders = await withTransaction(async (session) => {
          await Order.updateMany(
            { checkoutGroupId: batch.checkoutGroupId },
            { $set: { paymentReference: intent.id } },
            session ? { session } : undefined
          );
          return Order.find({ checkoutGroupId: batch.checkoutGroupId })
            .sort({ createdAt: 1 })
            .session(session)
            .lean();
        });

        return res.status(201).json({
          message:
            'Card payment intent created for checkout group. Complete payment on client and await webhook confirmation.',
          checkoutGroupId: batch.checkoutGroupId,
          appliedCoupon: batch.appliedCoupon,
          order: updatedOrders[0],
          orders: updatedOrders,
          payment: {
            provider: 'STRIPE',
            amountMinor: batch.grandTotalAmountMinor,
            paymentIntentId: intent.id,
            clientSecret: intent.client_secret,
            status: intent.status
          }
        });
      }
    } catch (error) {
      if (batch?.checkoutGroupId) {
        const msgLower = String(error?.message || '').toLowerCase();
        const isAmbiguousNetworkOutcome =
          gatewayAttemptStarted &&
          ['JAZZCASH', 'EASYPAISA', 'CARD'].includes(
            req.body?.paymentMethod
          ) &&
          !(error instanceof ApiError) &&
          (error?.name === 'AbortError' ||
            msgLower.includes('timed out') ||
            msgLower.includes('unreachable') ||
            msgLower.includes('fetch failed') ||
            msgLower.includes('network'));

        try {
          await withTransaction(async (session) => {
            await settleCheckoutGroupPayment(session, {
              checkoutGroupId: batch.checkoutGroupId,
              fallbackOrderId: batch.primaryOrder?._id,
              outcome: isAmbiguousNetworkOutcome ? 'PROCESSING' : 'FAILED',
              paymentReference: activeGatewayRef || undefined,
              expectedAmountMinor: batch.grandTotalAmountMinor,
              failureReason: isAmbiguousNetworkOutcome
                ? `Awaiting gateway settlement verification: ${String(error?.message || 'Network timeout').slice(0, 200)}`
                : `Checkout failed: ${String(error?.message || 'Payment error').slice(0, 200)}`,
              actorId: req.customerId,
              req
            });
          });
        } catch (cleanupErr) {
          console.error('Failed to settle checkout group after error:', cleanupErr);
        }
      }
      next(error);
    }
  }
);

// Refund دینا صرف SuperAdmin کرے گا
app.post(
  '/api/orders/:id/refund',
  authenticateCreator(['SuperAdmin']),
  SuperAdminOnlyGuard,
  async (req, res, next) => {
    try {
      if (!validObjectId(req.params.id)) {
        throw new ApiError(400, 'Invalid order ID.');
      }
      const reason =
        typeof req.body?.refundReason === 'string' && req.body.refundReason.trim()
          ? req.body.refundReason.trim().slice(0, 300)
          : 'Refunded by SuperAdmin';

      const requestedRefundAmountMinor =
        req.body?.refundAmount !== undefined ? Number(req.body.refundAmount) : null;

      const existingOrder = await Order.findById(req.params.id).lean();
      if (!existingOrder) {
        throw new ApiError(404, 'Order not found.');
      }
      if (existingOrder.paymentStatus === 'Refunded') {
        throw new ApiError(409, 'Order is already fully refunded.');
      }
      if (!['Paid', 'PartiallyRefunded'].includes(existingOrder.paymentStatus)) {
        throw new ApiError(
          400,
          'Only Paid or PartiallyRefunded orders can be refunded.'
        );
      }
      if (existingOrder.orderStatus === 'Delivered') {
        throw new ApiError(
          400,
          'Delivered orders cannot be directly refunded via this endpoint.'
        );
      }
      if (
        !VALID_REFUNDABLE_PAYMENT_METHODS.includes(existingOrder.paymentMethod)
      ) {
        throw new ApiError(
          400,
          'COD orders cannot be refunded through online payment refund.'
        );
      }

      const refundDelta = computeRefundDeltaMinor(existingOrder, {
        requestedRefundAmountMinor
      });
      if (refundDelta.refundDeltaMinor <= 0) {
        throw new ApiError(400, 'Refundable amount must be greater than zero.');
      }

      let gatewayRefundRef = '';
      let externalRefundSucceeded = false;

      if (existingOrder.paymentMethod === 'CARD') {
        if (!existingOrder.paymentReference) {
          throw new ApiError(400, 'Missing Stripe payment reference on order.');
        }
        const refundAttemptId = crypto.randomBytes(4).toString('hex');
        const stripeRefund = await createStripeRefund({
          paymentIntentId: existingOrder.paymentReference,
          amountMinor: refundDelta.refundDeltaMinor,
          reason,
          metadata: {
            orderId: existingOrder._id.toString(),
            orderNumber: existingOrder.orderNumber
          },
          idempotencyKey: `order-refund-${existingOrder._id.toString()}-${refundDelta.cumulativeRefundedAmount}-${refundAttemptId}`
        });
        if (!['succeeded', 'pending'].includes(stripeRefund?.status)) {
          throw new ApiError(
            502,
            `Stripe refund did not succeed (status: ${stripeRefund?.status || 'unknown'}).`
          );
        }
        gatewayRefundRef = stripeRefund.id;
        externalRefundSucceeded = true;
      } else if (existingOrder.paymentMethod === 'JAZZCASH') {
        if (!existingOrder.paymentReference) {
          throw new ApiError(
            400,
            'Missing JazzCash payment reference on order.'
          );
        }
        const refundTxnRefNo = `RJC${crypto.randomBytes(7).toString('hex').toUpperCase()}`;
        const jcRefund = await refundJazzCashTransaction({
          originalTxnRefNo: existingOrder.paymentReference,
          refundAmountMinor: refundDelta.refundDeltaMinor,
          refundTxnRefNo,
          reason
        });

        if (jcRefund.gatewayExecuted) {
          gatewayRefundRef = jcRefund.refundReference;
          externalRefundSucceeded = true;
        } else {
          if (req.body?.manualSettlementConfirmed !== true) {
            throw new ApiError(
              400,
              'JazzCash refund API URL is not configured; provide manualSettlementConfirmed: true after merchant portal refund.'
            );
          }
          gatewayRefundRef =
            typeof req.body?.refundReference === 'string' &&
            req.body.refundReference.trim()
              ? req.body.refundReference.trim().slice(0, 100)
              : refundTxnRefNo;
          externalRefundSucceeded = true;
        }
      } else if (existingOrder.paymentMethod === 'EASYPAISA') {
        if (!existingOrder.paymentReference) {
          throw new ApiError(
            400,
            'Missing EasyPaisa payment reference on order.'
          );
        }
        const refundRefNum = `REP${crypto.randomBytes(7).toString('hex').toUpperCase()}`;
        const epRefund = await refundEasyPaisaTransaction({
          originalOrderRefNum: existingOrder.paymentReference,
          refundAmountMinor: refundDelta.refundDeltaMinor,
          refundRefNum,
          reason
        });

        if (epRefund.gatewayExecuted) {
          gatewayRefundRef = epRefund.refundReference;
          externalRefundSucceeded = true;
        } else {
          if (req.body?.manualSettlementConfirmed !== true) {
            throw new ApiError(
              400,
              'EasyPaisa refund API URL is not configured; provide manualSettlementConfirmed: true after merchant portal refund.'
            );
          }
          gatewayRefundRef =
            typeof req.body?.refundReference === 'string' &&
            req.body.refundReference.trim()
              ? req.body.refundReference.trim().slice(0, 100)
              : refundRefNum;
          externalRefundSucceeded = true;
        }
      }

      const effectiveAllowBalanceDeficitHold =
        externalRefundSucceeded || req.body?.allowBalanceDeficitHold === true;

      const refundedOrder = await withTransaction(async (session) => {
        const order = await Order.findById(existingOrder._id).session(session);
        if (!order) {
          throw new ApiError(404, 'Order not found.');
        }
        if (order.paymentStatus === 'Refunded') {
          throw new ApiError(409, 'Order is already fully refunded.');
        }
        if (!['Paid', 'PartiallyRefunded'].includes(order.paymentStatus)) {
          throw new ApiError(400, 'Order is not eligible for refund.');
        }
        if (order.orderStatus === 'Delivered') {
          throw new ApiError(
            400,
            'Delivered orders cannot be refunded here.'
          );
        }

        return applyRefundAndClawbackViaSaaSModel(session, order, {
          refundDelta,
          gatewayRefundRef,
          reason,
          actorId: req.creatorId,
          actorRole: req.creatorRole,
          req,
          allowBalanceDeficitHold: effectiveAllowBalanceDeficitHold
        });
      });

      res.json({
        message: refundDelta.isFullRefund
          ? 'Order refunded, stock restored, and creator clawback recorded.'
          : 'Partial refund processed and creator earnings adjusted.',
        order: refundedOrder,
        refundDelta
      });
    } catch (error) {
      next(error);
    }
  }
);

app.get('/api/orders/my', authenticateCustomer, async (req, res, next) => {
  try {
    const { page, limit, skip } = parsePagination(req.query);
    const filter = { customerId: req.customerId };
    if (
      typeof req.query.checkoutGroupId === 'string' &&
      req.query.checkoutGroupId.trim()
    ) {
      filter.checkoutGroupId = req.query.checkoutGroupId.trim();
    }
    const [orders, total] = await Promise.all([
      Order.find(filter)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      Order.countDocuments(filter)
    ]);
    res.json({
      orders,
      pagination: buildPaginationMeta(page, limit, total)
    });
  } catch (error) {
    next(error);
  }
});

app.get('/api/orders/:id/track', authenticateCustomer, async (req, res, next) => {
  try {
    if (!validObjectId(req.params.id)) {
      throw new ApiError(400, 'Invalid order ID.');
    }

    const order = await Order.findOne({
      _id: req.params.id,
      customerId: req.customerId
    }).lean();

    if (!order) {
      throw new ApiError(404, 'Order not found.');
    }

    const relatedOrders = order.checkoutGroupId
      ? await Order.find({
          checkoutGroupId: order.checkoutGroupId,
          customerId: req.customerId
        })
          .select(
            '_id orderNumber creatorId orderStatus paymentStatus trackingNumber totalAmount createdAt updatedAt'
          )
          .sort({ createdAt: 1 })
          .lean()
      : [order];

    res.json({
      orderId: order._id,
      orderNumber: order.orderNumber,
      checkoutGroupId: order.checkoutGroupId || '',
      currentStatus: order.orderStatus,
      paymentStatus: order.paymentStatus,
      paymentMethod: order.paymentMethod,
      trackingNumber: order.trackingNumber || '',
      cancellationReason: order.cancellationReason || '',
      shippingAddress: order.shippingAddress,
      timestamps: {
        createdAt: order.createdAt,
        updatedAt: order.updatedAt
      },
      groupOrders: relatedOrders
    });
  } catch (error) {
    next(error);
  }
});

app.get('/api/orders/:id', authenticateCustomer, async (req, res, next) => {
  try {
    if (!validObjectId(req.params.id)) {
      throw new ApiError(400, 'Invalid order ID.');
    }
    const order = await Order.findOne({
      _id: req.params.id,
      customerId: req.customerId
    }).lean();
    if (!order) {
      throw new ApiError(404, 'Order not found.');
    }

    const groupOrders = order.checkoutGroupId
      ? await Order.find({
          checkoutGroupId: order.checkoutGroupId,
          customerId: req.customerId
        })
          .sort({ createdAt: 1 })
          .lean()
      : [order];

    res.json({ order, groupOrders });
  } catch (error) {
    next(error);
  }
});

app.post(
  '/api/orders/:id/cancel',
  authenticateCustomer,
  async (req, res, next) => {
    try {
      if (!validObjectId(req.params.id)) {
        throw new ApiError(400, 'Invalid order ID.');
      }
      const reason =
        typeof req.body?.cancellationReason === 'string' &&
        req.body.cancellationReason.trim()
          ? req.body.cancellationReason.trim().slice(0, 300)
          : 'Cancelled by customer';

      const cancelledOrder = await withTransaction(async (session) => {
        const order = await Order.findOne({
          _id: req.params.id,
          customerId: req.customerId
        }).session(session);
        if (!order) {
          throw new ApiError(404, 'Order not found.');
        }
        return cancelOrderViaSaaSModel(session, order, {
          reason,
          actorId: req.customerId,
          actorRole: 'Customer',
          req
        });
      });

      res.json({
        message: 'Order cancelled, coupon quota reversed, and stock restored.',
        order: cancelledOrder
      });
    } catch (error) {
      next(error);
    }
  }
);

app.get(
  '/api/creator/orders',
  authenticateCreator(['Creator']),
  async (req, res, next) => {
    try {
      const { page, limit, skip } = parsePagination(req.query);

      const filter = { creatorId: req.creatorId };

      if (req.query.status !== undefined && req.query.status !== '') {
        if (
          typeof req.query.status !== 'string' ||
          !VALID_ORDER_STATUSES.includes(req.query.status)
        ) {
          throw new ApiError(400, 'Invalid order status filter.');
        }
        filter.orderStatus = req.query.status;
      }

      if (
        req.query.paymentStatus !== undefined &&
        req.query.paymentStatus !== ''
      ) {
        if (
          typeof req.query.paymentStatus !== 'string' ||
          !VALID_PAYMENT_STATUSES.includes(req.query.paymentStatus)
        ) {
          throw new ApiError(400, 'Invalid payment status filter.');
        }
        filter.paymentStatus = req.query.paymentStatus;
      }

      if (
        typeof req.query.orderNumber === 'string' &&
        req.query.orderNumber.trim()
      ) {
        const safeSearch = escapeRegex(
          req.query.orderNumber.trim().slice(0, 50)
        );
        filter.orderNumber = new RegExp(safeSearch, 'i');
      }

      const [orders, total] = await Promise.all([
        Order.find(filter)
          .sort({ createdAt: -1 })
          .skip(skip)
          .limit(limit)
          .lean(),
        Order.countDocuments(filter)
      ]);

      res.json({
        orders,
        pagination: buildPaginationMeta(page, limit, total)
      });
    } catch (error) {
      next(error);
    }
  }
);

app.patch(
  '/api/creator/orders/:id/status',
  authenticateCreator(['Creator']),
  async (req, res, next) => {
    try {
      if (!validObjectId(req.params.id)) {
        throw new ApiError(400, 'Invalid order ID.');
      }
      const {
        orderStatus,
        codCollected,
        trackingNumber,
        cancellationReason
      } = req.body || {};

      const updated = await withTransaction(async (session) => {
        const order = await Order.findOne({
          _id: req.params.id,
          creatorId: req.creatorId
        }).session(session);
        if (!order) {
          throw new ApiError(404, 'Order not found for your store.');
        }

        return applyOrderStatusTransition(
          session,
          order,
          orderStatus,
          { codCollected, trackingNumber, cancellationReason },
          req.creatorId,
          'Creator',
          req
        );
      });

      res.json({ message: 'Store order status updated.', order: updated });
    } catch (error) {
      next(error);
    }
  }
);

app.patch(
  '/api/admin/orders/:id/status',
  authenticateCreator(['Admin', 'SuperAdmin']),
  AdminRoleGuard(['Admin', 'SuperAdmin']),
  async (req, res, next) => {
    try {
      if (!validObjectId(req.params.id)) {
        throw new ApiError(400, 'Invalid order ID.');
      }
      const {
        orderStatus,
        codCollected,
        trackingNumber,
        cancellationReason
      } = req.body || {};

      const updated = await withTransaction(async (session) => {
        const order = await Order.findById(req.params.id).session(session);
        if (!order) {
          throw new ApiError(404, 'Order not found.');
        }

        if (order.orderStatus === 'Delivered' && orderStatus === 'Cancelled') {
          if (!isSuperAdminRole(req.creatorRole)) {
            throw new ApiError(
              403,
              'Delivered orders can only be cancelled by SuperAdmin.'
            );
          }
        }

        return applyOrderStatusTransition(
          session,
          order,
          orderStatus,
          { codCollected, trackingNumber, cancellationReason },
          req.creatorId,
          req.creatorRole,
          req
        );
      });

      res.json({ message: 'Order status updated.', order: updated });
    } catch (error) {
      next(error);
    }
  }
);

// --- Sub-Part 4.9: AuditLog Viewer (SuperAdmin Only) & Dashboard Stats ---

// Audit Log دیکھنا، کس نے کب کیا بدلہ، صرف SuperAdmin دیکھے گا
app.get(
  '/api/admin/audit-logs',
  authenticateCreator(['SuperAdmin']),
  SuperAdminOnlyGuard,
  async (req, res, next) => {
    try {
      const { page, limit, skip } = parsePagination(req.query, 25, 100);
      const filter = buildAuditLogQueryFilter(req.query);

      const [logs, total] = await Promise.all([
        AuditLog.find(filter)
          .sort({ createdAt: -1 })
          .skip(skip)
          .limit(limit)
          .lean(),
        AuditLog.countDocuments(filter)
      ]);

      res.json({
        logs,
        pagination: buildPaginationMeta(page, limit, total)
      });
    } catch (error) {
      next(error);
    }
  }
);

app.get(
  '/api/admin/dashboard-stats',
  authenticateCreator(['Admin', 'SuperAdmin']),
  AdminRoleGuard(['Admin', 'SuperAdmin']),
  async (req, res, next) => {
    try {
      const { startDate, endDate } = req.query;
      let dateFilter = {};
      if (startDate || endDate) {
        if (
          (startDate && !validDateString(startDate)) ||
          (endDate && !validDateString(endDate))
        ) {
          throw new ApiError(400, 'Dates must be valid YYYY-MM-DD dates.');
        }
        const start = startDate
          ? new Date(`${startDate}T00:00:00.000Z`)
          : new Date(0);
        const end = endDate
          ? new Date(`${endDate}T23:59:59.999Z`)
          : new Date();
        if (start > end) {
          throw new ApiError(400, 'Invalid date range.');
        }
        dateFilter = { $gte: start, $lte: end };
      }
      const dateQuery = Object.keys(dateFilter).length
        ? { createdAt: dateFilter }
        : {};

      const [
        totalCreators,
        activeCreators,
        inactiveCreators,
        totalCustomers,
        totalProducts,
        lowStockProducts,
        totalOrders,
        pendingOrders,
        cancelledOrders,
        deliveredOrders,
        revenueAgg
      ] = await Promise.all([
        Creator.countDocuments({ role: 'Creator', isDeleted: false, ...dateQuery }),
        Creator.countDocuments({
          role: 'Creator',
          isDeleted: false,
          accountStatus: 'Active',
          isVerified: true,
          ...dateQuery
        }),
        Creator.countDocuments({
          role: 'Creator',
          isDeleted: false,
          $or: [{ accountStatus: 'Suspended' }, { isVerified: false }],
          ...dateQuery
        }),
        Customer.countDocuments({ isDeleted: false, ...dateQuery }),
        Product.countDocuments({ isDeleted: false, ...dateQuery }),
        Product.countDocuments({
          isDeleted: false,
          isActive: true,
          ...dateQuery,
          $expr: { $lte: ['$stock', '$lowStockThreshold'] }
        }),
        Order.countDocuments(dateQuery),
        Order.countDocuments({ ...dateQuery, orderStatus: 'Pending' }),
        Order.countDocuments({ ...dateQuery, orderStatus: 'Cancelled' }),
        Order.countDocuments({
          ...dateQuery,
          orderStatus: 'Delivered',
          paymentStatus: 'Paid'
        }),
        Order.aggregate([
          {
            $match: {
              ...dateQuery,
              paymentStatus: { $in: ['Paid', 'PartiallyRefunded'] }
            }
          },
          {
            $group: {
              _id: null,
              grossRevenue: { $sum: '$totalAmount' },
              totalCommission: { $sum: '$platformCommission' },
              totalCreatorEarnings: { $sum: '$creatorEarnings' },
              totalDelivery: { $sum: '$deliveryCharges' },
              totalRefunded: { $sum: { $ifNull: ['$refundAmount', 0] } },
              totalClawedBackEarnings: {
                $sum: {
                  $ifNull: [
                    '$clawbackAmount',
                    { $ifNull: ['$clawedBackEarnings', 0] }
                  ]
                }
              },
              totalReversedCommission: {
                $sum: { $ifNull: ['$reversedCommission', 0] }
              }
            }
          }
        ])
      ]);

      const financial = revenueAgg[0] || {
        grossRevenue: 0,
        totalCommission: 0,
        totalCreatorEarnings: 0,
        totalDelivery: 0,
        totalRefunded: 0,
        totalClawedBackEarnings: 0,
        totalReversedCommission: 0
      };

      const netRevenue = Math.max(
        0,
        financial.grossRevenue - financial.totalRefunded
      );
      const netCreatorEarnings = Math.max(
        0,
        financial.totalCreatorEarnings - financial.totalClawedBackEarnings
      );
      const netPlatformProfit = Math.max(
        0,
        financial.totalCommission - financial.totalReversedCommission
      );

      res.json({
        unit: 'minor',
        serverTime: new Date().toISOString(),
        stats: {
          totalCreators,
          activeCreators,
          inactiveCreators,
          totalCustomers,
          totalProducts,
          lowStockProducts,
          totalOrders,
          pendingOrders,
          cancelledOrders,
          deliveredOrders,
          grossRevenue: financial.grossRevenue,
          totalRefunded: financial.totalRefunded,
          netRevenue,
          platformProfit: financial.totalCommission,
          netPlatformProfit,
          totalCreatorEarnings: financial.totalCreatorEarnings,
          netCreatorEarnings,
          totalDelivery: financial.totalDelivery
        }
      });
    } catch (error) {
      next(error);
    }
  }
);

// --- Sub-Part 4.10: 404 & Error Handlers ---

app.use((req, res, next) => {
  next(new ApiError(404, 'API route not found.'));
});

app.use((err, req, res, next) => {
  if (res.headersSent) {
    return next(err);
  }
  let statusCode = err.statusCode || 500;
  let message = err.message || 'Internal server error.';

  if (err instanceof DomainInvariantError || err instanceof OptimisticLockError) {
    statusCode = err.statusCode || 422;
    message = err.message;
  } else if (err.name === 'ValidationError' || err.name === 'CastError') {
    statusCode = 400;
    message = 'Invalid data provided.';
  } else if (err.code === 11000) {
    statusCode = 409;
    message = 'A record with this information already exists.';
  } else if (err instanceof SyntaxError && err.status === 400 && 'body' in err) {
    statusCode = 400;
    message = 'Invalid JSON request body.';
  }

  if (statusCode >= 500) {
    console.error(err.message || 'Internal server error', {
      statusCode,
      path: req.originalUrl,
      method: req.method
    });
    if (NODE_ENV === 'production') {
      message = 'Internal server error.';
    }
  }
  const responseBody = { error: message };
  if (err.details && NODE_ENV !== 'production') {
    responseBody.details = sanitizeSensitiveData(err.details);
  }
  res.status(statusCode).json(responseBody);
});

// --- Sub-Part 4.11: Bootstrap & Graceful Shutdown ---

async function createInitialSuperAdmin() {
  const email = process.env.SUPERADMIN_EMAIL;
  const password = process.env.SUPERADMIN_PASSWORD;
  if (!email || !password) {
    console.log('SuperAdmin bootstrap skipped.');
    return;
  }
  if (!validEmail(email) || !validPassword(password)) {
    throw new Error('Invalid SuperAdmin bootstrap credentials.');
  }
  const normalizedEmail = email.trim().toLowerCase();
  const existingByEmail = await Creator.findOne({ email: normalizedEmail });
  if (existingByEmail) {
    if (existingByEmail.role !== 'SuperAdmin') {
      throw new Error('SUPERADMIN_EMAIL belongs to a non-SuperAdmin account.');
    }
    console.log('Configured SuperAdmin already exists.');
    return;
  }
  const existingSuperAdmin = await Creator.exists({ role: 'SuperAdmin' });
  if (existingSuperAdmin) {
    console.log('A SuperAdmin already exists; bootstrap skipped.');
    return;
  }
  await Creator.create({
    tenantId: DEFAULT_TENANT_ID,
    storeName: 'Platform Administration',
    storeSlug: 'platform-admin',
    ownerName: 'Platform Administrator',
    email: normalizedEmail,
    phone: (process.env.SUPERADMIN_PHONE || '03000000000').trim(),
    passwordHash: await bcrypt.hash(password, 12),
    role: 'SuperAdmin',
    isVerified: true,
    accountStatus: 'Active'
  });
  console.log('Initial SuperAdmin created.');
}

let server;
let isShuttingDown = false;

async function startServer() {
  try {
    if (NODE_ENV === 'production' && ALLOWED_ORIGINS.length === 0) {
      console.warn(
        'WARNING: ALLOWED_ORIGINS is empty in production; cross-origin browser requests will be rejected.'
      );
    }
    await mongoose.connect(MONGO_URI);
    console.log('MongoDB connected.');
    await createInitialSuperAdmin();
    server = app.listen(PORT, () => {
      console.log(`Server running on port ${PORT}`);
    });
  } catch (error) {
    console.error('Server startup failed:', error.message || error);
    process.exit(1);
  }
}

async function shutdown() {
  if (isShuttingDown) {
    return;
  }
  isShuttingDown = true;
  console.log('Shutting down.');
  if (server) {
    await new Promise((resolve) => server.close(resolve));
  }
  await mongoose.disconnect();
  process.exit(0);
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
process.on('unhandledRejection', (reason) => {
  console.error('Unhandled Promise Rejection:', reason?.message || reason);
  shutdown();
});
process.on('uncaughtException', (err) => {
  console.error('Uncaught Exception:', err?.message || err);
  shutdown();
});

startServer();
