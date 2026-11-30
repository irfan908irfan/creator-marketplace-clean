/**
 * Frontend Product, Variant, SEO & Line-Item Helpers
 * Synced with Product Mongoose Schema
 */

export const ALLOWED_CURRENCIES = [
  'PKR',
  'INR',
  'USD',
  'EUR',
  'GBP',
  'AED',
  'SAR'
];

export const MAX_IMAGES = 10;
export const MAX_TAGS = 20;
export const MAX_VARIANTS = 50;
export const MAX_PRICE_MINOR_UNITS = 100_000_000_000;
export const MAX_WEIGHT_GRAMS = 500_000;
export const MAX_LOW_STOCK_THRESHOLD = 10_000;

export const SKU_REGEX = /^(?!.*--)[A-Z0-9][A-Z0-9-]{0,48}[A-Z0-9]$/;
export const SLUG_REGEX = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export function isSafeInteger(value) {
  return typeof value === 'number' && Number.isSafeInteger(value);
}

export function stripControlChars(value) {
  if (typeof value !== 'string') return '';
  return value
    .replace(/[\u0000-\u001F\u007F-\u009F]/g, '')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .trim();
}

export function parseMajorCurrencyToMinor(rawMajor) {
  const cleaned = stripControlChars(String(rawMajor ?? ''));
  if (!cleaned) return 0;
  const num = parseFloat(cleaned);
  if (!Number.isFinite(num) || num < 0) return -1;
  const minor = Math.round(num * 100);
  if (!isSafeInteger(minor) || minor > MAX_PRICE_MINOR_UNITS) return -1;
  return minor;
}

export function formatMinorAmount(minorAmount, currency = 'PKR') {
  const safeMinor =
    isSafeInteger(minorAmount) && minorAmount >= 0 ? minorAmount : 0;
  const code = ALLOWED_CURRENCIES.includes(currency) ? currency : 'PKR';
  return `${code} ${(safeMinor / 100).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  })}`;
}

export function calculateDiscountPercent(priceMinor, compareAtMinor) {
  if (
    !isSafeInteger(priceMinor) ||
    !isSafeInteger(compareAtMinor) ||
    compareAtMinor <= priceMinor ||
    compareAtMinor <= 0
  ) {
    return 0;
  }
  return Math.round(((compareAtMinor - priceMinor) / compareAtMinor) * 100);
}

export function slugifyTitle(value) {
  if (typeof value !== 'string') return '';
  return stripControlChars(value)
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s-]/g, ' ')
    .trim()
    .replace(/[\s_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 140);
}

export function normalizeSlug(rawSlug, fallbackName = '') {
  const fromSlug =
    typeof rawSlug === 'string' && stripControlChars(rawSlug)
      ? slugifyTitle(rawSlug)
      : '';
  return fromSlug || slugifyTitle(fallbackName);
}

export function normalizeSku(value) {
  if (typeof value !== 'string') return '';
  return stripControlChars(value).toUpperCase();
}

export function sanitizeTag(value) {
  if (typeof value !== 'string') return '';
  return stripControlChars(value)
    .replace(/[^\p{L}\p{N}\s_+#%.-]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
    .slice(0, 40);
}

export function normalizeTagsArray(rawTags) {
  const input = Array.isArray(rawTags)
    ? rawTags
    : typeof rawTags === 'string'
      ? rawTags.split(',')
      : [];

  const cleaned = input
    .map(sanitizeTag)
    .filter((tag) => /[\p{L}\p{N}]/u.test(tag));

  const unique = [...new Set(cleaned)];
  if (unique.length > MAX_TAGS) {
    return {
      valid: false,
      error: `Maximum ${MAX_TAGS} tags allowed.`,
      tags: unique.slice(0, MAX_TAGS)
    };
  }
  return { valid: true, error: null, tags: unique };
}

export function normalizeImagesAndPrimary(rawImages, rawImageUrl) {
  const list = Array.isArray(rawImages)
    ? [...new Set(rawImages.map(stripControlChars).filter(Boolean))]
    : [];

  let primaryImage = stripControlChars(rawImageUrl || '');
  if (primaryImage) {
    if (!list.includes(primaryImage)) {
      if (list.length >= MAX_IMAGES) {
        return {
          valid: false,
          error: `Maximum ${MAX_IMAGES} images allowed.`,
          images: list,
          imageUrl: list[0] || ''
        };
      }
      list.unshift(primaryImage);
    }
  } else if (list.length > 0) {
    primaryImage = list[0];
  }

  return { valid: true, error: null, images: list, imageUrl: primaryImage };
}

export function buildSeo(rawSeo, fallbackName, fallbackDesc, fallbackParts = []) {
  const seo = rawSeo && typeof rawSeo === 'object' ? rawSeo : {};
  let title = stripControlChars(seo.title || '');
  let description = stripControlChars(seo.description || '');

  if (!title && fallbackName) {
    title = stripControlChars(fallbackName).slice(0, 70);
  }
  if (!description) {
    const base =
      fallbackDesc ||
      (Array.isArray(fallbackParts)
        ? fallbackParts.filter(Boolean).join(' - ')
        : '');
    description = stripControlChars(base).slice(0, 160);
  }

  return {
    title: title.slice(0, 70),
    description: description.slice(0, 160)
  };
}

export function isValidHttpOrHttpsUrl(value, allowHttp = true) {
  if (!value || typeof value !== 'string') return false;
  const cleaned = stripControlChars(value);
  if (cleaned.length > 2048 || /[\s"'<>`^|{}\\]/.test(cleaned)) return false;

  try {
    const parsed = new URL(cleaned);
    const allowed = allowHttp ? ['https:', 'http:'] : ['https:'];
    if (!allowed.includes(parsed.protocol)) return false;
    if (parsed.username || parsed.password) return false;
    const host = parsed.hostname.toLowerCase();
    if (
      !host ||
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === '0.0.0.0'
    ) {
      return allowHttp;
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Validates and normalizes product variants against basePrice (minor units).
 */
export function normalizeAndValidateVariants(variants, basePrice) {
  if (!Array.isArray(variants)) {
    return {
      valid: false,
      error: 'Variants must be an array.',
      variants: [],
      variantSkus: [],
      totalStock: 0
    };
  }
  if (variants.length > MAX_VARIANTS) {
    return {
      valid: false,
      error: `Maximum ${MAX_VARIANTS} variants allowed.`,
      variants: [],
      variantSkus: [],
      totalStock: 0
    };
  }
  if (!isSafeInteger(basePrice) || basePrice < 1) {
    return {
      valid: false,
      error: 'Base price must be a positive integer in minor units.',
      variants: [],
      variantSkus: [],
      totalStock: 0
    };
  }

  const seenSkus = new Set();
  const seenCombos = new Set();
  let totalStock = 0;
  const normalized = [];

  for (const v of variants) {
    const size = stripControlChars(v.size || '');
    const color = stripControlChars(v.color || '');
    const material = stripControlChars(v.material || '');
    const style = stripControlChars(v.style || '');
    const sku = normalizeSku(v.sku || '');
    const stock = v.stock === undefined ? 0 : Number(v.stock);
    const additionalPrice =
      v.additionalPrice === undefined ? 0 : Number(v.additionalPrice);
    const lowStockThreshold =
      v.lowStockThreshold === undefined ? 3 : Number(v.lowStockThreshold);

    if (!size && !color && !material && !style) {
      return {
        valid: false,
        error:
          'Each variant needs at least size, color, material, or style.',
        variants: [],
        variantSkus: [],
        totalStock: 0
      };
    }
    if (
      !isSafeInteger(additionalPrice) ||
      additionalPrice < 0 ||
      additionalPrice > MAX_PRICE_MINOR_UNITS
    ) {
      return {
        valid: false,
        error: 'Variant additional price must be a non-negative integer.',
        variants: [],
        variantSkus: [],
        totalStock: 0
      };
    }
    const combinedPrice = basePrice + additionalPrice;
    if (!isSafeInteger(combinedPrice) || combinedPrice > MAX_PRICE_MINOR_UNITS) {
      return {
        valid: false,
        error: 'Variant combined price exceeds allowed limit.',
        variants: [],
        variantSkus: [],
        totalStock: 0
      };
    }
    if (!isSafeInteger(stock) || stock < 0) {
      return {
        valid: false,
        error: 'Variant stock must be a non-negative integer.',
        variants: [],
        variantSkus: [],
        totalStock: 0
      };
    }
    if (
      !isSafeInteger(lowStockThreshold) ||
      lowStockThreshold < 0 ||
      lowStockThreshold > MAX_LOW_STOCK_THRESHOLD
    ) {
      return {
        valid: false,
        error: 'Invalid low-stock threshold.',
        variants: [],
        variantSkus: [],
        totalStock: 0
      };
    }
    if (!sku || sku.length < 2 || !SKU_REGEX.test(sku)) {
      return {
        valid: false,
        error: `Invalid variant SKU: "${sku}". Use A-Z, 0-9, single hyphens.`,
        variants: [],
        variantSkus: [],
        totalStock: 0
      };
    }

    const comboKey = [
      size.toLowerCase(),
      color.toLowerCase(),
      material.toLowerCase(),
      style.toLowerCase()
    ].join('::');
    if (seenCombos.has(comboKey)) {
      return {
        valid: false,
        error: 'Duplicate variant attribute combination found.',
        variants: [],
        variantSkus: [],
        totalStock: 0
      };
    }
    if (seenSkus.has(sku)) {
      return {
        valid: false,
        error: `Duplicate variant SKU "${sku}" within product.`,
        variants: [],
        variantSkus: [],
        totalStock: 0
      };
    }

    seenCombos.add(comboKey);
    seenSkus.add(sku);
    totalStock += stock;

    normalized.push({
      _id: v._id,
      size,
      color,
      material,
      style,
      additionalPrice,
      stock,
      lowStockThreshold,
      sku
    });
  }

  return {
    valid: true,
    error: null,
    variants: normalized,
    variantSkus: [...seenSkus],
    totalStock
  };
}

/**
 * Mirrors Product.prototype.toOrderLineItem for cart/checkout line-item construction
 */
export function buildOrderLineItemFromProduct(
  product,
  { variantId = null, quantity = 1 } = {}
) {
  if (!product) throw new Error('Product is required.');
  if (!isSafeInteger(quantity) || quantity < 1) {
    throw new Error('Quantity must be a positive integer.');
  }
  if (!product.isActive) {
    throw new Error('Product is currently inactive.');
  }

  const hasVariants =
    Array.isArray(product.variants) && product.variants.length > 0;
  if (hasVariants) {
    if (!variantId) {
      throw new Error('Please select a variant for this product.');
    }
    const matched = product.variants.find(
      (v) => String(v._id) === String(variantId)
    );
    if (!matched) {
      throw new Error('Selected variant not found.');
    }
    if (matched.stock < quantity) {
      throw new Error('Insufficient stock for selected variant.');
    }

    const unitPrice = product.price + (matched.additionalPrice || 0);
    return {
      tenantId: product.tenantId,
      creatorId: product.creatorId,
      productId: product._id,
      variantId: matched._id,
      sku: matched.sku,
      name: product.name,
      imageUrl: product.imageUrl,
      currency: product.currency,
      priceAtPurchase: unitPrice,
      quantity
    };
  }

  if (variantId) {
    throw new Error('This product does not support variants.');
  }
  if (product.stock < quantity) {
    throw new Error('Insufficient product stock.');
  }

  return {
    tenantId: product.tenantId,
    creatorId: product.creatorId,
    productId: product._id,
    variantId: null,
    sku: product.sku,
    name: product.name,
    imageUrl: product.imageUrl,
    currency: product.currency,
    priceAtPurchase: product.price,
    quantity
  };
}
