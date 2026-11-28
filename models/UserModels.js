'use strict';

const mongoose = require('mongoose');
const crypto = require('crypto');
const net = require('net');

const MAX_ADDRESSES_PER_CUSTOMER = 10;

const pkMobilePattern = /^03\d{9}$/;
const internationalPhonePattern = /^\+?[0-9]{10,15}$/;
const emailPattern = /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/;
const bcryptHashPattern = /^\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}$/;
const slugPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

const CREATOR_PROTECTED_FIELDS = [
  'role',
  'isVerified',
  'accountStatus',
  'tokenVersion',
  'earningsBalance',
  'pendingBalance',
  'payoutLockedBalance',
  'platformAdjustmentBalance',
  'refreshTokenJti',
  'isDeleted',
  'deletedAt'
];

const CUSTOMER_PROTECTED_FIELDS = [
  'accountStatus',
  'tokenVersion',
  'refreshTokenJti',
  'isDeleted',
  'deletedAt'
];

// --------------------------------------------------
// 1. Common Helpers & Security Validators
// --------------------------------------------------

function stripControlCharacters(value) {
  if (typeof value !== 'string') return '';

  return value
    .replace(/[\u0000-\u001F\u007F-\u009F]/g, '')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .trim();
}

/**
 * Consistent tenantId normalizer shared across user, creator, order, coupon, and ledger modules.
 */
function normalizeTenantId(value) {
  if (typeof value === 'string') {
    const cleaned = stripControlCharacters(value)
      .toLowerCase()
      .replace(/[^a-z0-9_-]/g, '')
      .slice(0, 64);
    return cleaned || 'default-tenant';
  }
  if (value === null || value === undefined) {
    return 'default-tenant';
  }
  const fallback = String(value)
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '')
    .slice(0, 64);
  return fallback || 'default-tenant';
}

function hasMinTrimmedLength(value, minLength) {
  if (typeof value !== 'string') return false;
  return stripControlCharacters(value).length >= minLength;
}

function isSafeInteger(value) {
  return typeof value === 'number' && Number.isSafeInteger(value);
}

function isBcryptHash(value) {
  return typeof value === 'string' && bcryptHashPattern.test(value.trim());
}

function isPrivateIPv4(hostname) {
  const parts = hostname.split('.').map(Number);

  if (
    parts.length !== 4 ||
    parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)
  ) {
    return false;
  }

  const [a, b] = parts;

  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127)
  );
}

function isBlockedHostname(hostname) {
  if (!hostname || typeof hostname !== 'string') {
    return true;
  }

  const host = stripControlCharacters(hostname)
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '');

  if (
    !host ||
    host === 'localhost' ||
    host === 'metadata.google.internal' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    return true;
  }

  const ipType = net.isIP(host);

  if (ipType === 4 && isPrivateIPv4(host)) {
    return true;
  }

  if (ipType === 6) {
    if (
      host === '::' ||
      host === '::1' ||
      host.startsWith('fc') ||
      host.startsWith('fd') ||
      /^fe[89ab]/.test(host) ||
      host.startsWith('::ffff:')
    ) {
      return true;
    }
  }

  return false;
}

function isHttpUrlAllowed() {
  return (
    process.env.NODE_ENV !== 'production' ||
    process.env.ALLOW_HTTP_URLS === 'true'
  );
}

function validUrl(value) {
  if (value === undefined || value === null || value === '') {
    return true;
  }

  if (typeof value !== 'string') {
    return false;
  }

  const cleaned = stripControlCharacters(value);

  if (!cleaned) {
    return true;
  }

  if (
    cleaned.length > 2048 ||
    /[\s"'<>`^|{}\\]/.test(cleaned)
  ) {
    return false;
  }

  try {
    const parsed = new URL(cleaned);
    const allowedProtocols = isHttpUrlAllowed()
      ? ['https:', 'http:']
      : ['https:'];

    if (!allowedProtocols.includes(parsed.protocol)) {
      return false;
    }

    if (parsed.username || parsed.password) {
      return false;
    }

    if (isBlockedHostname(parsed.hostname)) {
      return false;
    }

    return true;
  } catch {
    return false;
  }
}

function normalizePhoneByContext(rawPhone, { preferPk = true } = {}) {
  if (!rawPhone || typeof rawPhone !== 'string') return '';
  let cleaned = stripControlCharacters(rawPhone).replace(/[\s\-()]/g, '');

  if (cleaned.startsWith('+92')) {
    cleaned = '0' + cleaned.slice(3).replace(/^0+/, '');
  } else if (cleaned.startsWith('0092')) {
    cleaned = '0' + cleaned.slice(4).replace(/^0+/, '');
  } else if (cleaned.startsWith('92') && cleaned.length >= 11) {
    cleaned = '0' + cleaned.slice(2).replace(/^0+/, '');
  }

  if (preferPk && pkMobilePattern.test(cleaned)) return cleaned;
  return cleaned;
}

function isValidPhone(val) {
  if (typeof val !== 'string') return false;
  const normalized = normalizePhoneByContext(val, { preferPk: true });
  return pkMobilePattern.test(normalized) || internationalPhonePattern.test(normalized);
}

function normalizeDefaultAddresses(addresses) {
  if (!Array.isArray(addresses) || addresses.length === 0) {
    return [];
  }

  let lastDefaultIndex = -1;

  addresses.forEach((address, index) => {
    if (address && address.isDefault === true) {
      lastDefaultIndex = index;
    }
  });

  if (lastDefaultIndex === -1) {
    lastDefaultIndex = 0;
  }

  return addresses.map((address, index) => {
    const plain =
      address && typeof address.toObject === 'function'
        ? address.toObject()
        : { ...(address || {}) };

    if (typeof plain.label === 'string') plain.label = stripControlCharacters(plain.label);
    if (typeof plain.recipientName === 'string') {
      plain.recipientName = stripControlCharacters(plain.recipientName);
    }
    if (typeof plain.line1 === 'string') plain.line1 = stripControlCharacters(plain.line1);
    if (typeof plain.line2 === 'string') plain.line2 = stripControlCharacters(plain.line2);
    if (typeof plain.city === 'string') plain.city = stripControlCharacters(plain.city);
    if (typeof plain.province === 'string') {
      plain.province = stripControlCharacters(plain.province);
    }
    if (typeof plain.postalCode === 'string') {
      plain.postalCode = stripControlCharacters(plain.postalCode);
    }
    if (typeof plain.country === 'string') {
      plain.country = stripControlCharacters(plain.country);
    }

    return {
      ...plain,
      isDefault: index === lastDefaultIndex
    };
  });
}

function normalizeIsoCountryCode(rawCountry) {
  const cleaned = stripControlCharacters(rawCountry || '').toUpperCase();
  if (!cleaned || cleaned === 'PAKISTAN') return 'PK';
  if (/^[A-Z]{2,3}$/.test(cleaned)) return cleaned;
  return 'PK';
}

/**
 * Maps a Customer address entry into Order.shippingAddress snapshot format.
 */
function mapCustomerAddressToOrderShipping(address) {
  if (!address || typeof address !== 'object') {
    throw new Error('Valid customer address is required for order shipping snapshot.');
  }

  const plain = typeof address.toObject === 'function' ? address.toObject() : address;
  const combinedStreet = [
    stripControlCharacters(plain.line1 || ''),
    stripControlCharacters(plain.line2 || '')
  ]
    .filter(Boolean)
    .join(', ');

  return {
    fullName: stripControlCharacters(plain.recipientName || ''),
    title: stripControlCharacters(plain.label || 'Home') || 'Home',
    street: combinedStreet,
    landmark: '',
    city: stripControlCharacters(plain.city || ''),
    state: stripControlCharacters(plain.province || ''),
    postalCode: stripControlCharacters(plain.postalCode || ''),
    country: normalizeIsoCountryCode(plain.country),
    phone: normalizePhoneByContext(plain.phone || '', { preferPk: true }),
    alternatePhone: '',
    deliveryInstructions: ''
  };
}

function normalizeCreatorSubscription(sub, now = new Date()) {
  const current =
    sub && typeof sub.toObject === 'function'
      ? sub.toObject()
      : { ...(sub || {}) };

  let planCode = current.planCode || 'FREE';
  let status = current.status || 'ACTIVE';
  const expiresAt = current.expiresAt ? new Date(current.expiresAt) : null;

  if (
    planCode !== 'FREE' &&
    expiresAt &&
    !Number.isNaN(expiresAt.getTime()) &&
    expiresAt <= now
  ) {
    status = 'EXPIRED';
    if (!current.autoRenew) {
      planCode = 'FREE';
      status = 'ACTIVE';
    }
  }

  if (planCode === 'FREE' && status === 'EXPIRED') {
    status = 'ACTIVE';
  }

  return {
    planCode,
    status,
    startedAt: current.startedAt || now,
    expiresAt: planCode === 'FREE' ? null : expiresAt,
    autoRenew: Boolean(current.autoRenew)
  };
}

function normalizeCreatorPayoutMethod(method) {
  const m =
    method && typeof method.toObject === 'function'
      ? method.toObject()
      : { ...(method || {}) };

  const methodType = m.methodType || 'JAZZCASH';
  const accountTitle = stripControlCharacters(m.accountTitle || '');
  const mobileAccount = m.mobileAccount
    ? normalizePhoneByContext(m.mobileAccount, { preferPk: true })
    : '';
  const bankName = stripControlCharacters(m.bankName || '');
  const ibanOrAccount = stripControlCharacters(m.ibanOrAccount || '').toUpperCase();

  const hasAnyDetails = Boolean(
    accountTitle || mobileAccount || bankName || ibanOrAccount
  );

  if (methodType === 'BANK_TRANSFER') {
    return {
      methodType: 'BANK_TRANSFER',
      accountTitle,
      mobileAccount: '',
      bankName,
      ibanOrAccount,
      isConfigured: Boolean(m.isConfigured || hasAnyDetails),
      isVerified: Boolean(m.isVerified)
    };
  }

  return {
    methodType,
    accountTitle,
    mobileAccount,
    bankName: '',
    ibanOrAccount: '',
    isConfigured: Boolean(m.isConfigured || hasAnyDetails),
    isVerified: Boolean(m.isVerified)
  };
}

function validatePayoutMethodStrict(method) {
  if (!method || !method.isConfigured) return;

  if (method.methodType === 'BANK_TRANSFER') {
    if (!method.bankName || method.bankName.length < 2) {
      throw new Error('bankName is required for BANK_TRANSFER payout method.');
    }
    if (!method.ibanOrAccount || method.ibanOrAccount.length < 6) {
      throw new Error('ibanOrAccount is required for BANK_TRANSFER payout method.');
    }
  } else {
    if (!pkMobilePattern.test(method.mobileAccount || '')) {
      throw new Error(
        'Valid Pakistani mobile account (03XXXXXXXXX) is required for JAZZCASH/EASYPAISA.'
      );
    }
  }
}

function getUpdatePaths(update) {
  if (!update || typeof update !== 'object' || Array.isArray(update)) {
    return [];
  }

  const paths = [];

  for (const [key, value] of Object.entries(update)) {
    if (key.startsWith('$')) {
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        for (const nestedKey of Object.keys(value)) {
          paths.push(nestedKey);
        }
      }
    } else {
      paths.push(key);
    }
  }

  return paths;
}

function updateContainsPath(update, fieldName) {
  return getUpdatePaths(update).some(
    (path) => path === fieldName || path.startsWith(`${fieldName}.`)
  );
}

function rejectProtectedQueryUpdates(update, protectedFields) {
  for (const field of protectedFields) {
    if (updateContainsPath(update, field)) {
      throw new Error(
        `${field} cannot be changed through a generic query update.`
      );
    }
  }
}

function removeCreatedAtFromUpdate(update) {
  if (!update || typeof update !== 'object') return;

  delete update.createdAt;

  if (update.$set && typeof update.$set === 'object') {
    delete update.$set.createdAt;
  }

  if (update.$setOnInsert && typeof update.$setOnInsert === 'object') {
    delete update.$setOnInsert.createdAt;
  }
}

function rejectUnsafeAddressUpdates(update) {
  if (updateContainsPath(update, 'addresses')) {
    const hasRootArray = Array.isArray(update.addresses);
    const hasSetArray =
      update.$set && Array.isArray(update.$set.addresses);

    if (!hasRootArray && !hasSetArray) {
      throw new Error(
        'Address changes must replace the complete addresses array. Use the address service for add, edit, and remove operations.'
      );
    }
  }
}

function normalizeAddressReplacement(update) {
  const targets = [];

  if (Array.isArray(update.addresses)) {
    targets.push(update.addresses);
  }

  if (update.$set && Array.isArray(update.$set.addresses)) {
    targets.push(update.$set.addresses);
  }

  for (let i = 0; i < targets.length; i++) {
    const list = targets[i];
    if (list.length > MAX_ADDRESSES_PER_CUSTOMER) {
      throw new Error(
        `Maximum ${MAX_ADDRESSES_PER_CUSTOMER} addresses allowed.`
      );
    }
    const normalized = normalizeDefaultAddresses(list);
    if (i === 0 && Array.isArray(update.addresses)) {
      update.addresses = normalized;
    }
    if (update.$set && Array.isArray(update.$set.addresses) && update.$set.addresses === list) {
      update.$set.addresses = normalized;
    }
  }
}

// --------------------------------------------------
// 2. Nested Schemas
// --------------------------------------------------

const customerAddressSchema = new mongoose.Schema(
  {
    label: {
      type: String,
      trim: true,
      maxlength: 40,
      default: 'Home'
    },
    recipientName: {
      type: String,
      required: true,
      trim: true,
      minlength: 2,
      maxlength: 100,
      validate: {
        validator: (val) => hasMinTrimmedLength(val, 2),
        message: 'Recipient name must contain at least 2 characters.'
      }
    },
    phone: {
      type: String,
      required: true,
      trim: true,
      set: (val) => normalizePhoneByContext(val, { preferPk: true }),
      validate: {
        validator: isValidPhone,
        message:
          'Invalid phone number format. Use 03XXXXXXXXX or valid international format.'
      }
    },
    line1: {
      type: String,
      required: true,
      trim: true,
      minlength: 4,
      maxlength: 200,
      validate: {
        validator: (val) => hasMinTrimmedLength(val, 4),
        message: 'Address line1 must contain at least 4 characters.'
      }
    },
    line2: {
      type: String,
      trim: true,
      maxlength: 200,
      default: ''
    },
    city: {
      type: String,
      required: true,
      trim: true,
      minlength: 2,
      maxlength: 80,
      validate: {
        validator: (val) => hasMinTrimmedLength(val, 2),
        message: 'City must contain at least 2 characters.'
      }
    },
    province: {
      type: String,
      trim: true,
      maxlength: 80,
      default: 'Punjab'
    },
    postalCode: {
      type: String,
      trim: true,
      maxlength: 20,
      default: ''
    },
    country: {
      type: String,
      trim: true,
      maxlength: 60,
      default: 'Pakistan'
    },
    isDefault: {
      type: Boolean,
      default: false
    }
  },
  {
    _id: true,
    timestamps: true,
    strict: 'throw'
  }
);

const creatorSubscriptionSchema = new mongoose.Schema(
  {
    planCode: {
      type: String,
      enum: ['FREE', 'STARTER', 'PRO', 'ENTERPRISE'],
      default: 'FREE'
    },
    status: {
      type: String,
      enum: ['ACTIVE', 'EXPIRED', 'SUSPENDED', 'CANCELLED'],
      default: 'ACTIVE'
    },
    startedAt: {
      type: Date,
      default: Date.now
    },
    expiresAt: {
      type: Date,
      default: null
    },
    autoRenew: {
      type: Boolean,
      default: false
    }
  },
  {
    _id: false,
    strict: 'throw'
  }
);

const creatorPayoutMethodSchema = new mongoose.Schema(
  {
    methodType: {
      type: String,
      enum: ['JAZZCASH', 'EASYPAISA', 'BANK_TRANSFER'],
      default: 'JAZZCASH'
    },
    accountTitle: {
      type: String,
      trim: true,
      maxlength: 120,
      default: ''
    },
    mobileAccount: {
      type: String,
      trim: true,
      default: '',
      set: (val) =>
        val ? normalizePhoneByContext(val, { preferPk: true }) : ''
    },
    bankName: {
      type: String,
      trim: true,
      maxlength: 100,
      default: ''
    },
    ibanOrAccount: {
      type: String,
      trim: true,
      maxlength: 64,
      default: ''
    },
    isConfigured: {
      type: Boolean,
      default: false
    },
    isVerified: {
      type: Boolean,
      default: false
    }
  },
  {
    _id: false,
    strict: 'throw'
  }
);

// --------------------------------------------------
// 3. Creator & Customer Schemas
// --------------------------------------------------

const creatorSchema = new mongoose.Schema(
  {
    tenantId: {
      type: String,
      required: true,
      default: 'default-tenant',
      trim: true,
      minlength: 1,
      maxlength: 64,
      set: normalizeTenantId
    },
    storeSlug: {
      type: String,
      required: true,
      lowercase: true,
      trim: true,
      minlength: 2,
      maxlength: 80,
      match: slugPattern
    },
    storeName: {
      type: String,
      required: true,
      trim: true,
      minlength: 2,
      maxlength: 120,
      validate: {
        validator: (val) => hasMinTrimmedLength(val, 2),
        message: 'Store name must contain at least 2 characters.'
      }
    },
    ownerName: {
      type: String,
      required: true,
      trim: true,
      minlength: 2,
      maxlength: 100,
      validate: {
        validator: (val) => hasMinTrimmedLength(val, 2),
        message: 'Owner name must contain at least 2 characters.'
      }
    },
    email: {
      type: String,
      required: true,
      lowercase: true,
      trim: true,
      minlength: 5,
      maxlength: 254,
      match: emailPattern
    },
    phone: {
      type: String,
      required: true,
      trim: true,
      set: (val) => normalizePhoneByContext(val, { preferPk: true }),
      validate: {
        validator: isValidPhone,
        message: 'Invalid creator phone number.'
      }
    },
    passwordHash: {
      type: String,
      required: true,
      select: false,
      validate: {
        validator: isBcryptHash,
        message: 'passwordHash must be a valid bcrypt hash.'
      }
    },
    role: {
      type: String,
      enum: ['CREATOR','ADMIN','SUPER_ADMIN','Creator','Admin','SuperAdmin','Brand','Customer','BRAND','CUSTOMER'],
      default: 'CREATOR'
    },
    accountStatus: {
      type: String,
      enum: ['Pending', 'Active', 'Suspended', 'Banned'],
      default: 'Pending'
    },
    isVerified: {
      type: Boolean,
      default: false
    },
    subscription: {
      type: creatorSubscriptionSchema,
      default: () => ({})
    },
    payoutMethod: {
      type: creatorPayoutMethodSchema,
      default: () => ({})
    },
    // All balances are stored as safe integer minor currency units (paisa for PKR).
    pendingBalance: {
      type: Number,
      default: 0,
      min: 0,
      validate: {
        validator: isSafeInteger,
        message: 'pendingBalance must be a safe integer.'
      }
    },
    earningsBalance: {
      type: Number,
      default: 0,
      min: 0,
      validate: {
        validator: isSafeInteger,
        message: 'earningsBalance must be a safe integer.'
      }
    },
    payoutLockedBalance: {
      type: Number,
      default: 0,
      min: 0,
      validate: {
        validator: isSafeInteger,
        message: 'payoutLockedBalance must be a safe integer.'
      }
    },
    platformAdjustmentBalance: {
      type: Number,
      default: 0,
      validate: {
        validator: isSafeInteger,
        message: 'platformAdjustmentBalance must be a safe integer.'
      }
    },
    tokenVersion: {
      type: Number,
      default: 0,
      min: 0,
      validate: {
        validator: isSafeInteger,
        message: 'tokenVersion must be a safe integer.'
      }
    },
    refreshTokenJti: {
      type: String,
      default: null,
      select: false
    },
    lastLoginAt: {
      type: Date,
      default: null
    },
    isDeleted: {
      type: Boolean,
      default: false
    },
    deletedAt: {
      type: Date,
      default: null
    }
  },
  {
    timestamps: true,
    strict: 'throw'
  }
);

const customerSchema = new mongoose.Schema(
  {
    tenantId: {
      type: String,
      required: true,
      default: 'default-tenant',
      trim: true,
      minlength: 1,
      maxlength: 64,
      set: normalizeTenantId
    },
    fullName: {
      type: String,
      required: true,
      trim: true,
      minlength: 2,
      maxlength: 100,
      validate: {
        validator: (val) => hasMinTrimmedLength(val, 2),
        message: 'fullName must contain at least 2 characters.'
      }
    },
    email: {
      type: String,
      required: true,
      lowercase: true,
      trim: true,
      minlength: 5,
      maxlength: 254,
      match: emailPattern
    },
    phone: {
      type: String,
      required: true,
      trim: true,
      set: (val) => normalizePhoneByContext(val, { preferPk: true }),
      validate: {
        validator: isValidPhone,
        message: 'Invalid customer phone number.'
      }
    },
    passwordHash: {
      type: String,
      required: true,
      select: false,
      validate: {
        validator: isBcryptHash,
        message: 'passwordHash must be a valid bcrypt hash.'
      }
    },
    addresses: {
      type: [customerAddressSchema],
      default: [],
      validate: {
        validator: (arr) =>
          Array.isArray(arr) && arr.length <= MAX_ADDRESSES_PER_CUSTOMER,
        message: `Maximum ${MAX_ADDRESSES_PER_CUSTOMER} addresses allowed per customer.`
      }
    },
    accountStatus: {
      type: String,
      enum: ['Active', 'Suspended', 'Banned'],
      default: 'Active'
    },
    tokenVersion: {
      type: Number,
      default: 0,
      min: 0,
      validate: {
        validator: isSafeInteger,
        message: 'tokenVersion must be a safe integer.'
      }
    },
    refreshTokenJti: {
      type: String,
      default: null,
      select: false
    },
    lastLoginAt: {
      type: Date,
      default: null
    },
    isDeleted: {
      type: Boolean,
      default: false
    },
    deletedAt: {
      type: Date,
      default: null
    }
  },
  {
    timestamps: true,
    strict: 'throw'
  }
);

// --------------------------------------------------
// 4. Document & Query Hooks
// --------------------------------------------------

creatorSchema.pre('validate', async function () {
  this.tenantId = normalizeTenantId(this.tenantId || 'default-tenant');
  if (!this.tenantId) {
    throw new Error('Invalid tenantId.');
  }

  if (typeof this.storeName === 'string') {
    this.storeName = stripControlCharacters(this.storeName);
  }
  if (typeof this.ownerName === 'string') {
    this.ownerName = stripControlCharacters(this.ownerName);
  }

  this.subscription = normalizeCreatorSubscription(this.subscription);
  this.payoutMethod = normalizeCreatorPayoutMethod(this.payoutMethod);
  validatePayoutMethodStrict(this.payoutMethod);
});

creatorSchema.pre('save', async function () {
  if (
    this.accountStatus === 'Suspended' ||
    this.accountStatus === 'Banned'
  ) {
    this.isVerified = false;
  }

  if (this.isDeleted && !this.deletedAt) {
    this.deletedAt = new Date();
  } else if (!this.isDeleted) {
    this.deletedAt = null;
  }
});

customerSchema.pre('validate', async function () {
  this.tenantId = normalizeTenantId(this.tenantId || 'default-tenant');
  if (!this.tenantId) {
    throw new Error('Invalid tenantId.');
  }

  if (typeof this.fullName === 'string') {
    this.fullName = stripControlCharacters(this.fullName);
  }

  this.addresses = normalizeDefaultAddresses(this.addresses);

  if (this.addresses.length > MAX_ADDRESSES_PER_CUSTOMER) {
    throw new Error(
      `Customer cannot have more than ${MAX_ADDRESSES_PER_CUSTOMER} addresses.`
    );
  }
});

customerSchema.pre('save', async function () {
  if (this.isDeleted && !this.deletedAt) {
    this.deletedAt = new Date();
  } else if (!this.isDeleted) {
    this.deletedAt = null;
  }
});

function createSafeQueryUpdateMiddleware(protectedFields, isCustomer) {
  return async function prepareSafeQueryUpdate() {
    const options = this.getOptions ? this.getOptions() || {} : {};
    const nextOptions = {
      ...options,
      runValidators: true
    };

    if (this.op === 'findOneAndUpdate' && options.new === undefined) {
      nextOptions.new = true;
    }

    this.setOptions(nextOptions);

    const update = this.getUpdate();

    if (!update || typeof update !== 'object' || Array.isArray(update)) {
      throw new Error('Invalid update operation.');
    }

    removeCreatedAtFromUpdate(update);

    if (!options.allowSensitiveUpdate) {
      rejectProtectedQueryUpdates(update, protectedFields);
    }

    const setObj =
      update.$set && typeof update.$set === 'object' && !Array.isArray(update.$set)
        ? { ...update.$set }
        : {};

    if (!isCustomer) {
      if (setObj.subscription) {
        setObj.subscription = normalizeCreatorSubscription(setObj.subscription);
      }
      if (setObj.payoutMethod) {
        setObj.payoutMethod = normalizeCreatorPayoutMethod(setObj.payoutMethod);
        validatePayoutMethodStrict(setObj.payoutMethod);
      }
      if (
        setObj.accountStatus === 'Suspended' ||
        setObj.accountStatus === 'Banned'
      ) {
        setObj.isVerified = false;
      }
      if (Object.prototype.hasOwnProperty.call(setObj, 'isDeleted')) {
        if (setObj.isDeleted) {
          setObj.deletedAt = setObj.deletedAt || new Date();
          setObj.isVerified = false;
        } else {
          setObj.deletedAt = null;
        }
      }
      if (Object.keys(setObj).length > 0) {
        update.$set = setObj;
      }
    }

    if (isCustomer) {
      if (Object.prototype.hasOwnProperty.call(setObj, 'isDeleted')) {
        if (setObj.isDeleted) {
          setObj.deletedAt = setObj.deletedAt || new Date();
        } else {
          setObj.deletedAt = null;
        }
        update.$set = setObj;
      }
      rejectUnsafeAddressUpdates(update);
      normalizeAddressReplacement(update);
    }
  };
}

creatorSchema.pre(
  ['findOneAndUpdate', 'updateOne'],
  createSafeQueryUpdateMiddleware(CREATOR_PROTECTED_FIELDS, false)
);

customerSchema.pre(
  ['findOneAndUpdate', 'updateOne'],
  createSafeQueryUpdateMiddleware(CUSTOMER_PROTECTED_FIELDS, true)
);

creatorSchema.pre('updateMany', async function () {
  throw new Error(
    'Bulk creator updates are disabled. Use a dedicated authorized service.'
  );
});

customerSchema.pre('updateMany', async function () {
  throw new Error(
    'Bulk customer updates are disabled. Use a dedicated authorized service.'
  );
});

// --------------------------------------------------
// 5. Relationship & Ledger Sync Helpers
// --------------------------------------------------

/**
 * Ensures both customer and creator accounts are active and not soft-deleted before checkout.
 */
async function assertActiveCustomerAndCreator({
  tenantId = 'default-tenant',
  customerId,
  creatorId,
  session = null
}) {
  const normalizedTenant = normalizeTenantId(tenantId);
  const CustomerModel = mongoose.model('Customer');
  const CreatorModel = mongoose.model('Creator');

  const customerQuery = CustomerModel.findOne({ _id: customerId, tenantId: normalizedTenant });
  const creatorQuery = CreatorModel.findOne({ _id: creatorId, tenantId: normalizedTenant });
  if (session) {
    customerQuery.session(session);
    creatorQuery.session(session);
  }

  const [customer, creator] = await Promise.all([customerQuery, creatorQuery]);

  if (!customer || customer.isDeleted || customer.accountStatus !== 'Active') {
    throw new Error('Customer account is inactive, suspended, or deleted.');
  }

  if (!creator || creator.isDeleted || creator.accountStatus !== 'Active') {
    throw new Error('Creator storefront is inactive, suspended, or deleted.');
  }

  return { customer, creator };
}

/**
 * Synchronizes Creator balance buckets with SettlementLedger entries when available.
 * Deltas are safe integers in minor units (paisa).
 */
async function syncCreatorBalancesWithLedger({
  tenantId = 'default-tenant',
  creatorId,
  orderId = null,
  customerId = null,
  currency = 'PKR',
  deltas = {},
  ledgerEntry = null,
  session = null
}) {
  const normalizedTenant = normalizeTenantId(tenantId);
  const CreatorModel = mongoose.model('Creator');

  const pendingDelta = deltas.pendingBalanceDelta || 0;
  const earningsDelta = deltas.earningsBalanceDelta || 0;
  const lockedDelta = deltas.payoutLockedBalanceDelta || 0;
  const adjustmentDelta = deltas.platformAdjustmentBalanceDelta || 0;

  if (
    ![pendingDelta, earningsDelta, lockedDelta, adjustmentDelta].every(isSafeInteger)
  ) {
    throw new Error('All creator balance deltas must be safe integers.');
  }

  if (
    ledgerEntry &&
    mongoose.models.SettlementLedger &&
    typeof mongoose.models.SettlementLedger.appendEntry === 'function'
  ) {
    await mongoose.models.SettlementLedger.appendEntry({
      tenantId: normalizedTenant,
      orderId,
      creatorId,
      customerId,
      currency,
      entryType: ledgerEntry.entryType,
      direction: ledgerEntry.direction,
      amountMinor: ledgerEntry.amountMinor,
      idempotencyKey: ledgerEntry.idempotencyKey,
      referenceId: ledgerEntry.referenceId || '',
      note: ledgerEntry.note || '',
      actorId: ledgerEntry.actorId || null,
      actorRole: ledgerEntry.actorRole || 'System',
      session
    });
  }

  const incFields = {};
  const filter = { _id: creatorId, tenantId: normalizedTenant };

  if (pendingDelta !== 0) {
    incFields.pendingBalance = pendingDelta;
    if (pendingDelta < 0) {
      filter.pendingBalance = { $gte: Math.abs(pendingDelta) };
    }
  }
  if (earningsDelta !== 0) {
    incFields.earningsBalance = earningsDelta;
    if (earningsDelta < 0) {
      filter.earningsBalance = { $gte: Math.abs(earningsDelta) };
    }
  }
  if (lockedDelta !== 0) {
    incFields.payoutLockedBalance = lockedDelta;
    if (lockedDelta < 0) {
      filter.payoutLockedBalance = { $gte: Math.abs(lockedDelta) };
    }
  }
  if (adjustmentDelta !== 0) {
    incFields.platformAdjustmentBalance = adjustmentDelta;
  }

  if (Object.keys(incFields).length === 0) {
    const q = CreatorModel.findOne({ _id: creatorId, tenantId: normalizedTenant });
    if (session) q.session(session);
    return q;
  }

  const query = CreatorModel.findOneAndUpdate(
    filter,
    { $inc: incFields },
    {
      new: true,
      runValidators: true,
      allowSensitiveUpdate: true,
      ...(session ? { session } : {})
    }
  );

  const updated = await query;
  if (!updated) {
    throw new Error('Insufficient creator balance or creator not found for ledger sync.');
  }

  return updated;
}

// --------------------------------------------------
// 6. Safe JSON Output & Indexes
// --------------------------------------------------

function removeSensitiveUserFields(document, result) {
  delete result.passwordHash;
  delete result.tokenVersion;
  delete result.refreshTokenJti;
  delete result.__v;

  return result;
}

creatorSchema.set('toJSON', { transform: removeSensitiveUserFields });
creatorSchema.set('toObject', { transform: removeSensitiveUserFields });

customerSchema.set('toJSON', { transform: removeSensitiveUserFields });
customerSchema.set('toObject', { transform: removeSensitiveUserFields });

creatorSchema.index({ tenantId: 1, storeSlug: 1 }, { unique: true });
creatorSchema.index({ tenantId: 1, email: 1 }, { unique: true });
creatorSchema.index({ tenantId: 1, accountStatus: 1, isDeleted: 1 });
creatorSchema.index({ role: 1 });

customerSchema.index({ tenantId: 1, email: 1 }, { unique: true });
customerSchema.index({ tenantId: 1, accountStatus: 1, isDeleted: 1 });

function issueSessionJti() {
  return crypto.randomBytes(24).toString('hex');
}

const Creator =
  mongoose.models.Creator || mongoose.model('Creator', creatorSchema);

const Customer =
  mongoose.models.Customer || mongoose.model('Customer', customerSchema);

module.exports = {
  Creator,
  Customer,
  customerAddressSchema,
  creatorSubscriptionSchema,
  creatorPayoutMethodSchema,
  pkMobilePattern,
  internationalPhonePattern,
  emailPattern,
  bcryptHashPattern,
  MAX_ADDRESSES_PER_CUSTOMER,
  validUrl,
  isSafeInteger,
  isBcryptHash,
  normalizeTenantId,
  normalizePhoneByContext,
  normalizeDefaultAddresses,
  normalizeIsoCountryCode,
  mapCustomerAddressToOrderShipping,
  normalizeCreatorSubscription,
  normalizeCreatorPayoutMethod,
  assertActiveCustomerAndCreator,
  syncCreatorBalancesWithLedger,
  issueSessionJti
};
