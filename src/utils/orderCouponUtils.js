/**
 * Frontend Constants, State Machine Rules & Financial Helpers
 * Synced with Backend Order & Coupon Mongoose Schemas
 */

export const PAYMENT_METHODS = [
  'COD',
  'JAZZCASH',
  'EASYPAISA',
  'CARD',
  'WALLET',
  'SPLIT'
];

export const PAYMENT_STATUSES = [
  'Pending',
  'Processing',
  'Authorized',
  'Paid',
  'PartiallyRefunded',
  'Refunded',
  'Failed',
  'Cancelled'
];

export const PAYOUT_STATUSES = [
  'Pending',
  'Eligible',
  'OnHold',
  'PaidOut',
  'Cancelled'
];

export const ORDER_STATUSES = [
  'Pending',
  'Confirmed',
  'Dispatched',
  'Shipped',
  'Delivered',
  'Cancelled'
];

export const ACTOR_ROLES = [
  'Customer',
  'Creator',
  'Admin',
  'SuperAdmin',
  'System'
];

export const ALLOWED_ORDER_TRANSITIONS = {
  Pending: [
    'Pending',
    'Confirmed',
    'Dispatched',
    'Shipped',
    'Delivered',
    'Cancelled'
  ],
  Confirmed: ['Confirmed', 'Dispatched', 'Shipped', 'Cancelled'],
  Dispatched: ['Dispatched', 'Shipped', 'Delivered', 'Cancelled'],
  Shipped: ['Shipped', 'Delivered', 'Cancelled'],
  Delivered: ['Delivered'],
  Cancelled: ['Cancelled']
};

export const ALLOWED_PAYMENT_TRANSITIONS = {
  Pending: ['Pending', 'Processing', 'Authorized', 'Paid', 'Failed', 'Cancelled'],
  Processing: ['Processing', 'Authorized', 'Paid', 'Failed', 'Cancelled'],
  Authorized: [
    'Authorized',
    'Paid',
    'PartiallyRefunded',
    'Refunded',
    'Cancelled'
  ],
  Paid: ['Paid', 'PartiallyRefunded', 'Refunded'],
  PartiallyRefunded: ['PartiallyRefunded', 'Refunded'],
  Refunded: ['Refunded'],
  Failed: ['Failed', 'Pending', 'Processing'],
  Cancelled: ['Cancelled']
};

export const ALLOWED_PAYOUT_TRANSITIONS = {
  Pending: ['Pending', 'Eligible', 'OnHold', 'Cancelled'],
  Eligible: ['Eligible', 'OnHold', 'PaidOut', 'Cancelled'],
  OnHold: ['OnHold', 'Eligible', 'PaidOut', 'Cancelled'],
  PaidOut: ['PaidOut', 'OnHold'],
  Cancelled: ['Cancelled']
};

export function normalizeUpperCode(value) {
  if (typeof value !== 'string') return '';
  return value.trim().toUpperCase();
}

export function normalizeTenantId(tenantId) {
  if (typeof tenantId === 'string') {
    const trimmed = tenantId.trim().toLowerCase();
    return trimmed || 'default-tenant';
  }
  return tenantId ? String(tenantId).trim().toLowerCase() : 'default-tenant';
}

export function parseMajorToMinor(majorStr) {
  const parsed = parseFloat(String(majorStr ?? '').trim());
  if (!Number.isFinite(parsed) || parsed <= 0) return 0;
  return Math.round(parsed * 100);
}

/**
 * Format minor units (paisa) into display currency (e.g., 715000 -> PKR 7,150.00)
 */
export function formatMinorCurrency(amountMinor, currency = 'PKR') {
  const safeVal = Number.isFinite(amountMinor) ? amountMinor : 0;
  const major = safeVal / 100;
  return `${currency} ${major.toLocaleString('en-PK', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  })}`;
}

/**
 * Client-side mirror of Coupon.prototype.calculateDiscount
 */
export function calculateCouponDiscount(coupon, eligibleAmountMinor) {
  if (
    !coupon ||
    !Number.isInteger(eligibleAmountMinor) ||
    eligibleAmountMinor <= 0
  ) {
    return 0;
  }
  if (coupon.minOrderAmount > 0 && eligibleAmountMinor < coupon.minOrderAmount) {
    return 0;
  }

  let rawDiscount = 0;
  if (coupon.discountType === 'Fixed') {
    rawDiscount = coupon.discountValue;
  } else {
    // Basis points (e.g., 1500 = 15.00%)
    rawDiscount = Math.floor(
      (eligibleAmountMinor * coupon.discountValue) / 10000
    );
    if (coupon.maxDiscount > 0) {
      rawDiscount = Math.min(rawDiscount, coupon.maxDiscount);
    }
  }

  return Math.min(rawDiscount, eligibleAmountMinor);
}

/**
 * Client-side mirror of Coupon.evaluateEligibilityForOrder
 */
export function evaluateCouponClientSide({
  coupon,
  creatorId,
  currency = 'PKR',
  cartItems = [],
  subtotal = 0,
  isFirstOrder = true
}) {
  const now = new Date();
  if (!coupon) {
    return { eligible: false, reason: 'Invalid coupon code.', discountAmount: 0 };
  }
  if (!coupon.isActive) {
    return { eligible: false, reason: 'Coupon is inactive.', discountAmount: 0 };
  }
  if (coupon.startsAt && new Date(coupon.startsAt) > now) {
    return {
      eligible: false,
      reason: 'Coupon is not active yet.',
      discountAmount: 0
    };
  }
  if (new Date(coupon.expiryDate) <= now) {
    return { eligible: false, reason: 'Coupon has expired.', discountAmount: 0 };
  }
  if (
    coupon.currency &&
    normalizeUpperCode(coupon.currency) !== normalizeUpperCode(currency)
  ) {
    return {
      eligible: false,
      reason: `Currency mismatch (${coupon.currency} vs ${currency}).`,
      discountAmount: 0
    };
  }
  if (
    coupon.scope === 'Creator' &&
    String(coupon.creatorId) !== String(creatorId)
  ) {
    return {
      eligible: false,
      reason: 'This coupon is only valid for a specific creator store.',
      discountAmount: 0
    };
  }
  if (coupon.isFirstOrderOnly && !isFirstOrder) {
    return {
      eligible: false,
      reason: 'Valid only on your first order.',
      discountAmount: 0
    };
  }

  const allowedProducts = new Set(
    (coupon.applicableProducts || []).map(String)
  );
  const allowedCategories = new Set(
    (coupon.applicableCategories || []).map(String)
  );
  const hasRestrictions = allowedProducts.size > 0 || allowedCategories.size > 0;

  let eligibleAmountMinor = 0;
  if (!hasRestrictions) {
    eligibleAmountMinor = subtotal;
  } else {
    for (const item of cartItems) {
      const matchProd = allowedProducts.has(String(item.productId));
      const matchCat = allowedCategories.has(String(item.categoryId));
      if (matchProd || matchCat) {
        eligibleAmountMinor += item.itemSubtotal || 0;
      }
    }
  }

  if (eligibleAmountMinor <= 0) {
    return {
      eligible: false,
      reason: 'No items in cart qualify for this coupon.',
      discountAmount: 0
    };
  }
  if (coupon.minOrderAmount > 0 && eligibleAmountMinor < coupon.minOrderAmount) {
    return {
      eligible: false,
      reason: `Minimum eligible order is ${formatMinorCurrency(
        coupon.minOrderAmount,
        currency
      )}.`,
      discountAmount: 0
    };
  }

  const discountAmount = calculateCouponDiscount(coupon, eligibleAmountMinor);
  if (discountAmount <= 0) {
    return {
      eligible: false,
      reason: 'Discount evaluated to zero.',
      discountAmount: 0
    };
  }

  let platformFundedAmount = 0;
  let creatorFundedAmount = 0;
  const fundedBy = coupon.fundedBy || 'Platform';

  if (fundedBy === 'Platform') {
    platformFundedAmount = discountAmount;
  } else if (fundedBy === 'Creator') {
    creatorFundedAmount = discountAmount;
  } else {
    platformFundedAmount = Math.floor(discountAmount / 2);
    creatorFundedAmount = discountAmount - platformFundedAmount;
  }

  return {
    eligible: true,
    reason: '',
    discountAmount,
    fundedBy,
    platformFundedAmount,
    creatorFundedAmount
  };
}

/**
 * Computes exact minor-unit order totals & post-refund net settlements
 */
export function computeOrderFinancials({
  cartItems = [],
  deliveryCharges = 0,
  extraOrderTax = 0,
  discountAmount = 0,
  discountFundedBy = 'Platform',
  platformFundedAmount = 0,
  commissionRateBps = 1000,
  refundAmount = 0,
  payoutStatus = 'Pending'
}) {
  const normalizedItems = cartItems.map((item) => {
    const lineGross =
      (Number(item.priceAtPurchase) || 0) * (Number(item.quantity) || 0);
    const itemSubtotal = Math.max(
      0,
      lineGross - (Number(item.itemDiscount) || 0) + (Number(item.itemTax) || 0)
    );
    return { ...item, itemSubtotal };
  });

  const subtotal = normalizedItems.reduce((acc, i) => acc + i.itemSubtotal, 0);
  const itemsTax = normalizedItems.reduce(
    (acc, i) => acc + (Number(i.itemTax) || 0),
    0
  );
  const taxAmount = itemsTax + (Number(extraOrderTax) || 0);
  const grossOrderValue =
    subtotal + (Number(deliveryCharges) || 0) + (Number(extraOrderTax) || 0);
  const totalAmount = Math.max(
    0,
    grossOrderValue - (Number(discountAmount) || 0)
  );

  const effectiveSubsidy =
    discountFundedBy === 'Platform'
      ? Number(discountAmount) || 0
      : discountFundedBy === 'Shared'
        ? Number(platformFundedAmount) || 0
        : 0;

  const distributableForCommission = Math.max(
    0,
    totalAmount +
      effectiveSubsidy -
      (Number(deliveryCharges) || 0) -
      taxAmount
  );
  const platformCommission = Math.floor(
    (distributableForCommission * commissionRateBps) / 10000
  );
  const creatorEarnings = distributableForCommission - platformCommission;

  let netPlatformCommission = platformCommission;
  let netCreatorEarnings = creatorEarnings;
  let clawbackAmount = 0;

  if (totalAmount > 0 && refundAmount > 0) {
    const retained = Math.max(0, totalAmount - refundAmount);
    netPlatformCommission = Math.floor(
      (platformCommission * retained) / totalAmount
    );
    netCreatorEarnings = Math.floor((creatorEarnings * retained) / totalAmount);

    if (payoutStatus === 'PaidOut') {
      clawbackAmount = Math.max(0, creatorEarnings - netCreatorEarnings);
    }
  }

  return {
    cartItems: normalizedItems,
    subtotal,
    taxAmount,
    totalAmount,
    platformCommission,
    creatorEarnings,
    netPlatformCommission,
    netCreatorEarnings,
    clawbackAmount
  };
}
