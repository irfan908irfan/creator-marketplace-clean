/**
 * Frontend Account, Address, Subscription & Payout Helpers
 * Synced with Creator & Customer Mongoose Schemas
 */

export const MAX_ADDRESSES_PER_CUSTOMER = 10;

export const pkMobilePattern = /^03\d{9}$/;
export const internationalPhonePattern = /^\+?[0-9]{10,15}$/;
export const emailPattern = /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/;
export const slugPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export const SUBSCRIPTION_PLANS = ['FREE', 'STARTER', 'PRO', 'ENTERPRISE'];
export const PAYOUT_METHOD_TYPES = ['JAZZCASH', 'EASYPAISA', 'BANK_TRANSFER'];

export function stripControlCharacters(value) {
  if (typeof value !== 'string') return '';
  return value
    .replace(/[\u0000-\u001F\u007F-\u009F]/g, '')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .trim();
}

export function normalizeTenantId(value) {
  if (typeof value === 'string') {
    const cleaned = stripControlCharacters(value)
      .toLowerCase()
      .replace(/[^a-z0-9_-]/g, '')
      .slice(0, 64);
    return cleaned || 'default-tenant';
  }
  return 'default-tenant';
}

export function normalizePhoneByContext(rawPhone, { preferPk = true } = {}) {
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

export function isValidPhone(val) {
  if (typeof val !== 'string') return false;
  const normalized = normalizePhoneByContext(val, { preferPk: true });
  return (
    pkMobilePattern.test(normalized) ||
    internationalPhonePattern.test(normalized)
  );
}

export function isValidEmail(val) {
  return typeof val === 'string' && emailPattern.test(val.trim());
}

export function isValidStoreSlug(val) {
  return typeof val === 'string' && slugPattern.test(val.trim());
}

/**
 * Ensures at most one default address is set (latest marked or first address).
 */
export function normalizeDefaultAddresses(addresses) {
  if (!Array.isArray(addresses) || addresses.length === 0) return [];

  let defaultIndex = -1;
  addresses.forEach((addr, idx) => {
    if (addr && addr.isDefault === true) {
      defaultIndex = idx;
    }
  });
  if (defaultIndex === -1) defaultIndex = 0;

  return addresses.map((addr, idx) => ({
    ...addr,
    label: stripControlCharacters(addr.label || 'Home') || 'Home',
    recipientName: stripControlCharacters(addr.recipientName || ''),
    phone: normalizePhoneByContext(addr.phone || '', { preferPk: true }),
    line1: stripControlCharacters(addr.line1 || ''),
    line2: stripControlCharacters(addr.line2 || ''),
    city: stripControlCharacters(addr.city || ''),
    province: stripControlCharacters(addr.province || 'Punjab'),
    postalCode: stripControlCharacters(addr.postalCode || ''),
    country: stripControlCharacters(addr.country || 'Pakistan') || 'Pakistan',
    isDefault: idx === defaultIndex
  }));
}

export function normalizeIsoCountryCode(rawCountry) {
  const cleaned = stripControlCharacters(rawCountry || '').toUpperCase();
  if (!cleaned || cleaned === 'PAKISTAN') return 'PK';
  if (/^[A-Z]{2,3}$/.test(cleaned)) return cleaned;
  return 'PK';
}

/**
 * Converts a Customer address into Order.shippingAddress snapshot format
 */
export function mapCustomerAddressToOrderShipping(address) {
  if (!address || typeof address !== 'object') {
    throw new Error('Valid customer address is required.');
  }

  const street = [
    stripControlCharacters(address.line1 || ''),
    stripControlCharacters(address.line2 || '')
  ]
    .filter(Boolean)
    .join(', ');

  return {
    fullName: stripControlCharacters(address.recipientName || ''),
    title: stripControlCharacters(address.label || 'Home') || 'Home',
    street,
    landmark: '',
    city: stripControlCharacters(address.city || ''),
    state: stripControlCharacters(address.province || ''),
    postalCode: stripControlCharacters(address.postalCode || ''),
    country: normalizeIsoCountryCode(address.country),
    phone: normalizePhoneByContext(address.phone || '', { preferPk: true }),
    alternatePhone: '',
    deliveryInstructions: ''
  };
}

/**
 * Normalizes Creator subscription & checks expiration
 */
export function normalizeCreatorSubscription(sub, now = new Date()) {
  const current = { ...(sub || {}) };
  let planCode = SUBSCRIPTION_PLANS.includes(current.planCode)
    ? current.planCode
    : 'FREE';
  let status = current.status || 'ACTIVE';
  const parsedExpiry = current.expiresAt ? new Date(current.expiresAt) : null;
  const expiresAt =
    parsedExpiry && !Number.isNaN(parsedExpiry.getTime())
      ? parsedExpiry
      : null;

  if (planCode !== 'FREE' && expiresAt && expiresAt <= now) {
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
    startedAt: current.startedAt || now.toISOString(),
    expiresAt: planCode === 'FREE' ? null : expiresAt,
    autoRenew: Boolean(current.autoRenew)
  };
}

/**
 * Normalizes & validates Creator Payout Method (JazzCash / EasyPaisa / Bank Transfer)
 */
export function normalizeAndValidatePayoutMethod(method) {
  const m = { ...(method || {}) };
  const methodType = PAYOUT_METHOD_TYPES.includes(m.methodType)
    ? m.methodType
    : 'JAZZCASH';
  const accountTitle = stripControlCharacters(m.accountTitle || '');
  const mobileAccount = m.mobileAccount
    ? normalizePhoneByContext(m.mobileAccount, { preferPk: true })
    : '';
  const bankName = stripControlCharacters(m.bankName || '');
  const ibanOrAccount = stripControlCharacters(m.ibanOrAccount || '')
    .replace(/\s+/g, '')
    .toUpperCase();

  const isConfigured = Boolean(
    m.isConfigured || accountTitle || mobileAccount || bankName || ibanOrAccount
  );

  const normalized =
    methodType === 'BANK_TRANSFER'
      ? {
          methodType: 'BANK_TRANSFER',
          accountTitle,
          mobileAccount: '',
          bankName,
          ibanOrAccount,
          isConfigured,
          isVerified: Boolean(m.isVerified)
        }
      : {
          methodType,
          accountTitle,
          mobileAccount,
          bankName: '',
          ibanOrAccount: '',
          isConfigured,
          isVerified: Boolean(m.isVerified)
        };

  if (normalized.isConfigured) {
    if (!normalized.accountTitle) {
      return {
        valid: false,
        error: 'Account title is required.',
        data: normalized
      };
    }
    if (normalized.methodType === 'BANK_TRANSFER') {
      if (normalized.bankName.length < 2) {
        return {
          valid: false,
          error: 'Bank name is required for Bank Transfer.',
          data: normalized
        };
      }
      if (!/^[A-Z0-9]{6,34}$/.test(normalized.ibanOrAccount)) {
        return {
          valid: false,
          error:
            'Valid IBAN or Account number (6-34 alphanumeric chars) is required.',
          data: normalized
        };
      }
    } else if (!pkMobilePattern.test(normalized.mobileAccount)) {
      return {
        valid: false,
        error: 'Enter a valid Pakistani mobile wallet number (03XXXXXXXXX).',
        data: normalized
      };
    }
  }

  return { valid: true, error: null, data: normalized };
}
